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

test('suggestion uses the primary model and sends only the bounded document and current category tree', async () => {
  const { calls, post } = await fixture([geminiReply({ kind: 'existing', categoryId: 'birds' })]);
  const response = await post({ ...input, ignored: 'do not transmit' });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('cache-control'), /no-store/);
  assert.deepEqual(await response.json(), { suggestion: { kind: 'existing', categoryId: 'birds' } });
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /^https:\/\/generativelanguage\.googleapis\.com\/v1beta\/models\/gemini-3\.5-flash-lite:generateContent$/);
  assert.equal(calls[0].options.headers['x-goog-api-key'], 'synthetic-key');
  const payload = JSON.parse(calls[0].options.body);
  assert.deepEqual(JSON.parse(payload.contents[0].parts[0].text), input);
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
    const { calls, post } = await fixture([first, geminiReply({ kind: 'new', name: ' Wetlands ', parentId: 'science' })]);
    const response = await post();
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { suggestion: { kind: 'new', name: 'Wetlands', parentId: 'science' } });
    assert.equal(calls.length, 2);
    assert.match(calls[1].url, /\/gemini-3\.1-flash-lite:generateContent$/);
  }
});

test('two unusable replies return a manual alternative without a third call', async () => {
  const { calls, post } = await fixture([
    geminiReply({ kind: 'existing', categoryId: 'foreign' }),
    new Response(null, { status: 502 }),
  ]);
  const response = await post();
  assert.equal(response.status, 503);
  assert.match((await response.json()).error, /organize manually/);
  assert.equal(calls.length, 2);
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
