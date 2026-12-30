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

function decisionReply(choice, confidence = 0.99) {
  return Response.json({ answers: { route: { choice, confidence, probabilities: { [choice]: confidence } } } });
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

test('nonempty category tree routes through decision endpoint using indexed choice keys', async () => {
  const { calls, post } = await fixture([decisionReply('c1')]);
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
  assert.deepEqual(Object.keys(payload.questions.route.criteria), ['c0', 'c1', 'new_category']);
  assert.match(payload.questions.route.criteria.c0, /Science/);
  assert.match(payload.questions.route.criteria.c1, /Ornithology/);
  assert.match(payload.questions.route.criteria.c1, /Science/);
});

test('new_category from decision calls Flash Lite in naming mode and rejects existing outputs', async () => {
  const { calls, post } = await fixture([
    decisionReply('new_category'),
    geminiReply({ kind: 'existing', categoryId: 'birds' }),
    geminiReply({ kind: 'new', name: ' Wetlands ', parentId: 'science' }),
  ]);
  const response = await post();
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { suggestion: { kind: 'new', name: 'Wetlands', parentId: 'science' } });
  assert.equal(calls.length, 3);
  assert.equal(calls[0].url, 'https://generativelanguage.googleapis.com/v1beta/decisions');
  assert.match(calls[1].url, /\/gemini-3\.5-flash-lite:generateContent$/);
  assert.match(calls[2].url, /\/gemini-3\.1-flash-lite:generateContent$/);
  const namingPayload = JSON.parse(calls[1].options.body);
  assert.deepEqual(namingPayload.generationConfig.responseJsonSchema.properties.kind.enum, ['new']);
});

test('empty category tree skips decision and calls Flash Lite directly in naming mode', async () => {
  const emptyInput = { title: input.title, text: input.text, categories: [] };
  const { calls, post } = await fixture([geminiReply({ kind: 'new', name: 'Ecology', parentId: '' })]);
  const response = await post(emptyInput);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { suggestion: { kind: 'new', name: 'Ecology', parentId: null } });
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /^https:\/\/generativelanguage\.googleapis\.com\/v1beta\/models\/gemini-3\.5-flash-lite:generateContent$/);
  const payload = JSON.parse(calls[0].options.body);
  assert.deepEqual(JSON.parse(payload.contents[0].parts[0].text), emptyInput);
  assert.deepEqual(payload.generationConfig.responseJsonSchema.properties.kind.enum, ['new']);
});

test('decision failures or unknown choices fall back to general Flash Lite behavior', async () => {
  for (const decision of [
    new Response(null, { status: 404 }),
    new Response(null, { status: 503 }),
    new Error('network'),
    new Response('invalid JSON'),
    decisionReply('c99'),
    decisionReply('toString'),
    decisionReply('__proto__'),
    Response.json({ answers: { route: { choice: 1 } } }),
  ]) {
    const { calls, post } = await fixture([decision, geminiReply({ kind: 'existing', categoryId: 'birds' })]);
    const response = await post();
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { suggestion: { kind: 'existing', categoryId: 'birds' } });
    assert.equal(calls.length, 2);
    assert.equal(calls[0].url, 'https://generativelanguage.googleapis.com/v1beta/decisions');
    assert.match(calls[1].url, /\/gemini-3\.5-flash-lite:generateContent$/);
    const payload = JSON.parse(calls[1].options.body);
    assert.deepEqual(payload.generationConfig.responseJsonSchema.properties.kind.enum, ['existing', 'new']);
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
    const { calls, post } = await fixture([
      decisionReply('new_category'),
      first,
      geminiReply({ kind: 'new', name: ' Wetlands ', parentId: 'science' }),
    ]);
    const response = await post();
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { suggestion: { kind: 'new', name: 'Wetlands', parentId: 'science' } });
    assert.equal(calls.length, 3);
    assert.match(calls[2].url, /\/gemini-3\.1-flash-lite:generateContent$/);
  }
});

test('two unusable replies return a manual alternative without a third Flash Lite call', async () => {
  const { calls, post } = await fixture([
    new Response(null, { status: 404 }),
    geminiReply({ kind: 'existing', categoryId: 'foreign' }),
    new Response(null, { status: 502 }),
  ]);
  const response = await post();
  assert.equal(response.status, 503);
  assert.match((await response.json()).error, /organize manually/);
  assert.equal(calls.length, 3);
});

test('auth, quota and safety failures do not trigger fallback or expose provider details', async () => {
  for (const [provider, status] of [
    [() => new Response('synthetic-key', { status: 403 }), 503],
    [() => new Response('synthetic-key', { status: 429 }), 429],
    [() => Response.json({ promptFeedback: { blockReason: 'SAFETY' } }), 503],
  ]) {
    const decisionFail = await fixture([provider()]);
    const decisionResponse = await decisionFail.post();
    assert.equal(decisionResponse.status, status);
    assert(!((await decisionResponse.text()).includes('synthetic-key')));
    assert.equal(decisionFail.calls.length, 1);

    const emptyInput = { title: input.title, text: input.text, categories: [] };
    const flashFail = await fixture([provider()]);
    const flashResponse = await flashFail.post(emptyInput);
    assert.equal(flashResponse.status, status);
    assert(!((await flashResponse.text()).includes('synthetic-key')));
    assert.equal(flashFail.calls.length, 1);
  }
});

test('caller cancellation prevents extra calls', async () => {
  const { suggestCategory } = await import('./netlify/lib/category-suggestion.mjs');
  const calls = [];
  const controller = new AbortController();
  controller.abort();
  const preAborted = await suggestCategory(input, {
    key: 'synthetic-key',
    signal: controller.signal,
    request: async url => { calls.push(url); return decisionReply('c0'); },
  });
  assert.equal(preAborted.status, 503);
  assert.equal(calls.length, 0);

  const midController = new AbortController();
  const abortedMidCall = await suggestCategory(input, {
    key: 'synthetic-key',
    signal: midController.signal,
    request: async url => {
      calls.push(url);
      midController.abort();
      throw new Error('aborted');
    },
  });
  assert.equal(abortedMidCall.status, 503);
  assert.equal(calls.length, 1);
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

test('the largest tree maps reserved-looking IDs without collisions', async () => {
  const categories = Array.from({ length: 200 }, (_, i) => ({
    id: i === 199 ? 'new_category' : i === 0 ? '__proto__' : 'c' + i,
    name: 'Topic ' + i, parentId: null,
  }));
  const { calls, post } = await fixture([decisionReply('c199')]);
  const response = await post({ ...input, categories });
  assert.deepEqual(await response.json(), { suggestion: { kind: 'existing', categoryId: 'new_category' } });
  assert.equal(Object.keys(JSON.parse(calls[0].options.body).questions.route.criteria).length, 201);
  assert.equal(calls.length, 1);
});
