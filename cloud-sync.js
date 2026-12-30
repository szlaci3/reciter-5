/* Explicit selected-document cloud sync. No background polling or browser token storage. */
(function (root) {
  const SESSION_URL = '/api/reciter/session';
  const DOCUMENTS_URL = '/api/reciter/documents';
  const CATEGORIES_URL = '/api/reciter/categories';
  const REQUEST_TIMEOUT_MS = 15000;
  const AUTO_SYNC_DEBOUNCE_MS = 400;
  const DOCUMENT_ID_RE = /^[A-Za-z0-9_-]{1,100}$/;
  const MAX_TITLE_LENGTH = 200;
  const MAX_TEXT_LENGTH = 100000;
  const MAX_TAGS = 20;
  const MAX_TAG_LENGTH = 60;
  const MAX_CONFIRMATION_TOKEN_LENGTH = 4096;
  const SESSION_LOCK_NAME = 'reciter-cloud-session';
  const SESSION_MARKER_KEY = 'reciter-cloud-session-change';

  function validLinks(doc) {
    return doc.links === undefined || (Array.isArray(doc.links)
      && new Set(doc.links).size === doc.links.length
      && doc.links.every(id => typeof id === 'string' && DOCUMENT_ID_RE.test(id) && id !== doc.id));
  }

  function validateSnapshot(doc) {
    if (!doc || typeof doc.id !== 'string' || !DOCUMENT_ID_RE.test(doc.id)) {
      throw new Error('Document ID must be 1 to 100 ASCII letters, digits, underscores, or dashes.');
    }
    if (typeof doc.title !== 'string' || doc.title.length < 1 || doc.title.length > MAX_TITLE_LENGTH || doc.title.trim().length < 1) {
      throw new Error('Title must be 1 to 200 non-empty characters before uploading.');
    }
    if (typeof doc.text !== 'string' || doc.text.length > MAX_TEXT_LENGTH) {
      throw new Error('Text must be at most 100,000 characters before uploading.');
    }
    if (!Array.isArray(doc.tags) || doc.tags.length > MAX_TAGS) {
      throw new Error('A document can have at most 20 topic tags before uploading.');
    }
    if (!validLinks(doc)) throw new Error('Remove invalid document links before uploading.');
    for (const tag of doc.tags) {
      if (typeof tag !== 'string' || tag.length < 1 || tag.length > MAX_TAG_LENGTH || tag.trim().length < 1) {
        throw new Error('Each topic tag must be 1 to 60 non-empty characters before uploading.');
      }
    }
  }

  function makePayloadFingerprint(snapshot, baseRevision) {
    return JSON.stringify({
      id: snapshot.id,
      title: snapshot.title,
      text: snapshot.text,
      tags: snapshot.tags,
      ...(snapshot.links?.length ? { links: snapshot.links } : {}),
      baseRevision,
    });
  }

  function normalizeTagsForFingerprint(value = []) {
    if (!Array.isArray(value)) return [];
    const seen = new Set();
    return value
      .filter(tag => typeof tag === 'string')
      .map(tag => tag.trim())
      .filter(tag => tag && !seen.has(tag.toLowerCase()) && seen.add(tag.toLowerCase()));
  }

  function hasPendingSnapshot(pending, docId) {
    return Boolean(
      pending?.snapshot
      && typeof pending.snapshot === 'object'
      && pending.snapshot.id === docId
      && typeof pending.snapshot.title === 'string'
      && typeof pending.snapshot.text === 'string'
      && Array.isArray(pending.snapshot.tags)
      && pending.snapshot.tags.every(tag => typeof tag === 'string')
    );
  }

  function isLegacyPending(pending, docId, serverRevision) {
    return Boolean(
      pending
      && typeof pending === 'object'
      && typeof pending.mutationId === 'string'
      && pending.mutationId.trim()
      && Number.isSafeInteger(pending.baseRevision)
      && pending.baseRevision >= 0
      && pending.baseRevision === serverRevision
      && Number.isSafeInteger(pending.localRevision)
      && pending.localRevision >= 1
      && typeof pending.payloadFingerprint === 'string'
      && pending.payloadFingerprint.length > 0
      && !hasPendingSnapshot(pending, docId)
    );
  }

  function snapshotMatchesPending(active, pending) {
    if (!active || !pending || active.revision !== pending.localRevision) return false;
    return makePayloadFingerprint({
      id: active.id,
      title: active.title,
      text: active.text,
      tags: normalizeTagsForFingerprint(active.tags),
      links: active.links,
    }, pending.baseRevision) === pending.payloadFingerprint;
  }

  function sanitizeUser(raw) {
    if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string' || !raw.id.trim()) {
      return null;
    }
    return {
      id: raw.id,
      email: typeof raw.email === 'string' ? raw.email : '',
    };
  }

  function sanitizeRemoteDocument(raw) {
    if (!raw || typeof raw !== 'object') return null;
    if (typeof raw.id !== 'string' || !DOCUMENT_ID_RE.test(raw.id)) return null;
    if (typeof raw.title !== 'string' || typeof raw.text !== 'string') return null;
    if (!validLinks(raw)) return null;
    if (!Array.isArray(raw.tags) || raw.tags.some(tag => typeof tag !== 'string')) return null;
    if (typeof raw.revision !== 'number' || !Number.isSafeInteger(raw.revision) || raw.revision < 1) return null;
    return {
      id: raw.id,
      title: raw.title,
      text: raw.text,
      tags: raw.tags.slice(),
      links: raw.links?.slice() || [],
      revision: raw.revision,
    };
  }

  function sanitizeRemoteSummary(raw) {
    if (!raw || typeof raw !== 'object') return null;
    if (typeof raw.id !== 'string' || !DOCUMENT_ID_RE.test(raw.id)) return null;
    if (typeof raw.title !== 'string') return null;
    if (typeof raw.revision !== 'number' || !Number.isSafeInteger(raw.revision) || raw.revision < 1) return null;
    return { id: raw.id, title: raw.title, revision: raw.revision };
  }

  function displayIdentity(user) {
    if (!user) return 'Signed out';
    return user.email ? 'Signed in as ' + user.email : 'Signed in (account ' + user.id + ')';
  }

  async function rawRequestJson(url, options = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const response = await fetch(url, {
        credentials: 'same-origin',
        ...options,
        signal: controller.signal,
      });
      let data = null;
      try {
        data = await response.json();
      } catch {
        data = null;
      }
      return { ok: response.ok, status: response.status, data };
    } catch (error) {
      if (error && error.name === 'AbortError') {
        throw new Error('The request timed out. Please try again.');
      }
      throw new Error('Network request failed. Your local documents remain available.');
    } finally {
      clearTimeout(timer);
    }
  }

  function extractConfirmationTokenFromUrl() {
    const rawHash = window.location.hash || '';
    if (!rawHash || rawHash === '#') return null;
    const params = new URLSearchParams(rawHash.slice(1));
    if (!params.has('confirmation_token')) return null;
    const token = params.get('confirmation_token') || '';
    params.delete('confirmation_token');
    const remaining = params.toString();
    const nextUrl = window.location.pathname + window.location.search + (remaining ? '#' + remaining : '');
    window.history.replaceState(null, '', nextUrl);
    return token;
  }

  function mount({ editor, isPlaybackActive = () => false } = {}) {
    const panel = document.getElementById('cloud-sync-panel');
    if (!panel) return null;

    const accountEl = document.getElementById('cloud-sync-account');
    const statusEl = document.getElementById('cloud-sync-status');
    const authFields = document.getElementById('cloud-auth-fields');
    const emailInput = document.getElementById('cloud-email');
    const passwordInput = document.getElementById('cloud-password');
    const signupBtn = document.getElementById('cloud-signup');
    const loginBtn = document.getElementById('cloud-login');
    const signedInControls = document.getElementById('cloud-signed-in-controls');
    const autoSyncCheckbox = document.getElementById('cloud-auto-sync');
    const useCloudBtn = document.getElementById('cloud-use-cloud');
    const signoutBtn = document.getElementById('cloud-signout');
    const uploadBtn = document.getElementById('cloud-upload');
    const refreshBtn = document.getElementById('cloud-refresh');
    const syncCategoriesBtn = document.getElementById('cloud-sync-categories');
    const suggestBtn = document.getElementById('suggest-category');
    const suggestionStatus = document.getElementById('category-suggestion-status');
    const suggestionReview = document.getElementById('category-suggestion-review');
    const suggestionChoice = document.getElementById('category-suggestion-choice');
    const suggestionNew = document.getElementById('category-suggestion-new');
    const suggestionName = document.getElementById('category-suggestion-name');
    const suggestionParent = document.getElementById('category-suggestion-parent');
    const docSelect = document.getElementById('cloud-document-select');
    const downloadBtn = document.getElementById('cloud-download');

    let currentUser = null;
    let sessionChecked = false;
    let sessionEpoch = 0;
    let busy = false;
    let autoSyncInFlight = false;
    let categorySyncInFlight = false;
    let suggestionInFlight = false;
    let suggestionContext = null;
    let autoSyncQueued = false;
    let autoSyncTimer = null;
    let cloudDocs = [];
    let handlingConfirmation = false;
    let activeSyncMeta = null;
    let activeMetaAccountId = null;
    let activeMetaDocId = null;
    let lastObservedDocId = editor?.active?.id || null;
    let metaLoadEpoch = 0;
    let deferredRemote = null;
    let sessionLockChain = Promise.resolve();
    let restoreInFlight = null;
    // A local logout vetoes restoration even if the server was offline.
    // This marker never grants access or contains account credentials.
    function signedOutLocally() {
      try { return JSON.parse(window.localStorage.getItem(SESSION_MARKER_KEY))?.kind === 'logout'; }
      catch { return false; }
    }
    let loggedOutOffline = signedOutLocally();

    function setStatus(message, isError = false) {
      statusEl.textContent = message;
      statusEl.dataset.state = isError ? 'error' : 'info';
    }

    function isCurrent(epoch, accountId) {
      return epoch === sessionEpoch && Boolean(currentUser) && currentUser.id === accountId;
    }

    function withSessionLock(fn) {
      const runInTab = () => {
        const next = sessionLockChain.then(fn, fn);
        sessionLockChain = next.catch(() => {});
        return next;
      };
      if (typeof navigator !== 'undefined' && navigator.locks && typeof navigator.locks.request === 'function') {
        return navigator.locks.request(SESSION_LOCK_NAME, runInTab);
      }
      return runInTab();
    }

    function notifySessionChange(kind) {
      try {
        window.localStorage?.setItem(
          SESSION_MARKER_KEY,
          JSON.stringify({ kind, at: Date.now(), nonce: Math.random().toString(36).slice(2) })
        );
      } catch {
        // Ignore storage errors.
      }
    }

    function postRestore(epoch) {
      if (restoreInFlight && restoreInFlight.epoch === epoch) {
        return restoreInFlight.promise;
      }
      const promise = withSessionLock(async () => {
        if (epoch !== sessionEpoch || loggedOutOffline || signedOutLocally()) return { stale: true };
        const res = await rawRequestJson(SESSION_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'restore' }),
        });
        if (epoch !== sessionEpoch || loggedOutOffline || signedOutLocally()) return { stale: true };
        if (!res.ok) {
          return {
            ok: false,
            status: res.status,
            error: res.data?.error || 'Could not restore cloud session.',
          };
        }
        return { ok: true, user: sanitizeUser(res.data?.user) };
      }).finally(() => {
        if (restoreInFlight && restoreInFlight.promise === promise) {
          restoreInFlight = null;
        }
      });
      restoreInFlight = { epoch, promise };
      return promise;
    }

    async function requestJson(url, options = {}) {
      const requestAccountId = options.headers?.['X-Reciter-Account'];
      if (url === SESSION_URL || !requestAccountId) {
        return rawRequestJson(url, options);
      }
      const requestEpoch = sessionEpoch;
      const result = await rawRequestJson(url, options);
      if (result.status !== 401 || !isCurrent(requestEpoch, requestAccountId)) {
        return result;
      }
      let restored;
      try {
        restored = await postRestore(requestEpoch);
      } catch (error) {
        sessionChecked = false;
        return {
          ok: false,
          status: 503,
          data: { error: error?.message || 'Could not verify cloud session. Please try again.' },
        };
      }
      if (restored.stale || !isCurrent(requestEpoch, requestAccountId)) {
        return result;
      }
      if (!restored.ok) {
        sessionChecked = false;
        return {
          ok: false,
          status: restored.status === 401 ? 503 : (restored.status || 503),
          data: { error: restored.error || 'Could not verify cloud session. Please try again.' },
        };
      }
      if (restored.user && restored.user.id === requestAccountId) {
        return rawRequestJson(url, options);
      }
      return result;
    }

    function isOrdinaryActive() {
      const active = editor?.active;
      return Boolean(active && !active.trashedAt && !active.learning);
    }

    function suggestionIsCurrent(context) {
      const active = editor?.active;
      return isCurrent(context.epoch, context.accountId) && isOrdinaryActive()
        && editor.store.accountId === context.accountId
        && editor.categoryManager?.getAccountId() === context.accountId
        && active.id === context.docId && active.title === context.title && active.text === context.text
        && editor.categoryManager.getVersion() === context.categoryVersion;
    }

    function renderSuggestion() {
      if (!suggestBtn) return;
      const canSuggest = currentUser && isOrdinaryActive() && editor.active.text.trim()
        && editor.categoryManager?.getAccountId() === currentUser.id;
      suggestBtn.disabled = !canSuggest || suggestionInFlight || busy || editor?.busy;
      if (suggestionContext && !suggestionIsCurrent(suggestionContext)) {
        suggestionContext = null;
        suggestionStatus.textContent = currentUser ? 'Document or categories changed. Request a new suggestion.' : '';
      }
      suggestionReview.hidden = !suggestionContext;
      suggestionReview.disabled = busy || Boolean(editor?.busy);
    }

    async function requestCategorySuggestion() {
      if (suggestBtn.disabled) return;
      const manager = editor.categoryManager;
      const { id, title, text } = editor.active;
      const categories = manager.getChoices();
      const context = {
        epoch: sessionEpoch, accountId: currentUser.id, docId: id,
        title, text, categoryVersion: manager.getVersion(),
      };
      suggestionInFlight = true;
      suggestionContext = null;
      suggestionStatus.textContent = 'Requesting a category suggestion…';
      renderSuggestion();
      try {
        const result = await requestJson('/api/reciter/category-suggestion', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Reciter-Account': context.accountId },
          body: JSON.stringify({
            title, text: text.slice(0, 6000),
            categories: categories.map(({ id, name, parentId }) => ({ id, name, parentId })),
          }),
        });
        if (!suggestionIsCurrent(context)) {
          if (isCurrent(context.epoch, context.accountId)) {
            suggestionStatus.textContent = 'Document or categories changed. Request a new suggestion.';
          }
          return;
        }
        if (result.status === 401) {
          await handleUnauthorized();
          return;
        }
        const suggestion = result.data?.suggestion;
        if (!result.ok || !suggestion) {
          suggestionStatus.textContent = result.data?.error || 'No suggestion available. You can still organize manually.';
          return;
        }

        suggestionChoice.replaceChildren(...categories.map(category => new Option(category.label, category.id)),
          new Option('Create new category', ''));
        suggestionParent.replaceChildren(new Option('No parent', ''),
          ...categories.filter(category => !category.parentId).map(category => new Option(category.name, category.id)));
        suggestionChoice.value = suggestion.kind === 'existing' ? suggestion.categoryId : '';
        suggestionName.value = suggestion.name || '';
        suggestionParent.value = suggestion.parentId || '';
        suggestionNew.hidden = Boolean(suggestionChoice.value);
        suggestionContext = context;
        suggestionStatus.textContent = 'Review, edit or ignore the suggestion.';
        renderSuggestion();
        suggestionChoice.focus();
      } catch {
        if (isCurrent(context.epoch, context.accountId)) {
          suggestionStatus.textContent = 'Could not get a suggestion. You can still organize manually.';
        }
      } finally {
        suggestionInFlight = false;
        renderSuggestion();
      }
    }

    function applyCategorySuggestion() {
      if (!suggestionContext || busy || editor.busy) return;
      if (!suggestionIsCurrent(suggestionContext)) {
        renderSuggestion();
        return;
      }
      const manager = editor.categoryManager;
      const docId = suggestionContext.docId;
      let categoryId = suggestionChoice.value;
      if (!categoryId) {
        const created = manager.addCategory(suggestionName.value, suggestionParent.value);
        if (!created.ok) {
          suggestionStatus.textContent = created.error;
          return;
        }
        categoryId = created.id;
      }
      const assigned = manager.assignDocument(docId, categoryId);
      if (!assigned.ok) {
        suggestionStatus.textContent = assigned.error;
        return;
      }
      suggestionContext = null;
      suggestionStatus.textContent = 'Category assigned locally. Use Sync categories to share it across devices.';
      renderSuggestion();
    }

    function clearAutoSyncTimer() {
      if (autoSyncTimer !== null) {
        clearTimeout(autoSyncTimer);
        autoSyncTimer = null;
      }
    }

    function getMatchingMeta() {
      const activeId = editor?.active?.id || null;
      if (!currentUser || !activeId) return null;
      if (activeMetaAccountId !== currentUser.id || activeMetaDocId !== activeId) return null;
      return activeSyncMeta;
    }

    function renderAutoSyncControls() {
      const signedIn = Boolean(currentUser);
      const eligible = signedIn && isOrdinaryActive();
      const meta = getMatchingMeta();
      if (autoSyncCheckbox) {
        autoSyncCheckbox.checked = Boolean(eligible && meta?.autoSync);
        autoSyncCheckbox.disabled = busy || !eligible || !meta;
      }
      if (useCloudBtn) {
        const showConflict = Boolean(eligible && meta?.conflict);
        useCloudBtn.hidden = !showConflict;
        useCloudBtn.disabled = busy || autoSyncInFlight || !showConflict;
      }
    }

    function updateCloudDocSummary(remoteDoc) {
      const summary = { id: remoteDoc.id, title: remoteDoc.title, revision: remoteDoc.revision };
      const existingIndex = cloudDocs.findIndex(item => item.id === remoteDoc.id);
      if (existingIndex >= 0) cloudDocs[existingIndex] = summary;
      else cloudDocs.push(summary);
      renderCloudDocuments();
    }

    function renderCloudDocuments() {
      const previous = docSelect.value;
      docSelect.replaceChildren();
      if (!cloudDocs.length) {
        docSelect.add(new Option('No cloud documents loaded', ''));
        docSelect.disabled = true;
        downloadBtn.disabled = true;
        return;
      }
      for (const item of cloudDocs) {
        docSelect.add(new Option(item.title + ' (rev ' + item.revision + ')', item.id));
      }
      docSelect.value = cloudDocs.some(item => item.id === previous) ? previous : cloudDocs[0].id;
      docSelect.disabled = busy || !editor;
      downloadBtn.disabled = busy || !editor || !docSelect.value;
    }

    function renderAuth() {
      accountEl.textContent = displayIdentity(currentUser);
      const signedIn = Boolean(currentUser);
      authFields.hidden = signedIn;
      signedInControls.hidden = !signedIn;
      emailInput.disabled = busy;
      passwordInput.disabled = busy;
      signupBtn.disabled = busy;
      loginBtn.disabled = busy;
      signoutBtn.disabled = busy;
      uploadBtn.disabled = busy || !signedIn || !editor;
      refreshBtn.disabled = busy || !signedIn;
      if (syncCategoriesBtn) syncCategoriesBtn.disabled = busy || categorySyncInFlight || !signedIn || !editor?.categoryManager;
      renderAutoSyncControls();
      renderCloudDocuments();
      renderSuggestion();
    }

    function clearAccount() {
      clearAutoSyncTimer();
      deferredRemote = null;
      activeSyncMeta = null;
      activeMetaAccountId = null;
      activeMetaDocId = null;
      metaLoadEpoch++;
      autoSyncQueued = autoSyncInFlight = false;
      currentUser = null;
      if (suggestionStatus) suggestionStatus.textContent = '';
      suggestionChoice?.replaceChildren();
      suggestionParent?.replaceChildren();
      if (suggestionName) suggestionName.value = '';
      cloudDocs = [];
      emailInput.value = passwordInput.value = '';
      renderAuth();
    }

    async function activate(user, epoch) {
      if (epoch !== sessionEpoch) return;
      clearAccount();
      try {
        await editor?.changeAccount?.(user?.id ?? null);
      } catch (error) {
        // Another tab may already have swapped the IndexedDB generation.
        // Never leave the previous account's library on screen after logout.
        if (editor?.store?.accountId && editor.store.accountId !== user?.id) {
          document.body.hidden = true;
          window.location.reload();
        }
        throw error;
      }
      if (epoch !== sessionEpoch) return;
      currentUser = user;
      renderAuth();
      if (user) await refreshDocuments(true);
    }

    async function handleUnauthorized() {
      const epoch = ++sessionEpoch;
      setBusy(true);
      try {
        await activate(null, epoch);
        setStatus('Your session expired. Sign in to reopen your documents.', true);
      } catch (error) {
        setStatus(error.message, true);
      } finally {
        if (epoch === sessionEpoch) setBusy(false);
      }
    }

    function setBusy(next) {
      busy = next;
      renderAuth();
    }

    function describeConflict(conflict) {
      const reason = conflict?.reason || 'Both this device and the cloud changed since the last sync.';
      const revNote = Number.isSafeInteger(conflict?.serverRevision)
        ? ' (cloud revision ' + conflict.serverRevision + ')'
        : '';
      return 'Conflict' + revNote + ': ' + reason + ' Local text was kept and automatic sync is paused. Choose Use cloud version to replace your local copy.';
    }

    async function loadActiveSyncMeta() {
      const active = editor?.active;
      if (!currentUser || !active || active.trashedAt || active.learning || typeof editor?.getCloudSyncMeta !== 'function') {
        metaLoadEpoch++;
        activeSyncMeta = null;
        activeMetaAccountId = null;
        activeMetaDocId = null;
        renderAutoSyncControls();
        return null;
      }
      const myEpoch = ++metaLoadEpoch;
      const accountId = currentUser.id;
      const docId = active.id;
      try {
        const meta = await editor.getCloudSyncMeta(accountId, docId);
        if (myEpoch !== metaLoadEpoch || !currentUser || currentUser.id !== accountId || editor?.active?.id !== docId) {
          return null;
        }
        activeSyncMeta = meta;
        activeMetaAccountId = accountId;
        activeMetaDocId = docId;
        renderAutoSyncControls();
        return meta;
      } catch {
        return null;
      }
    }

    async function recordConflict(epoch, accountId, docId, reason, localRevision, knownServerRevision = null) {
      if (!isCurrent(epoch, accountId)) return;
      let serverRevision = Number.isSafeInteger(knownServerRevision) ? knownServerRevision : null;
      if (serverRevision === null) {
        try {
          const check = await requestJson(DOCUMENTS_URL + '?id=' + encodeURIComponent(docId), {
            method: 'GET',
            headers: { 'X-Reciter-Account': accountId },
          });
          if (!isCurrent(epoch, accountId)) return;
          if (check.ok) {
            const remoteDoc = sanitizeRemoteDocument(check.data?.document);
            if (remoteDoc && remoteDoc.id === docId) serverRevision = remoteDoc.revision;
          }
        } catch {
          // Best-effort metadata enrichment; keep conflict even when offline.
        }
      }
      const conflict = { reason, serverRevision, localRevision, detectedAt: Date.now() };
      await editor.setCloudConflict(accountId, docId, conflict);
      if (!isCurrent(epoch, accountId)) return;
      if (editor?.active?.id === docId) {
        await loadActiveSyncMeta();
        panel.open = true;
        setStatus(describeConflict(conflict), true);
      }
    }

    async function applyRemoteIfClean(epoch, accountId, docId, remoteDoc) {
      if (!isCurrent(epoch, accountId) || editor?.active?.id !== docId) return;
      const result = await editor.applyCloudDownload(accountId, remoteDoc);
      if (!isCurrent(epoch, accountId)) return;
      if (result.status === 'conflict') {
        deferredRemote = null;
        await recordConflict(epoch, accountId, docId, result.reason, editor?.active?.revision ?? null, remoteDoc.revision);
        return;
      }
      deferredRemote = null;
      await loadActiveSyncMeta();
      if (result.status === 'created' || result.status === 'updated') {
        updateCloudDocSummary(remoteDoc);
        setStatus('Updated automatically from cloud (rev ' + remoteDoc.revision + ').');
      }
    }

    function scheduleAutoSyncUpload(delayMs = AUTO_SYNC_DEBOUNCE_MS) {
      clearAutoSyncTimer();
      if (!currentUser || !isOrdinaryActive()) return;
      const meta = getMatchingMeta();
      if (!meta?.autoSync || meta.conflict) return;
      autoSyncTimer = setTimeout(() => {
        autoSyncTimer = null;
        reconcileSelectedDocument({ reason: 'edit' });
      }, delayMs);
    }

    async function recoverLegacyPending(epoch, accountId, docId, pending) {
      const res = await requestJson(DOCUMENTS_URL + '?id=' + encodeURIComponent(docId), {
        method: 'GET',
        headers: { 'X-Reciter-Account': accountId },
      });
      if (!isCurrent(epoch, accountId)) return { status: 'stale' };
      if (res.status === 401) {
        handleUnauthorized();
        return { status: 'unauthorized' };
      }
      if (res.status === 404) {
        if (pending.baseRevision === 0) {
          return { status: 'uncommitted' };
        }
        return {
          status: 'conflict',
          reason: 'The cloud copy is missing for a previously synced document.',
          serverRevision: null,
        };
      }
      if (!res.ok) {
        return {
          status: 'error',
          message: res.data?.error || 'Could not verify a previous pending upload. Local edits are saved and will retry later.',
        };
      }
      const remoteDoc = sanitizeRemoteDocument(res.data?.document);
      if (!remoteDoc || remoteDoc.id !== docId) {
        return {
          status: 'error',
          message: 'Cloud returned an unexpected document response.',
        };
      }
      if (remoteDoc.revision === pending.baseRevision) {
        return { status: 'uncommitted', remoteDoc };
      }
      if (remoteDoc.revision === pending.baseRevision + 1) {
        if (makePayloadFingerprint(remoteDoc, pending.baseRevision) === pending.payloadFingerprint) {
          await editor.finishCloudUpload(accountId, docId, pending.localRevision, remoteDoc.revision, pending.mutationId);
          if (!isCurrent(epoch, accountId)) return { status: 'stale' };
          updateCloudDocSummary(remoteDoc);
          await loadActiveSyncMeta();
          return { status: 'recovered', remoteDoc };
        }
      }
      return {
        status: 'conflict',
        reason: 'This document has a newer revision in the cloud.',
        serverRevision: remoteDoc.revision,
      };
    }

    async function runAutoUpload(epoch, accountId, docId) {
      let followUpPending = true;
      while (followUpPending) {
        followUpPending = false;
        const meta = await editor.getCloudSyncMeta(accountId, docId);
        if (!isCurrent(epoch, accountId) || editor?.active?.id !== docId || !meta.autoSync || meta.conflict) return;
        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
          setStatus('Sync pending (offline). Local edits are saved and will retry when online.');
          return;
        }
        setStatus('Syncing changes automatically…');
        if (isLegacyPending(meta.pending, docId, meta.serverRevision) && !snapshotMatchesPending(editor?.active, meta.pending)) {
          const recovery = await recoverLegacyPending(epoch, accountId, docId, meta.pending);
          if (recovery.status === 'stale' || recovery.status === 'unauthorized') return;
          if (recovery.status === 'error') {
            setStatus('Sync pending: ' + recovery.message, true);
            return;
          }
          if (recovery.status === 'conflict') {
            await recordConflict(
              epoch,
              accountId,
              docId,
              recovery.reason,
              editor?.active?.revision ?? meta.pending.localRevision,
              recovery.serverRevision
            );
            return;
          }
          const refreshedMeta = await editor.getCloudSyncMeta(accountId, docId);
          if (!isCurrent(epoch, accountId) || editor?.active?.id !== docId || !refreshedMeta.autoSync || refreshedMeta.conflict) return;
        }
        let prepared;
        try {
          prepared = await editor.prepareCloudUpload(accountId, validateSnapshot, makePayloadFingerprint);
        } catch (error) {
          if (!isCurrent(epoch, accountId)) return;
          setStatus('Sync pending: ' + (error.message || 'Could not prepare upload.'), true);
          return;
        }
        if (!isCurrent(epoch, accountId)) return;
        const { snapshot, baseRevision, mutationId, replayingPending } = prepared;
        const res = await requestJson(DOCUMENTS_URL, {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
            'X-Reciter-Account': accountId,
          },
          body: JSON.stringify({
            id: snapshot.id,
            title: snapshot.title,
            text: snapshot.text,
            tags: snapshot.tags,
            links: snapshot.links,
            baseRevision,
            mutationId,
          }),
        });
        if (!isCurrent(epoch, accountId)) return;
        if (res.status === 401) {
          handleUnauthorized();
          return;
        }
        if (res.status === 409) {
          await recordConflict(
            epoch,
            accountId,
            snapshot.id,
            res.data?.error || 'This document has a newer revision in the cloud.',
            replayingPending ? (editor?.active?.revision ?? snapshot.revision) : snapshot.revision
          );
          return;
        }
        if (!res.ok) {
          setStatus('Sync pending: ' + (res.data?.error || 'Cloud service unavailable. Will retry automatically.'), true);
          return;
        }
        const remoteDoc = sanitizeRemoteDocument(res.data?.document);
        if (!remoteDoc || remoteDoc.id !== snapshot.id) {
          setStatus('Sync pending: Cloud returned an unexpected document response.', true);
          return;
        }
        await editor.finishCloudUpload(accountId, snapshot.id, snapshot.revision, remoteDoc.revision, mutationId);
        if (!isCurrent(epoch, accountId)) return;
        updateCloudDocSummary(remoteDoc);
        await loadActiveSyncMeta();
        if (editor?.active?.id === snapshot.id && editor.active.revision !== snapshot.revision) {
          if (replayingPending) {
            followUpPending = true;
            continue;
          }
          autoSyncQueued = true;
          setStatus('Sync pending: newer local edit saved.');
          return;
        }
        setStatus('Automatically synced "' + snapshot.title + '" (cloud revision ' + remoteDoc.revision + ').');
      }
    }

    async function runAutoPull(epoch, accountId, docId, meta) {
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        return;
      }
      const res = await requestJson(DOCUMENTS_URL + '?id=' + encodeURIComponent(docId), {
        method: 'GET',
        headers: { 'X-Reciter-Account': accountId },
      });
      if (!isCurrent(epoch, accountId) || editor?.active?.id !== docId) return;
      if (res.status === 401) {
        handleUnauthorized();
        return;
      }
      if (res.status === 404) {
        return;
      }
      if (!res.ok) {
        setStatus('Could not check for cloud updates. Local copy remains available.', true);
        return;
      }
      const remoteDoc = sanitizeRemoteDocument(res.data?.document);
      if (!remoteDoc || remoteDoc.id !== docId) return;
      if (remoteDoc.revision <= meta.serverRevision) {
        deferredRemote = null;
        return;
      }
      if (isPlaybackActive()) {
        deferredRemote = { accountId, docId, remoteDoc };
        setStatus('Newer cloud version (rev ' + remoteDoc.revision + ') available. It will apply when playback stops.');
        return;
      }
      await applyRemoteIfClean(epoch, accountId, docId, remoteDoc);
    }

    async function reconcileSelectedDocument({ reason = 'auto' } = {}) {
      if (!currentUser || !editor || !isOrdinaryActive() || handlingConfirmation) return;
      const active = editor.active;
      if (!active) return;
      if (autoSyncInFlight || busy) {
        autoSyncQueued = true;
        return;
      }
      const epoch = sessionEpoch;
      const accountId = currentUser.id;
      const docId = active.id;
      autoSyncInFlight = true;
      autoSyncQueued = false;
      renderAutoSyncControls();
      try {
        const meta = await loadActiveSyncMeta();
        if (!isCurrent(epoch, accountId) || !meta || editor?.active?.id !== docId) return;
        if (!meta.autoSync) return;
        if (meta.conflict) {
          panel.open = true;
          setStatus(describeConflict(meta.conflict), true);
          return;
        }
        const hasPendingChanges = Boolean(meta.pending) || meta.localRevision !== active.revision;
        if (hasPendingChanges || reason === 'enable' || reason === 'edit') {
          if (reason === 'enable' && !hasPendingChanges) {
            await runAutoPull(epoch, accountId, docId, meta);
            return;
          }
          await runAutoUpload(epoch, accountId, docId);
          return;
        }
        await runAutoPull(epoch, accountId, docId, meta);
      } catch (error) {
        if (!isCurrent(epoch, accountId)) return;
        setStatus('Sync pending: ' + (error.message || 'Could not reach cloud service. Local edits are saved and will retry automatically.'), true);
      } finally {
        if (epoch !== sessionEpoch) return;
        autoSyncInFlight = false;
        renderAutoSyncControls();
        if (autoSyncQueued && isCurrent(epoch, accountId) && editor?.active?.id === docId) {
          autoSyncQueued = false;
          scheduleAutoSyncUpload(AUTO_SYNC_DEBOUNCE_MS);
        }
      }
    }

    async function checkSession() {
      if (loggedOutOffline || signedOutLocally()) return;
      const epoch = ++sessionEpoch;
      setBusy(true);
      setStatus('Checking cloud session…');
      try {
        const res = await postRestore(epoch);
        if (res.stale || epoch !== sessionEpoch) return;
        if (!res.ok) {
          sessionChecked = false;
          setStatus(res.error || 'Could not check cloud session.', true);
          return;
        }
        sessionChecked = true;
        const user = res.user;
        await activate(user, epoch);
        if (epoch !== sessionEpoch || user) return;
        setStatus('Sign up or log in to sync a selected document.');
      } catch (error) {
        if (epoch !== sessionEpoch) return;
        sessionChecked = false;
        setStatus(error.message, true);
      } finally {
        if (epoch === sessionEpoch) {
          setBusy(false);
          if (currentUser && editor) {
            await loadActiveSyncMeta();
            reconcileSelectedDocument({ reason: 'session' });
          }
        }
      }
    }

    async function handleConfirmationToken(token) {
      handlingConfirmation = true;
      panel.open = true;
      const trimmed = typeof token === 'string' ? token.trim() : '';
      if (!trimmed || trimmed.length > MAX_CONFIRMATION_TOKEN_LENGTH) {
        sessionChecked = true;
        setStatus('This confirmation link is invalid or has expired. Please sign up again or request a new link.', true);
        handlingConfirmation = false;
        return;
      }
      const epoch = ++sessionEpoch;
      setBusy(true);
      setStatus('Confirming your email address…');
      try {
        const res = await requestJson(SESSION_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'confirm', token: trimmed }),
        });
        if (epoch !== sessionEpoch) return;
        sessionChecked = true;
        if (!res.ok) {
          await activate(null, epoch);
          setStatus(res.status === 400
            ? 'This confirmation link is invalid or has expired. Please try signing up again.'
            : 'Could not verify this confirmation link right now. Please reopen the link and try again later.', true);
          return;
        }
        const user = sanitizeUser(res.data?.user);
        await activate(user, epoch);
        if (epoch !== sessionEpoch || user) return;
        setStatus('Email confirmed. You can now log in with your email and password.');
      } catch {
        if (epoch !== sessionEpoch) return;
        setStatus('Could not verify this confirmation link right now. Please try again later.', true);
      } finally {
        handlingConfirmation = false;
        if (epoch === sessionEpoch) {
          setBusy(false);
          if (currentUser && editor) {
            await loadActiveSyncMeta();
            reconcileSelectedDocument({ reason: 'confirm' });
          }
        }
      }
    }

    async function signup() {
      const email = emailInput.value.trim();
      const password = passwordInput.value;
      if (!email || !password) {
        setStatus('Enter your email address and password to sign up.', true);
        return;
      }
      const epoch = sessionEpoch;
      setBusy(true);
      setStatus('Sending signup request…');
      try {
        const res = await requestJson(SESSION_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'signup', email, password }),
        });
        if (epoch !== sessionEpoch) return;
        if (!res.ok) {
          setStatus(res.data?.error || 'Could not sign up. Please check your details and try again.', true);
          return;
        }
        passwordInput.value = '';
        setStatus(res.data?.message || 'Check your email for a confirmation link to finish creating your account.');
      } catch (error) {
        if (epoch !== sessionEpoch) return;
        setStatus(error.message, true);
      } finally {
        if (epoch === sessionEpoch) setBusy(false);
      }
    }

    async function login() {
      const email = emailInput.value.trim();
      const password = passwordInput.value;
      if (!email || !password) {
        setStatus('Enter your email address and password to log in.', true);
        return;
      }
      const epoch = ++sessionEpoch;
      setBusy(true);
      setStatus('Logging in…');
      try {
        const res = await withSessionLock(() => {
          if (epoch !== sessionEpoch) return null;
          return rawRequestJson(SESSION_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'login', email, password }),
          });
        });
        if (!res || epoch !== sessionEpoch) return;
        if (!res.ok) {
          setStatus(res.data?.error || 'Invalid email or password.', true);
          return;
        }
        const user = sanitizeUser(res.data?.user);
        if (!user) {
          setStatus('Login did not return a valid account.', true);
          return;
        }
        loggedOutOffline = false;
        sessionChecked = true;
        notifySessionChange('login');
        await activate(user, epoch);

      } catch (error) {
        if (epoch !== sessionEpoch) return;
        setStatus(error.message, true);
      } finally {
        if (epoch === sessionEpoch) {
          setBusy(false);
          if (currentUser && editor) {
            await loadActiveSyncMeta();
            reconcileSelectedDocument({ reason: 'login' });
          }
        }
      }
    }

    async function signout() {
      const epoch = ++sessionEpoch;
      setBusy(true);
      setStatus('Signing out…');
      try {
        loggedOutOffline = true;
        notifySessionChange('logout');
        await activate(null, epoch);
        const res = await withSessionLock(() => {
          if (epoch !== sessionEpoch) return null;
          return rawRequestJson(SESSION_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'logout' }),
          });
        });
        if (!res || epoch !== sessionEpoch) return;
        if (!res.ok) {
          setStatus(res.data?.error || 'Could not confirm sign out on the server. Downloaded copies remain in this browser.', true);
          return;
        }
        setStatus('Signed out. Downloaded copies remain in this browser.');
      } catch (error) {
        if (epoch !== sessionEpoch) return;
        setStatus('Could not reach the server to sign out. Downloaded copies remain in this browser.', true);
      } finally {
        if (epoch === sessionEpoch) setBusy(false);
      }
    }

    async function refreshDocuments(restore = false) {
      if (!currentUser) {
        setStatus('Log in first to refresh cloud documents.', true);
        return;
      }
      const epoch = sessionEpoch;
      const accountId = currentUser.id;
      setBusy(true);
      setStatus('Refreshing cloud documents…');
      try {
        const res = await requestJson(DOCUMENTS_URL, {
          method: 'GET',
          headers: { 'X-Reciter-Account': accountId },
        });
        if (!isCurrent(epoch, accountId)) return;
        if (res.status === 401) {
          handleUnauthorized();
          return;
        }
        if (!res.ok) {
          setStatus(res.data?.error || 'Could not load cloud documents.', true);
          return;
        }
        cloudDocs = Array.isArray(res.data?.documents)
          ? res.data.documents.map(sanitizeRemoteSummary).filter(Boolean)
          : [];
        if (restore === true && editor?.documents) {
          for (const item of cloudDocs) {
            if (!isCurrent(epoch, accountId)) return;
            if (editor.documents.some(doc => doc.id === item.id)) continue;
            const response = await requestJson(DOCUMENTS_URL + '?id=' + encodeURIComponent(item.id), {
              method: 'GET', headers: { 'X-Reciter-Account': accountId },
            });
            if (!isCurrent(epoch, accountId)) return;
            if (response.status === 401) return handleUnauthorized();
            const doc = sanitizeRemoteDocument(response.data?.document);
            if (response.ok && doc?.id === item.id && !editor.busy) {
              await editor.applyCloudDownload(accountId, doc, { missingOnly: true });
            }
          }
          if (!isCurrent(epoch, accountId)) return;
        }
        setStatus(cloudDocs.length
          ? 'Loaded ' + cloudDocs.length + ' cloud ' + (cloudDocs.length === 1 ? 'document.' : 'documents.')
          : 'No cloud documents saved for this account yet.');
      } catch (error) {
        if (!isCurrent(epoch, accountId)) return;
        setStatus(error.message, true);
      } finally {
        if (epoch === sessionEpoch) setBusy(false);
      }
    }

    async function uploadSelected() {
      if (!currentUser) {
        setStatus('Log in first to upload a document.', true);
        return;
      }
      if (!editor) {
        setStatus('Local document library is unavailable.', true);
        return;
      }
      const epoch = sessionEpoch;
      const accountId = currentUser.id;
      setBusy(true);
      setStatus('Saving local edits before upload…');
      try {
        const active = editor.active;
        if (active && !active.trashedAt && !active.learning && typeof editor.getCloudSyncMeta === 'function') {
          const meta = await editor.getCloudSyncMeta(accountId, active.id);
          if (!isCurrent(epoch, accountId)) return;
          if (meta && isLegacyPending(meta.pending, active.id, meta.serverRevision) && !snapshotMatchesPending(active, meta.pending)) {
            const recovery = await recoverLegacyPending(epoch, accountId, active.id, meta.pending);
            if (recovery.status === 'stale' || recovery.status === 'unauthorized') return;
            if (recovery.status === 'error') {
              setStatus(recovery.message, true);
              return;
            }
            if (recovery.status === 'conflict') {
              setStatus('Upload conflict: this document has a newer revision in the cloud. Both copies were left untouched.', true);
              return;
            }
          }
        }
        while (true) {
          const prepared = await editor.prepareCloudUpload(accountId, validateSnapshot, makePayloadFingerprint);
          if (!isCurrent(epoch, accountId)) return;
          const { snapshot, baseRevision, mutationId, replayingPending } = prepared;
          setStatus('Uploading selected document…');
          const res = await requestJson(DOCUMENTS_URL, {
            method: 'PUT',
            headers: {
              'Content-Type': 'application/json',
              'X-Reciter-Account': accountId,
            },
            body: JSON.stringify({
              id: snapshot.id,
              title: snapshot.title,
              text: snapshot.text,
              tags: snapshot.tags,
              links: snapshot.links,
              baseRevision,
              mutationId,
            }),
          });
          if (!isCurrent(epoch, accountId)) return;
          if (res.status === 401) {
            handleUnauthorized();
            return;
          }
          if (res.status === 409) {
            setStatus('Upload conflict: this document has a newer revision in the cloud. Both copies were left untouched.', true);
            return;
          }
          if (!res.ok) {
            setStatus(res.data?.error || 'Could not upload the selected document.', true);
            return;
          }
          const remoteDoc = sanitizeRemoteDocument(res.data?.document);
          if (!remoteDoc || remoteDoc.id !== snapshot.id) {
            setStatus('Cloud returned an unexpected document response.', true);
            return;
          }
          await editor.finishCloudUpload(accountId, snapshot.id, snapshot.revision, remoteDoc.revision, mutationId);
          if (!isCurrent(epoch, accountId)) return;
          updateCloudDocSummary(remoteDoc);
          await loadActiveSyncMeta();
          if (replayingPending && editor?.active?.id === snapshot.id && editor.active.revision !== snapshot.revision) {
            continue;
          }
          setStatus('Uploaded "' + snapshot.title + '" (cloud revision ' + remoteDoc.revision + ').');
          break;
        }
      } catch (error) {
        if (!isCurrent(epoch, accountId)) return;
        setStatus(error.message || 'Upload failed.', true);
      } finally {
        if (epoch === sessionEpoch) setBusy(false);
      }
    }

    async function syncCategories() {
      if (!currentUser) {
        setStatus('Log in first to sync categories.', true);
        return;
      }
      if (!editor?.categoryManager) {
        setStatus('Category manager is unavailable.', true);
        return;
      }
      if (categorySyncInFlight) return;
      const epoch = sessionEpoch;
      const accountId = currentUser.id;
      categorySyncInFlight = true;
      renderAuth();
      setStatus('Syncing categories…');
      try {
        const pending = editor.categoryManager.getPendingPayload();
        const hasPending = pending.categories.length > 0 || pending.assignments.length > 0;
        const res = hasPending
          ? await requestJson(CATEGORIES_URL, {
              method: 'PUT',
              headers: {
                'Content-Type': 'application/json',
                'X-Reciter-Account': accountId,
              },
              body: JSON.stringify(pending),
            })
          : await requestJson(CATEGORIES_URL, {
              method: 'GET',
              headers: { 'X-Reciter-Account': accountId },
            });
        if (!isCurrent(epoch, accountId)) return;
        if (res.status === 401) {
          handleUnauthorized();
          return;
        }
        if (!res.ok) {
          setStatus(res.data?.error || 'Could not sync categories. Your local changes are saved and you can retry.', true);
          return;
        }
        editor.categoryManager.applySyncResult(accountId, res.data || {}, hasPending ? pending : { categories: [], assignments: [] });
        const count = Array.isArray(res.data?.categories)
          ? res.data.categories.filter(cat => !cat.deleted).length
          : 0;
        setStatus('Categories synced (' + count + ' ' + (count === 1 ? 'category' : 'categories') + ').');
      } catch (error) {
        if (!isCurrent(epoch, accountId)) return;
        setStatus((error.message || 'Could not sync categories.') + ' Your local changes are saved and you can retry.', true);
      } finally {
        if (epoch === sessionEpoch) {
          categorySyncInFlight = false;
          renderAuth();
        }
      }
    }

    async function downloadSelected() {
      if (!currentUser) {
        setStatus('Log in first to download a cloud document.', true);
        return;
      }
      if (!editor) {
        setStatus('Local document library is unavailable.', true);
        return;
      }
      const docId = docSelect.value;
      if (!docId || !DOCUMENT_ID_RE.test(docId)) {
        setStatus('Select a cloud document to download.', true);
        return;
      }
      const epoch = sessionEpoch;
      const accountId = currentUser.id;
      setBusy(true);
      setStatus('Downloading cloud document…');
      try {
        const res = await requestJson(DOCUMENTS_URL + '?id=' + encodeURIComponent(docId), {
          method: 'GET',
          headers: { 'X-Reciter-Account': accountId },
        });
        if (!isCurrent(epoch, accountId)) return;
        if (res.status === 401) {
          handleUnauthorized();
          return;
        }
        if (!res.ok) {
          setStatus(res.data?.error || 'Could not download the selected cloud document.', true);
          return;
        }
        const remoteDoc = sanitizeRemoteDocument(res.data?.document);
        if (!remoteDoc || remoteDoc.id !== docId) {
          setStatus('Cloud returned an invalid document.', true);
          return;
        }
        const result = await editor.applyCloudDownload(accountId, remoteDoc);
        if (!isCurrent(epoch, accountId)) return;
        if (result.status === 'conflict') {
          setStatus('Download conflict: ' + result.reason + ' Both your local copy and the cloud copy were kept unchanged.', true);
          return;
        }
        deferredRemote = null;
        await loadActiveSyncMeta();
        if (result.status === 'created') {
          setStatus('Downloaded "' + result.document.title + '" as a new local copy (cloud revision ' + remoteDoc.revision + '). Downloaded copies remain in this browser after sign-out.');
          return;
        }
        setStatus('Updated local copy "' + result.document.title + '" from cloud revision ' + remoteDoc.revision + '. Downloaded copies remain in this browser after sign-out.');
      } catch (error) {
        if (!isCurrent(epoch, accountId)) return;
        setStatus(error.message || 'Download failed.', true);
      } finally {
        if (epoch === sessionEpoch) setBusy(false);
      }
    }

    async function toggleAutoSync() {
      if (!currentUser || !editor || !isOrdinaryActive()) {
        renderAutoSyncControls();
        return;
      }
      const enabled = Boolean(autoSyncCheckbox.checked);
      const epoch = sessionEpoch;
      const accountId = currentUser.id;
      const docId = editor.active.id;
      clearAutoSyncTimer();
      if (!enabled) deferredRemote = null;
      try {
        const nextMeta = await editor.setCloudAutoSync(accountId, docId, enabled);
        if (!isCurrent(epoch, accountId) || editor?.active?.id !== docId) return;
        activeSyncMeta = nextMeta;
        activeMetaAccountId = accountId;
        activeMetaDocId = docId;
        renderAutoSyncControls();
        if (!enabled) {
          setStatus('Automatic sync turned off for this document. Edits stay local until you upload or re-enable sync.');
          return;
        }
        if (nextMeta.conflict) {
          panel.open = true;
          setStatus(describeConflict(nextMeta.conflict), true);
          return;
        }
        reconcileSelectedDocument({ reason: 'enable' });
      } catch (error) {
        if (!isCurrent(epoch, accountId)) return;
        setStatus(error.message || 'Could not update automatic sync preference.', true);
        await loadActiveSyncMeta();
      }
    }

    async function useCloudVersion() {
      if (!currentUser || !editor || !isOrdinaryActive()) return;
      const epoch = sessionEpoch;
      const accountId = currentUser.id;
      const docId = editor.active.id;
      clearAutoSyncTimer();
      setBusy(true);
      setStatus('Loading latest cloud version…');
      try {
        const res = await requestJson(DOCUMENTS_URL + '?id=' + encodeURIComponent(docId), {
          method: 'GET',
          headers: { 'X-Reciter-Account': accountId },
        });
        if (!isCurrent(epoch, accountId)) return;
        if (res.status === 401) {
          handleUnauthorized();
          return;
        }
        if (!res.ok) {
          setStatus(res.data?.error || 'Could not load the cloud version. Your local copy was kept unchanged.', true);
          return;
        }
        const remoteDoc = sanitizeRemoteDocument(res.data?.document);
        if (!remoteDoc || remoteDoc.id !== docId) {
          setStatus('Cloud returned an invalid document. Your local copy was kept unchanged.', true);
          return;
        }
        const result = await editor.applyCloudDownload(accountId, remoteDoc, { force: true });
        if (!isCurrent(epoch, accountId)) return;
        if (result.status === 'conflict') {
          setStatus(result.reason + ' Your local copy was kept unchanged.', true);
          return;
        }
        deferredRemote = null;
        updateCloudDocSummary(remoteDoc);
        const meta = await loadActiveSyncMeta();
        setStatus(meta?.autoSync
          ? 'Loaded cloud version (rev ' + remoteDoc.revision + '). Automatic sync resumed.'
          : 'Loaded cloud version (rev ' + remoteDoc.revision + ').');
      } catch (error) {
        if (!isCurrent(epoch, accountId)) return;
        setStatus(error.message || 'Could not load the cloud version.', true);
      } finally {
        if (epoch === sessionEpoch) setBusy(false);
      }
    }

    function onPlaybackChange(active) {
      if (active || !deferredRemote || !currentUser || !editor) return;
      if (deferredRemote.accountId !== currentUser.id || deferredRemote.docId !== editor.active?.id) {
        deferredRemote = null;
        return;
      }
      const pending = deferredRemote;
      const epoch = sessionEpoch;
      applyRemoteIfClean(epoch, pending.accountId, pending.docId, pending.remoteDoc);
    }

    function handleOnline() {
      if (!editor || handlingConfirmation || loggedOutOffline) return;
      if (!sessionChecked && !busy) return checkSession();
      if (currentUser && isOrdinaryActive()) reconcileSelectedDocument({ reason: 'online' });
    }

    function handleFocus() {
      if (editor && !handlingConfirmation && !sessionChecked && !busy) checkSession();
    }

    async function handleStorage(event) {
      if (event.key !== SESSION_MARKER_KEY) return;
      const epoch = ++sessionEpoch;
      loggedOutOffline = signedOutLocally();
      sessionChecked = false;
      setBusy(true);
      try {
        await activate(null, epoch);
      } catch (error) {
        if (epoch === sessionEpoch) setStatus(error.message, true);
        return;
      } finally {
        if (epoch === sessionEpoch) setBusy(false);
      }
      if (epoch !== sessionEpoch) return;
      if (loggedOutOffline) {
        setStatus('Signed out in another tab.');
      } else if (!handlingConfirmation) {
        await checkSession();
      }
    }

    if (editor) {
      const prevOnLocalSave = editor.onLocalSave;
      editor.onLocalSave = doc => {
        prevOnLocalSave?.(doc);
        if (!currentUser || !doc || doc.id !== editor.active?.id || doc.trashedAt || doc.learning) return;
        const meta = getMatchingMeta();
        if (!meta?.autoSync) return;
        if (meta.conflict) {
          panel.open = true;
          setStatus(describeConflict(meta.conflict), true);
          return;
        }
        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
          setStatus('Sync pending (offline). Local edits are saved and will retry when online.');
          return;
        }
        setStatus('Sync pending…');
        if (autoSyncInFlight) {
          autoSyncQueued = true;
          return;
        }
        scheduleAutoSyncUpload(AUTO_SYNC_DEBOUNCE_MS);
      };

      const prevOnStateChange = editor.onStateChange;
      editor.onStateChange = inst => {
        prevOnStateChange?.(inst);
        renderSuggestion();
        const nextDocId = inst?.active?.id || null;
        if (nextDocId !== lastObservedDocId) {
          lastObservedDocId = nextDocId;
          clearAutoSyncTimer();
          deferredRemote = null;
          if (currentUser) {
            loadActiveSyncMeta().then(meta => {
              if (meta?.autoSync) reconcileSelectedDocument({ reason: 'select' });
            });
          } else {
            renderAutoSyncControls();
          }
        } else {
          renderAutoSyncControls();
        }
      };
    }

    panel.addEventListener('toggle', () => {
      if (panel.open && !sessionChecked && !handlingConfirmation && !busy) {
        checkSession();
      }
    });
    autoSyncCheckbox?.addEventListener('change', toggleAutoSync);
    useCloudBtn?.addEventListener('click', useCloudVersion);
    signupBtn.addEventListener('click', signup);
    loginBtn.addEventListener('click', login);
    signoutBtn.addEventListener('click', signout);
    refreshBtn.addEventListener('click', () => refreshDocuments());
    syncCategoriesBtn?.addEventListener('click', syncCategories);
    suggestBtn?.addEventListener('click', requestCategorySuggestion);
    suggestionChoice?.addEventListener('change', () => { suggestionNew.hidden = Boolean(suggestionChoice.value); });
    document.getElementById('apply-category-suggestion')?.addEventListener('click', applyCategorySuggestion);
    document.getElementById('ignore-category-suggestion')?.addEventListener('click', () => {
      suggestionContext = null;
      suggestionStatus.textContent = 'Suggestion ignored.';
      renderSuggestion();
      suggestBtn.focus();
    });
    uploadBtn.addEventListener('click', uploadSelected);
    downloadBtn.addEventListener('click', downloadSelected);
    docSelect.addEventListener('change', () => {
      downloadBtn.disabled = busy || !editor || !docSelect.value;
    });
    window.addEventListener('online', handleOnline);
    window.addEventListener('focus', handleFocus);
    window.addEventListener('storage', handleStorage);

    renderAuth();

    const confirmationToken = extractConfirmationTokenFromUrl();
    if (confirmationToken !== null) {
      handleConfirmationToken(confirmationToken);
    } else if (editor?.changeAccount) {
      checkSession();
    } else if (editor && typeof editor.hasAnyCloudAutoSync === 'function') {
      editor.hasAnyCloudAutoSync().then(hasAny => {
        if (hasAny && !sessionChecked && !handlingConfirmation && !busy) {
          checkSession();
        }
      }).catch(() => {});
    }

    return { checkSession, refreshDocuments, syncCategories, onPlaybackChange, reconcileSelectedDocument };
  }

  const api = { mount };
  if (typeof module !== 'undefined') module.exports = api;
  else root.ReciterCloudSync = api;
})(globalThis);
