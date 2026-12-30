/* Keep document storage and editing separate from the speech player. */
(function (root) {
  root.mountLibrary = async function ({ initialText, onTextChanged, onSwitch, onDocumentPlay = () => {}, onUnlock = () => {} }) {
    const $ = id => document.getElementById(id);
    const title = $('document-title'), material = $('material'), status = $('save-status'), tags = $('document-tags');
    const search = $('library-search'), view = $('library-view'), sort = $('library-sort'), topic = $('library-tag');
    let ready = false, displayedId, renderedCards = '', failedNavigation = null, failedAction = null;
    let startupStep = 'loading library scripts';
    let transferBusy = false, importMode = null, pendingImport = null, downloadUrl = null, displayedVersion;
    const backupStatus = $('backup-status');
    const libraryCategory = $('library-category');
    const documentCategory = $('document-category');
    const categoryNameInput = $('category-name');
    const categoryParentSelect = $('category-parent');
    const addCategoryBtn = $('add-category');
    const categoryEditSelect = $('category-edit-select');
    const categoryRenameInput = $('category-rename-input');
    const renameCategoryBtn = $('rename-category');
    const deleteCategoryBtn = $('delete-category');
    const categoryStatus = $('category-status');

    const MAX_CATEGORY_NAME_LENGTH = 100;
    function createEmptyCategoryState() {
      return { version: 1, categories: {}, assignments: {}, pendingCategories: {}, pendingAssignments: {} };
    }
    function categoryStorageKey(accountId) {
      return 'reciter.categories.v1:' + (accountId ? encodeURIComponent(accountId) : '__local__');
    }
    function makeId(prefix) {
      if (root.crypto && typeof root.crypto.randomUUID === 'function') {
        return prefix + '_' + root.crypto.randomUUID().replace(/-/g, '');
      }
      return prefix + '_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10);
    }
    function loadCategoryState(accountId) {
      try {
        if (!root.localStorage) return createEmptyCategoryState();
        const raw = root.localStorage.getItem(categoryStorageKey(accountId));
        if (!raw) return createEmptyCategoryState();
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object') return createEmptyCategoryState();
        return {
          version: 1,
          categories: parsed.categories && typeof parsed.categories === 'object' ? parsed.categories : {},
          assignments: parsed.assignments && typeof parsed.assignments === 'object' ? parsed.assignments : {},
          pendingCategories: parsed.pendingCategories && typeof parsed.pendingCategories === 'object' ? parsed.pendingCategories : {},
          pendingAssignments: parsed.pendingAssignments && typeof parsed.pendingAssignments === 'object' ? parsed.pendingAssignments : {},
        };
      } catch {
        return createEmptyCategoryState();
      }
    }
    function saveCategoryState(accountId, state) {
      try {
        if (!root.localStorage) return;
        root.localStorage.setItem(categoryStorageKey(accountId), JSON.stringify(state));
      } catch {
        // Ignore storage errors so editing continues in memory.
      }
    }
    let categoryAccountId = null;
    let categoryState = createEmptyCategoryState();
    let categoryVersion = 0;
    function setCategoryMessage(message, isError = false) {
      if (!categoryStatus) return;
      categoryStatus.textContent = message;
      categoryStatus.dataset.state = isError ? 'error' : 'info';
    }
    function activeCategories() {
      return Object.values(categoryState.categories).filter(cat => cat && !cat.deleted);
    }
    function getSortedChoices() {
      const all = activeCategories();
      const parents = all.filter(cat => !cat.parentId).sort((a, b) => a.name.localeCompare(b.name));
      const childrenByParent = new Map();
      for (const cat of all) {
        if (!cat.parentId) continue;
        const list = childrenByParent.get(cat.parentId) || [];
        list.push(cat);
        childrenByParent.set(cat.parentId, list);
      }
      const choices = [];
      for (const parent of parents) {
        choices.push({ id: parent.id, name: parent.name, parentId: null, label: parent.name });
        const children = (childrenByParent.get(parent.id) || []).sort((a, b) => a.name.localeCompare(b.name));
        for (const child of children) {
          choices.push({ id: child.id, name: child.name, parentId: parent.id, label: parent.name + ' / ' + child.name });
        }
      }
      return choices;
    }
    function getTopLevelChoices() {
      return activeCategories()
        .filter(cat => !cat.parentId)
        .sort((a, b) => a.name.localeCompare(b.name));
    }
    function categoryHasChildren(categoryId) {
      return activeCategories().some(cat => cat.parentId === categoryId);
    }
    function categoryHasAssignments(categoryId) {
      return Object.values(categoryState.assignments).some(item => item && item.categoryId === categoryId);
    }
    function findDuplicateName(name, parentId, excludeId = null) {
      const target = name.toLowerCase();
      return activeCategories().some(cat =>
        cat.id !== excludeId
        && (cat.parentId || null) === (parentId || null)
        && cat.name.trim().toLowerCase() === target
      );
    }
    function touchCategoryState() {
      categoryVersion++;
      saveCategoryState(categoryAccountId, categoryState);
      if (editor) render(editor);
    }
    const categoryManager = {
      getVersion() { return categoryVersion; },
      getAccountId() { return categoryAccountId; },
      getChoices() { return getSortedChoices(); },
      getAssignedCategoryId(docId) {
        if (!docId) return null;
        const entry = categoryState.assignments[docId];
        if (!entry || !entry.categoryId) return null;
        const cat = categoryState.categories[entry.categoryId];
        return cat && !cat.deleted ? cat.id : null;
      },
      matchesFilter(docId, filterId) {
        if (!filterId) return true;
        const assignedId = this.getAssignedCategoryId(docId);
        if (!assignedId) return false;
        if (assignedId === filterId) return true;
        const filterCat = categoryState.categories[filterId];
        if (!filterCat || filterCat.deleted || filterCat.parentId) return false;
        const assignedCat = categoryState.categories[assignedId];
        return Boolean(assignedCat && !assignedCat.deleted && assignedCat.parentId === filterId);
      },
      addCategory(rawName, rawParentId = '') {
        const name = typeof rawName === 'string' ? rawName.trim() : '';
        if (!name || name.length > MAX_CATEGORY_NAME_LENGTH) {
          setCategoryMessage('Category name must be 1 to 100 non-empty characters.', true);
          return { ok: false, error: 'Category name must be 1 to 100 non-empty characters.' };
        }
        const parentId = rawParentId ? String(rawParentId) : null;
        if (parentId) {
          const parent = categoryState.categories[parentId];
          if (!parent || parent.deleted || parent.parentId) {
            setCategoryMessage('Parent category must be an existing top-level category.', true);
            return { ok: false, error: 'Parent category must be an existing top-level category.' };
          }
        }
        if (findDuplicateName(name, parentId)) {
          setCategoryMessage('A category with that name already exists under the selected parent.', true);
          return { ok: false, error: 'Duplicate category name within the same parent.' };
        }
        const id = makeId('cat');
        const mutationId = makeId('cmut');
        categoryState.categories[id] = { id, name, parentId, deleted: false, revision: 0, updatedAt: Date.now() };
        categoryState.pendingCategories[id] = { id, name, parentId, deleted: false, mutationId };
        setCategoryMessage('Added category "' + name + '".');
        touchCategoryState();
        return { ok: true, id };
      },
      renameCategory(categoryId, rawName) {
        const existing = categoryState.categories[categoryId];
        if (!existing || existing.deleted) {
          setCategoryMessage('Choose a category to rename.', true);
          return { ok: false, error: 'Category not found.' };
        }
        const name = typeof rawName === 'string' ? rawName.trim() : '';
        if (!name || name.length > MAX_CATEGORY_NAME_LENGTH) {
          setCategoryMessage('New category name must be 1 to 100 non-empty characters.', true);
          return { ok: false, error: 'New category name must be 1 to 100 non-empty characters.' };
        }
        if (findDuplicateName(name, existing.parentId, categoryId)) {
          setCategoryMessage('Another category with that name already exists under the same parent.', true);
          return { ok: false, error: 'Duplicate category name within the same parent.' };
        }
        const mutationId = makeId('cmut');
        existing.name = name;
        existing.updatedAt = Date.now();
        categoryState.pendingCategories[categoryId] = {
          id: existing.id,
          name,
          parentId: existing.parentId || null,
          deleted: false,
          mutationId,
        };
        setCategoryMessage('Renamed category to "' + name + '".');
        touchCategoryState();
        return { ok: true, id: categoryId };
      },
      deleteCategory(categoryId) {
        const existing = categoryState.categories[categoryId];
        if (!existing || existing.deleted) {
          setCategoryMessage('Choose a category to delete.', true);
          return { ok: false, error: 'Category not found.' };
        }
        if (categoryHasChildren(categoryId)) {
          setCategoryMessage('Cannot delete a category that has child categories. Its children and documents were kept intact.', true);
          return { ok: false, error: 'Category has child categories.' };
        }
        if (categoryHasAssignments(categoryId)) {
          setCategoryMessage('Cannot delete a category that has assigned documents. Reassign or unassign them first.', true);
          return { ok: false, error: 'Category has assigned documents.' };
        }
        if (!existing.revision) {
          delete categoryState.categories[categoryId];
          delete categoryState.pendingCategories[categoryId];
        } else {
          existing.deleted = true;
          existing.updatedAt = Date.now();
          categoryState.pendingCategories[categoryId] = {
            id: existing.id,
            name: existing.name,
            parentId: existing.parentId || null,
            deleted: true,
            mutationId: makeId('cmut'),
          };
        }
        if (libraryCategory && libraryCategory.value === categoryId) libraryCategory.value = '';
        if (categoryEditSelect && categoryEditSelect.value === categoryId) categoryEditSelect.value = '';
        setCategoryMessage('Deleted category "' + existing.name + '".');
        touchCategoryState();
        return { ok: true };
      },
      assignDocument(docId, rawCategoryId = '') {
        if (!docId) return { ok: false, error: 'No document selected.' };
        const categoryId = rawCategoryId ? String(rawCategoryId) : null;
        if (categoryId) {
          const cat = categoryState.categories[categoryId];
          if (!cat || cat.deleted) {
            setCategoryMessage('Selected category is unavailable.', true);
            return { ok: false, error: 'Category not found.' };
          }
        }
        const prev = categoryState.assignments[docId];
        const prevRevision = prev && typeof prev.revision === 'number' ? prev.revision : 0;
        if (categoryId === null && prevRevision === 0) {
          delete categoryState.assignments[docId];
          delete categoryState.pendingAssignments[docId];
        } else {
          categoryState.assignments[docId] = {
            documentId: docId,
            categoryId,
            revision: prevRevision,
            updatedAt: Date.now(),
          };
          categoryState.pendingAssignments[docId] = {
            documentId: docId,
            categoryId,
            mutationId: makeId('cmut'),
          };
        }
        touchCategoryState();
        return { ok: true };
      },
      getPendingPayload() {
        return {
          categories: Object.values(categoryState.pendingCategories).map(item => ({ ...item })),
          assignments: Object.values(categoryState.pendingAssignments).map(item => ({ ...item })),
        };
      },
      applySyncResult(accountId, remote = {}, sentPayload = { categories: [], assignments: [] }) {
        if ((accountId || null) !== categoryAccountId) return false;
        const sentCatMutations = new Map((sentPayload.categories || []).map(item => [item.id, item.mutationId]));
        const sentAssignMutations = new Map((sentPayload.assignments || []).map(item => [item.documentId, item.mutationId]));
        for (const [id, sentMut] of sentCatMutations) {
          if (categoryState.pendingCategories[id]?.mutationId === sentMut) {
            delete categoryState.pendingCategories[id];
          }
        }
        for (const [docId, sentMut] of sentAssignMutations) {
          if (categoryState.pendingAssignments[docId]?.mutationId === sentMut) {
            delete categoryState.pendingAssignments[docId];
          }
        }
        const nextCategories = {};
        for (const item of Array.isArray(remote.categories) ? remote.categories : []) {
          if (!item || typeof item.id !== 'string') continue;
          if (categoryState.pendingCategories[item.id]) {
            nextCategories[item.id] = categoryState.categories[item.id];
            continue;
          }
          nextCategories[item.id] = {
            id: item.id,
            name: item.name,
            parentId: item.parentId || null,
            deleted: Boolean(item.deleted),
            revision: typeof item.revision === 'number' ? item.revision : 1,
            updatedAt: Date.now(),
          };
        }
        for (const id of Object.keys(categoryState.pendingCategories)) {
          if (categoryState.categories[id]) nextCategories[id] = categoryState.categories[id];
        }
        categoryState.categories = nextCategories;
        const nextAssignments = {};
        for (const item of Array.isArray(remote.assignments) ? remote.assignments : []) {
          if (!item || typeof item.documentId !== 'string') continue;
          if (categoryState.pendingAssignments[item.documentId]) {
            nextAssignments[item.documentId] = categoryState.assignments[item.documentId];
            continue;
          }
          nextAssignments[item.documentId] = {
            documentId: item.documentId,
            categoryId: item.categoryId || null,
            revision: typeof item.revision === 'number' ? item.revision : 1,
            updatedAt: Date.now(),
          };
        }
        for (const docId of Object.keys(categoryState.pendingAssignments)) {
          if (categoryState.assignments[docId]) nextAssignments[docId] = categoryState.assignments[docId];
        }
        categoryState.assignments = nextAssignments;
        if (libraryCategory && libraryCategory.value && (!categoryState.categories[libraryCategory.value] || categoryState.categories[libraryCategory.value].deleted)) {
          libraryCategory.value = '';
        }
        touchCategoryState();
        return true;
      },
      reloadForAccount(accountId) {
        categoryAccountId = accountId || null;
        categoryState = loadCategoryState(categoryAccountId);
        if (libraryCategory) libraryCategory.value = '';
        if (categoryEditSelect) categoryEditSelect.value = '';
        if (categoryRenameInput) categoryRenameInput.value = '';
        if (categoryNameInput) categoryNameInput.value = '';
        if (categoryParentSelect) categoryParentSelect.value = '';
        setCategoryMessage('');
        categoryVersion++;
      },
    };
    function renderCategoryControls(editorInstance) {
      const busy = editorInstance.busy || transferBusy;
      const active = editorInstance.active;
      const ordinary = Boolean(active && !active.trashedAt && !active.learning);
      const choices = getSortedChoices();
      const topLevels = getTopLevelChoices();
      if (libraryCategory) {
        const prev = libraryCategory.value;
        libraryCategory.replaceChildren(
          new Option('All categories', ''),
          ...choices.map(item => new Option(item.label, item.id))
        );
        libraryCategory.value = choices.some(item => item.id === prev) ? prev : '';
        libraryCategory.disabled = !ready || busy;
      }
      if (documentCategory) {
        documentCategory.replaceChildren(
          new Option('Uncategorized', ''),
          ...choices.map(item => new Option(item.label, item.id))
        );
        const assignedId = ordinary ? categoryManager.getAssignedCategoryId(active.id) : null;
        documentCategory.value = assignedId || '';
        documentCategory.disabled = !ready || busy || !ordinary;
      }
      if (categoryParentSelect) {
        const prev = categoryParentSelect.value;
        categoryParentSelect.replaceChildren(
          new Option('No parent', ''),
          ...topLevels.map(item => new Option(item.name, item.id))
        );
        categoryParentSelect.value = topLevels.some(item => item.id === prev) ? prev : '';
        categoryParentSelect.disabled = !ready || busy;
      }
      if (categoryEditSelect) {
        const prev = categoryEditSelect.value;
        categoryEditSelect.replaceChildren(
          new Option('Choose a category', ''),
          ...choices.map(item => new Option(item.label, item.id))
        );
        categoryEditSelect.value = choices.some(item => item.id === prev) ? prev : '';
        categoryEditSelect.disabled = !ready || busy;
      }
      if (categoryNameInput) categoryNameInput.disabled = !ready || busy;
      if (addCategoryBtn) addCategoryBtn.disabled = !ready || busy;
      const hasSelectedEdit = Boolean(categoryEditSelect && categoryEditSelect.value);
      if (categoryRenameInput) categoryRenameInput.disabled = !ready || busy;
      if (renameCategoryBtn) renameCategoryBtn.disabled = !ready || busy || !hasSelectedEdit;
      if (deleteCategoryBtn) deleteCategoryBtn.disabled = !ready || busy || !hasSelectedEdit;
    }
    const linkTarget = $('link-target'), addLink = $('add-link');
    let linkSource;
    function renderLinks(editor, busy) {
      const source = editor.active;
      const visible = ready && source && !source.trashedAt && !source.learning;
      $('article-links').hidden = !visible;
      const previous = linkSource === source?.id ? linkTarget.value : '';
      linkSource = source?.id;
      const list = $('linked-documents');
      list.replaceChildren();
      linkTarget.replaceChildren();
      if (!visible) return;

      const links = new Set(source.links);
      const available = new Map(editor.documents
        .filter(doc => doc.id !== source.id && !doc.trashedAt && !doc.learning)
        .map(doc => [doc.id, doc.title.trim() || 'Untitled document']));
      const choices = [...available].filter(([id]) => !links.has(id));
      linkTarget.add(new Option(choices.length ? 'Choose a saved document' : 'No other documents available', ''));
      for (const [id, name] of choices) linkTarget.add(new Option(name, id));
      linkTarget.value = available.has(previous) && !links.has(previous) ? previous : '';
      linkTarget.disabled = busy || !choices.length;
      addLink.disabled = busy || !linkTarget.value;

      for (const id of links) {
        const name = available.get(id);
        const row = document.createElement('div');
        row.className = 'controls';
        const open = document.createElement('button');
        open.type = 'button';
        open.textContent = name ? 'Open ' + name : 'Unavailable here · download or restore this document';
        open.disabled = busy || !name;
        open.addEventListener('click', () => switchDocument(id));
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.textContent = 'Remove link';
        remove.disabled = busy;
        remove.setAttribute('aria-label', 'Remove link to ' + (name || 'unavailable document'));
        remove.addEventListener('click', () => editor.changeLink(id, true));
        row.append(open, remove);
        list.append(row);
      }
    }
    function render(editor) {
      if (!ready) startupStep = 'displaying the library';
      const busy = editor.busy || transferBusy;
      const active = editor.active, activeId = active?.id || null, trashed = Boolean(active?.trashedAt);
      if (!ready && trashed) view.value = 'trash';
      if (activeId !== displayedId || displayedVersion !== editor.loadVersion) {
        displayedId = activeId; displayedVersion = editor.loadVersion;
        title.value = active?.title || ''; material.value = active?.text || ''; tags.value = (active?.tags || []).join(', ');
        onTextChanged();
      }
      title.disabled = material.disabled = tags.disabled = !ready || busy || !active;
      title.readOnly = material.readOnly = tags.readOnly = trashed;
      $('new-document').disabled = !ready || busy;
      for (const id of ['export-database', 'import-database', 'add-database', 'apply-import', 'cancel-import', 'import-policy']) {
        $(id).disabled = !ready || busy;
      }
      for (const field of [search, view, sort, topic]) field.disabled = !ready || busy;
      for (const id of ['duplicate-document', 'trash-document', 'restore-document', 'delete-document']) {
        $(id).disabled = !ready || busy || !active;
      }
      $('duplicate-document').hidden = $('trash-document').hidden = trashed;
      $('restore-document').hidden = $('delete-document').hidden = !trashed;
      $('trash-note').hidden = !trashed;
      $('autosave-note').hidden = !active || trashed;
      $('retry-save').hidden = editor.state !== 'error';
      $('retry-save').disabled = busy;
      status.textContent = editor.state === 'error'
        ? (editor.error?.name === 'ConflictError' ? 'Not saved. ' + editor.error.message
          : 'Could not complete this action. Your document is still here. Retry before leaving this page.')
        : editor.state === 'saving' ? 'Saving…' : trashed ? 'In Trash · read-only'
          : active ? 'Saved on this device' : 'Choose or create a document.';
      status.dataset.state = editor.state;
      if (active) $('material-section').style.setProperty('--document-color', active.color);
      else $('material-section').style.removeProperty('--document-color');
      $('editing-document').textContent = active ? active.title.trim() || 'Untitled document' : 'No document selected';
      // Keep existing buttons/focus while typing; update cards after saves.
      renderCategoryControls(editor);
      const categoryFilter = libraryCategory ? libraryCategory.value : '';
      const signature = JSON.stringify([ready, editor.documents, activeId, busy, view.value, search.value, sort.value, topic.value, categoryFilter, categoryVersion]);
      if (signature === renderedCards) return;
      renderedCards = signature;
      renderLinks(editor, busy);
      const trash = view.value === 'trash';
      const all = editor.documents.filter(doc => Boolean(doc.trashedAt) === trash);
      view.options[1].textContent = `Trash (${editor.documents.filter(doc => doc.trashedAt).length})`;
      const chosenTag = topic.value;
      const topicNames = new Map();
      for (const doc of all) for (const tag of doc.tags || []) {
        if (!topicNames.has(tag.toLowerCase())) topicNames.set(tag.toLowerCase(), tag);
      }
      if (chosenTag && !topicNames.has(chosenTag)) topicNames.set(chosenTag, chosenTag);
      topic.replaceChildren(new Option('All topics', ''), ...Array.from(topicNames)
        .sort((a, b) => a[1].localeCompare(b[1])).map(([key, name]) => new Option(name, key)));
      topic.value = chosenTag;
      const baseVisible = root.ReciterLibrary.visibleDocuments(editor.documents,
        { trash, search: search.value, sort: sort.value, tag: topic.value });
      const visible = categoryFilter
        ? baseVisible.filter(doc => !doc.learning && categoryManager.matchesFilter(doc.id, categoryFilter))
        : baseVisible;
      const filtered = search.value.trim() || topic.value || categoryFilter;
      $('document-count').textContent = `${filtered ? visible.length + ' of ' : ''}${all.length} ${all.length === 1 ? 'document' : 'documents'}${trash ? ' in Trash' : ''}`;
      $('library-empty').hidden = visible.length !== 0;
      $('library-empty').textContent = all.length ? 'No documents match. Try a different search, topic, or category.'
        : trash ? 'Trash is empty.' : 'Your library is empty. Create a document or restore one from Trash.';
      $('selection-note').hidden = !active || visible.some(doc => doc.id === activeId);
      const focused = document.activeElement?.dataset.documentId;
      const cards = visible.map(doc => {
        const button = document.createElement('button');
        button.type = 'button'; button.className = 'document-card';
        button.dataset.documentId = doc.id;
        button.style.setProperty('--document-color', doc.color);
        button.setAttribute('aria-pressed', String(doc.id === activeId));
        button.disabled = busy;
        const name = document.createElement('strong'); name.textContent = doc.title.trim() || 'Untitled document';
        const preview = document.createElement('span'); preview.className = 'document-preview';
        preview.textContent = doc.text.replace(/\s+/g, ' ').trim().slice(0, 100) || 'No text yet.';
        const topicTags = document.createElement('span'); topicTags.className = 'document-tags';
        topicTags.textContent = (doc.tags || []).join(' · '); topicTags.hidden = !topicTags.textContent;
        const selected = document.createElement('span'); selected.className = 'document-selection';
        selected.textContent = doc.id === activeId ? 'Selected · tap to play' : 'Tap to play';
        button.append(name, preview, topicTags, selected);
        button.addEventListener('click', async () => {
          onUnlock();
          if (await switchDocument(doc.id)) onDocumentPlay(doc.id);
        });
        return button;
      });
      $('document-list').replaceChildren(...cards);
      cards.find(card => card.dataset.documentId === focused)?.focus({ preventScroll: true });
    }
    let editor;
    try {
      const missing = [];
      if (typeof root.Dexie !== 'function') missing.push('dexie.js');
      if (!root.ReciterLearning) missing.push('learning.js');
      if (!root.ReciterLibrary) missing.push('library.js');
      if (missing.length) {
        const details = await Promise.all(missing.map(async name => {
          const failure = root.reciterScriptErrors?.[name];
          const controller = new AbortController();
          const timeout = setTimeout(() => controller.abort(), 5000);
          try {
            const script = Array.from(document.scripts).find(tag =>
              tag.src && new URL(tag.src).pathname.split('/').pop() === name);
            const response = await fetch(script?.src || name, { cache: 'no-store', signal: controller.signal });
            const type = response.headers?.get('content-type') || 'unknown content type';
            const delivery = response.headers?.get('x-reciter-static');
            const source = (await response.text()).replace(/\r\n/g, '\n');
            let hash = 2166136261;
            for (let i = 0; i < source.length; i++) hash = Math.imul(hash ^ source.charCodeAt(i), 16777619);
            const fingerprint = source.length + ':' + (hash >>> 0).toString(16);
            const expected = script?.dataset.sourceFingerprint;
            const identity = expected ? (fingerprint === expected ? 'matches bundled source' : 'DIFFERS from bundled source ' + expected) : 'source fingerprint';
            const location = root.reciterScriptLocations?.[name];
            const line = location?.line && source.split('\n')[location.line - 1];
            const start = Math.max(0, (location?.column || 1) - 61);
            const excerpt = line ? '; source near error: ' + line.slice(start, start + 160).trim() : '';
            return `${name}: HTTP ${response.status}, ${type}${failure ? '; ' + failure : '; script did not initialize'}; recheck ${identity} (${fingerprint})${delivery ? '; delivery ' + delivery : ''}${excerpt}`;
          } catch (error) {
            return `${name}: ${failure || 'script unavailable'}; fetch check: ${error.message}`;
          } finally { clearTimeout(timeout); }
        }));
        throw new Error('Required script missing: ' + details.join(' | ') + '.');
      }
      startupStep = 'opening browser storage';
      if (!root.indexedDB) throw new Error('IndexedDB is not available in this browser.');
      editor = new root.ReciterLibrary.LibraryEditor(new root.ReciterLibrary.LibraryStore(root.Dexie), render);
      await editor.initialize(initialText);
      categoryManager.reloadForAccount(editor.store.accountId || null);
      editor.categoryManager = categoryManager;
      root.ReciterCategories = categoryManager;
      ready = true; render(editor);
    } catch (error) {
      const detail = `${error?.name || 'Error'}: ${error?.message || String(error)}`;
      status.textContent = `Library could not start (${startupStep}). ${detail} Your text is still here for listening; changes will not be saved. Copy it before leaving and reload to retry.`;
      status.dataset.state = 'error';
      $('document-count').textContent = 'Library unavailable';
      $('new-document').disabled = title.disabled = true;
      $('retry-save').hidden = true;
      if ($('autosave-note')) $('autosave-note').hidden = true;
      $('document-list').replaceChildren();
      material.disabled = false;
      console.error('Reciter library startup failed at ' + startupStep, error);
      return;
    }
    function showLibrary() {
      view.value = 'library'; search.value = ''; topic.value = '';
      render(editor);
    }
    async function switchDocument(id) {
      if (editor.busy || transferBusy) return false;
      if (id && id === editor.active?.id) return true;
      onSwitch();
      const switched = await editor.navigate(id);
      failedNavigation = switched ? null : { id }; failedAction = null;
      if (switched && !id) { showLibrary(); title.focus(); title.select(); }
      return switched;
    }
    async function organize(action) {
      if (editor.busy || transferBusy || !editor.active) return;
      if (action === 'delete' && !root.confirm(`Permanently delete “${editor.active.title.trim() || 'Untitled document'}”? This cannot be undone.`)) return;
      onSwitch();
      const completed = await editor.organize(action);
      failedAction = completed ? null : action; failedNavigation = null;
      if (completed && (action === 'duplicate' || action === 'restore')) showLibrary();
    }
    function transferMessage(message, error = false) {
      backupStatus.textContent = message; backupStatus.dataset.state = error ? 'error' : 'ready';
    }
    function closeReview() {
      pendingImport = null; $('import-review').hidden = true;
    }
    function showReview(plan, filename) {
      const total = plan.backup.documents.length;
      $('import-summary').textContent = `${filename}: ${total - plan.incomingTrash} documents and ${plan.incomingTrash} in Trash. `
        + (plan.mode === 'replace'
          ? `This will replace all ${plan.currentCount - plan.currentTrash} current documents and ${plan.currentTrash} in Trash.`
          : `${plan.added.length} new, ${plan.identical.length} identical (skipped), ${plan.conflicts.length} with matching IDs but different content or metadata.`);
      const rows = plan.mode === 'add' ? plan.conflicts.map(item => {
        const row = document.createElement('li');
        row.textContent = `Existing: ${item.currentTitle || 'Untitled document'} · Incoming: ${item.title || 'Untitled document'}`;
        return row;
      }) : [];
      $('import-conflicts').replaceChildren(...rows);
      $('import-policy-label').hidden = plan.mode !== 'add' || !rows.length;
      $('import-policy').value = 'both';
      $('import-explanation').textContent = plan.mode === 'replace'
        ? 'Replacement removes the current library, including Trash. Export it first if you want to keep a backup. A final confirmation follows.'
        : 'Existing documents stay unchanged. Identical matching documents are skipped. Keep both gives each incoming conflict a new ID, a different color and “(imported copy)” in its title. Repeating this choice can create further copies.';
      $('apply-import').textContent = plan.mode === 'replace' ? 'Replace library…' : 'Add documents';
      $('import-review').hidden = false;
      transferMessage('Backup validated. Review the details before applying.');
    }
    const recover = $('recover-drafts');
    function resetLibraryView() {
      onSwitch();
      closeReview();
      $('import-conflicts').replaceChildren();
      $('import-summary').textContent = '';
      failedNavigation = failedAction = null;
      if (downloadUrl) URL.revokeObjectURL(downloadUrl);
      downloadUrl = null;
      $('download-backup').hidden = true;
      $('download-backup').removeAttribute('href');
      backupStatus.textContent = '';
      view.value = 'library'; search.value = ''; topic.value = '';
      recover.hidden = !editor.store.hasRecovery || !!editor.store.accountId;
      categoryManager.reloadForAccount(editor.store.accountId || null);
    }
    editor.onAccountChange = resetLibraryView;
    recover.hidden = !editor.store.hasRecovery;
    recover.addEventListener('click', () => {
      if (!root.confirm('Only the device owner should recover unassigned drafts. Save a private backup, then use Add to database in the correct account. No draft will be uploaded.')) return;
      $('backup-tools').open = true;
      exportLibrary(true);
    });
    $('export-database').addEventListener('click', () => exportLibrary(false));
    async function exportLibrary(recovery) {
      if (editor.busy || transferBusy) return;
      transferBusy = true; render(editor); transferMessage('Preparing backup…');
      $('download-backup').hidden = true;
      try {
        const backup = recovery ? await editor.transfer(() => editor.store.recoveryBackup()) : await editor.exportBackup();
        const blob = new Blob([JSON.stringify(backup)], { type: 'application/json' });
        // A second, direct tap on the download link works without relying on
        // user activation surviving asynchronous storage reads on mobile.
        const url = URL.createObjectURL(blob);
        if (downloadUrl) URL.revokeObjectURL(downloadUrl);
        downloadUrl = url;
        // Use a fresh link so a previous blob URL cannot remain cached.
        const previousLink = $('download-backup'), link = previousLink.cloneNode(false);
        link.href = url;
        link.download = 'reciter-backup-' + new Date(backup.exportedAt).toISOString().replace(/[:.]/g, '-') + '.json';
        link.textContent = `Save backup file · ${backup.documents.length} documents · ${new Date(backup.exportedAt).toLocaleTimeString()}`;
        link.hidden = false; previousLink.replaceWith(link);
        transferMessage('Backup ready. Tap Save backup file and keep the JSON file in Files or Downloads.');
      } catch (error) { transferMessage('Export failed: ' + error.message, true); }
      finally { transferBusy = false; render(editor); }
    }
    function chooseBackup(mode) {
      if (editor.busy || transferBusy) return;
      closeReview(); importMode = mode; transferMessage('Choose a backup file to review.');
      $('backup-file').value = ''; $('backup-file').click();
    }
    $('import-database').addEventListener('click', () => chooseBackup('replace'));
    $('add-database').addEventListener('click', () => chooseBackup('add'));
    $('backup-file').addEventListener('change', async () => {
      const file = $('backup-file').files[0], mode = importMode;
      if (!file || !mode || editor.busy || transferBusy) return;
      closeReview(); transferBusy = true; render(editor); transferMessage('Validating backup…');
      try {
        if (file.size > root.ReciterLibrary.MAX_BACKUP_BYTES) throw new Error('Backup files must be at most 25 MiB.');
        const text = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result);
          reader.onerror = () => reject(new Error('The backup file could not be read.'));
          reader.onabort = () => reject(new Error('Reading the backup was canceled.'));
          reader.readAsText(file);
        });
        const backup = root.ReciterLibrary.parseBackup(text);
        pendingImport = await editor.prepareImport(backup, mode);
        showReview(pendingImport, file.name);
      } catch (error) { transferMessage(error.message + ' No import was applied.', true); }
      finally { transferBusy = false; render(editor); }
    });
    $('cancel-import').addEventListener('click', () => {
      closeReview(); transferMessage('Import canceled. No import was applied.');
    });
    $('apply-import').addEventListener('click', async () => {
      if (!pendingImport || editor.busy || transferBusy) return;
      const plan = pendingImport;
      if (plan.mode === 'replace' && !root.confirm(`Replace all ${plan.currentCount} current documents (including Trash) with ${plan.backup.documents.length} documents from this backup? This cannot be undone without a backup of the current library.`)) return;
      transferBusy = true; render(editor); transferMessage('Applying backup…');
      try {
        const result = await editor.applyImport(plan, $('import-policy').value);
        // Stop/reset even when a replacement retains the selected ID.
        onSwitch(); failedNavigation = failedAction = null;
        view.value = editor.active?.trashedAt ? 'trash' : 'library'; search.value = ''; topic.value = '';
        closeReview();
        transferMessage(plan.mode === 'replace' ? `Library replaced: ${result.documents.length} documents, including Trash.`
          : `Added ${result.added} documents (${result.copies} imported copies); skipped ${result.skipped}. Existing documents retained.`);
      } catch (error) {
        closeReview(); transferMessage(error.message + ' No import was applied. Select the file again to retry.', true);
      } finally { transferBusy = false; render(editor); }
    });
    title.addEventListener('input', () => editor.edit({ title: title.value }));
    material.addEventListener('input', () => editor.edit({ text: material.value }));
    tags.addEventListener('input', () => editor.edit({ tags: root.ReciterLibrary.normalizeTags(tags.value) }));
    for (const field of [search, view, sort, topic]) {
      field.addEventListener(field === search ? 'input' : 'change', () => render(editor));
    }
    linkTarget.addEventListener('change', () => { addLink.disabled = !linkTarget.value || linkTarget.disabled; });
    addLink.addEventListener('click', () => editor.changeLink(linkTarget.value));
    libraryCategory?.addEventListener('change', () => render(editor));
    documentCategory?.addEventListener('change', () => {
      const active = editor.active;
      if (!active || active.trashedAt || active.learning) return;
      categoryManager.assignDocument(active.id, documentCategory.value);
    });
    addCategoryBtn?.addEventListener('click', () => {
      const res = categoryManager.addCategory(categoryNameInput?.value || '', categoryParentSelect?.value || '');
      if (res.ok && categoryNameInput) categoryNameInput.value = '';
    });
    categoryEditSelect?.addEventListener('change', () => {
      const selected = categoryState.categories[categoryEditSelect.value];
      if (categoryRenameInput) categoryRenameInput.value = selected && !selected.deleted ? selected.name : '';
      renderCategoryControls(editor);
    });
    renameCategoryBtn?.addEventListener('click', () => {
      const res = categoryManager.renameCategory(categoryEditSelect?.value || '', categoryRenameInput?.value || '');
      if (res.ok && categoryRenameInput) categoryRenameInput.value = '';
    });
    deleteCategoryBtn?.addEventListener('click', () => {
      categoryManager.deleteCategory(categoryEditSelect?.value || '');
    });
    $('new-document').addEventListener('click', () => switchDocument());
    for (const action of ['duplicate', 'trash', 'restore', 'delete']) {
      $(action + '-document').addEventListener('click', () => organize(action));
    }
    $('retry-save').addEventListener('click', () => {
      if (editor.dirty) editor.flush();
      else if (failedAction) organize(failedAction);
      else if (failedNavigation) switchDocument(failedNavigation.id);
      else editor.flush();
    });
    // Saves begin on input, not on unload; mobile browsers can discard a page
    // without delivering unload. Warn on ordinary navigation if a write failed.
    root.addEventListener('beforeunload', event => {
      if (editor.dirty) { event.preventDefault(); event.returnValue = ''; }
    });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden' && editor.dirty) editor.flush();
    });
    return editor;
  };
})(globalThis);
