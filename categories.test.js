import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';
import { createHandler } from './netlify/functions/reciter-sync/index.js';

const ORIGIN = 'https://reciter.example.test';

function createMemoryCategoryDb() {
  const categories = new Map();
  const assignments = new Map();
  const key = (a, b) => `${a}::${b}`;

  return {
    categories,
    assignments,
    async query(sql, params = []) {
      const normalized = sql.replace(/\s+/g, ' ').trim();
      if (normalized.includes('FROM reciter_sync_categories WHERE account_id = $1 ORDER BY')) {
        const [accountId] = params;
        const rows = [...categories.values()]
          .filter(r => r.account_id === accountId)
          .sort((a, b) => Number(Boolean(a.parent_id)) - Number(Boolean(b.parent_id)) || a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
        return { rows };
      }
      if (normalized.includes('FROM reciter_sync_category_assignments WHERE account_id = $1 ORDER BY')) {
        const [accountId] = params;
        const rows = [...assignments.values()]
          .filter(r => r.account_id === accountId)
          .sort((a, b) => a.document_id.localeCompare(b.document_id));
        return { rows };
      }
      if (normalized.includes('FROM reciter_sync_categories WHERE account_id = $1 AND category_id = $2 LIMIT 1')) {
        const row = categories.get(key(params[0], params[1]));
        return { rows: row ? [row] : [] };
      }
      if (normalized.includes('lower(btrim(name)) = lower(btrim($3))')) {
        const [accountId, parentId, name, excludeId] = params;
        const targetParent = parentId ?? '';
        const targetName = name.trim().toLowerCase();
        const found = [...categories.values()].find(r =>
          r.account_id === accountId
          && (r.parent_id ?? '') === targetParent
          && r.name.trim().toLowerCase() === targetName
          && !r.deleted
          && r.category_id !== excludeId
        );
        return { rows: found ? [{ category_id: found.category_id }] : [] };
      }
      if (normalized.startsWith('INSERT INTO reciter_sync_categories')) {
        const [accountId, id, name, parentId, mutationId] = params;
        const row = {
          account_id: accountId,
          category_id: id,
          name,
          parent_id: parentId ?? null,
          deleted: false,
          revision: 1,
          mutation_id: mutationId,
        };
        categories.set(key(accountId, id), row);
        return { rows: [row] };
      }
      if (normalized.startsWith('UPDATE reciter_sync_categories SET name = $3')) {
        const [accountId, id, name, mutationId] = params;
        const row = categories.get(key(accountId, id));
        if (!row) return { rows: [] };
        row.name = name;
        row.deleted = false;
        row.revision += 1;
        row.mutation_id = mutationId;
        return { rows: [row] };
      }
      if (normalized.includes('FROM reciter_sync_categories WHERE account_id = $1 AND parent_id = $2 AND deleted = FALSE')) {
        const [accountId, parentId] = params;
        const found = [...categories.values()].find(r => r.account_id === accountId && r.parent_id === parentId && !r.deleted);
        return { rows: found ? [{ category_id: found.category_id }] : [] };
      }
      if (normalized.includes('FROM reciter_sync_category_assignments WHERE account_id = $1 AND category_id = $2')) {
        const [accountId, categoryId] = params;
        const found = [...assignments.values()].find(r => r.account_id === accountId && r.category_id === categoryId);
        return { rows: found ? [{ document_id: found.document_id }] : [] };
      }
      if (normalized.startsWith('UPDATE reciter_sync_categories SET deleted = TRUE')) {
        const [accountId, id, mutationId] = params;
        const row = categories.get(key(accountId, id));
        if (!row || row.deleted) return { rows: [] };
        row.deleted = true;
        row.revision += 1;
        row.mutation_id = mutationId;
        return { rows: [row] };
      }
      if (normalized.startsWith('INSERT INTO reciter_sync_category_assignments')) {
        const [accountId, documentId, categoryId, mutationId] = params;
        const existing = assignments.get(key(accountId, documentId));
        const row = {
          account_id: accountId,
          document_id: documentId,
          category_id: categoryId ?? null,
          revision: existing ? existing.revision + 1 : 1,
          mutation_id: mutationId,
        };
        assignments.set(key(accountId, documentId), row);
        return { rows: [row] };
      }
      throw new Error('Unexpected SQL: ' + normalized);
    },
  };
}

function makeRequest(path, { method = 'GET', body = null, origin = ORIGIN, account = null, contentType = 'application/json' } = {}) {
  const headers = {};
  if (origin) headers.origin = origin;
  if (account) headers['x-reciter-account'] = account;
  if (body !== null && contentType) headers['content-type'] = contentType;
  return new Request(ORIGIN + path, {
    method,
    headers,
    body: body === null ? undefined : JSON.stringify(body),
  });
}

test('categories API enforces auth, origin, hierarchy, uniqueness, rename, leaf delete, and account isolation', async () => {
  const db = createMemoryCategoryDb();
  let currentUser = null;
  const handler = createHandler({
    identity: {
      getUser: async () => currentUser,
      verifyRequestOrigin: async () => true,
    },
    getDatabase: async () => db,
  });

  // Unauthenticated GET -> 401
  const unauth = await handler(makeRequest('/api/reciter/categories'));
  assert.equal(unauth.status, 401);

  currentUser = { id: 'acct_a', email: 'a@example.test' };

  // Cross-origin PUT -> 403
  const crossOrigin = await handler(makeRequest('/api/reciter/categories', {
    method: 'PUT',
    origin: 'https://evil.example.test',
    account: 'acct_a',
    body: { categories: [], assignments: [] },
  }));
  assert.equal(crossOrigin.status, 403);

  // Create top-level + child + assignment (even without document row)
  const createRes = await handler(makeRequest('/api/reciter/categories', {
    method: 'PUT',
    account: 'acct_a',
    body: {
      categories: [
        { id: 'cat_child', name: 'Physics', parentId: 'cat_parent', deleted: false, mutationId: 'm1' },
        { id: 'cat_parent', name: 'Science', parentId: null, deleted: false, mutationId: 'm2' },
      ],
      assignments: [
        { documentId: 'doc_1', categoryId: 'cat_child', mutationId: 'm3' },
      ],
    },
  }));
  assert.equal(createRes.status, 200);
  const created = await createRes.json();
  assert.equal(created.categories.length, 2);
  assert.equal(created.assignments.length, 1);
  assert.equal(created.assignments[0].categoryId, 'cat_child');

  // Reject 3rd level (grandchild)
  const grandChildRes = await handler(makeRequest('/api/reciter/categories', {
    method: 'PUT',
    account: 'acct_a',
    body: {
      categories: [
        { id: 'cat_grand', name: 'Quantum', parentId: 'cat_child', deleted: false, mutationId: 'm4' },
      ],
    },
  }));
  assert.equal(grandChildRes.status, 400);

  // Reject duplicate name case-insensitively in same parent
  const dupRes = await handler(makeRequest('/api/reciter/categories', {
    method: 'PUT',
    account: 'acct_a',
    body: {
      categories: [
        { id: 'cat_dup', name: '  science ', parentId: null, deleted: false, mutationId: 'm5' },
      ],
    },
  }));
  assert.equal(dupRes.status, 409);

  // Rename preserves assignment
  const renameRes = await handler(makeRequest('/api/reciter/categories', {
    method: 'PUT',
    account: 'acct_a',
    body: {
      categories: [
        { id: 'cat_child', name: 'Applied Physics', parentId: 'cat_parent', deleted: false, mutationId: 'm6' },
      ],
    },
  }));
  assert.equal(renameRes.status, 200);
  const renamed = await renameRes.json();
  assert.equal(renamed.categories.find(c => c.id === 'cat_child').name, 'Applied Physics');
  assert.equal(renamed.assignments.find(a => a.documentId === 'doc_1').categoryId, 'cat_child');

  // Cannot delete parent with child
  const delParentRes = await handler(makeRequest('/api/reciter/categories', {
    method: 'PUT',
    account: 'acct_a',
    body: { categories: [{ id: 'cat_parent', name: 'Science', parentId: null, deleted: true, mutationId: 'm7' }] },
  }));
  assert.equal(delParentRes.status, 409);

  // Cannot delete child with assignment
  const delAssignedRes = await handler(makeRequest('/api/reciter/categories', {
    method: 'PUT',
    account: 'acct_a',
    body: { categories: [{ id: 'cat_child', name: 'Applied Physics', parentId: 'cat_parent', deleted: true, mutationId: 'm8' }] },
  }));
  assert.equal(delAssignedRes.status, 409);

  // Unassign then delete leaf succeeds
  const delLeafRes = await handler(makeRequest('/api/reciter/categories', {
    method: 'PUT',
    account: 'acct_a',
    body: {
      assignments: [{ documentId: 'doc_1', categoryId: null, mutationId: 'm9' }],
      categories: [{ id: 'cat_child', name: 'Applied Physics', parentId: 'cat_parent', deleted: true, mutationId: 'm10' }],
    },
  }));
  assert.equal(delLeafRes.status, 200);
  const afterDelete = await delLeafRes.json();
  assert.equal(afterDelete.categories.find(c => c.id === 'cat_child').deleted, true);

  // Account isolation: acct_b cannot see acct_a data and mismatched header -> 401
  currentUser = { id: 'acct_b', email: 'b@example.test' };
  const mismatch = await handler(makeRequest('/api/reciter/categories', { account: 'acct_a' }));
  assert.equal(mismatch.status, 401);
  const acctBGet = await handler(makeRequest('/api/reciter/categories', { account: 'acct_b' }));
  assert.equal(acctBGet.status, 200);
  const acctBData = await acctBGet.json();
  assert.equal(acctBData.categories.length, 0);
  assert.equal(acctBData.assignments.length, 0);
});

test('categories UI creates, renames, guards deletion, filters, persists offline, syncs and reviews suggestions', { timeout: 10000 }, async () => {
  const html = fs.readFileSync(new URL('./index.html', import.meta.url), 'utf8');
  const libraryUiSrc = fs.readFileSync(new URL('./library-ui.js', import.meta.url), 'utf8');
  const cloudSyncSrc = fs.readFileSync(new URL('./cloud-sync.js', import.meta.url), 'utf8');

  const db = createMemoryCategoryDb();
  let authUser = { id: 'acct_1', email: 'one@example.test' };
  const handler = createHandler({
    identity: {
      getUser: async () => authUser,
      verifyRequestOrigin: async () => true,
    },
    getDatabase: async () => db,
    suggestionKey: () => 'synthetic-key',
    requestGemini: async (_url, { body }) => {
      const { criteria } = JSON.parse(body).questions.route;
      const choice = Object.keys(criteria).find(key => criteria[key].includes('Optics'));
      return Response.json({ answers: { route: { choice } } });
    },
  });

  const storage = new Map();
  const fakeLocalStorage = {
    getItem: key => (storage.has(key) ? storage.get(key) : null),
    setItem: (key, value) => storage.set(key, String(value)),
    removeItem: key => storage.delete(key),
  };

  async function bootPage({ online = true } = {}) {
    const dom = new JSDOM(html, { url: ORIGIN + '/', runScripts: 'outside-only' });
    const { window } = dom;
    window.AbortController = AbortController;
    Object.defineProperty(window, 'localStorage', { value: fakeLocalStorage });
    Object.defineProperty(window, 'indexedDB', { value: {} });
    window.Dexie = function DexieStub() {};
    window.ReciterLearning = {};
    window.ReciterLibrary = {
      MAX_BACKUP_BYTES: 1024,
      normalizeTags: value => value.split(',').map(t => t.trim()).filter(Boolean),
      visibleDocuments: (docs, { trash, search }) => docs.filter(d => Boolean(d.trashedAt) === Boolean(trash) && (!search || d.title.toLowerCase().includes(search.toLowerCase()) || d.text.toLowerCase().includes(search.toLowerCase()))),
      LibraryStore: class {
        constructor() { this.accountId = authUser ? authUser.id : null; this.hasRecovery = false; }
      },
      LibraryEditor: class {
        constructor(store, onRender) {
          this.store = store;
          this.onRender = onRender;
          this.busy = false;
          this.state = 'idle';
          this.loadVersion = 1;
          this.documents = [
            { id: 'doc_1', title: 'Alpha Optics', text: 'Light rays', tags: [], color: '#fff', trashedAt: null, learning: false },
            { id: 'doc_2', title: 'Beta Rome', text: 'Ancient history', tags: [], color: '#fff', trashedAt: null, learning: false },
          ];
          this.active = this.documents[0];
        }
        async initialize() { this.onRender(this); }
        async navigate(id) {
          this.active = this.documents.find(d => d.id === id) || this.documents[0];
          this.loadVersion++;
          this.onRender(this);
          return true;
        }
        async changeAccount(id) {
          this.store.accountId = id;
          if (this.onAccountChange) this.onAccountChange();
          this.onRender(this);
        }
        async getCloudSyncMeta() { return { autoSync: false, conflict: null, serverRevision: 0, localRevision: 1, pending: null }; }
      },
    };
    window.fetch = async (url, init = {}) => {
      if (!online) throw new Error('offline');
      const fullUrl = new URL(url, ORIGIN).href;
      if (new URL(fullUrl).pathname === '/api/reciter/documents') {
        return new Response(JSON.stringify({ documents: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return handler(new Request(fullUrl, { ...init, headers: { origin: ORIGIN, ...(init.headers || {}) } }));
    };

    const context = dom.getInternalVMContext();
    vm.runInContext(libraryUiSrc, context);
    vm.runInContext(cloudSyncSrc, context);
    const editor = await window.mountLibrary({
      initialText: 'init',
      onTextChanged: () => {},
      onSwitch: () => {},
    });
    const sync = window.ReciterCloudSync.mount({ editor });
    await new Promise(resolve => setTimeout(resolve, 20));
    return { dom, window, editor, sync };
  }

  // Boot offline, create parent & child, assign doc_1 to child
  const first = await bootPage({ online: false });
  const d1 = first.window.document;
  assert.ok(d1.querySelector('label[for="category-name"]').textContent.includes('Category name'));
  assert.ok(d1.querySelector('label[for="category-parent"]').textContent.includes('Parent category'));
  assert.equal(d1.getElementById('category-parent').options[0].textContent, 'No parent');
  assert.equal(d1.getElementById('add-category').textContent, 'Add category');
  assert.equal(d1.getElementById('rename-category').textContent, 'Rename category');
  assert.equal(d1.getElementById('delete-category').textContent, 'Delete category');
  assert.equal(d1.getElementById('document-category').options[0].textContent, 'Uncategorized');
  assert.equal(d1.getElementById('library-category').options[0].textContent, 'All categories');
  assert.equal(d1.getElementById('cloud-sync-categories').textContent, 'Sync categories');

  d1.getElementById('category-name').value = 'Science';
  d1.getElementById('add-category').click();
  const scienceId = d1.getElementById('category-parent').options[1].value;

  d1.getElementById('category-name').value = 'Optics';
  d1.getElementById('category-parent').value = scienceId;
  d1.getElementById('add-category').click();

  const opticsOption = [...d1.getElementById('document-category').options].find(o => o.textContent === 'Science / Optics');
  assert.ok(opticsOption, 'Child choice should be formatted as Parent / Child');

  // Assign doc_1 to Science / Optics
  d1.getElementById('document-category').value = opticsOption.value;
  d1.getElementById('document-category').dispatchEvent(new first.window.Event('change'));

  // Reload while online: offline edits should persist and sync cleanly
  const second = await bootPage({ online: true });
  const d2 = second.window.document;
  const loadedOptics = [...d2.getElementById('library-category').options].find(o => o.textContent === 'Science / Optics');
  assert.ok(loadedOptics, 'Offline category edits must persist across reload');

  // Filter by top-level includes descendant
  const loadedScience = [...d2.getElementById('library-category').options].find(o => o.textContent === 'Science');
  d2.getElementById('library-category').value = loadedScience.value;
  d2.getElementById('library-category').dispatchEvent(new second.window.Event('change'));
  assert.equal(d2.querySelectorAll('#document-list .document-card').length, 1);

  // Filter combines with search
  d2.getElementById('library-search').value = 'Rome';
  d2.getElementById('library-search').dispatchEvent(new second.window.Event('input'));
  assert.equal(d2.querySelectorAll('#document-list .document-card').length, 0);
  d2.getElementById('library-search').value = '';
  d2.getElementById('library-search').dispatchEvent(new second.window.Event('input'));

  // Sync categories button sends pending changes and persists to server
  await second.sync.syncCategories();
  assert.equal(db.categories.size, 2);
  assert.equal(db.assignments.size, 1);
  assert.equal(d2.getElementById('cloud-sync-categories').disabled, false);

  // Requesting and ignoring a suggestion must leave the assignment untouched.
  const select = d2.getElementById('document-category');
  select.value = scienceId;
  select.dispatchEvent(new second.window.Event('change'));
  for (const action of ['ignore', 'apply']) {
    const review = d2.getElementById('category-suggestion-review');
    const opened = new Promise(resolve => {
      const observer = new second.window.MutationObserver(() => {
        if (!review.hidden) {
          observer.disconnect();
          resolve();
        }
      });
      observer.observe(review, { attributes: true });
    });
    d2.getElementById('suggest-category').click();
    await opened;
    assert.equal(d2.getElementById('category-suggestion-choice').value, opticsOption.value);
    assert.equal(select.value, scienceId);
    d2.getElementById(action + '-category-suggestion').click();
    assert.equal(select.value, action === 'apply' ? opticsOption.value : scienceId);
    assert.ok(review.hidden);
  }

  // Switching account hides acct_1 categories
  await second.editor.changeAccount('acct_2');
  assert.equal(d2.getElementById('library-category').options.length, 1);
});
