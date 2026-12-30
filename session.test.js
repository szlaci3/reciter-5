const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ORIGIN = 'https://reciter.example';
const SESSION_URL = `${ORIGIN}/api/reciter/session`;
const IDENTITY_URL = 'https://reciter.example/.netlify/identity';

async function loadModule() {
  const fileUrl = pathToFileURL(path.join(__dirname, 'netlify/functions/reciter-sync/index.js')).href;
  return import(fileUrl);
}

function makeCookieStore(initial = {}) {
  const map = new Map(Object.entries(initial));
  const setCalls = [];
  const deleteCalls = [];
  return {
    map,
    setCalls,
    deleteCalls,
    get(name) {
      return map.get(name);
    },
    set(cookie) {
      setCalls.push(cookie);
      if (cookie.maxAge === 0) {
        map.delete(cookie.name);
      } else {
        map.set(cookie.name, cookie.value);
      }
    },
    delete(cookie) {
      const name = typeof cookie === 'string' ? cookie : cookie?.name;
      deleteCalls.push(cookie);
      map.delete(name);
    },
  };
}

function makePost(body) {
  return new Request(SESSION_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: ORIGIN,
      'Sec-Fetch-Site': 'same-origin',
    },
    body: JSON.stringify(body),
  });
}

function jsonRes(status, data) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function setupGlobals(t, cookies, fetchImpl) {
  const prevNetlify = globalThis.Netlify;
  const prevFetch = globalThis.fetch;
  globalThis.Netlify = {
    context: {
      cookies,
      url: new URL(ORIGIN),
    },
  };
  globalThis.fetch = fetchImpl;
  t.after(() => {
    globalThis.Netlify = prevNetlify;
    globalThis.fetch = prevFetch;
  });
}

test('default login uses password form grant and sets persistent cookies without leaking tokens', async (t) => {
  const { createHandler } = await loadModule();
  const cookies = makeCookieStore();
  const calls = [];
  setupGlobals(t, cookies, async (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url).endsWith('/token')) {
      const form = new URLSearchParams(init.body);
      assert.equal(init.redirect, 'error');
      assert.equal(form.get('grant_type'), 'password');
      assert.equal(form.get('username'), 'user@example.com');
      assert.equal(form.get('password'), 'correct-horse-battery');
      assert.equal(form.has('email'), false);
      return jsonRes(200, {
        access_token: 'access-secret-1',
        refresh_token: 'refresh-secret-1',
        expires_in: 3600,
      });
    }
    if (String(url).endsWith('/user')) {
      assert.equal(init.headers.Authorization, 'Bearer access-secret-1');
      return jsonRes(200, { id: 'u1', email: 'user@example.com' });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  });

  const handler = createHandler();
  const res = await handler(makePost({ action: 'login', email: 'user@example.com', password: 'correct-horse-battery' }));
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.equal(text.includes('access-secret-1'), false);
  assert.equal(text.includes('refresh-secret-1'), false);
  assert.deepEqual(JSON.parse(text), { user: { id: 'u1', email: 'user@example.com' } });

  const jwtCookie = cookies.setCalls.find((c) => c.name === 'nf_jwt');
  const refreshCookie = cookies.setCalls.find((c) => c.name === 'nf_refresh');
  assert.equal(jwtCookie.httpOnly, true);
  assert.equal(jwtCookie.secure, true);
  assert.equal(jwtCookie.sameSite, 'Lax');
  assert.equal(jwtCookie.path, '/');
  assert.equal(jwtCookie.maxAge, 3600);
  assert.equal(refreshCookie.maxAge, 30 * 24 * 60 * 60);
  assert.equal(refreshCookie.httpOnly, true);
  assert.equal(refreshCookie.secure, true);
  assert.deepEqual(calls.map(call => call.url), [IDENTITY_URL + '/token', IDENTITY_URL + '/user']);
});

test('restore verifies valid access token without refreshing', async (t) => {
  const { createHandler } = await loadModule();
  const cookies = makeCookieStore({ nf_jwt: 'live-jwt', nf_refresh: 'live-refresh' });
  const calls = [];
  setupGlobals(t, cookies, async (url, init) => {
    calls.push(String(url));
    assert.equal(init.headers.Authorization, 'Bearer live-jwt');
    return jsonRes(200, { id: 'u1', email: 'user@example.com' });
  });

  const handler = createHandler();
  const res = await handler(makePost({ action: 'restore' }));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { user: { id: 'u1', email: 'user@example.com' } });
  assert.equal(calls.some((u) => u.endsWith('/token')), false);
});

test('restore refreshes when access token is expired and rotates refresh cookie', async (t) => {
  const { createHandler } = await loadModule();
  const cookies = makeCookieStore({ nf_jwt: 'expired-jwt', nf_refresh: 'old-refresh' });
  setupGlobals(t, cookies, async (url, init) => {
    if (String(url).endsWith('/user') && init.headers.Authorization === 'Bearer expired-jwt') {
      return jsonRes(401, { error: 'expired' });
    }
    if (String(url).endsWith('/token')) {
      const form = new URLSearchParams(init.body);
      assert.equal(form.get('grant_type'), 'refresh_token');
      assert.equal(form.get('refresh_token'), 'old-refresh');
      return jsonRes(200, {
        access_token: 'new-jwt',
        refresh_token: 'rotated-refresh',
        expires_in: 1800,
      });
    }
    if (String(url).endsWith('/user') && init.headers.Authorization === 'Bearer new-jwt') {
      return jsonRes(200, { id: 'u1', email: 'user@example.com' });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  });

  const handler = createHandler();
  const res = await handler(makePost({ action: 'restore' }));
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.equal(body.includes('new-jwt'), false);
  assert.equal(body.includes('rotated-refresh'), false);
  assert.deepEqual(JSON.parse(body), { user: { id: 'u1', email: 'user@example.com' } });
  assert.equal(cookies.get('nf_jwt'), 'new-jwt');
  assert.equal(cookies.get('nf_refresh'), 'rotated-refresh');
  assert.equal(cookies.setCalls.find((c) => c.name === 'nf_jwt').maxAge, 1800);
  assert.equal(cookies.setCalls.find((c) => c.name === 'nf_refresh').maxAge, 30 * 24 * 60 * 60);
});

test('restore clears cookies on invalid refresh token and returns signed out', async (t) => {
  const { createHandler } = await loadModule();
  const cookies = makeCookieStore({ nf_refresh: 'bad-refresh' });
  setupGlobals(t, cookies, async (url) => {
    if (String(url).endsWith('/token')) {
      return jsonRes(401, { error: 'invalid_grant' });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  });

  const handler = createHandler();
  const res = await handler(makePost({ action: 'restore' }));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { user: null });
  assert.equal(cookies.get('nf_jwt'), undefined);
  assert.equal(cookies.get('nf_refresh'), undefined);
  assert.ok(cookies.deleteCalls.length >= 2 || cookies.setCalls.some((c) => c.maxAge === 0));
});

test('restore returns 503 without clearing cookies on transient upstream failure', async (t) => {
  const { createHandler } = await loadModule();
  const cookies = makeCookieStore({ nf_jwt: 'live-jwt', nf_refresh: 'live-refresh' });
  setupGlobals(t, cookies, async () => jsonRes(503, { error: 'down' }));

  const handler = createHandler();
  const res = await handler(makePost({ action: 'restore' }));
  assert.equal(res.status, 503);
  assert.equal(cookies.get('nf_jwt'), 'live-jwt');
  assert.equal(cookies.get('nf_refresh'), 'live-refresh');
  assert.equal(cookies.deleteCalls.length, 0);
  assert.equal(cookies.setCalls.length, 0);
});

test('restore falls back to getUser for injected identities lacking restore', async () => {
  const { createHandler } = await loadModule();
  const handler = createHandler({
    identity: {
      verifyRequestOrigin: async () => true,
      getUser: async () => ({ id: 'mock-1', email: 'mock@example.com' }),
    },
  });
  const res = await handler(makePost({ action: 'restore' }));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { user: { id: 'mock-1', email: 'mock@example.com' } });
});

test('restore succeeds cleanly with no cookies and does not call fetch', async (t) => {
  const { createHandler } = await loadModule();
  const cookies = makeCookieStore();
  setupGlobals(t, cookies, async () => {
    throw new Error('fetch should not be called');
  });

  const handler = createHandler();
  const res = await handler(makePost({ action: 'restore' }));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { user: null });
});

test('logout delegates to identity logout', async () => {
  const { createHandler } = await loadModule();
  let loggedOut = false;
  const handler = createHandler({
    identity: {
      verifyRequestOrigin: async () => true,
      logout: async () => { loggedOut = true; },
    },
  });
  const res = await handler(makePost({ action: 'logout' }));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { user: null });
  assert.equal(loggedOut, true);
});

const { JSDOM } = require('jsdom');
const { readFileSync } = require('node:fs');

async function sessionPage(t, fetch) {
  const dom = new JSDOM(readFileSync(require.resolve('./index.html'), 'utf8'), {
    url: 'https://reciter.example.test/', runScripts: 'outside-only',
  });
  const w = dom.window;
  t.after(() => w.close());
  const accounts = [];
  const editor = { active: null, documents: [], store: { accountId: null }, async changeAccount(id) {
    accounts.push(id);
    this.store.accountId = id;
  } };
  w.fetch = fetch;
  w.eval(readFileSync(require.resolve('./cloud-sync.js'), 'utf8'));
  const cloud = w.ReciterCloudSync.mount({ editor });
  const el = id => w.document.getElementById('cloud-' + id);
  await waitForSession(() => !el('refresh').disabled);
  return { w, cloud, accounts, el, editor };
}

async function waitForSession(predicate) {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail('Session transition did not finish');
}

test('only retry a protected request under the originally authenticated account', async t => {
  for (const renewedId of ['A', 'B', null]) {
    const requests = [];
    let restores = 0;
    const p = await sessionPage(t, async (url, options) => {
      if (url.endsWith('/session')) {
        const id = ++restores === 1 ? 'A' : renewedId;
        return Response.json({ user: id && { id } });
      }
      requests.push(new Headers(options.headers).get('x-reciter-account'));
      if (requests.length === 2) return Response.json({}, { status: 401 });
      return Response.json({ documents: [] });
    });
    await p.cloud.refreshDocuments();
    assert.equal(restores, 2);
    if (renewedId === 'A') {
      assert.deepEqual(requests, ['A', 'A', 'A']);
      assert.equal(p.editor.store.accountId, 'A');
    } else {
      await waitForSession(() => p.editor.store.accountId === null);
      assert.deepEqual(requests, ['A', 'A']);
      assert.ok(!p.accounts.includes('B'));
    }
  }
});

test('a late renewal cannot reopen a signed-out library or retry its request', async t => {
  let release, calls = 0, restores = 0, loggedOut = false;
  const p = await sessionPage(t, async (url, options) => {
    if (url.endsWith('/session')) {
      if (JSON.parse(options.body || '{}').action === 'logout') {
        loggedOut = true;
        return Response.json({ user: null });
      }
      if (++restores > 1) await new Promise(resolve => { release = resolve; });
      return Response.json({ user: { id: 'A' } });
    }
    if (++calls === 1) return Response.json({ documents: [] });
    return Response.json({}, { status: 401 });
  });
  const pending = p.cloud.refreshDocuments();
  await waitForSession(() => release);
  p.el('signout').dispatchEvent(new p.w.Event('click'));
  await waitForSession(() => p.editor.store.accountId === null);
  release();
  await pending;
  await waitForSession(() => loggedOut && !p.el('login').disabled);
  assert.equal(calls, 2);
  assert.equal(p.editor.store.accountId, null);
  assert.equal(p.el('signed-in-controls').hidden, true);
});

test('cross-origin restore cannot consume or rotate a refresh cookie', async t => {
  const { createHandler } = await loadModule();
  const cookies = makeCookieStore({ nf_refresh: 'synthetic' });
  let requests = 0;
  setupGlobals(t, cookies, async () => { requests++; return jsonRes(401, {}); });
  const request = makePost({ action: 'restore' });
  request.headers.set('Origin', 'https://unrelated.example');
  assert.equal((await createHandler()(request)).status, 403);
  assert.equal(requests, 0);
  assert.equal(cookies.get('nf_refresh'), 'synthetic');
});

test('a rotated session survives a temporary outage during user verification', async t => {
  const { createHandler } = await loadModule();
  const cookies = makeCookieStore({ nf_refresh: 'old' });
  let offline = true;
  setupGlobals(t, cookies, async url => {
    if (url.endsWith('/token')) return jsonRes(200, { access_token: 'new-access', refresh_token: 'rotated' });
    if (offline) throw new Error('unavailable');
    return jsonRes(200, { id: 'verified' });
  });
  const restore = () => createHandler()(makePost({ action: 'restore' }));
  assert.equal((await restore()).status, 503);
  assert.equal(cookies.get('nf_refresh'), 'rotated');
  offline = false;
  assert.equal((await (await restore()).json()).user.id, 'verified');
});

test('logout in another tab detaches the account while a refresh is pending', async t => {
  let release, sessions = 0, requests = 0;
  const p = await sessionPage(t, async url => {
    if (url.endsWith('/session')) {
      if (++sessions > 1) await new Promise(resolve => { release = resolve; });
      return Response.json({ user: { id: 'A' } });
    }
    return ++requests === 1 ? Response.json({ documents: [] }) : Response.json({}, { status: 401 });
  });
  const pending = p.cloud.refreshDocuments();
  await waitForSession(() => release);
  const key = 'reciter-cloud-session-change';
  const newValue = JSON.stringify({ kind: 'logout' });
  p.w.localStorage.setItem(key, newValue);
  p.w.dispatchEvent(new p.w.StorageEvent('storage', { key, newValue }));
  await waitForSession(() => p.editor.store.accountId === null);
  release();
  await pending;
  await p.cloud.checkSession();
  assert.deepEqual(p.accounts, ['A', null]);
  assert.equal(requests, 2);
  assert.equal(sessions, 2);
});
