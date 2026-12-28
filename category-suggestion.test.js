const assert = require('node:assert/strict');
const { test } = require('node:test');

const origin = 'https://reciter.example.test';
const path = '/api/reciter/category-suggestion';
const input = {
  title: 'Tidal marshes',
  text: 'Estuary habitats and shorebirds.',
  categories: [
    { id: 'science', name: 'Science', parentId: null },
    { id: 'birds', name: 'Ornithology', parentId: 'science' },
  ],
};

function geminiReply(result) {
  return Response.json({ candidates: [{ finishReason: 'STOP', content: {
    parts: [{ text: JSON.stringify(result) }],
  } }] });
}

async function fixture(replies, { user = { id: 'account-a' }, key = 'synthetic-key' } = {}) {
  const { createHandler } = await import('./netlify/functions/reciter-sync/index.js');
  const calls = [];
  const handler = createHandler({
    identity: { getUser: async () => user },
    suggestionKey: () => key,
    getDatabase: () => assert.fail('Suggestions must not use the database'),
    requestGemini: async (url, options) => {
      calls.push({ url, options });
      const next = replies.shift();
      if (next instanceof Error) throw next;
      return next;
    },
  });
  async function post(body = input, headers = {}) {
    return handler(new Request(origin + path, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json', 'x-reciter-account': 'account-a', ...headers },
      body: JSON.stringify(body),
    }));
  }
  return { calls, post };
}

function decision(choice) {
  return Response.json({ answers: { route: { choice, confidence: 0.97 } } });
}

test('suggestion uses Decision 2 and sends only the bounded document and current category tree', async () => {
  const { calls, post } = await fixture([decision('category_1')]);
  const response = await post({ ...input, ignored: 'do not transmit' });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('cache-control'), /no-store/);
  assert.deepEqual(await response.json(), { suggestion: { kind: 'existing', categoryId: 'birds' } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://generativelanguage.googleapis.com/v1beta/decisions');
  assert.equal(calls[0].options.headers['x-goog-api-key'], 'synthetic-key');
  assert.equal(calls[0].options.redirect, 'error');
  const payload = JSON.parse(calls[0].options.body);
  assert.equal(payload.model, 'gemini-decision-2');
  assert.deepEqual(JSON.parse(payload.input), input);
  assert.equal(payload.questions.route.type, 'choice');
  assert.deepEqual(Object.keys(payload.questions.route.criteria), ['new', 'category_0', 'category_1']);
  assert.match(payload.questions.route.criteria.category_1, /Science.*Ornithology/);
});

test('new routes and empty trees use Flash-Lite only for naming', async () => {
  for (const categories of [input.categories, []]) {
    const { calls, post } = await fixture([
      ...(categories.length ? [decision('new')] : []),
      geminiReply({ kind: 'new', name: ' Tides ', parentId: '' }),
    ]);
    const result = await post({ ...input, categories });
    assert.deepEqual(await result.json(), { suggestion: { kind: 'new', name: 'Tides', parentId: null } });
    assert.equal(calls.length, categories.length ? 2 : 1);
    assert.match(calls.at(-1).url, /gemini-3\.5-flash-lite:generateContent$/);
    const payload = JSON.parse(calls.at(-1).options.body);
    assert.deepEqual(payload.generationConfig.responseJsonSchema.properties.kind.enum, ['new']);
  }
});

test('unknown, unavailable or malformed decisions restore full Flash-Lite routing', async () => {
  for (const first of [decision('birds'), decision('constructor'), new Response('bad'),
    new Response(null, { status: 503 }), new Error('timeout')]) {
    const { calls, post } = await fixture([first, geminiReply({ kind: 'existing', categoryId: 'science' })]);
    assert.deepEqual(await (await post()).json(), { suggestion: { kind: 'existing', categoryId: 'science' } });
    assert.equal(calls.length, 2);
    assert.match(calls[1].url, /gemini-3\.5-flash-lite:generateContent$/);
  }
});

test('one fallback is used for a transient failure or an unusable suggestion', async () => {
  for (const first of [
    new Response(null, { status: 503 }),
    new Error('network'),
    geminiReply({ kind: 'existing', categoryId: 'foreign' }),
    geminiReply({ kind: 'new', name: 'Seabirds', parentId: 'birds' }),
    geminiReply({ kind: 'new', name: 'ornithology', parentId: 'science' }),
    geminiReply({ kind: 'new', name: '', parentId: '' }),
    new Response('invalid JSON'),
    Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: {} } }] }),
  ]) {
    const { calls, post } = await fixture([decision('new'), first, geminiReply({ kind: 'new', name: ' Wetlands ', parentId: 'science' })]);
    const response = await post();
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { suggestion: { kind: 'new', name: 'Wetlands', parentId: 'science' } });
    assert.equal(calls.length, 3);
    assert.match(calls[2].url, /\/gemini-3\.1-flash-lite:generateContent$/);
  }
});

test('both Flash-Lite failures return a manual alternative', async () => {
  const { calls, post } = await fixture([
    decision('new'),
    geminiReply({ kind: 'existing', categoryId: 'foreign' }),
    new Response(null, { status: 502 }),
  ]);
  const response = await post();
  assert.equal(response.status, 503);
  assert.match((await response.json()).error, /organize manually/);
  assert.equal(calls.length, 3);
});

test('Flash-Lite quota, auth and safety stops still apply after routing', async () => {
  for (const provider of [new Response(null, { status: 429 }), new Response(null, { status: 403 }),
    Response.json({ candidates: [{ finishReason: 'SAFETY' }] })]) {
    const { calls, post } = await fixture([decision('new'), provider]);
    assert.equal((await post()).status, provider.status === 429 ? 429 : 503);
    assert.equal(calls.length, 2);
  }
});

test('auth, quota and safety failures do not trigger fallback or expose provider details', async () => {
  for (const [provider, status] of [
    [new Response('synthetic-key', { status: 403 }), 503],
    [new Response('synthetic-key', { status: 429 }), 429],
    [Response.json({ promptFeedback: { blockReason: 'SAFETY' } }), 503],
  ]) {
    const { calls, post } = await fixture([provider]);
    const response = await post();
    assert.equal(response.status, status);
    assert(!((await response.text()).includes('synthetic-key')));
    assert.equal(calls.length, 1);
  }
});

test('bad origin, session, account or input fails before contacting the provider', async () => {
  const { calls, post } = await fixture([]);
  assert.equal((await post(input, { origin: 'https://elsewhere.example.test' })).status, 403);
  assert.equal((await post(input, { 'x-reciter-account': 'other' })).status, 401);
  assert.equal((await post({ ...input, text: 'x'.repeat(6001) })).status, 400);
  assert.equal((await post({ ...input, categories: [...input.categories,
    { id: 'nested', name: 'Invalid depth', parentId: 'birds' }] })).status, 400);
  assert.equal(calls.length, 0);
  const signedOut = await fixture([], { user: null });
  assert.equal((await signedOut.post()).status, 401);
  assert.equal(signedOut.calls.length, 0);
  const unconfigured = await fixture([], { key: '' });
  assert.equal((await unconfigured.post()).status, 503);
  assert.equal(unconfigured.calls.length, 0);
});
