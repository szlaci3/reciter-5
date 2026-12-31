/* Browser-local documents. No service credentials or audio are stored here. */
(function (root) {
  const learning = root.ReciterLearning || (typeof require !== 'undefined' ? require('./learning.js') : null);
  const COLORS = ['#31576e', '#653c60', '#715027', '#285941', '#663d39', '#444f7b',
    '#285a60', '#654674', '#595323', '#71404f', '#3b5862', '#485b35'];
  function titleFor(text) {
    return text.trim().split(/\r?\n/)[0].slice(0, 80) || 'Untitled document';
  }
  function colorFor(documents, excludedColor) {
    const counts = COLORS.map(color => color === excludedColor ? Infinity : documents.filter(doc => doc.color === color).length);
    const least = Math.min(...counts);
    const choices = COLORS.filter((_, i) => counts[i] === least);
    return choices[Math.floor(Math.random() * choices.length)];
  }
  function newId() {
    // getRandomValues works on the phone's HTTP LAN page as well as HTTPS.
    return Array.from(root.crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
  }
  function normalizeTags(value = []) {
    const seen = new Set();
    return (Array.isArray(value) ? value : value.split(',')).map(tag => tag.trim())
      .filter(tag => tag && !seen.has(tag.toLowerCase()) && seen.add(tag.toLowerCase()));
  }
  function visibleDocuments(documents, { trash = false, search = '', tag = '', sort = 'oldest' } = {}) {
    const words = search.trim().toLowerCase().split(/\s+/).filter(Boolean);
    return documents.filter(doc => {
      const tags = doc.tags || [];
      const text = [doc.title, doc.text, ...tags].join(' ').toLowerCase();
      return Boolean(doc.trashedAt) === trash && words.every(word => text.includes(word))
        && (!tag || tags.some(item => item.toLowerCase() === tag.toLowerCase()));
    }).sort((a, b) => {
      const order = sort === 'title' ? a.title.localeCompare(b.title, undefined, { sensitivity: 'base', numeric: true })
        : sort === 'updated' ? b.updatedAt - a.updatedAt
        : sort === 'newest' ? b.createdAt - a.createdAt : a.createdAt - b.createdAt;
      return order || a.createdAt - b.createdAt || a.id.localeCompare(b.id);
    });
  }
  function conflict() {
    const error = new Error('This document changed in another tab. Copy your edits before reloading.');
    error.name = 'ConflictError'; return error;
  }
  const MAX_BACKUP_BYTES = 25 * 1024 * 1024;
  const MAX_BACKUP_DOCUMENTS = 10000;
  function validLinks(id, links) {
    return Array.isArray(links) && new Set(links).size === links.length
      && links.every(target => typeof target === 'string' && target.trim() && target !== id);
  }
  function validateBackup(value) {
    const invalid = message => { throw new Error('Invalid backup: ' + message); };
    const record = item => item && typeof item === 'object' && !Array.isArray(item);
    const timestamp = item => Number.isSafeInteger(item) && item >= 0 && item <= 8640000000000000;
    if (!record(value) || value.format !== 'reciter-library' || value.version !== 1 || ![2, 3].includes(value.schemaVersion)) {
      invalid('expected a Reciter library backup (format version 1, schema version 2).');
    }
    if (!timestamp(value.exportedAt) || !Array.isArray(value.documents) || value.documents.length > MAX_BACKUP_DOCUMENTS) {
      invalid('invalid export date or document list (maximum 10,000 documents).');
    }
    const ids = new Set();
    const documents = value.documents.map((doc, index) => {
      const label = 'document ' + (index + 1);
      if (!record(doc) || typeof doc.id !== 'string' || !doc.id.trim() || ids.has(doc.id)) invalid(label + ' has a missing or repeated ID.');
      ids.add(doc.id);
      if (typeof doc.title !== 'string' || typeof doc.text !== 'string') invalid(label + ' needs title and text strings.');
      if (typeof doc.color !== 'string' || !/^#[0-9a-f]{6}$/i.test(doc.color)) invalid(label + ' has an invalid color.');
      const channels = doc.color.slice(1).match(/../g).map(hex => parseInt(hex, 16) / 255)
        .map(v => v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4);
      if (1.05 / (.2126 * channels[0] + .7152 * channels[1] + .0722 * channels[2] + .05) < 4.5) invalid(label + ' needs a dark color readable with white text.');
      if (!timestamp(doc.createdAt) || !timestamp(doc.updatedAt)
        || !(doc.trashedAt === null || (timestamp(doc.trashedAt) && doc.trashedAt > 0))
        || !Number.isSafeInteger(doc.revision) || doc.revision < 1 || doc.revision >= Number.MAX_SAFE_INTEGER - 1) {
        invalid(label + ' has invalid dates, Trash state or revision.');
      }
      if (!Array.isArray(doc.tags) || doc.tags.some(tag => typeof tag !== 'string' || !tag.trim())
        || normalizeTags(doc.tags).length !== doc.tags.length) invalid(label + ' has invalid or repeated topic tags.');
      if (doc.links !== undefined && !validLinks(doc.id, doc.links)) invalid(label + ' has invalid links.');
      // Copy only known document fields. Imported objects never become configuration.
      return { id: doc.id, title: doc.title, text: doc.text, color: doc.color,
        createdAt: doc.createdAt, updatedAt: doc.updatedAt, revision: doc.revision,
        ...(doc.links ? { links: [...doc.links] } : {}),
        tags: [...doc.tags], trashedAt: doc.trashedAt,
        ...(doc.learning ? { learning: learning.managed(doc.learning) } : {}) };
    });
    if (!(value.selectedId === null || (typeof value.selectedId === 'string' && ids.has(value.selectedId)))) {
      invalid('selected document does not exist.');
    }
    const backup = { format: 'reciter-library', version: 1, schemaVersion: value.schemaVersion,
      exportedAt: value.exportedAt, selectedId: value.selectedId, documents,
      ...(value.schemaVersion === 3 ? learning.backupExtras(value, documents) : {}) };
    if (new root.Blob([JSON.stringify(backup)]).size > MAX_BACKUP_BYTES) invalid('maximum file size is 25 MiB.');
    return backup;
  }
  function parseBackup(text) {
    if (typeof text !== 'string' || new root.Blob([text]).size > MAX_BACKUP_BYTES) throw new Error('Backup files must be at most 25 MiB.');
    let value;
    try { value = JSON.parse(text.replace(/^\uFEFF/, '')); }
    catch (_) { throw new Error('Invalid backup: the file is not valid JSON.'); }
    return validateBackup(value);
  }
  function sameDocument(a, b) {
    return ['title', 'text', 'color', 'createdAt', 'updatedAt', 'trashedAt'].every(key => a[key] === b[key])
      && JSON.stringify(a.links || []) === JSON.stringify(b.links || [])
      && JSON.stringify(a.tags) === JSON.stringify(b.tags) && JSON.stringify(a.learning) === JSON.stringify(b.learning);
  }
  function libraryToken(documents, generation) {
    return JSON.stringify([generation, documents.map(doc => [doc.id, doc.revision]).sort((a, b) => a[0].localeCompare(b[0]))]);
  }
  function syncMetaKey(accountId, docId) {
    return 'cloud-sync:v1:' + encodeURIComponent(accountId) + ':' + encodeURIComponent(docId);
  }
  const SYNC_META_PREFIX = 'cloud-sync:v1:';
  function normalizeSyncMeta(raw) {
    const value = raw && typeof raw === 'object' ? raw : {};
    return {
      serverRevision: Number.isSafeInteger(value.serverRevision) && value.serverRevision >= 0 ? value.serverRevision : 0,
      localRevision: Number.isSafeInteger(value.localRevision) ? value.localRevision : null,
      pending: value.pending && typeof value.pending === 'object' ? value.pending : null,
      autoSync: value.autoSync === true,
      conflict: value.conflict && typeof value.conflict === 'object' ? value.conflict : null,
    };
  }
  function hasReplayablePending(pending, docId, serverRevision) {
    return Boolean(
      pending
      && typeof pending === 'object'
      && typeof pending.mutationId === 'string'
      && pending.mutationId.trim()
      && pending.baseRevision === serverRevision
      && Number.isSafeInteger(pending.localRevision)
      && pending.localRevision >= 1
      && pending.snapshot
      && typeof pending.snapshot === 'object'
      && pending.snapshot.id === docId
      && typeof pending.snapshot.title === 'string'
      && typeof pending.snapshot.text === 'string'
      && Array.isArray(pending.snapshot.tags)
      && pending.snapshot.tags.every(tag => typeof tag === 'string')
    );
  }
  class LibraryStore {
    constructor(Dexie, name = 'reciter-library', options) {
      this.db = new Dexie(name, options);
      this.generation = null;
      this.db.version(1).stores({ documents: '&id,createdAt,updatedAt', meta: '&key' });
      this.db.version(2).stores({ documents: '&id,createdAt,updatedAt', meta: '&key' })
        .upgrade(tx => tx.table('documents').toCollection().modify(doc => {
          doc.tags = doc.tags || []; doc.trashedAt = doc.trashedAt || null;
        }));
      this.db.version(3).stores({ documents: '&id,createdAt,updatedAt', meta: '&key', packages: '&id,date', progress: '&occurrenceId,topicId' });
    }
    makeDocument(text, documents, title = titleFor(text)) {
      const now = Date.now();
      return { id: newId(), title, text, color: colorFor(documents), createdAt: now, updatedAt: now, revision: 1, tags: [], trashedAt: null };
    }
    async initialize(legacyText) {
      await this.db.open();
      await this.db.transaction('rw', this.db.documents, this.db.meta, async () => {
        if (await this.db.meta.get('initial-document-v1')) return;
        if (await this.db.documents.count() === 0) {
          const doc = this.makeDocument(legacyText, []);
          await this.db.documents.add(doc);
          await this.db.meta.put({ key: 'selected', value: doc.id });
        }
        await this.db.meta.put({ key: 'initial-document-v1', value: true });
      });
      return this.changeAccount(null, true);
    }
    // Keep only the active account's rows in documents so search, Trash,
    // playback and backup all see the same library. Swap atomically with
    // the generation fence used by saves and imports in other tabs.
    async changeAccount(accountId, startup = false) {
      const { documents, meta, packages, progress } = this.db;
      const result = await this.db.transaction('rw', documents, meta, packages, progress, async () => {
        if (!startup) await this.assertGeneration();
        const previous = (await meta.get('active-account'))?.value || null;
        const shelf = id => 'account-documents:' + encodeURIComponent(id);
        const selection = id => 'account-selection:' + JSON.stringify(id);
        let selected = (await meta.get('selected'))?.value;
        const rows = (await this.list()).filter(doc => !doc.learning);
        let changed = previous !== accountId;
        if (previous && changed) {
          const shared = new Map((await meta.get('device-revisions'))?.value);
          const outgoing = [];
          for (const doc of rows) {
            if (shared.get(doc.id) === doc.revision && !await meta.get(syncMetaKey(previous, doc.id))) continue;
            outgoing.push(doc);
          }
          await meta.put({ key: shelf(previous), value: outgoing });
          await documents.bulkDelete(outgoing.map(doc => doc.id));
        } else if (!previous) {
          // A legacy row can have metadata for several accounts. Revision
          // counters alone cannot identify the author of a later edit.
          const owners = new Map();
          for (const { key, value } of await meta.where('key').startsWith(SYNC_META_PREFIX).toArray()) {
            const [account, id] = key.slice(SYNC_META_PREFIX.length).split(':').map(decodeURIComponent);
            if (!owners.has(id)) owners.set(id, []);
            owners.get(id).push({ account, pending: value?.pending });
          }
          const migrated = new Map();
          for (const doc of rows) {
            const claims = owners.get(doc.id);
            if (!claims) continue;
            changed = true;
            await documents.delete(doc.id);
            const matches = claims.filter(({ pending }) => pending?.localRevision === doc.revision &&
              pending.payloadFingerprint === JSON.stringify({ id: doc.id, title: doc.title, text: doc.text,
                tags: doc.tags, baseRevision: pending.baseRevision }));
            const owner = claims.length === 1 ? claims[0] : matches.length === 1 ? matches[0] : null;
            if (!owner) {
              await meta.put({ key: 'recovery:' + newId(), value: doc });
            }
            for (const claim of claims) {
              let copy = doc;
              if (claim !== owner) {
                const p = claim.pending;
                if (!hasReplayablePending(p, doc.id, p?.baseRevision)) continue;
                copy = { ...doc, title: p.snapshot.title, text: p.snapshot.text, tags: p.snapshot.tags, links: p.snapshot.links || [], revision: p.localRevision };
              }
              const key = shelf(claim.account);
              if (!migrated.has(key)) migrated.set(key, (await meta.get(key))?.value || []);
              migrated.get(key).push(copy);
              if (doc.id === selected) await meta.put({ key: selection(claim.account), value: selected });
            }
          }
          for (const [key, value] of migrated) await meta.put({ key, value });
        }
        if (changed) {
          // Planner rows follow their account. Leave device-only v1 packages alone.
          const planShelf = id => 'account-plans:' + JSON.stringify(id);
          const outgoing = {};
          const incomingPlan = (await meta.get(planShelf(accountId)))?.value;
          for (const table of [documents, packages, progress]) {
            const field = table.schema.primKey.name;
            const rows = previous ? await table.where(field).startsWith('b47_')
              .filter(row => table !== documents || !!row.learning).toArray() : [];
            outgoing[table.name] = rows;
            await table.bulkDelete(rows.map(row => row[field]));
            if (incomingPlan) await table.bulkAdd(incomingPlan[table.name]);
          }
          if (previous) await meta.put({ key: planShelf(previous), value: outgoing });
          await meta.delete(planShelf(accountId));
          await meta.delete('learning-listening');
          await meta.put({ key: selection(previous), value: selected });
          selected = (await meta.get(selection(accountId)))?.value;
          if (accountId) {
            const incoming = (await meta.get(shelf(accountId)))?.value || [];
            const device = (await this.list()).filter(doc => !doc.learning);
            await meta.put({ key: 'device-revisions', value: device.map(doc => [doc.id, doc.revision]) });
            await documents.bulkAdd(incoming);
            await meta.delete(shelf(accountId));
            selected ??= incoming.find(doc => !doc.trashedAt)?.id;
          }
          await meta.put({ key: 'active-account', value: accountId });
          await meta.put({ key: 'generation', value: newId() });
        }
        const list = await this.list();
        const selectedId = list.some(doc => doc.id === selected) ? selected : list.find(doc => !doc.trashedAt)?.id;
        if (changed) await meta.put({ key: 'selected', value: selectedId });
        return { documents: list, selectedId, generation: (await meta.get('generation'))?.value || null,
          recovery: !!await meta.where('key').startsWith('recovery:').count() };
      });
      this.generation = result.generation;
      this.accountId = accountId;
      this.hasRecovery = result.recovery;
      return result;
    }
    async recoveryBackup() {
      return this.db.transaction('r', this.db.meta, async () => {
        await this.assertGeneration();
        if (this.accountId) throw new Error('Sign out before recovery.');
        const rows = await this.db.meta.where('key').startsWith('recovery:').toArray();
        return { format: 'reciter-library', version: 1, schemaVersion: 3, exportedAt: Date.now(),
          selectedId: null, documents: rows.map(row => ({ ...row.value, id: newId() })), packages: [], progress: [] };
      });
    }
    async assertGeneration() {
      if (((await this.db.meta.get('generation'))?.value || null) !== this.generation) {
        const error = conflict();
        error.message = 'The library was replaced in another tab. Copy your edits before reloading.';
        throw error;
      }
    }
    list() { return this.db.documents.orderBy('createdAt').toArray(); }
    async select(id) {
      return this.db.transaction('rw', this.db.documents, this.db.meta, async () => {
        await this.assertGeneration();
        const doc = await this.db.documents.get(id);
        if (!doc) throw new Error('This document is no longer available. Reload the library.');
        await this.db.meta.put({ key: 'selected', value: id });
        return doc;
      });
    }
    async create() {
      return this.db.transaction('rw', this.db.documents, this.db.meta, async () => {
        await this.assertGeneration();
        const doc = this.makeDocument('', await this.list());
        await this.db.documents.add(doc);
        await this.db.meta.put({ key: 'selected', value: doc.id });
        return doc;
      });
    }
    async save(draft) {
      return this.db.transaction('rw', this.db.documents, this.db.meta, async () => {
        await this.assertGeneration();
        const current = await this.db.documents.get(draft.id);
        if (!current || current.trashedAt || current.revision !== draft.revision) throw conflict();
        if (current.learning && current.id.startsWith('b47_') &&
          (current.text !== draft.text || current.title !== draft.title)) throw conflict();
        if (draft.links !== undefined) {
          if (!validLinks(current.id, draft.links)) throw conflict();
          const previous = new Set(current.links);
          for (const id of draft.links) {
            if (previous.has(id)) continue;
            const target = await this.db.documents.get(id);
            if (current.learning || !target || target.trashedAt || target.learning) throw conflict();
          }
        }
        const doc = { ...current, ...(draft.links ? { links: [...draft.links] } : {}),
          title: draft.title, text: draft.text, tags: normalizeTags(draft.tags ?? current.tags),
          updatedAt: Date.now(), revision: current.revision + 1 };
        await this.db.documents.put(doc);
        return doc;
      });
    }
    async exportBackup() {
      return this.db.transaction('r', this.db.documents, this.db.meta, this.db.packages, this.db.progress, async () => {
        await this.assertGeneration();
        const documents = await this.list(), selected = (await this.db.meta.get('selected'))?.value;
        return validateBackup({ format: 'reciter-library', version: 1, schemaVersion: 3,
          exportedAt: Date.now(), selectedId: documents.some(doc => doc.id === selected) ? selected : null, documents,
          packages: await this.db.packages.toArray(), progress: await this.db.progress.toArray() });
      });
    }
    async prepareImport(value, mode) {
      if (!['replace', 'add'].includes(mode)) throw new Error('Choose Import database or Add to database.');
      const backup = validateBackup(value);
      if (backup.progress.some(p => p.planner && p.planner.accountId !== this.accountId))
        throw new Error('Learning account mismatch.');
      return this.db.transaction('r', this.db.documents, this.db.meta, this.db.packages, this.db.progress, async () => {
        await this.assertGeneration();
        const documents = await this.list(), byId = new Map(documents.map(doc => [doc.id, doc]));
        const conflicts = [], identical = [], added = [];
        for (const doc of backup.documents) {
          const current = byId.get(doc.id);
          if (!current) added.push(doc.id);
          else if (sameDocument(current, doc)) identical.push(doc.id);
          else conflicts.push({ id: doc.id, title: doc.title, currentTitle: current.title });
        }
        return { mode, backup, backupToken: JSON.stringify(backup), token: libraryToken(documents, this.generation),
          learningToken: JSON.stringify([await this.db.packages.toArray(), await this.db.progress.toArray()]),
          currentCount: documents.length, currentTrash: documents.filter(doc => doc.trashedAt).length,
          incomingTrash: backup.documents.filter(doc => doc.trashedAt).length,
          added, identical, conflicts };
      });
    }
    async applyImport(plan, policy = 'both', preferredId = null) {
      if (!['replace', 'add'].includes(plan.mode) || !['both', 'keep'].includes(policy)) throw new Error('Invalid import choice.');
      const backup = validateBackup(plan.backup);
      if (JSON.stringify(backup) !== plan.backupToken) throw new Error('The backup changed. Select the file and review it again.');
      const result = await this.db.transaction('rw', this.db.documents, this.db.meta, this.db.packages, this.db.progress, async () => {
        await this.assertGeneration();
        const current = await this.list();
        if (libraryToken(current, this.generation) !== plan.token) throw new Error('The library changed since this review. Select the file and review it again.');
        if (JSON.stringify([await this.db.packages.toArray(), await this.db.progress.toArray()]) !== plan.learningToken) throw new Error('Listening data changed since this review. Review the file again.');
        const byId = new Map(current.map(doc => [doc.id, doc]));
        const generation = plan.mode === 'replace' ? newId() : this.generation;
        let documents, added = 0, skipped = 0, copies = 0;
        const remap = new Map(), ignored = new Set();
        if (plan.mode === 'replace') {
          documents = backup.documents.map(doc => ({ ...doc,
            revision: Math.max(doc.revision, byId.get(doc.id)?.revision || 0) + 1 }));
          await this.db.documents.clear();
          await this.db.documents.bulkAdd(documents);
          await this.db.packages.clear(); await this.db.progress.clear();
          await this.db.meta.put({ key: 'generation', value: generation });
        } else {
          documents = [...current];
          const reserved = new Set([...byId.keys(), ...backup.documents.map(doc => doc.id)]);
          for (const source of backup.documents) {
            const existing = byId.get(source.id);
            if (existing && (sameDocument(existing, source) || policy === 'keep')) { skipped++; if (!sameDocument(existing, source)) ignored.add(source.id); continue; }
            const doc = { ...source, tags: [...source.tags] };
            if (existing) {
              do { doc.id = newId(); } while (reserved.has(doc.id));
              doc.title = (doc.title.trim() || 'Untitled document') + ' (imported copy)';
              doc.color = colorFor(documents, existing.color); doc.revision = 1;
              remap.set(source.id, doc.id);
              // Imported copies are independent ordinary documents.
              delete doc.learning;
              copies++;
            }
            reserved.add(doc.id); documents.push(doc);
            await this.db.documents.add(doc); added++;
          }
        }
        const occurrenceMap = new Map();
        for (const p of backup.progress || []) {
          if (ignored.has(p.topicId)) continue;
          const copy = { ...p, topicId: remap.get(p.topicId) || p.topicId };
          const existing = await this.db.progress.get(p.occurrenceId);
          if (remap.has(p.topicId) || (existing && JSON.stringify(existing) !== JSON.stringify(copy))) {
            copy.occurrenceId = newId(); copy.eventId = newId();
          }
          occurrenceMap.set(p.occurrenceId, copy.occurrenceId);
          if (!existing || copy.occurrenceId !== p.occurrenceId || plan.mode === 'replace') await this.db.progress.put(copy);
        }
        for (const pack of backup.packages || []) {
          const copy = { ...pack, entries: pack.entries.filter(e => !ignored.has(e.topicId)).map(e => ({ ...e,
            topicId: remap.get(e.topicId) || e.topicId, occurrenceId: occurrenceMap.get(e.occurrenceId) || e.occurrenceId })) };
          const existing = await this.db.packages.get(copy.id);
          if (existing && JSON.stringify(existing) === JSON.stringify(copy)) continue;
          if (existing && copy.id.startsWith('b47_')) throw new Error('Conflicting planner backup.');
          if (existing) copy.id = newId();
          await this.db.packages.put(copy);
        }
        const previousSelected = preferredId || (await this.db.meta.get('selected'))?.value;
        const wanted = plan.mode === 'replace' ? backup.selectedId : previousSelected;
        const selectedId = documents.some(doc => doc.id === wanted) ? wanted
          : documents.find(doc => !doc.trashedAt)?.id || null;
        // An additive result must remain exportable under the same limits.
        validateBackup({ ...backup, schemaVersion: 3, documents, selectedId,
          packages: await this.db.packages.toArray(), progress: await this.db.progress.toArray() });
        await this.db.meta.put({ key: 'selected', value: selectedId });
        await this.db.meta.put({ key: 'initial-document-v1', value: true });
        return { documents, selectedId, generation, added, skipped, copies };
      });
      // Updating only after commit keeps failed replacement transactions retryable.
      this.generation = result.generation;
      return result;
    }
    async organize(action, draft) {
      if (!['duplicate', 'trash', 'restore', 'delete'].includes(action)) throw new Error('Unknown document action.');
      return this.db.transaction('rw', this.db.documents, this.db.meta, this.db.packages, this.db.progress, async () => {
        await this.assertGeneration();
        const current = await this.db.documents.get(draft.id);
        if (!current || current.revision !== draft.revision) throw conflict();
        const trashed = Boolean(current.trashedAt);
        if (trashed !== (action === 'restore' || action === 'delete')) {
          throw new Error(trashed ? 'Restore this document before duplicating it.' : 'Move this document to Trash first.');
        }
        let selectedId = current.id;
        if (action === 'duplicate') {
          const existing = await this.list();
          const copy = this.makeDocument(current.text, existing, (current.title.trim() || 'Untitled document') + ' (copy)');
          copy.color = colorFor(existing, current.color);
          copy.tags = [...(current.tags || [])];
          await this.db.documents.add(copy);
          selectedId = copy.id;
        } else if (action === 'delete') {
          await this.db.documents.delete(current.id);
          await this.db.progress.where('topicId').equals(current.id).delete();
          await this.db.packages.toCollection().modify(pack => { pack.entries = pack.entries.filter(e => e.topicId !== current.id); });
        } else {
          await this.db.documents.put({ ...current, trashedAt: action === 'trash' ? Date.now() : null,
            updatedAt: Date.now(), revision: current.revision + 1 });
        }
        const documents = await this.list();
        if (action === 'trash' || action === 'delete') {
          selectedId = documents.find(doc => !doc.trashedAt)?.id || null;
        }
        await this.db.meta.put({ key: 'selected', value: selectedId });
        return { documents, selectedId };
      });
    }
    async getCloudSyncMeta(accountId, docId) {
      const raw = (await this.db.meta.get(syncMetaKey(accountId, docId)))?.value;
      return normalizeSyncMeta(raw);
    }
    async hasAnyCloudAutoSync() {
      const entries = await this.db.meta.toArray();
      return entries.some(item => typeof item?.key === 'string'
        && item.key.startsWith(SYNC_META_PREFIX)
        && item.value?.autoSync === true);
    }
    async setCloudAutoSync(accountId, docId, enabled) {
      return this.db.transaction('rw', this.db.documents, this.db.meta, async () => {
        await this.assertGeneration();
        if (enabled) {
          const current = await this.db.documents.get(docId);
          if (!current || current.trashedAt || current.learning) {
            throw new Error('Only ordinary active documents can use automatic cloud sync.');
          }
        }
        const key = syncMetaKey(accountId, docId);
        const existing = normalizeSyncMeta((await this.db.meta.get(key))?.value);
        const next = { ...existing, autoSync: Boolean(enabled) };
        await this.db.meta.put({ key, value: next });
        return next;
      });
    }
    async setCloudConflict(accountId, docId, conflictInfo) {
      return this.db.transaction('rw', this.db.meta, async () => {
        await this.assertGeneration();
        const key = syncMetaKey(accountId, docId);
        const existing = normalizeSyncMeta((await this.db.meta.get(key))?.value);
        const next = { ...existing, conflict: conflictInfo || null };
        await this.db.meta.put({ key, value: next });
        return next;
      });
    }
    async prepareCloudUpload(accountId, snapshot, makeFingerprint) {
      return this.db.transaction('rw', this.db.documents, this.db.meta, async () => {
        await this.assertGeneration();
        const current = await this.db.documents.get(snapshot.id);
        if (!current || current.trashedAt || current.learning || current.revision !== snapshot.revision) throw conflict();
        const key = syncMetaKey(accountId, snapshot.id);
        const existing = normalizeSyncMeta((await this.db.meta.get(key))?.value);
        const serverRevision = existing.serverRevision;
        const baseRevision = serverRevision;
        const payloadFingerprint = makeFingerprint(snapshot, baseRevision);
        const pending = existing.pending;
        const reuse = pending
          && typeof pending.mutationId === 'string' && pending.mutationId.trim()
          && pending.localRevision === snapshot.revision
          && pending.baseRevision === baseRevision
          && pending.payloadFingerprint === payloadFingerprint;
        if (reuse) {
          if (!hasReplayablePending(pending, snapshot.id, serverRevision)) {
            await this.db.meta.put({
              key,
              value: {
                serverRevision,
                localRevision: existing.localRevision,
                autoSync: existing.autoSync,
                conflict: existing.conflict,
                pending: {
                  ...pending,
                  snapshot: {
                    id: snapshot.id,
                    title: snapshot.title,
                    text: snapshot.text,
                    tags: [...snapshot.tags],
                    links: snapshot.links?.slice(),
                  },
                },
              },
            });
          }
          return { baseRevision, mutationId: pending.mutationId, replayingPending: false };
        }
        if (hasReplayablePending(pending, snapshot.id, serverRevision)) {
          return {
            baseRevision: pending.baseRevision,
            mutationId: pending.mutationId,
            replayingPending: true,
            snapshot: {
              id: pending.snapshot.id,
              title: pending.snapshot.title,
              text: pending.snapshot.text,
              tags: [...pending.snapshot.tags],
              links: pending.snapshot.links?.slice(),
              revision: pending.localRevision,
            },
          };
        }
        const mutationId = newId();
        await this.db.meta.put({
          key,
          value: {
            serverRevision,
            localRevision: existing.localRevision,
            autoSync: existing.autoSync,
            conflict: existing.conflict,
            pending: {
              mutationId,
              baseRevision,
              localRevision: snapshot.revision,
              payloadFingerprint,
              snapshot: {
                id: snapshot.id,
                title: snapshot.title,
                text: snapshot.text,
                tags: [...snapshot.tags],
                links: snapshot.links?.slice(),
              },
            },
          },
        });
        return { baseRevision, mutationId, replayingPending: false };
      });
    }
    async finishCloudUpload(accountId, docId, localRevision, serverRevision, mutationId) {
      return this.db.transaction('rw', this.db.meta, async () => {
        await this.assertGeneration();
        const key = syncMetaKey(accountId, docId);
        const existing = normalizeSyncMeta((await this.db.meta.get(key))?.value);
        const currentServerRevision = existing.serverRevision;
        const nextServerRevision = Math.max(currentServerRevision, serverRevision);
        const isCurrentPending = Boolean(existing.pending && existing.pending.mutationId === mutationId);
        const pending = isCurrentPending ? null : existing.pending;
        const advance = serverRevision > currentServerRevision || isCurrentPending;
        const nextLocalRevision = advance ? localRevision : existing.localRevision;
        const nextConflict = advance ? null : existing.conflict;
        await this.db.meta.put({
          key,
          value: {
            serverRevision: nextServerRevision,
            localRevision: nextLocalRevision,
            autoSync: existing.autoSync,
            conflict: nextConflict,
            pending,
          },
        });
      });
    }
    async applyCloudDownload(accountId, remoteDoc, options = {}) {
      const force = Boolean(options?.force);
      return this.db.transaction('rw', this.db.documents, this.db.meta, async () => {
        await this.assertGeneration();
        const key = syncMetaKey(accountId, remoteDoc.id);
        const existing = await this.db.documents.get(remoteDoc.id);
        const rawMeta = (await this.db.meta.get(key))?.value || null;
        const syncMeta = normalizeSyncMeta(rawMeta);
        if (options.missingOnly && (existing || syncMeta.pending || syncMeta.conflict)) return { status: 'skipped' };
        if (!force && Number.isSafeInteger(rawMeta?.serverRevision) && remoteDoc.revision < rawMeta.serverRevision) {
          return {
            status: 'conflict',
            reason: 'A newer cloud revision is already recorded for this document.',
          };
        }
        const tags = normalizeTags(remoteDoc.tags || []);
        const links = remoteDoc.links ?? [];
        if (!validLinks(remoteDoc.id, links)) throw new Error('Invalid document links.');
        if (!existing) {
          const now = Date.now();
          const list = await this.list();
          const doc = {
            id: remoteDoc.id,
            title: remoteDoc.title,
            text: remoteDoc.text,
            color: colorFor(list),
            createdAt: now,
            updatedAt: now,
            revision: 1,
            tags, links,
            trashedAt: null,
          };
          await this.db.documents.add(doc);
          const selectedId = options.missingOnly && list.length
            ? (await this.db.meta.get('selected'))?.value || doc.id : doc.id;
          await this.db.meta.put({ key: 'selected', value: selectedId });
          await this.db.meta.put({
            key,
            value: {
              serverRevision: remoteDoc.revision,
              localRevision: doc.revision,
              autoSync: syncMeta.autoSync,
              conflict: null,
              pending: null,
            },
          });
          return { status: 'created', documents: await this.list(), selectedId, document: doc };
        }
        if (existing.trashedAt || existing.learning || (!force && (!rawMeta || syncMeta.localRevision !== existing.revision))) {
          return {
            status: 'conflict',
            reason: existing.trashedAt
              ? 'A matching local document is in Trash.'
              : existing.learning
                ? 'A matching local document is a managed learning package topic.'
                : 'The local copy has unsynced changes or was not previously synced with this account.',
          };
        }
        const doc = {
          ...existing,
          title: remoteDoc.title,
          text: remoteDoc.text,
          tags, links,
          updatedAt: Date.now(),
          revision: existing.revision + 1,
        };
        await this.db.documents.put(doc);
        await this.db.meta.put({ key: 'selected', value: doc.id });
        await this.db.meta.put({
          key,
          value: {
            serverRevision: remoteDoc.revision,
            localRevision: doc.revision,
            autoSync: syncMeta.autoSync,
            conflict: null,
            pending: null,
          },
        });
        return { status: 'updated', documents: await this.list(), selectedId: doc.id, document: doc };
      });
    }
  }
  // Serialize saves and navigation. A failed save leaves the draft in memory.
  learning?.install(LibraryStore, newId);
  class LibraryEditor {
    constructor(store, changed = () => {}) {
      this.store = store; this.changed = changed; this.documents = [];
      this.active = null; this.editVersion = 0; this.savedVersion = 0;
      this.busy = false; this.saving = null; this.state = 'loading'; this.loadVersion = 0;
    }
    emit() { this.changed(this); this.onStateChange?.(this); }
    get dirty() { return this.editVersion !== this.savedVersion; }
    async initialize(text) {
      const result = await this.store.initialize(text);
      this.documents = result.documents;
      const active = this.documents.find(doc => doc.id === result.selectedId);
      this.active = active ? { ...active } : null;
      this.state = 'saved'; this.emit();
    }
    async changeAccount(accountId) {
      if (this.store.accountId === accountId) return;
      while (this.busy) await new Promise(resolve => setTimeout(resolve, 10));
      return this.transfer(async () => {
        const result = await this.store.changeAccount(accountId);
        this.documents = result.documents;
        const active = this.documents.find(doc => doc.id === result.selectedId);
        this.active = active ? { ...active } : null;
        this.editVersion = this.savedVersion = 0;
        this.loadVersion++;
        this.state = 'saved'; this.error = null;
        this.onAccountChange?.();
      });
    }
    changeLink(targetId, remove = false) {
      const source = this.active;
      if (this.busy || !source || source.learning || source.trashedAt || source.id === targetId) return false;
      const links = source.links || [];
      if (remove) {
        if (!links.includes(targetId)) return false;
        return this.edit({ links: links.filter(id => id !== targetId) });
      }
      if (links.includes(targetId) || !this.documents.some(doc =>
        doc.id === targetId && !doc.trashedAt && !doc.learning)) return false;
      return this.edit({ links: [...links, targetId] });
    }
    edit(fields) {
      if (this.busy || !this.active?.id || this.active.trashedAt) return;
      Object.assign(this.active, fields);
      this.editVersion++; this.state = 'saving'; this.emit();
      return this.flush();
    }
    flush() {
      if (this.saving) return this.saving;
      if (!this.dirty) return Promise.resolve(true);
      this.state = 'saving'; this.emit();
      this.saving = (async () => {
        try {
          while (this.dirty) {
            const version = this.editVersion;
            const doc = await this.store.save({ ...this.active });
            this.active.revision = doc.revision; this.active.updatedAt = doc.updatedAt;
            this.savedVersion = version;
            this.documents = this.documents.map(item => item.id === doc.id ? doc : item);
            this.onLocalSave?.(doc);
          }
          this.state = 'saved'; this.error = null;
          return true;
        } catch (error) {
          this.state = 'error'; this.error = error;
          return false;
        } finally { this.saving = null; this.emit(); }
      })();
      return this.saving;
    }
    async transfer(work) {
      if (this.busy) throw new Error('Wait for the current library action to finish.');
      this.busy = true; this.emit();
      try {
        if (!await this.flush()) throw this.error || new Error('Save your edits before transferring the library.');
        return await work();
      } finally { this.busy = false; this.emit(); }
    }
    exportBackup() { return this.transfer(() => this.store.exportBackup()); }
    prepareImport(backup, mode) { return this.transfer(() => this.store.prepareImport(backup, mode)); }
    applyImport(plan, policy) {
      return this.transfer(async () => {
        const result = await this.store.applyImport(plan, policy, this.active?.id);
        this.documents = result.documents;
        const active = this.documents.find(doc => doc.id === result.selectedId);
        this.active = active ? { ...active } : null;
        this.editVersion = this.savedVersion = 0; this.loadVersion++;
        this.state = 'saved'; this.error = null;
        return result;
      });
    }
    async organize(action) {
      if (this.busy || !this.active) return false;
      this.busy = true; this.emit();
      try {
        if (!await this.flush()) return false;
        const result = await this.store.organize(action, this.active);
        this.documents = result.documents;
        const active = this.documents.find(doc => doc.id === result.selectedId);
        this.active = active ? { ...active } : null;
        this.editVersion = this.savedVersion = 0;
        this.state = 'saved'; this.error = null;
        return true;
      } catch (error) {
        this.state = 'error'; this.error = error; return false;
      } finally { this.busy = false; this.emit(); }
    }
    async navigate(id) {
      if (this.busy) return false;
      this.busy = true; this.emit();
      try {
        if (!await this.flush()) return false;
        const doc = id ? await this.store.select(id) : await this.store.create();
        if (!this.documents.some(item => item.id === doc.id)) this.documents.push(doc);
        else this.documents = this.documents.map(item => item.id === doc.id ? doc : item);
        this.active = { ...doc }; this.editVersion = this.savedVersion = 0;
        this.state = 'saved'; this.error = null;
        return true;
      } catch (error) {
        this.state = 'error'; this.error = error; return false;
      } finally { this.busy = false; this.emit(); }
    }
    prepareCloudUpload(accountId, validateSnapshot, makeFingerprint) {
      return this.transfer(async () => {
        const active = this.active;
        if (!active) throw new Error('Select a document before uploading.');
        if (active.trashedAt) throw new Error('Restore this document from Trash before uploading.');
        if (active.learning) throw new Error('Daily learning package topics cannot be uploaded.');
        const snapshot = {
          id: active.id,
          title: active.title,
          text: active.text,
          tags: normalizeTags(active.tags || []),
          links: [...(active.links || [])],
          revision: active.revision,
        };
        validateSnapshot(snapshot);
        const prepared = await this.store.prepareCloudUpload(accountId, snapshot, makeFingerprint);
        return { snapshot, ...prepared };
      });
    }
    finishCloudUpload(accountId, docId, localRevision, serverRevision, mutationId) {
      return this.store.finishCloudUpload(accountId, docId, localRevision, serverRevision, mutationId);
    }
    getCloudSyncMeta(accountId, docId) {
      return this.store.getCloudSyncMeta(accountId, docId);
    }
    hasAnyCloudAutoSync() {
      return this.store.hasAnyCloudAutoSync();
    }
    setCloudAutoSync(accountId, docId, enabled) {
      return this.store.setCloudAutoSync(accountId, docId, enabled);
    }
    setCloudConflict(accountId, docId, conflictInfo) {
      return this.store.setCloudConflict(accountId, docId, conflictInfo);
    }
    applyCloudDownload(accountId, remoteDoc, options = {}) {
      return this.transfer(async () => {
        const result = await this.store.applyCloudDownload(accountId, remoteDoc, options);
        if (result.status === 'created' || result.status === 'updated') {
          this.documents = result.documents;
          const active = this.documents.find(doc => doc.id === result.selectedId);
          this.active = active ? { ...active } : null;
          this.editVersion = this.savedVersion = 0; this.loadVersion++;
          this.state = 'saved'; this.error = null;
        }
        return result;
      });
    }
  }
  const api = { COLORS, normalizeTags, visibleDocuments, MAX_BACKUP_BYTES, validateBackup, parseBackup, LibraryStore, LibraryEditor, newId };
  if (typeof module !== 'undefined') module.exports = api;
  else root.ReciterLibrary = api;
})(globalThis);
