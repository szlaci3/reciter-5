function json(statusCode, body, extraHeaders = {}) {
  return {
    statusCode,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...extraHeaders },
    body: JSON.stringify(body)
  };
}

function check(event, method, key) {
  if (event.httpMethod !== method) return json(405, { error: 'Method not allowed.' }, { Allow: method });
  // Reject cross-site browser requests. Direct HTTP clients still need platform/provider quota controls.
  const headers = event.headers || {};
  if (headers['sec-fetch-site'] === 'cross-site' || headers['sec-fetch-site'] === 'same-site') {
    return json(403, { error: 'Cross-origin speech requests are unavailable.' });
  }
  if (headers.origin && headers.host) {
    try {
      if (new URL(headers.origin).host !== headers.host) return json(403, { error: 'Cross-origin speech requests are unavailable.' });
    } catch { return json(403, { error: 'Invalid origin.' }); }
  }
  if (!key) return json(503, { error: 'Gemini API key is missing on the server.' });
}

module.exports = { json, check };
