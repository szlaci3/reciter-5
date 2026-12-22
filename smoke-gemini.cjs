const assert = require('node:assert/strict');
const { handler } = require('./netlify/functions/gemini-speech.js');

async function main() {
  if (!process.env.GEMINI_API_KEY) throw new Error('GEMINI_API_KEY must be configured privately.');
  const result = await handler({ httpMethod: 'POST', headers: {}, body: JSON.stringify({
    text: 'Welcome to Reciter. Practice a little every day.'
  }) });
  if (result.statusCode !== 200) throw new Error('Gemini function HTTP ' + result.statusCode + ': ' + result.body);
  assert.equal(result.headers['Content-Type'], 'audio/wav');
  assert.equal(result.isBase64Encoded, true);
  const wav = Buffer.from(result.body, 'base64');
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
  assert.equal(wav.toString('ascii', 8, 12), 'WAVE');
  assert.equal(wav.readUInt32LE(24), 24000);
  assert.equal(wav.readUInt32LE(40), wav.length - 44);
  assert.ok(wav.length > 1000);
  assert.ok(wav.subarray(44).some(byte => byte !== 0));
  console.log('Real gemini-4-live WAV:', wav.length, 'bytes;', ((wav.length - 44) / 48000).toFixed(2), 'seconds.');
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
