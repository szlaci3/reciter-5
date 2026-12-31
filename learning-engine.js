'use strict';

const stages = ['initial_full', 'repeat_full', 'half_initial', 'half_repeat', 'quarter', 'key_points'];
const kinds = ['full', 'full', 'half', 'half', 'quarter', 'key_points'];
const intervals = [1, 1, 3, 7, 14];

const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
// Keep fractional digits beyond Date's millisecond precision for watermark comparisons.
function instant(value) {
  const subsecond = value.match(/\.(\d+)/)?.[1] || '';
  return new Date(value).toISOString().slice(0, 19) + '.' + subsecond.replace(/0+$/, '');
}

function calendarAfter(formatter, timestamp, days) {
  const parts = Object.fromEntries(formatter.formatToParts(new Date(timestamp)).map(p => [p.type, p.value]));
  const day = new Date(parts.year.padStart(4, '0') + '-' + parts.month + '-' + parts.day + 'T00:00:00Z');
  day.setUTCDate(day.getUTCDate() + days);
  return day.toISOString().slice(0, 10);
}

function equal(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  return Object.keys(a).length === Object.keys(b).length &&
    Object.keys(a).every(k => Object.hasOwn(b, k) && equal(a[k], b[k]));
}

function sameText(a, b) {
  return a.topicId === b.topicId && a.variantId === b.variantId && a.textHash === b.textHash;
}

class Conflict extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}
function check(ok, code = 'invalid_reference', message = 'Invalid learning record or reference.') {
  if (!ok) throw new Conflict(code, message);
}

function index(rows, key = 'id') {
  const result = new Map();
  for (const row of rows) {
    check(!result.has(row[key]), 'duplicate_id', 'A record identifier was repeated.');
    result.set(row[key], row);
  }
  return result;
}

function empty() {
  return {draft: null, proposedPackage: null, entries: [], carried: [], reviewProposals: [],
    retirementUpdates: [], warnings: [], conflicts: []};
}

function planLearning(input) {
  const accountId = input?.accountId;
  try {
    check(typeof accountId === 'string' && accountId.length, 'account_mismatch', 'Account context required.');
    for (const rows of Object.values(input)) {
      if (!Array.isArray(rows)) continue;
      for (const row of rows) check(row.accountId === accountId, 'account_mismatch', 'Account mismatch.');
    }
    for (const p of [...input.packages, ...(input.draft ? [input.draft] : [])]) {
      check(p.accountId === accountId && p.entries.every(e => e.accountId === accountId),
        'account_mismatch', 'Account mismatch.');
    }
    return plan(input);
  } catch (error) {
    if (!(error instanceof Conflict || error instanceof RangeError)) throw error;
    const out = empty();
    out.conflicts.push({accountId, code: error.code || 'invalid_reference', message: error.message});
    return out;
  }
}

function plan(input) {
  const {accountId, packageId, localDate, draft} = input;
  const out = empty();
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: input.timeZone, year: 'numeric', month: '2-digit', day: '2-digit'
  });
  const topics = index(input.topics);
  const originals = index(input.originals);
  const variants = index(input.variants);
  const inbox = index(input.inbox);
  const overrides = index(input.overrides, 'topicId');
  const schedules = index(input.schedules.map(s => ({...s})), 'topicId');
  const options = new Map();
  for (const t of input.topics) {
    check(originals.get(t.originalId)?.topicId === t.id && !(t.kind === 'personal' && t.optedIn));
    options.set(t.id, []);
  }
  for (const o of input.originals) check(topics.get(o.topicId)?.originalId === o.id);
  for (const v of input.variants) {
    const original = originals.get(v.originalId);
    check(original?.topicId === v.topicId);
    check(original.textHash === v.originalTextHash, 'immutable_original_violation', 'Original fingerprint changed.');
    options.get(v.topicId).push(v);
  }
  for (const list of options.values()) list.sort((a, b) => compare(a.id, b.id));
  index(input.selections, 'occurrenceId');
  for (const row of [...input.schedules, ...input.selections, ...input.carryDecisions, ...input.overrides]) {
    check(topics.get(row.topicId)?.optedIn);
    if (row.variantId) check(variants.get(row.variantId)?.topicId === row.topicId);
    if (row.inboxItemId) check(inbox.has(row.inboxItemId));
  }

  const used = new Set([packageId, ...topics.keys(), ...originals.keys(), ...variants.keys(), ...inbox.keys()]);
  const latest = new Map();
  const origins = new Map();
  function inspect(p, published) {
    used.add(p.id);
    index(p.entries, 'topicId');
    const entries = index(p.entries, 'occurrenceId');
    for (const e of entries.values()) {
      const v = variants.get(e.variantId);
      check(topics.get(e.topicId)?.optedIn && v?.topicId === e.topicId &&
        v.textHash === e.textHash && e.resumeOffset <= v.normalizedLength);
      const old = origins.get(e.occurrenceId);
      if (old) {
        check(sameText(old.entry, e) && (!published || old.id === p.id || e.group === 'carry'),
          'publish_conflict', 'Occurrence identity cannot be reassigned.');
      } else if (published) origins.set(e.occurrenceId, {id: p.id, entry: e});
      used.add(e.occurrenceId);
    }
    return entries;
  }
  for (const p of input.packages) {
    const prev = latest.get(p.id)?.pkg;
    if (prev) {
      check(p.revision >= prev.revision, 'stale_revision', 'Package revision moved backwards.');
      check(p.localDate === prev.localDate && (p.revision !== prev.revision || equal(p, prev)),
        'publish_conflict', 'Conflicting package retry.');
    } else check(p.revision === 1, 'stale_revision', 'Package history must start at revision one.');
    latest.set(p.id, {pkg: p, entries: inspect(p, true)});
  }
  const current = latest.get(packageId)?.pkg;
  check(!current || current.localDate === localDate, 'publish_conflict', 'Package date changed.');
  if (draft) inspect(draft, false);
  const events = new Map();
  const progress = new Map();
  let lastTime = '';
  for (const e of input.progressEvents) {
    if (events.has(e.eventId)) {
      check(equal(events.get(e.eventId), e), 'event_payload_conflict', 'Conflicting event retry.');
      continue;
    }
    events.set(e.eventId, e);
    used.add(e.eventId);
    const previous = progress.get(e.occurrenceId);
    const source = origins.get(e.occurrenceId)?.entry;
    check(source && sameText(source, e));
    const length = variants.get(e.variantId).normalizedLength;
    const time = instant(e.updatedAt);
    check(time >= lastTime && e.offset <= length && e.heardThrough <= length &&
      e.heardThrough >= (previous?.heardThrough ?? 0));
    if (e.completedAt) check(e.heardThrough === length && instant(e.completedAt) <= time);
    if (previous?.completedAt) check(e.completedAt && instant(e.completedAt) === instant(previous.completedAt));
    progress.set(e.occurrenceId, e);
    lastTime = time;
  }

  // One sticky completion per occurrence, even across carries and publication retries.
  const updates = new Map();
  const completed = [...progress.values()].filter(e => e.completedAt);
  completed.sort((a, b) => compare(instant(a.completedAt), instant(b.completedAt)));
  for (const e of completed) {
    const s = schedules.get(e.topicId);
    if (!s || s.status !== 'active' || origins.get(e.occurrenceId).entry.group === 'extra_practice') continue;
    if (s.lastCompletedAt && instant(e.completedAt) <= instant(s.lastCompletedAt)) continue;
    const i = stages.indexOf(s.stage);
    s.lastCompletedAt = e.completedAt;
    s.completedStage = s.stage;
    if (i === stages.length - 1) {
      s.status = 'retired';
      updates.set(s.topicId, s);
    } else {
      s.stage = stages[i + 1];
      s.dueDate = calendarAfter(formatter, e.completedAt, intervals[i]);
    }
  }
  for (const o of input.overrides) {
    const s = schedules.get(o.topicId);
    if (o.reactivate && s?.status === 'retired') {
      Object.assign(s, {status: 'active', stage: o.stageOverride || stages[0], dueDate: localDate});
      updates.set(o.topicId, s);
    }
  }
  for (const {topicId, status, stage} of [...updates.values()].sort((a,b) => compare(a.topicId,b.topicId))) {
    out.retirementUpdates.push({accountId, topicId, status, stage});
  }

  const activeDraft = draft?.localDate === localDate ? draft : null;
  if (draft && !activeDraft) out.warnings.push({accountId, code: 'stale_draft', message: 'Draft belongs to another day.'});
  const prior = index(activeDraft?.entries || [], 'topicId');
  const published = index(current?.entries || [], 'topicId');
  const chosen = new Set();
  const allocated = new Set();
  for (const s of input.selections) used.add(s.occurrenceId);
  for (const c of input.carryDecisions) if (c.newOccurrenceId) used.add(c.newOccurrenceId);

  function fresh(base) {
    let id = base;
    for (let n = 2; used.has(id); n++) id = base + '-' + n;
    used.add(id);
    return id;
  }
  function choose(topicId, explicit, stage) {
    const o = overrides.get(topicId);
    const id = o?.variantId || explicit;
    if (id) return variants.get(id);
    const target = o?.stageOverride || stage;
    const list = options.get(topicId);
    const v = list.find(v => v.targetStage === target) ||
      list.find(v => v.kind === kinds[stages.indexOf(target)]);
    check(v, 'invalid_reference', 'No supplied variant for the requested stage.');
    return v;
  }
  const warned = new Set();
  function warn(code, entry) {
    const {topicId, occurrenceId} = entry;
    const key = code + ':' + occurrenceId;
    if (warned.has(key)) return;
    warned.add(key);
    const messages = {
      missing_progress: 'No playback event is available.',
      lagging_progress: 'Playback progress trails the saved position or source date.',
      incompatible_progress: 'Changed content requires a fresh listen.'
    };
    const warning = {accountId, code, message: messages[code], topicId};
    if (origins.has(occurrenceId)) warning.occurrenceId = occurrenceId;
    out.warnings.push(warning);
  }
  function resume(entry, date) {
    const e = progress.get(entry.occurrenceId);
    if (!e) warn('missing_progress', entry);
    else if (e.offset < entry.resumeOffset || calendarAfter(formatter, e.updatedAt, 0) < date)
      warn('lagging_progress', entry);
    return e?.offset ?? entry.resumeOffset;
  }
  const draftIds = index(draft?.entries || [], 'occurrenceId');
  function add(v, occurrenceId, group, resumeOffset, metadata = {}) {
    const entry = {accountId, topicId: v.topicId, occurrenceId, variantId: v.id,
      textHash: v.textHash, group, resumeOffset, ...metadata};
    const old = origins.get(occurrenceId);
    const saved = draftIds.get(occurrenceId);
    check(!allocated.has(occurrenceId), 'duplicate_id', 'Duplicate planned occurrence.');
    check(!saved || sameText(saved, entry), 'publish_conflict', 'Draft occurrence changed content.');
    if (old) {
      const retry = latest.get(packageId)?.entries.get(occurrenceId);
      check(sameText(old.entry, entry) && (group === 'carry' || retry?.group === group),
        'publish_conflict', 'A new listen needs a distinct occurrence.');
    }
    allocated.add(occurrenceId);
    chosen.add(v.topicId);
    out.entries.push(entry);
  }

  for (const s of input.selections) {
    if (chosen.has(s.topicId)) continue;
    const extra = s.kind === 'extra_practice' || overrides.get(s.topicId)?.extraPractice;
    const v = choose(s.topicId, s.variantId, extra ? schedules.get(s.topicId)?.stage || stages[0] : stages[0]);
    const old = latest.get(packageId)?.entries.get(s.occurrenceId);
    add(v, s.occurrenceId, extra ? 'extra_practice' : 'new', old ? resume(old, localDate) : 0);
  }
  // An interrupted interview may already contain selections without a new action.
  for (const e of activeDraft?.entries || []) {
    if (chosen.has(e.topicId) || !['new', 'extra_practice'].includes(e.group)) continue;
    const v = choose(e.topicId, e.variantId);
    add(v, e.occurrenceId, e.group, progress.get(e.occurrenceId)?.offset ?? e.resumeOffset);
  }
  const carries = input.carryDecisions.map(c => {
    const record = latest.get(c.sourcePackageId);
    const source = record?.entries.get(c.sourceOccurrenceId);
    check(source && source.topicId === c.topicId);
    return {c, source, sourceDate: record.pkg.localDate};
  });
  carries.sort((a,b) => compare(a.sourceDate, b.sourceDate));
  for (const {c, source, sourceDate} of carries) {
    const {topicId, sourcePackageId, sourceOccurrenceId, decision} = c;
    let resumeOffset = 0;
    if (decision === 'keep' && !chosen.has(topicId) && !progress.get(sourceOccurrenceId)?.completedAt) {
      const o = overrides.get(topicId);
      const v = choose(topicId, c.variantId || (o?.stageOverride ? null : source.variantId), o?.stageOverride);
      const changed = v.id !== source.variantId || v.textHash !== source.textHash;
      const freshListen = changed || o?.extraPractice;
      if (freshListen) {
        check(c.newOccurrenceId && c.newOccurrenceId !== sourceOccurrenceId);
        const group = o?.extraPractice ? 'extra_practice' : 'carry';
        const retry = latest.get(packageId)?.entries.get(c.newOccurrenceId);
        const saved = draftIds.get(c.newOccurrenceId);
        check(!origins.has(c.newOccurrenceId) ||
          (retry?.group === group && retry.sourceDate === sourceDate),
          'publish_conflict', 'Changed carry needs a fresh occurrence.');
        check(!saved || (activeDraft && saved.group === group && saved.sourceDate === sourceDate),
          'publish_conflict', 'Changed carry collides with another draft entry.');
        if (changed) warn('incompatible_progress', source);
        // Progress belongs to the replacement, never to the source in the carry report.
        const position = retry ? resume(retry, localDate) : saved?.resumeOffset ?? 0;
        add(v, c.newOccurrenceId, group, position, {sourceDate});
      } else {
        resumeOffset = resume(source, sourceDate);
        add(v, sourceOccurrenceId, 'carry', resumeOffset, {sourceDate});
      }
    }
    out.carried.push({accountId, topicId, sourcePackageId, sourceOccurrenceId, sourceDate, decision, resumeOffset});
  }
  for (const e of activeDraft?.entries || []) {
    if (e.group !== 'carry' || chosen.has(e.topicId) || carries.some(({c}) => c.topicId === e.topicId)) continue;
    if (!progress.get(e.occurrenceId)?.completedAt)
      add(variants.get(e.variantId), e.occurrenceId, 'carry', progress.get(e.occurrenceId)?.offset ?? e.resumeOffset,
        e.sourceDate ? {sourceDate: e.sourceDate} : {});
  }

  const due = [...schedules.values()].filter(s => s.status === 'active' && s.dueDate <= localDate);
  due.sort((a,b) => compare(a.dueDate,b.dueDate) || compare(a.topicId,b.topicId));
  for (const {topicId, dueDate, stage} of due) {
    if (chosen.has(topicId)) continue;
    const v = choose(topicId, null, stage);
    const overdue = dueDate < localDate;
    const group = overrides.get(topicId)?.extraPractice ? 'extra_practice' : 'review';
    const old = prior.get(topicId) || published.get(topicId);
    const retry = old?.group === group && old.variantId === v.id && old.textHash === v.textHash &&
      !progress.get(old.occurrenceId)?.completedAt && (!old.dueDate || old.dueDate === dueDate);
    if (old && (old.variantId !== v.id || old.textHash !== v.textHash)) warn('incompatible_progress', old);
    const id = retry ? old.occurrenceId : fresh(packageId + ':' + topicId + ':review');
    const offset = retry ? (origins.has(id) ? resume(old, localDate) : old.resumeOffset) : 0;
    add(v, id, group, offset, {dueDate, overdue});
    if (group === 'review') out.reviewProposals.push({accountId, topicId, stage, dueDate, overdue, variantId: v.id});
  }

  const entries = out.entries;
  if (input.mode === 'draft') {
    const id = activeDraft?.id || fresh(packageId + ':draft');
    out.draft = {accountId, id, localDate, entries, updatedAt: input.now};
  } else {
    check(input.mode === 'propose');
    const revision = current ? current.revision + (equal(current.entries, entries) ? 0 : 1) : 1;
    out.proposedPackage = {accountId, id: packageId, localDate, revision, entries};
  }
  return out;
}

module.exports = {planLearning};
