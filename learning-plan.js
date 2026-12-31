/* Translate a local proposal plus supplied texts into the existing package store. */
(function (root) {
  const { fingerprint, normalized } = root.ReciterLearning || require('./learning.js');
  const { planLearning } = root.ReciterEngine || require('./learning-engine.js');
  function check(ok, message) { if (!ok) throw new Error('Learning plan: ' + message); }

  // Escape the escape character too. Never truncate or silently alias a long ID.
  function key(kind, ...parts) {
    const encoded = parts.map(s => encodeURIComponent(s).replace(/[^a-zA-Z0-9]/g,
      c => '_' + c.charCodeAt(0).toString(16))).join('-');
    const id = 'b47_' + kind + '_' + encoded;
    check(id.length <= 100, 'identifier exceeds legacy capacity');
    return id;
  }
  function millis(value) {
    check(typeof value === 'string' && /(?:Z|[+-]\d\d:\d\d)$/i.test(value)
      && !/\.\d{3}\d*[1-9]/.test(value) && Number.isSafeInteger(Date.parse(value)), 'expected a millisecond UTC instant');
    return Date.parse(value);
  }
  function adapt({ version, input, texts }, accountId) {
    check(version === 1 && accountId && input.accountId === accountId, 'account mismatch');
    const result = planLearning(input);
    const pack = result.proposedPackage;
    check(pack, result.conflicts[0]?.message || 'expected a proposal');
    const topics = [], seeds = [];
    function material(kind, record, title) {
      const t = texts[kind].find(t => t.id === record.id);
      check(t && typeof t.text === 'string' && fingerprint(t.text) === record.textHash &&
        normalized(t.text).length === record.normalizedLength, 'text fingerprint or length mismatch');
      const id = key(kind, accountId, record.id);
      topics.push({ id, title, text: t.text, textHash: record.textHash, revision: 1,
        contentLengthPct: record.contentLengthPct, sources: t.sources || [], trashedAt: null });
      return id;
    }
    for (const kind of ['originals', 'variants']) {
      const rows = texts[kind];
      check(rows.every(t => t.accountId === accountId) && new Set(rows.map(t => t.id)).size === rows.length,
        'foreign or duplicate text');
    }
    const entries = pack.entries.map(e => {
      const topic = input.topics.find(t => t.id === e.topicId);
      const variant = input.variants.find(v => v.id === e.variantId);
      const original = input.originals.find(o => o.id === topic.originalId);
      material('originals', original, topic.title);
      const topicId = material('variants', variant, topic.title + ' (' + variant.contentLengthPct + '%)');
      const occurrenceId = key('listen', accountId, e.occurrenceId);
      const event = input.progressEvents.findLast(p => p.occurrenceId === e.occurrenceId);
      const planner = { accountId, occurrenceId: e.occurrenceId, topicId: e.topicId, variantId: e.variantId,
        originalId: original.id, originalTextHash: original.textHash };
      check(e.resumeOffset <= variant.normalizedLength && !event?.completedAt, 'invalid resume position');
      seeds.push({ planner, eventId: key('seed', accountId, e.occurrenceId), occurrenceId, topicId, textHash: e.textHash,
        offset: e.resumeOffset, heardThrough: event?.heardThrough ?? 0, completedAt: null,
        updatedAt: millis(event?.updatedAt ?? input.now),
        ...(event ? { eventId: key('event', accountId, event.eventId), sourceEventId: event.eventId } : {}) });
      // One priority bucket preserves B47 order in both queue.start and queue.restore.
      return { occurrenceId, topicId, priority: 'Must' };
    });
    return { format: 'reciter-package', version: 1, topics, seeds,
      package: { id: key('pack', accountId, pack.id), date: pack.localDate, revision: pack.revision, entries } };
  }
  function events(records) {
    return records.filter(p => p.planner).sort((a,b) => a.updatedAt - b.updatedAt).map(p => {
      const { accountId, occurrenceId, topicId, variantId } = p.planner;
      return { accountId, occurrenceId, topicId, variantId, eventId: p.sourceEventId || p.eventId,
        textHash: p.textHash, offset: p.offset, heardThrough: p.heardThrough,
        completedAt: p.completedAt === null ? null : new Date(p.completedAt).toISOString(),
        updatedAt: new Date(p.updatedAt).toISOString() };
    });
  }
  const api = { adapt, events, key };
  if (typeof module !== 'undefined') module.exports = api;
  else root.ReciterPlan = api;
})(globalThis);
