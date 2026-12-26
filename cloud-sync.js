/* Explicit selected-document cloud sync. No background polling or browser token storage. */
(function (root) {
  const SESSION_URL = '/api/reciter/session';
  const DOCUMENTS_URL = '/api/reciter/documents';
  const REQUEST_TIMEOUT_MS = 15000;
  const DOCUMENT_ID_RE = /^[A-Za-z0-9_-]{1,100}$/;
  const MAX_TITLE_LENGTH = 200;
  const MAX_TEXT_LENGTH = 100000;
  const MAX_TAGS = 20;
  const MAX_TAG_LENGTH = 60;
  const MAX_CONFIRMATION_TOKEN_LENGTH = 4096;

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
      baseRevision,
    });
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
    if (!Array.isArray(raw.tags) || raw.tags.some(tag => typeof tag !== 'string')) return null;
    if (typeof raw.revision !== 'number' || !Number.isSafeInteger(raw.revision) || raw.revision < 1) return null;
    return {
      id: raw.id,
      title: raw.title,
      text: raw.text,
      tags: raw.tags.slice(),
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

  async function requestJson(url, options = {}) {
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

  function mount({ editor } = {}) {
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
    const signoutBtn = document.getElementById('cloud-signout');
    const uploadBtn = document.getElementById('cloud-upload');
    const refreshBtn = document.getElementById('cloud-refresh');
    const docSelect = document.getElementById('cloud-document-select');
    const downloadBtn = document.getElementById('cloud-download');

    let currentUser = null;
    let sessionChecked = false;
    let sessionEpoch = 0;
    let busy = false;
    let cloudDocs = [];
    let handlingConfirmation = false;

    function setStatus(message, isError = false) {
      statusEl.textContent = message;
      statusEl.dataset.state = isError ? 'error' : 'info';
    }

    function isCurrent(epoch, accountId) {
      return epoch === sessionEpoch && Boolean(currentUser) && currentUser.id === accountId;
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
      renderCloudDocuments();
    }

    function setSignedOut(message, isError = false) {
      sessionEpoch++;
      busy = false;
      currentUser = null;
      cloudDocs = [];
      renderAuth();
      if (message) setStatus(message, isError);
    }

    function handleUnauthorized() {
      setSignedOut('Your session expired or you are signed out. Downloaded copies remain in this browser.', true);
    }

    function setBusy(next) {
      busy = next;
      renderAuth();
    }

    async function checkSession() {
      const epoch = ++sessionEpoch;
      setBusy(true);
      setStatus('Checking cloud session…');
      try {
        const res = await requestJson(SESSION_URL, { method: 'GET' });
        if (epoch !== sessionEpoch) return;
        sessionChecked = true;
        if (!res.ok) {
          currentUser = null;
          cloudDocs = [];
          setStatus(res.data?.error || 'Could not check cloud session.', true);
          return;
        }
        const user = sanitizeUser(res.data?.user);
        if (!currentUser || !user || currentUser.id !== user.id) {
          cloudDocs = [];
        }
        currentUser = user;
        setStatus(user
          ? (editor ? 'Ready to upload or download a selected document.' : 'Local library is unavailable; cloud sync actions are disabled.')
          : 'Sign up or log in to sync a selected document.');
      } catch (error) {
        if (epoch !== sessionEpoch) return;
        setStatus(error.message, true);
      } finally {
        if (epoch === sessionEpoch) setBusy(false);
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
          currentUser = null;
          cloudDocs = [];
          setStatus(res.status === 400
            ? 'This confirmation link is invalid or has expired. Please try signing up again.'
            : 'Could not verify this confirmation link right now. Please reopen the link and try again later.', true);
          return;
        }
        const user = sanitizeUser(res.data?.user);
        currentUser = user;
        cloudDocs = [];
        setStatus(user
          ? 'Email confirmed. You are now signed in.'
          : 'Email confirmed. You can now log in with your email and password.');
      } catch {
        if (epoch !== sessionEpoch) return;
        setStatus('Could not verify this confirmation link right now. Please try again later.', true);
      } finally {
        handlingConfirmation = false;
        if (epoch === sessionEpoch) setBusy(false);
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
        const res = await requestJson(SESSION_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'login', email, password }),
        });
        if (epoch !== sessionEpoch) return;
        if (!res.ok) {
          setStatus(res.data?.error || 'Invalid email or password.', true);
          return;
        }
        const user = sanitizeUser(res.data?.user);
        if (!user) {
          setStatus('Login did not return a valid account.', true);
          return;
        }
        currentUser = user;
        sessionChecked = true;
        cloudDocs = [];
        passwordInput.value = '';
        setStatus(editor
          ? 'Signed in. Choose Refresh cloud documents or Upload selected document.'
          : 'Signed in. Local library is unavailable; document sync is disabled.');
      } catch (error) {
        if (epoch !== sessionEpoch) return;
        setStatus(error.message, true);
      } finally {
        if (epoch === sessionEpoch) setBusy(false);
      }
    }

    async function signout() {
      const epoch = ++sessionEpoch;
      currentUser = null;
      cloudDocs = [];
      setBusy(true);
      setStatus('Signing out…');
      try {
        const res = await requestJson(SESSION_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'logout' }),
        });
        if (epoch !== sessionEpoch) return;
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

    async function refreshDocuments() {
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
        const prepared = await editor.prepareCloudUpload(accountId, validateSnapshot, makePayloadFingerprint);
        if (!isCurrent(epoch, accountId)) return;
        const { snapshot, baseRevision, mutationId } = prepared;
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
        const existingIndex = cloudDocs.findIndex(item => item.id === remoteDoc.id);
        const summary = { id: remoteDoc.id, title: remoteDoc.title, revision: remoteDoc.revision };
        if (existingIndex >= 0) cloudDocs[existingIndex] = summary;
        else cloudDocs.push(summary);
        setStatus('Uploaded "' + snapshot.title + '" (cloud revision ' + remoteDoc.revision + ').');
      } catch (error) {
        if (!isCurrent(epoch, accountId)) return;
        setStatus(error.message || 'Upload failed.', true);
      } finally {
        if (epoch === sessionEpoch) setBusy(false);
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
        if (!remoteDoc) {
          setStatus('Cloud returned an invalid document.', true);
          return;
        }
        const result = await editor.applyCloudDownload(accountId, remoteDoc);
        if (!isCurrent(epoch, accountId)) return;
        if (result.status === 'conflict') {
          setStatus('Download conflict: ' + result.reason + ' Both your local copy and the cloud copy were kept unchanged.', true);
          return;
        }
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

    panel.addEventListener('toggle', () => {
      if (panel.open && !sessionChecked && !handlingConfirmation && !busy) {
        checkSession();
      }
    });
    signupBtn.addEventListener('click', signup);
    loginBtn.addEventListener('click', login);
    signoutBtn.addEventListener('click', signout);
    refreshBtn.addEventListener('click', refreshDocuments);
    uploadBtn.addEventListener('click', uploadSelected);
    downloadBtn.addEventListener('click', downloadSelected);
    docSelect.addEventListener('change', () => {
      downloadBtn.disabled = busy || !editor || !docSelect.value;
    });

    renderAuth();

    const confirmationToken = extractConfirmationTokenFromUrl();
    if (confirmationToken !== null) {
      handleConfirmationToken(confirmationToken);
    }

    return { checkSession, refreshDocuments };
  }

  const api = { mount };
  if (typeof module !== 'undefined') module.exports = api;
  else root.ReciterCloudSync = api;
})(globalThis);
