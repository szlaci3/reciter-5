const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { synthesize, GeminiError } = require('./netlify/lib/gemini.js');
const { createHandler } = require('./netlify/functions/gemini-speech.js');
const { handler: ready } = require('./netlify/functions/gemini-ready.js');

function mockSocket(events, inspect = () => {}) {
  return class extends EventEmitter {
    constructor(url, options) {
      super();
      inspect(url, options);
      queueMicrotask(() => this.emit('open'));
    }
    send(raw, callback) {
      const data = JSON.parse(raw);
      callback();
      if (data.setup) {
        assert.equal(data.setup.model, 'models/gemini-4-live');
        assert.deepEqual(data.setup.generationConfig.responseModalities, ['AUDIO']);
        queueMicrotask(() => this.emit('message', Buffer.from('{"setupComplete":{}}')));
      } else {
        assert.deepEqual(data.clientContent, { turns: [{ role: 'user', parts: [{ text: 'Read this.' }] }], turnComplete: true });
        for (const event of events) queueMicrotask(() => this.emit('message', Buffer.from(JSON.stringify(event))));
      }
    }
    terminate() { this.terminated = true; }
  };
}
const audio = bytes => ({ serverContent: { modelTurn: { parts: [{ inlineData: {
  mimeType: 'audio/pcm;rate=24000', data: Buffer.from(bytes).toString('base64')
} }] } } });
const complete = { serverContent: { turnComplete: true } };

test('Live setup uses server-side key and aggregates PCM into mono 24 kHz WAV', async () => {
  const Socket = mockSocket([audio([1, 2]), audio([3, 4]), complete], (url, options) => {
    assert.match(url, /^wss:\/\/generativelanguage.googleapis.com\//);
    assert.equal(options.headers['x-goog-api-key'], 'private-key');
    assert.ok(!url.includes('private-key'));
  });
  const result = await synthesize('private-key', 'Read this.', { Socket });
  assert.equal(result.toString('ascii', 0, 4), 'RIFF');
  assert.equal(result.readUInt32LE(4), result.length - 8);
  assert.equal(result.readUInt16LE(22), 1);
  assert.equal(result.readUInt32LE(24), 24000);
  assert.equal(result.readUInt16LE(34), 16);
  assert.deepEqual(result.subarray(44), Buffer.from([1, 2, 3, 4]));
});

test('Live errors, empty audio, broken PCM, interruption and timeout become bounded safe errors', async () => {
  for (const [events, status] of [
    [[{ error: { status: 'RESOURCE_EXHAUSTED', message: 'private-key' } }], 429],
    [[{ error: { status: 'PERMISSION_DENIED' } }], 403],
    [[complete], 502],
    [[audio([1]), complete], 502],
    [[{ serverContent: { interrupted: true } }], 502],
    [[], 504]
  ]) {
    await assert.rejects(synthesize('private-key', 'Read this.', { Socket: mockSocket(events), timeout: 25 }), error => {
      assert.equal(error.status, status);
      assert.doesNotMatch(error.message, /private-key/);
      return true;
    });
  }
});

const post = (body, extra = {}) => ({ httpMethod: 'POST', headers: {}, body: JSON.stringify(body), ...extra });
test('readiness and speech reject wrong methods, missing key, invalid text and cross-origin calls', async () => {
  const handler = createHandler(() => assert.fail('Unexpected provider request'), () => 'test-key');
  assert.equal((await handler(post({}, { httpMethod: 'GET' }))).statusCode, 405);
  const missing = createHandler(() => assert.fail('Unexpected provider request'), () => '');
  assert.equal((await missing(post({ text: 'Hi' }))).statusCode, 503);
  assert.equal((await ready({ httpMethod: 'POST', headers: {} })).statusCode, 405);
  for (const body of [null, {}, { text: '' }, { text: 10 }, { text: 'x'.repeat(2001) }]) {
    assert.equal((await handler(post(body))).statusCode, 400);
  }
  assert.equal((await handler(post({ text: 'Hi' }, { headers: { 'sec-fetch-site': 'cross-site' } }))).statusCode, 403);
  assert.equal((await handler(post({ text: 'Hi' }, { headers: { host: 'app.example', origin: 'https://other.example' } }))).statusCode, 403);
});

test('speech returns exact binary WAV with no-store, reuses warm-instance results, and hides secrets on errors', async () => {
  const wav = await synthesize('test-key', 'Read this.', { Socket: mockSocket([audio([1, 2]), complete]) });
  let calls = 0;
  const handler = createHandler(async (key, text) => {
    calls++;
    assert.equal(key, 'test-key');
    if (text === 'quota') throw new GeminiError('Gemini quota or rate limit reached.', 429);
    if (text === 'secret') throw new Error('test-key');
    return wav;
  }, () => 'test-key');
  const results = await Promise.all([handler(post({ text: 'Read this.' })), handler(post({ text: 'Read this.' }))]);
  assert.equal(calls, 1);
  for (const result of results) {
    assert.equal(result.statusCode, 200);
    assert.equal(result.headers['Content-Type'], 'audio/wav');
    assert.equal(result.headers['Cache-Control'], 'no-store');
    assert.equal(result.isBase64Encoded, true);
    assert.deepEqual(Buffer.from(result.body, 'base64'), wav);
  }
  await handler(post({ text: 'Read this.' })); assert.equal(calls, 1);
  assert.equal((await handler(post({ text: 'quota' }))).statusCode, 429);
  const error = await handler(post({ text: 'secret' }));
  assert.equal(error.statusCode, 502); assert.doesNotMatch(error.body, /test-key/);
});
