const { check, json } = require('../lib/http.js');
const { synthesize, GeminiError } = require('../lib/gemini.js');

function createHandler(generate = synthesize, getKey = () => process.env.GEMINI_API_KEY) {
  // Best-effort warm-instance cache; avoid storage of personal text in hosted files.
  const cache = new Map(), pending = new Map();
  return async event => {
    const key = getKey();
    const failure = check(event, 'POST', key);
    if (failure) return failure;
    let text;
    try {
      const body = event.isBase64Encoded ? Buffer.from(event.body || '', 'base64') : event.body || '';
      if (Buffer.byteLength(body) > 16384) throw new Error();
      const data = JSON.parse(body);
      text = data?.text;
      if (typeof text !== 'string' || !text.trim() || Array.from(text).length > 2000) throw new Error();
    } catch {
      return json(400, { error: 'Invalid Gemini text.' });
    }
    try {
      let audio = cache.get(text);
      if (!audio) {
        // A warm invocation can reuse identical in-flight requests.
        if (!pending.has(text)) pending.set(text, Promise.resolve().then(() => generate(key, text)));
        try { audio = await pending.get(text); }
        finally { pending.delete(text); }
      }
      cache.delete(text);
      cache.set(text, audio);
      while (cache.size > 16) cache.delete(cache.keys().next().value);
      return {
        statusCode: 200,
        headers: { 'Content-Type': 'audio/wav', 'Cache-Control': 'no-store' },
        isBase64Encoded: true,
        body: audio.toString('base64')
      };
    } catch (error) {
      return error instanceof GeminiError ? json(error.status, { error: error.message })
        : json(502, { error: 'Gemini Live connection or audio failed.' });
    }
  };
}
exports.createHandler = createHandler;
exports.handler = createHandler();
