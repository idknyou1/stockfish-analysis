import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as lic from '../lib/license.js';
import { StockfishEngine, startEngine, locateEngineFiles } from '../lib/engine.js';
import { LicenseGate, licenseReason, licenseErrorText, licenseStatusLabel, licenseSummaryText, licenseDetailsText, engineLabel, maskKey, formatLicenseDate } from '../lib/license-ui.js';
import { setLang } from '../lib/i18n.js';
import {
  normalizeKey as workerNormalizeKey, generateKey, classifyLicense, validateCreatePayload, validateOrderPayload, isAdminTokenConfigured,
  parseEngine, ENGINE_SCOPES as WORKER_ENGINE_SCOPES,
  DURATION_MIN_SECONDS, DURATION_MAX_SECONDS, MAX_ACTIVATIONS_LIMIT,
  ORDER_PLANS, ORDER_ADDON_CENTS, ORDER_STATUSES,
} from '../license-server/src/worker.js';
import builtWorker, { normalizeKey as builtNormalizeKey } from '../license-server/worker.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');

let DatabaseSync = null;
try { ({ DatabaseSync } = await import('node:sqlite')); } catch { /* Node < 22.5: D1 integration test is skipped */ }

const realFetch = globalThis.fetch;
const realChrome = globalThis.chrome;
const KEY = 'SF-TEST-2345-6789-ABCD';

function makeChrome(initial = {}, opts = {}) {
  const data = new Map(Object.entries(initial));
  const calls = { contains: [], request: [] };
  const chrome = {
    runtime: { id: 'test-extension-id', getManifest: () => ({ version: '1.0.0' }) },
    storage: {
      local: {
        get: async (key) => {
          const keys = key == null ? [...data.keys()] : Array.isArray(key) ? key : typeof key === 'string' ? [key] : Object.keys(key);
          const out = {};
          for (const k of keys) if (data.has(k)) out[k] = data.get(k);
          return out;
        },
        set: async (obj) => { for (const [k, v] of Object.entries(obj)) data.set(k, v); },
      },
    },
    permissions: {
      contains: async (o) => { calls.contains.push(o); return opts.contains ? opts.contains(o) : true; },
      request: async (o) => { calls.request.push(o); return opts.request ? opts.request(o) : true; },
    },
  };
  return { chrome, data, calls };
}

function mockFetch(handler) {
  const calls = [];
  const fn = async (url, init = {}) => {
    calls.push({ url: String(url), init, body: typeof init.body === 'string' ? JSON.parse(init.body) : null });
    return handler(String(url), init);
  };
  return { fn, calls };
}

const jsonResponse = (obj, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => obj });

function setup(chromeObj, fetchFn) {
  globalThis.chrome = chromeObj;
  if (fetchFn) globalThis.fetch = fetchFn;
  lic.resetLicenseCacheForTests();
}

test.afterEach(() => {
  globalThis.fetch = realFetch;
  if (realChrome === undefined) delete globalThis.chrome; else globalThis.chrome = realChrome;
  lic.resetLicenseCacheForTests();
  setLang('en');
});

/* ------------------------------------------------------------ build + keys */

test('license-server/worker.js is up to date with src/worker.js, admin.html and commandes.html', () => {
  const src = read('license-server/src/worker.js');
  const adminHtml = read('license-server/admin.html');
  const ordersHtml = read('license-server/commandes.html');
  const adminMarker = "'__ADMIN_HTML__'";
  const ordersMarker = "'__ORDERS_HTML__'";
  assert.ok(src.includes(adminMarker));
  assert.ok(src.includes(ordersMarker));
  const expected = '// GENERATED FILE - do not edit directly.\n// Source: license-server/src/worker.js + license-server/admin.html + license-server/commandes.html\n// Rebuild: node license-server/build.mjs\n'
    + src.replace(adminMarker, () => JSON.stringify(adminHtml)).replace(ordersMarker, () => JSON.stringify(ordersHtml));
  assert.equal(read('license-server/worker.js'), expected);
});

test('license keys: client and Worker normalize the same way', () => {
  for (const normalize of [lic.normalizeKey, workerNormalizeKey, builtNormalizeKey]) {
    assert.equal(normalize(KEY), KEY);
    assert.equal(normalize(KEY.toLowerCase()), KEY);
    assert.equal(normalize('TEST-2345-6789-ABCD'), KEY);
    assert.equal(normalize('test23456789abcd'), KEY);
    assert.equal(normalize('  sf test 2345 6789 abcd  '), KEY);
    assert.equal(normalize('SF-TEST-2345-6789-ABC'), null);
    assert.equal(normalize('SF-TEST-2345-6789-ABCDE'), null);
    assert.equal(normalize('XX-TEST-2345-6789-ABCD'), null);
    assert.equal(normalize('SF-TEST-2345-6789-ABC!D'), KEY);
    for (const bad of ['', '   ', null, undefined, {}, [], true, 'SF-', 'SF-TEST-2345-6789-ABC']) assert.equal(normalize(bad), null);
  }
});

test('license keys: generated keys are canonical, unique and avoid ambiguous characters', () => {
  const seen = new Set();
  for (let i = 0; i < 80; i++) {
    const key = generateKey();
    assert.match(key, /^SF(?:-[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{4}){4}$/);
    assert.equal(workerNormalizeKey(key), key);
    assert.equal(lic.normalizeKey(key), key);
    assert.ok(!/[ILO01]/.test(key.slice(3)));
    seen.add(key);
  }
  assert.equal(seen.size, 80);
});

test('license server URL normalization only accepts http(s), https by default', () => {
  assert.equal(lic.normalizeServerUrl('stockfish-license.acct.workers.dev'), 'https://stockfish-license.acct.workers.dev');
  assert.equal(lic.normalizeServerUrl('https://stockfish-license.acct.workers.dev/admin?x=1#y'), 'https://stockfish-license.acct.workers.dev');
  assert.equal(lic.normalizeServerUrl('  HTTPS://Example.COM:443/path  '), 'https://example.com');
  assert.equal(lic.normalizeServerUrl('https://example.com:8443/x'), 'https://example.com:8443');
  assert.equal(lic.normalizeServerUrl('http://localhost:8787/admin'), 'http://localhost:8787');
  assert.equal(lic.normalizeServerUrl('http://127.0.0.1:8787'), 'http://127.0.0.1:8787');
  assert.equal(lic.normalizeServerUrl('http://example.com'), null);
  assert.equal(lic.normalizeServerUrl('ftp://example.com'), null);
  assert.equal(lic.normalizeServerUrl('https://user:pass@example.com'), null);
  assert.equal(lic.normalizeServerUrl('javascript:alert(1)'), null);
  for (const bad of ['', '   ', null, undefined, 'https://', 'not a valid url::']) assert.equal(lic.normalizeServerUrl(bad), null);
});

/* ------------------------------------------------------------ client API */

test('activateLicense validates input before any network call', async () => {
  let called = 0;
  const { chrome } = makeChrome();
  setup(chrome, async () => { called++; return jsonResponse({ valid: true }); });
  assert.equal((await lic.activateLicense({ key: '', serverUrl: 'https://x.workers.dev' })).code, 'no_key');
  assert.equal((await lic.activateLicense({ key: 'nope', serverUrl: 'https://x.workers.dev' })).code, 'invalid_key');
  assert.equal((await lic.activateLicense({ key: KEY, serverUrl: 'ftp://x' })).code, 'bad_server_url');
  assert.equal((await lic.activateLicense({})).code, 'no_key');
  assert.equal(called, 0);
});

test('activateLicense success stores the key and returns the server license details', async () => {
  const now = Date.now();
  const expiresAt = now + 86400000;
  const { chrome, data } = makeChrome();
  const { fn, calls } = mockFetch(async () => jsonResponse({
    ok: true, valid: true,
    license: { status: 'active', engine: 'lite', createdAt: now, expiresAt, maxActivations: 2, activationsUsed: 1, activatedAt: now, serverTime: now },
  }));
  setup(chrome, fn);
  const r = await lic.activateLicense({ key: KEY.toLowerCase(), serverUrl: 'stockfish-license.acct.workers.dev/admin' });
  assert.equal(r.valid, true);
  assert.equal(r.key, KEY);
  assert.equal(r.serverUrl, 'https://stockfish-license.acct.workers.dev');
  assert.equal(r.engine, 'lite');
  assert.equal(r.expiresAt, expiresAt);
  assert.equal(r.activatedAt, now);
  assert.equal(r.maxActivations, 2);
  assert.equal(r.activationsUsed, 1);
  assert.ok(Number.isFinite(r.clockSkew) && Math.abs(r.clockSkew) < 1000);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://stockfish-license.acct.workers.dev/api/activate');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.credentials, 'omit');
  assert.equal(calls[0].init.headers['Content-Type'], 'application/json');
  assert.equal(calls[0].body.key, KEY);
  assert.equal(calls[0].body.engine, 'lite');
  assert.equal(calls[0].body.extensionVersion, '1.0.0');
  assert.match(calls[0].body.installId, /^[A-Za-z0-9_-]{8,128}$/);
  const stored = data.get('license');
  assert.equal(stored.key, KEY);
  assert.equal(stored.engine, 'lite');
  assert.equal(stored.lastCode, 'valid');
  assert.equal(stored.installId, calls[0].body.installId);
  assert.equal(stored.expiresAt, expiresAt);
  assert.equal(stored.maxActivations, 2);

  // Same key validated again within 15 s: served from the in-memory cache.
  const cached = await lic.validateLicense();
  assert.equal(cached.valid, true);
  assert.equal(calls.length, 1);
  // force: true always asks the server and refreshes the stored record.
  const fresh = await lic.validateLicense({ force: true });
  assert.equal(fresh.valid, true);
  assert.equal(calls.length, 2);
  // Reactivating keeps the same stable installId.
  await lic.activateLicense({ key: KEY, serverUrl: 'https://stockfish-license.acct.workers.dev' });
  assert.equal(calls.length, 3);
  assert.equal(calls[2].body.installId, calls[0].body.installId);
});

test('failed activation reports the server code, never stores the key, and tolerates bad responses', async () => {
  const initial = { version: 1, installId: 'existing-install-01', key: '', serverUrl: '', lastCode: 'no_key' };
  const { chrome, data } = makeChrome({ license: initial });
  setup(chrome, async () => jsonResponse({ ok: false, valid: false, code: 'revoked', expiresAt: 123 }, 403));
  const r = await lic.activateLicense({ key: KEY, serverUrl: 'https://x.workers.dev' });
  assert.equal(r.valid, false);
  assert.equal(r.code, 'revoked');
  assert.equal(r.httpStatus, 403);
  assert.equal(data.get('license').key, '');

  setup(chrome, async () => ({ ok: false, status: 502, json: async () => { throw new Error('HTML error page'); } }));
  const bad = await lic.activateLicense({ key: KEY, serverUrl: 'https://x.workers.dev' });
  assert.equal(bad.valid, false);
  assert.equal(bad.code, 'bad_response');
  assert.equal(bad.httpStatus, 502);

  setup(chrome, async () => { throw new TypeError('Failed to fetch'); });
  const off = await lic.activateLicense({ key: KEY, serverUrl: 'https://x.workers.dev' });
  assert.equal(off.valid, false);
  assert.equal(off.code, 'offline');
  assert.equal(data.get('license').key, '');
});

test('engine-scoped activation sends the requested engine, stores it, and rejects cross-engine or unscoped responses', async () => {
  const now = Date.now();
  const expiresAt = now + 3600000;
  const good = (engine) => jsonResponse({
    ok: true, valid: true,
    license: { status: 'active', engine, createdAt: now, expiresAt, maxActivations: 1, activationsUsed: 1, activatedAt: now, serverTime: now },
  });
  const storedKey = (data) => (data.get('license') && data.get('license').key) || '';

  assert.deepEqual(lic.ENGINE_SCOPES, ['lite', 'full']);
  assert.equal(lic.normalizeEngine(' FULL '), 'full');
  assert.equal(lic.normalizeEngine('lite'), 'lite');
  assert.equal(lic.normalizeEngine('other'), 'lite');
  assert.equal(lic.normalizeEngine('other', null), null);
  assert.equal(lic.normalizeEngine(undefined, null), null);

  {
    const { chrome, data } = makeChrome();
    const { fn, calls } = mockFetch(async () => good('full'));
    setup(chrome, fn);
    const r = await lic.activateLicense({ key: KEY, serverUrl: 'https://lic.example.test', engine: 'full' });
    assert.equal(r.valid, true);
    assert.equal(r.engine, 'full');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].body.engine, 'full');
    assert.equal(data.get('license').engine, 'full');
    assert.equal(data.get('license').key, KEY);
  }
  {
    // A lite request must never accept a key announced for the full engine.
    const { chrome, data } = makeChrome();
    const { fn, calls } = mockFetch(async () => good('full'));
    setup(chrome, fn);
    const r = await lic.activateLicense({ key: KEY, serverUrl: 'https://lic.example.test', engine: 'lite' });
    assert.equal(r.valid, false);
    assert.equal(r.code, 'engine_mismatch');
    assert.equal(r.keyEngine, 'full');
    assert.equal(r.requestedEngine, 'lite');
    assert.equal(calls[0].body.engine, 'lite');
    assert.equal(storedKey(data), '');
  }
  {
    // A full request must never accept a key announced for the lite engine.
    const { chrome, data } = makeChrome();
    setup(chrome, mockFetch(async () => good('lite')).fn);
    const r = await lic.activateLicense({ key: KEY, serverUrl: 'https://lic.example.test', engine: 'full' });
    assert.equal(r.valid, false);
    assert.equal(r.code, 'engine_mismatch');
    assert.equal(r.keyEngine, 'lite');
    assert.equal(r.requestedEngine, 'full');
    assert.equal(storedKey(data), '');
  }
  {
    // A response without an explicit engine scope is rejected.
    const { chrome, data } = makeChrome();
    const { fn } = mockFetch(async () => jsonResponse({
      ok: true, valid: true,
      license: { status: 'active', expiresAt, serverTime: now },
    }));
    setup(chrome, fn);
    const r = await lic.activateLicense({ key: KEY, serverUrl: 'https://lic.example.test', engine: 'lite' });
    assert.equal(r.valid, false);
    assert.equal(r.code, 'bad_response');
    assert.equal(storedKey(data), '');
  }
  {
    // An unknown engine is rejected locally before any request.
    const { chrome } = makeChrome();
    let called = 0;
    setup(chrome, async () => { called++; return good('lite'); });
    const r = await lic.activateLicense({ key: KEY, serverUrl: 'https://lic.example.test', engine: 'ultra' });
    assert.equal(r.valid, false);
    assert.equal(r.code, 'bad_request');
    assert.equal(called, 0);
  }
  {
    // Server-side engine_mismatch (403) is preserved for the UI.
    const { chrome, data } = makeChrome();
    const { fn } = mockFetch(async () => jsonResponse({
      ok: false, valid: false, code: 'engine_mismatch', keyEngine: 'full', requestedEngine: 'lite', serverTime: now,
    }, 403));
    setup(chrome, fn);
    const r = await lic.activateLicense({ key: KEY, serverUrl: 'https://lic.example.test', engine: 'lite' });
    assert.equal(r.valid, false);
    assert.equal(r.code, 'engine_mismatch');
    assert.equal(r.keyEngine, 'full');
    assert.equal(r.requestedEngine, 'lite');
    assert.equal(r.httpStatus, 403);
    assert.equal(storedKey(data), '');
  }
});

test('validateLicense reports missing key, bad URL, revocations, expiry and offline failures', async () => {
  const now = Date.now();
  const base = {
    version: 1, installId: 'install-12345678', key: KEY, serverUrl: 'https://lic.example.test', engine: 'lite',
    lastCode: 'valid', expiresAt: now + 3600000, lastValidAt: now, activatedAt: now - 1000,
    maxActivations: 1, activationsUsed: 1, clockSkew: 0,
  };
  {
    const { chrome } = makeChrome();
    setup(chrome, async () => { throw new Error('no network expected'); });
    assert.equal((await lic.validateLicense()).code, 'no_key');
  }
  {
    const { chrome } = makeChrome({ license: { ...base, serverUrl: 'ftp://bad' } });
    setup(chrome, async () => { throw new Error('no network expected'); });
    assert.equal((await lic.validateLicense({ force: true })).code, 'bad_server_url');
  }
  {
    const { chrome, data } = makeChrome({ license: base });
    setup(chrome, async () => jsonResponse({ ok: false, valid: false, code: 'revoked', expiresAt: base.expiresAt }, 403));
    const r = await lic.validateLicense({ force: true });
    assert.equal(r.valid, false);
    assert.equal(r.code, 'revoked');
    assert.equal(r.key, KEY);
    assert.equal(r.expiresAt, base.expiresAt);
    assert.equal(data.get('license').lastCode, 'revoked');
    assert.equal(data.get('license').key, KEY);
    // After a failure the cache is cleared: the next call hits the server again.
    let calls = 0;
    globalThis.fetch = async () => { calls++; return jsonResponse({ valid: false, code: 'revoked' }, 403); };
    await lic.validateLicense();
    assert.equal(calls, 1);
  }
  {
    const { chrome, data } = makeChrome({ license: base });
    setup(chrome, async () => jsonResponse({ ok: false, valid: false, code: 'expired', expiresAt: now - 1000, serverTime: now }, 403));
    const r = await lic.validateLicense({ force: true });
    assert.equal(r.code, 'expired');
    assert.equal(r.expiresAt, now - 1000);
    assert.equal(data.get('license').expiresAt, now - 1000);
  }
  {
    const { chrome, data } = makeChrome({ license: base });
    setup(chrome, async () => { throw new TypeError('fetch failed'); });
    const r = await lic.validateLicense({ force: true });
    assert.equal(r.code, 'offline');
    assert.equal(r.valid, false);
    assert.equal(data.get('license').lastCode, 'offline');
    assert.equal(data.get('license').lastValidAt, base.lastValidAt);
  }
});

test('validateLicense sends the requested engine, scopes the cache and preserves a mismatched key record', async () => {
  const now = Date.now();
  const expiresAt = now + 3600000;
  const rec = {
    version: 1, installId: 'install-12345678', key: KEY, serverUrl: 'https://lic.example.test', engine: 'full',
    lastCode: 'valid', status: 'active', expiresAt, lastValidAt: now, activatedAt: now - 1000,
    maxActivations: 1, activationsUsed: 1, clockSkew: 0,
  };
  const { chrome, data } = makeChrome({ license: rec });
  const calls = [];
  setup(chrome, async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body);
    if (body.engine === 'full') {
      return jsonResponse({
        ok: true, valid: true,
        license: { status: 'active', engine: 'full', createdAt: now, expiresAt, maxActivations: 1, activationsUsed: 1, activatedAt: now - 1000, serverTime: now },
      });
    }
    return jsonResponse({ ok: false, valid: false, code: 'engine_mismatch', keyEngine: 'full', requestedEngine: body.engine, serverTime: now }, 403);
  });

  // Asking for lite with a full key: the mismatch must not erase the stored full license.
  const mismatch = await lic.validateLicense({ force: true, engine: 'lite' });
  assert.equal(mismatch.valid, false);
  assert.equal(mismatch.code, 'engine_mismatch');
  assert.equal(mismatch.keyEngine, 'full');
  assert.equal(mismatch.requestedEngine, 'lite');
  assert.equal(calls[0].engine, 'lite');
  assert.equal(data.get('license').engine, 'full');
  assert.equal(data.get('license').lastCode, 'valid');
  assert.equal(data.get('license').key, KEY);

  // The server says valid, but announces the other engine: reject without overwriting.
  lic.resetLicenseCacheForTests();
  globalThis.fetch = async (url, init) => {
    calls.push(JSON.parse(init.body));
    return jsonResponse({
      ok: true, valid: true,
      license: { status: 'active', engine: 'lite', expiresAt, serverTime: now },
    });
  };
  const wrong = await lic.validateLicense({ force: true, engine: 'full' });
  assert.equal(wrong.valid, false);
  assert.equal(wrong.code, 'engine_mismatch');
  assert.equal(wrong.keyEngine, 'lite');
  assert.equal(wrong.requestedEngine, 'full');
  assert.equal(data.get('license').lastCode, 'valid');
  assert.equal(data.get('license').engine, 'full');

  // Matching build succeeds, then is cached per engine.
  lic.resetLicenseCacheForTests();
  let fetches = 0;
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body);
    fetches++;
    if (body.engine === 'full') {
      return jsonResponse({
        ok: true, valid: true,
        license: { status: 'active', engine: 'full', createdAt: now, expiresAt, maxActivations: 1, activationsUsed: 1, activatedAt: now - 1000, serverTime: now },
      });
    }
    return jsonResponse({ ok: false, valid: false, code: 'engine_mismatch', keyEngine: 'full', requestedEngine: body.engine, serverTime: now }, 403);
  };
  const ok = await lic.validateLicense({ force: true, engine: 'full' });
  assert.equal(ok.valid, true);
  assert.equal(ok.engine, 'full');
  assert.equal(fetches, 1);
  const cached = await lic.validateLicense({ engine: 'full' });
  assert.equal(cached.valid, true);
  assert.equal(fetches, 1);
  // Switching build must ask the server again: the cache entry is scoped to the engine.
  const otherBuild = await lic.validateLicense({ engine: 'lite' });
  assert.equal(otherBuild.valid, false);
  assert.equal(otherBuild.code, 'engine_mismatch');
  assert.equal(fetches, 2);
  assert.equal(calls[calls.length - 1].engine, 'lite');
});

test('getStoredSummary / getStoredConfig / removeLicenseKey work from local storage', async () => {
  const now = Date.now();
  {
    const { chrome, data } = makeChrome();
    setup(chrome);
    const rec = await lic.getRecord();
    assert.match(rec.installId, /^[A-Za-z0-9_-]{8,128}$/);
    assert.equal(data.get('license').installId, rec.installId);
    assert.equal((await lic.getStoredSummary()).code, 'no_key');
    assert.deepEqual(await lic.getStoredConfig(), { key: '', serverUrl: lic.normalizeServerUrl(lic.LICENSE_SERVER_URL) || '', installId: rec.installId });
  }
  const rec = {
    version: 1, installId: 'install-abcdefgh', key: KEY, serverUrl: 'https://lic.example.test/admin', engine: 'lite',
    lastCode: 'valid', expiresAt: now + 60000, lastValidAt: now, activatedAt: now - 1000,
    maxActivations: 0, activationsUsed: 3, clockSkew: 0,
  };
  {
    const { chrome, data } = makeChrome({ license: rec });
    setup(chrome);
    const sum = await lic.getStoredSummary();
    assert.equal(sum.valid, true);
    assert.equal(sum.code, 'valid');
    assert.equal(sum.engine, 'lite');
    assert.equal(sum.serverUrl, 'https://lic.example.test');
    assert.deepEqual(await lic.getStoredConfig(), { key: KEY, serverUrl: 'https://lic.example.test', installId: rec.installId });
    // Server clock behind this device: a key still valid on the server is not expired locally.
    data.set('license', { ...rec, expiresAt: now - 5, clockSkew: -60000 });
    const skewed = await lic.getStoredSummary();
    assert.equal(skewed.valid, true);
    data.set('license', { ...rec, expiresAt: now - 5, clockSkew: 0 });
    assert.equal((await lic.getStoredSummary()).code, 'expired');
    data.set('license', { ...rec, lastCode: 'unknown' });
    assert.equal((await lic.getStoredSummary()).code, 'checking');
    await lic.removeLicenseKey();
    const after = await lic.getStoredSummary();
    assert.equal(after.valid, false);
    assert.equal(after.code, 'no_key');
    assert.equal(data.get('license').installId, rec.installId);
    assert.equal(data.get('license').key, '');
  }
});

test('ensureServerPermission contains/requests the exact Worker origin', async () => {
  {
    const { chrome, calls } = makeChrome({}, { contains: () => false, request: () => true });
    setup(chrome);
    assert.equal(await lic.ensureServerPermission('https://stockfish-license.acct.workers.dev/admin'), true);
    assert.deepEqual(calls.contains[0].origins, ['https://stockfish-license.acct.workers.dev/*']);
    assert.deepEqual(calls.request[0].origins, ['https://stockfish-license.acct.workers.dev/*']);
  }
  {
    const { chrome, calls } = makeChrome({}, { contains: () => true });
    setup(chrome);
    assert.equal(await lic.ensureServerPermission('stockfish-license.acct.workers.dev'), true);
    assert.equal(calls.contains.length, 1);
    assert.equal(calls.request.length, 0);
  }
  {
    const { chrome } = makeChrome({}, { contains: () => false, request: () => false });
    setup(chrome);
    assert.equal(await lic.ensureServerPermission('https://lic.example.com'), false);
  }
  {
    const { chrome } = makeChrome({}, { contains: () => { throw new Error('bad permission'); } });
    setup(chrome);
    assert.equal(await lic.ensureServerPermission('https://lic.example.com'), false);
  }
  {
    const { chrome, calls } = makeChrome();
    delete chrome.permissions;
    setup(chrome);
    assert.equal(await lic.ensureServerPermission('https://lic.example.com'), true);
    assert.equal(calls.contains.length, 0);
  }
  {
    const { chrome } = makeChrome();
    setup(chrome);
    assert.equal(await lic.ensureServerPermission('ftp://bad'), false);
  }
  {
    delete globalThis.chrome;
    lic.resetLicenseCacheForTests();
    assert.equal(await lic.ensureServerPermission('https://lic.example.com'), true);
  }
});

/* ------------------------------------------------------------ engine gate */

test('requireValidLicense and the engine throw LicenseError before loading Stockfish', async () => {
  const now = Date.now();
  const { chrome } = makeChrome();
  setup(chrome, async () => { throw new Error('network should not be called without a key'); });
  await assert.rejects(lic.requireValidLicense(), (e) => e.name === 'LicenseError' && e.code === 'no_key');
  await assert.rejects(startEngine({}, 'https://ext.test/'), (e) => e.name === 'LicenseError' && e.code === 'no_key');
  let created = false;
  const eng = new StockfishEngine({ url: 'https://ext.test/engine/stockfish.js', workerFactory: () => { created = true; return {}; } });
  await assert.rejects(eng.init(), (e) => e.name === 'LicenseError' && e.code === 'no_key');
  assert.equal(created, false);

  // Valid key: requireValidLicense resolves.
  const { chrome: c2 } = makeChrome({
    license: {
      version: 1, installId: 'install-12345678', key: KEY, serverUrl: 'https://lic.example.test', engine: 'lite',
      lastCode: 'valid', expiresAt: now + 3600000, lastValidAt: now, clockSkew: 0,
    },
  });
  setup(c2, async () => jsonResponse({
    ok: true, valid: true,
    license: { status: 'active', engine: 'lite', expiresAt: now + 3600000, maxActivations: 1, activationsUsed: 1, serverTime: now },
  }));
  const ok = await lic.requireValidLicense();
  assert.equal(ok.valid, true);
  assert.equal(ok.key, KEY);
  assert.equal(ok.engine, 'lite');

  // Revoked during validation: the engine still refuses to start.
  setup(c2, async () => jsonResponse({ valid: false, code: 'revoked' }, 403));
  lic.resetLicenseCacheForTests();
  await assert.rejects(lic.requireValidLicense(), (e) => e.name === 'LicenseError' && e.code === 'revoked');
});

test('outside the extension the license client is a no-op pass-through scoped to the build', async () => {
  delete globalThis.chrome;
  lic.resetLicenseCacheForTests();
  assert.deepEqual(await lic.validateLicense(), { valid: true, code: 'valid', test: true, engine: 'lite' });
  assert.deepEqual(await lic.requireValidLicense(), { valid: true, code: 'valid', test: true, engine: 'lite' });
  assert.deepEqual(await lic.validateLicense({ engine: 'full' }), { valid: true, code: 'valid', test: true, engine: 'full' });
  assert.deepEqual(await lic.requireValidLicense('full'), { valid: true, code: 'valid', test: true, engine: 'full' });
  try {
    await assert.rejects(lic.requireValidLicense('other'), (e) => e.name === 'LicenseError' && e.code === 'bad_request');
    await assert.rejects(lic.requireValidLicense({}), (e) => e.name === 'LicenseError' && e.code === 'bad_request');
  } finally {
    setup(makeChrome().chrome);
  }
});

test('locateEngineFiles and startEngine never fall back to the other build', async () => {
  const now = Date.now();
  const expiresAt = now + 3600000;
  const files = new Set(['engine/engine.json', 'engine/stockfish.js', 'engine/stockfish.wasm', 'engine/stockfish-full.js']);
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.endsWith('engine/engine.json')) {
      return {
        ok: true,
        json: async () => ({
          lite: { js: 'stockfish.js', wasm: 'stockfish.wasm' },
          full: { js: 'stockfish-full.js', wasm: 'stockfish-full.wasm' },
        }),
      };
    }
    return { ok: files.has(u.replace('https://ext.test/', '')), body: { cancel() {} } };
  };
  const strict = await locateEngineFiles('https://ext.test/', 'full');
  assert.equal(strict.ok, false);
  assert.deepEqual(strict.report.map((r) => r.build), ['full']);
  assert.equal(strict.report[0].hasJs, true);
  assert.equal(strict.report[0].hasWasm, false);
  const fallback = await locateEngineFiles('https://ext.test/', 'full', { allowFallback: true });
  assert.equal(fallback.ok, true);
  assert.equal(fallback.chosen.build, 'lite');
  assert.equal(fallback.usedFallback, true);
  assert.deepEqual(fallback.report.map((r) => r.build), ['full', 'lite']);

  const { chrome } = makeChrome({
    license: {
      version: 1, installId: 'install-12345678', key: KEY, serverUrl: 'https://lic.example.test', engine: 'full',
      lastCode: 'valid', expiresAt, lastValidAt: now, activatedAt: now - 1000,
      maxActivations: 1, activationsUsed: 1, clockSkew: 0,
    },
  });
  const bodies = [];
  const engineFetches = [];
  setup(chrome, async (url, init) => {
    const u = String(url);
    if (u.endsWith('/api/activate')) {
      const body = JSON.parse(init.body);
      bodies.push(body);
      if (body.engine === 'full') {
        return jsonResponse({
          ok: true, valid: true,
          license: { status: 'active', engine: 'full', expiresAt, maxActivations: 1, activationsUsed: 1, activatedAt: now - 1000, serverTime: now },
        });
      }
      return jsonResponse({ ok: false, valid: false, code: 'engine_mismatch', keyEngine: 'full', requestedEngine: body.engine, serverTime: now }, 403);
    }
    engineFetches.push(u);
    if (u.endsWith('engine/engine.json')) {
      return jsonResponse({
        lite: { js: 'stockfish.js', wasm: 'stockfish.wasm' },
        full: { js: 'stockfish-full.js', wasm: 'stockfish-full.wasm' },
      });
    }
    return { ok: false, body: { cancel() {} } };
  });

  // Full build only: lite files are present, but they must never be used as a fallback.
  await assert.rejects(
    startEngine({ engineBuild: 'full' }, 'https://ext.test/'),
    (e) => e.name === 'EngineSetupError' && e.code === 'NO_ENGINE_FILES' && e.report.length === 1 && e.report[0].build === 'full',
  );
  assert.ok(bodies.some((b) => b.engine === 'full'));
  assert.ok(engineFetches.some((u) => u.endsWith('engine/stockfish-full.js')));
  assert.ok(engineFetches.some((u) => u.endsWith('engine/stockfish-full.wasm')));
  assert.ok(engineFetches.every((u) => !u.endsWith('engine/stockfish.js') && !u.endsWith('engine/stockfish.wasm')));

  // Lite build with a full key: refused before any engine file lookup.
  const before = engineFetches.length;
  await assert.rejects(
    startEngine({ engineBuild: 'lite' }, 'https://ext.test/'),
    (e) => e.name === 'LicenseError' && e.code === 'engine_mismatch' && e.keyEngine === 'full' && e.requestedEngine === 'lite',
  );
  assert.equal(engineFetches.length, before);
});

/* ------------------------------------------------------------ UI helpers + gate */

test('license UI helpers format status, reasons and details in both languages', () => {
  setLang('en');
  assert.equal(maskKey(KEY), 'SF-TEST-••••-••••-ABCD');
  assert.equal(maskKey('short'), 'short');
  assert.equal(maskKey(''), '');
  assert.equal(licenseStatusLabel({ valid: true }), 'License active');
  assert.equal(licenseStatusLabel({ valid: false, code: 'no_key' }), 'No license');
  assert.equal(licenseStatusLabel({ valid: false, code: 'expired' }), 'License expired');
  assert.equal(licenseStatusLabel({ valid: false, code: 'revoked' }), 'License revoked');
  assert.equal(licenseStatusLabel({ valid: false, code: 'activation_limit' }), 'Device limit reached');
  assert.equal(licenseStatusLabel({ valid: false, code: 'offline' }), 'Server unreachable');
  assert.equal(licenseStatusLabel({ valid: false, code: 'server_error' }), 'Server error');
  assert.equal(licenseStatusLabel({ valid: false, code: 'bad_response' }), 'Server error');
  assert.equal(licenseStatusLabel({ valid: false, code: 'engine_mismatch' }), 'Wrong engine key');
  assert.equal(engineLabel('lite'), 'Lite');
  assert.equal(engineLabel('full'), 'Full');
  assert.equal(engineLabel(undefined), 'Lite');
  assert.equal(
    licenseReason('engine_mismatch', { keyEngine: 'full', requestedEngine: 'lite' }),
    'This key is for the Full engine and cannot unlock the Lite engine. Select the matching build in Settings or use the matching key.',
  );
  assert.match(licenseSummaryText({ valid: true, engine: 'full', expiresAt: Date.UTC(2026, 5, 1, 12, 0) }), /^License active \(Full\) · expires /);
  assert.ok(licenseDetailsText({ key: KEY, engine: 'full', expiresAt: Date.UTC(2026, 5, 1, 12, 0) }).startsWith('Key for: Full engine · '));
  assert.equal(licenseStatusLabel({ valid: false, code: 'checking' }), 'Checking license…');
  assert.equal(licenseStatusLabel({ valid: false, code: 'weird' }), 'Invalid license');
  assert.equal(licenseStatusLabel(null), 'Invalid license');

  assert.equal(licenseReason('no_key'), 'Enter a license key.');
  assert.equal(licenseReason('invalid_key'), 'Invalid key. Check the key and the server address.');
  assert.equal(licenseReason('revoked'), 'This key was revoked by the administrator.');
  assert.equal(licenseReason('expired'), 'This license has expired.');
  const exp = licenseReason('expired', { expiresAt: Date.UTC(2026, 0, 2, 12, 0) });
  assert.match(exp, /^License expired on .*2026.*\.$/);
  assert.ok(!exp.includes('{date}'));
  assert.equal(licenseReason('activation_limit'), 'This key has reached its maximum number of devices.');
  assert.equal(licenseReason('offline'), 'License server unreachable. Check your internet connection and try again.');
  assert.equal(licenseReason('bad_server_url'), 'Invalid server address. Example: https://stockfish-license.your-account.workers.dev');
  assert.equal(licenseReason('bad_response'), 'Unexpected response from the license server. Check the Worker address.');
  assert.equal(licenseReason('no_server'), 'Enter the license server address.');
  assert.equal(licenseReason('server_error'), 'License server error. Try again later or contact the administrator.');
  assert.equal(licenseReason('permission'), 'The extension is not allowed to contact this server. Allow access or check the address.');
  assert.equal(licenseReason('anything_else'), 'Invalid key. Check the key and the server address.');
  assert.equal(licenseErrorText({ valid: false, code: 'revoked' }), 'This key was revoked by the administrator.');
  assert.equal(licenseErrorText('expired'), 'This license has expired.');
  assert.equal(licenseErrorText(null), 'Invalid key. Check the key and the server address.');

  const summary = licenseSummaryText({ valid: true, expiresAt: Date.UTC(2026, 5, 1, 12, 0) });
  assert.match(summary, /^License active · expires .*2026/);
  assert.equal(licenseSummaryText(null), 'Checking license…');
  const bad = licenseSummaryText({ valid: false, code: 'revoked' });
  assert.equal(bad, 'License revoked — This key was revoked by the administrator.');
  assert.equal(licenseDetailsText(null), '');
  assert.equal(licenseDetailsText({ valid: false, code: 'no_key' }), '');
  const details = licenseDetailsText({ key: KEY, expiresAt: Date.UTC(2026, 5, 1, 12, 0), maxActivations: 0, activationsUsed: 2 });
  assert.ok(details.includes('Expires ') && details.includes('2 device(s), unlimited') && details.includes('SF-TEST-••••-••••-ABCD'));
  const limited = licenseDetailsText({ key: KEY, expiresAt: Date.UTC(2026, 5, 1, 12, 0), maxActivations: 3, activationsUsed: 2 });
  assert.ok(limited.includes('2 / 3 device(s)'));
  assert.match(formatLicenseDate(Date.UTC(2026, 0, 2, 12, 0)), /2026/);
  assert.equal(formatLicenseDate(0), '–');

  setLang('fr');
  assert.equal(licenseStatusLabel({ valid: true }), 'Licence active');
  assert.equal(licenseStatusLabel({ valid: false, code: 'no_key' }), 'Aucune licence');
  assert.match(licenseReason('expired', { expiresAt: Date.UTC(2026, 0, 2, 12, 0) }), /^Licence expirée le .*2026/);
  assert.ok(licenseSummaryText({ valid: true, expiresAt: Date.UTC(2026, 5, 1, 12, 0) }).startsWith('Licence active · expire le'));
  assert.ok(licenseDetailsText({ key: KEY, expiresAt: Date.UTC(2026, 5, 1, 12, 0), maxActivations: 2, activationsUsed: 1 }).includes('1 / 2 appareil(s)'));
  assert.equal(engineLabel('full'), 'Complet');
  assert.equal(engineLabel('lite'), 'Lite');
  assert.equal(licenseStatusLabel({ valid: false, code: 'engine_mismatch' }), 'Clé pour un autre moteur');
  assert.match(licenseReason('engine_mismatch', { keyEngine: 'full', requestedEngine: 'lite' }), /moteur Complet.*moteur Lite/);
  assert.ok(licenseSummaryText({ valid: true, engine: 'full', expiresAt: Date.UTC(2026, 5, 1, 12, 0) }).startsWith('Licence active (Complet) · expire le'));
  assert.ok(licenseDetailsText({ key: KEY, engine: 'full' }).startsWith('Clé pour : moteur Complet'));
});

test('LicenseGate: init, requireValid and status callbacks work without opening the dialog when asked not to', async () => {
  const { chrome } = makeChrome();
  setup(chrome, async () => { throw new Error('no network expected'); });
  const seen = [];
  const gate = new LicenseGate({ onStatus: (r) => seen.push(r) });
  gate._mount = () => {};
  let opened = 0;
  gate._openModal = async () => { opened++; return { valid: true, code: 'valid' }; };
  await gate.init();
  assert.equal(gate.summary().valid, false);
  assert.equal(gate.summary().code, 'no_key');
  assert.equal((await gate.checkOnStart({ prompt: false })).code, 'no_key');
  assert.equal(opened, 0);
  assert.equal(await gate.requireValid({ open: false }), null);
  assert.equal(opened, 0);
  const viaDialog = await gate.requireValid({ open: true });
  assert.equal(opened, 1);
  assert.equal(viaDialog.valid, true);
  assert.equal(gate.summary().code, 'no_key');
  assert.ok(seen.length >= 3);
  gate.stop();
});

test('LicenseGate: offline grace keeps a validated session alive, then locks; expiry always wins', async () => {
  const now = Date.now();
  const rec = {
    version: 1, installId: 'install-12345678', key: KEY, serverUrl: 'https://lic.example.test',
    lastCode: 'valid', expiresAt: now + 3600000, lastValidAt: now - 60000, activatedAt: now - 1000,
    maxActivations: 1, activationsUsed: 1, clockSkew: 0,
  };
  const { chrome, data } = makeChrome({ license: rec });
  setup(chrome, async () => { throw new TypeError('offline'); });
  const locked = [];
  const gate = new LicenseGate({ onLock: (r) => locked.push(r) });
  gate._mount = () => {};
  gate._openModal = async () => ({ valid: false });
  try {
    gate._markValid({ valid: true, key: KEY, expiresAt: rec.expiresAt, clockSkew: 0 });
    await gate._tick();
    assert.equal(locked.length, 0);
    assert.equal(gate.summary().valid, true);
    assert.equal(gate.summary().key, KEY);

    // Menus: after 5 minutes without a successful check, the session locks.
    data.set('license', { ...rec, lastValidAt: now - lic.OFFLINE_GRACE_MS - 1000 });
    await gate._tick();
    assert.equal(locked.length, 1);
    assert.equal(locked[0].code, 'offline');
    assert.equal(gate.summary().valid, false);
    assert.equal(gate.summary().code, 'offline');

    // Even within the grace window, an expired license locks immediately.
    locked.length = 0;
    data.set('license', { ...rec, lastValidAt: now - 1000, expiresAt: now - 1000 });
    gate._markValid({ valid: true, key: KEY, expiresAt: now - 1000, clockSkew: 0 });
    await gate._tick();
    assert.equal(locked.length, 1);
    assert.equal(locked[0].code, 'expired');
    assert.equal(gate.summary().code, 'expired');
  } finally {
    gate.stop();
  }
});

test('LicenseGate: the local expiry timer locks the session at expiresAt', async () => {
  const { chrome } = makeChrome();
  setup(chrome, async () => { throw new TypeError('offline'); });
  const locked = [];
  const gate = new LicenseGate({ onLock: (r) => locked.push(r) });
  gate._mount = () => {};
  gate._openModal = async () => ({ valid: false });
  try {
    gate._markValid({ valid: true, key: KEY, expiresAt: Date.now() + 30, clockSkew: 0 });
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(locked.length, 1);
    assert.equal(locked[0].code, 'expired');
    assert.equal(gate.summary().valid, false);
  } finally {
    gate.stop();
  }
});

/* ------------------------------------------------------------ Worker */

test('worker: duration/activation payload validation and status classification', () => {
  assert.equal(DURATION_MIN_SECONDS, 60);
  assert.equal(DURATION_MAX_SECONDS, 10 * 365 * 24 * 3600);
  assert.equal(MAX_ACTIVATIONS_LIMIT, 10000);

  assert.equal(validateCreatePayload(null).ok, false);
  assert.equal(validateCreatePayload([]).ok, false);
  assert.equal(validateCreatePayload('x').ok, false);
  assert.equal(validateCreatePayload({}).ok, false);
  assert.equal(validateCreatePayload({ durationSeconds: 59 }).ok, false);
  assert.equal(validateCreatePayload({ durationSeconds: DURATION_MIN_SECONDS }).ok, true);
  assert.equal(validateCreatePayload({ durationSeconds: DURATION_MAX_SECONDS }).ok, true);
  assert.equal(validateCreatePayload({ durationSeconds: DURATION_MAX_SECONDS + 1 }).ok, false);
  assert.equal(validateCreatePayload({ durationSeconds: '3600.5' }).ok, false);
  assert.equal(validateCreatePayload({ durationSeconds: 'abc' }).ok, false);
  assert.deepEqual(validateCreatePayload({ durationSeconds: 3600 }).value, { durationSeconds: 3600, maxActivations: 1, note: '', engine: 'lite' });
  assert.deepEqual(validateCreatePayload({ durationSeconds: 3600, engine: ' FULL ' }).value, { durationSeconds: 3600, maxActivations: 1, note: '', engine: 'full' });
  assert.equal(validateCreatePayload({ durationSeconds: 3600, engine: 'lite' }).value.engine, 'lite');
  assert.equal(validateCreatePayload({ durationSeconds: 3600, engine: '' }).value.engine, 'lite');
  assert.equal(validateCreatePayload({ durationSeconds: 3600, engine: null }).value.engine, 'lite');
  assert.equal(validateCreatePayload({ durationSeconds: 3600, engine: 'ultra' }).ok, false);
  assert.equal(validateCreatePayload({ durationSeconds: 3600, engine: 1 }).ok, false);
  assert.deepEqual(WORKER_ENGINE_SCOPES, ['lite', 'full']);
  assert.equal(parseEngine(' lite '), 'lite');
  assert.equal(parseEngine('FULL'), 'full');
  assert.equal(parseEngine(''), null);
  assert.equal(parseEngine(null), null);
  assert.equal(parseEngine(2), null);
  assert.equal(validateCreatePayload({ durationSeconds: 3600, maxActivations: 0 }).value.maxActivations, 0);
  assert.equal(validateCreatePayload({ durationSeconds: 3600, maxActivations: MAX_ACTIVATIONS_LIMIT }).ok, true);
  assert.equal(validateCreatePayload({ durationSeconds: 3600, maxActivations: MAX_ACTIVATIONS_LIMIT + 1 }).ok, false);
  assert.equal(validateCreatePayload({ durationSeconds: 3600, maxActivations: -1 }).ok, false);
  assert.equal(validateCreatePayload({ durationSeconds: 3600, maxActivations: 1.5 }).ok, false);
  const noted = validateCreatePayload({ durationSeconds: 3600, note: '  hello ' + 'x'.repeat(300) });
  assert.equal(noted.ok, true);
  assert.equal(noted.value.note.length, 160);
  assert.ok(noted.value.note.startsWith('hello'));
  assert.equal(validateCreatePayload({ durationSeconds: 3600, note: 42 }).ok, false);
  assert.equal(validateCreatePayload({ durationSeconds: 3600, note: null }).value.note, '');

  assert.equal(classifyLicense({ expires_at: 2000, revoked_at: null }, 1000), 'active');
  assert.equal(classifyLicense({ expires_at: 1000, revoked_at: null }, 1000), 'expired');
  assert.equal(classifyLicense({ expires_at: 500, revoked_at: null }, 1000), 'expired');
  assert.equal(classifyLicense({ expires_at: 500, revoked_at: 900 }, 1000), 'revoked');
  assert.equal(classifyLicense({ expires_at: 2000, revoked_at: 900 }, 1000), 'revoked');

  assert.equal(isAdminTokenConfigured({}), false);
  assert.equal(isAdminTokenConfigured({ ADMIN_TOKEN: '' }), false);
  assert.equal(isAdminTokenConfigured({ ADMIN_TOKEN: 'too-short-1234' }), false);
  assert.equal(isAdminTokenConfigured({ ADMIN_TOKEN: '1234567890abcdef' }), true);
});

test('order payload validation: accepts known plans, normalizes, rejects bad refs/emails/plans/pseudos', () => {
  const jour = validateOrderPayload({ ref: 'CMD-20261226-AB12', pseudo: '  MonPseudo  ', email: '  Client@Example.FR ', planId: 'jour' });
  assert.equal(jour.ok, true);
  assert.equal(jour.value.ref, 'CMD-20261226-AB12');
  assert.equal(jour.value.pseudo, 'MonPseudo');
  assert.equal(jour.value.email, 'client@example.fr');
  assert.equal(jour.value.planId, 'jour');
  assert.equal(jour.value.addon, false);
  assert.equal(jour.value.plan.name, 'Pass 24 h');
  assert.equal(jour.value.plan.durationLabel, '24 heures');
  assert.equal(jour.value.totalCents, 199);

  const semaine = validateOrderPayload({ ref: ' cmd-20261226-cd34 ', pseudo: 'Alice', email: 'A@B.FR', planId: ' SEMAINE ', addon: true, totalCents: 1 });
  assert.equal(semaine.ok, true);
  assert.equal(semaine.value.ref, 'CMD-20261226-CD34');
  assert.equal(semaine.value.pseudo, 'Alice');
  assert.equal(semaine.value.planId, 'semaine');
  assert.equal(semaine.value.addon, true);
  assert.equal(semaine.value.totalCents, 1399);
  assert.equal(semaine.value.plan.name, 'Pass Semaine');
  assert.equal(semaine.value.plan.durationLabel, '7 jours');

  assert.equal(validateOrderPayload({ ref: 'CMD-20261226-EF56', pseudo: 'xX', email: 'a@b.fr', planId: 'mois' }).value.totalCents, 2500);
  assert.equal(validateOrderPayload({ ref: 'CMD-20261226-GH78', pseudo: 'ok', email: 'a@b.fr', planId: 'an', addon: true }).value.totalCents, 7200);

  const base = { ref: 'CMD-20261226-AB12', pseudo: 'Player1', email: 'a@b.fr', planId: 'jour' };
  for (const bad of [
    null, [], 'x', {},
    { ...base, ref: 'CMD-20261226-AB1' },
    { ...base, ref: 'CMD-20261226-AB123' },
    { ...base, ref: 'XYZ-20261226-AB12' },
    { ...base, ref: 'CMD-20261326-AB12' },
    { ...base, ref: 'CMD-20260230-AB12' },
    { ...base, pseudo: '' },
    { ...base, pseudo: 'a' },
    { ...base, pseudo: 'x'.repeat(41) },
    { ...base, pseudo: 'bad\nname' },
    { ...base, email: 'not-an-email' },
    { ...base, email: 'a@b' },
    { ...base, email: 'a b@c.fr' },
    { ...base, planId: 'gratuit' },
    { ...base, planId: '' },
    { ...base, addon: 1 },
    { ...base, addon: 'true' },
  ]) {
    assert.equal(validateOrderPayload(bad).ok, false, JSON.stringify(bad));
  }
});

function d1FromSqlite(db) {
  return {
    prepare(sql) {
      let params = [];
      const st = {
        bind(...p) { params = p; return st; },
        async first() { const row = db.prepare(sql).get(...params); return row === undefined ? null : row; },
        async all() { return { results: db.prepare(sql).all(...params) }; },
        async run() { const r = db.prepare(sql).run(...params); return { success: true, meta: { changes: Number(r.changes) } }; },
      };
      return st;
    },
  };
}

test('worker + D1: create, activate, device limits, revoke, reset, list and delete', { skip: !DatabaseSync && 'node:sqlite unavailable (Node < 22.5)' }, async () => {
  const db = new DatabaseSync(':memory:');
  db.exec(read('license-server/schema.sql'));
  const env = { DB: d1FromSqlite(db), ADMIN_TOKEN: 'admin-token-0123456789abcdef' };
  const call = async (method, urlPath, { body, raw, token, headers = {} } = {}) => {
    const reqHeaders = { ...headers };
    if (token) reqHeaders.Authorization = 'Bearer ' + token;
    if (body !== undefined || raw !== undefined) reqHeaders['Content-Type'] = 'application/json';
    const req = new Request('https://stockfish-license.test' + urlPath, {
      method, headers: reqHeaders, body: raw !== undefined ? raw : body !== undefined ? JSON.stringify(body) : undefined,
    });
    const res = await builtWorker.fetch(req, env);
    let data = null;
    try { data = await res.json(); } catch { data = null; }
    return { status: res.status, headers: res.headers, data };
  };

  const health = await call('GET', '/api/health');
  assert.equal(health.status, 200);
  assert.equal(health.data.ok, true);
  assert.equal(health.data.database, 'ready');
  assert.equal(health.data.admin, '/admin');

  // Admin authentication.
  assert.equal((await call('GET', '/api/admin/overview')).status, 401);
  assert.equal((await call('GET', '/api/admin/overview', { token: 'wrong-token-1234567890' })).status, 401);
  const overview0 = await call('GET', '/api/admin/overview', { token: env.ADMIN_TOKEN });
  assert.equal(overview0.status, 200);
  assert.deepEqual(overview0.data.stats, { total: 0, active: 0, expired: 0, revoked: 0, activations: 0 });

  // Create a single-device, one-hour key.
  const before = Date.now();
  const created = await call('POST', '/api/admin/licenses', { token: env.ADMIN_TOKEN, body: { durationSeconds: 3600, maxActivations: 1, note: 'Client A' } });
  const after = Date.now();
  assert.equal(created.status, 201);
  assert.equal(created.data.ok, true);
  const key = created.data.license.key;
  const id = created.data.license.id;
  assert.match(key, /^SF(-[A-HJ-NP-Z2-9]{4}){4}$/);
  assert.equal(workerNormalizeKey(key), key);
  assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.ok(created.data.license.expiresAt >= before + 3600 * 1000 && created.data.license.expiresAt <= after + 3600 * 1000);
  assert.equal(created.data.license.durationSeconds, 3600);
  assert.equal(created.data.license.maxActivations, 1);
  assert.equal(created.data.license.note, 'Client A');
  assert.equal(created.data.license.engine, 'lite');

  const badDuration = await call('POST', '/api/admin/licenses', { token: env.ADMIN_TOKEN, body: { durationSeconds: 10 } });
  assert.equal(badDuration.status, 400);
  assert.match(badDuration.data.error, /Durée invalide/);
  const badEngine = await call('POST', '/api/admin/licenses', { token: env.ADMIN_TOKEN, body: { durationSeconds: 3600, engine: 'turbo' } });
  assert.equal(badEngine.status, 400);
  assert.match(badEngine.data.error, /Moteur invalide/);
  assert.equal((await call('POST', '/api/admin/licenses', { token: env.ADMIN_TOKEN, body: { durationSeconds: 3600, maxActivations: -1 } })).status, 400);
  assert.equal((await call('POST', '/api/admin/licenses', { token: env.ADMIN_TOKEN, raw: '{oops' })).status, 400);

  // First activation consumes the single slot; the same device stays free afterwards.
  const a1 = await call('POST', '/api/activate', { body: { key, installId: 'install-0001-abcd' } });
  assert.equal(a1.status, 200);
  assert.equal(a1.headers.get('access-control-allow-origin'), '*');
  assert.equal(a1.headers.get('cache-control'), 'no-store');
  assert.equal(a1.data.valid, true);
  assert.equal(a1.data.license.status, 'active');
  assert.equal(a1.data.license.engine, 'lite');
  assert.equal(a1.data.license.expiresAt, created.data.license.expiresAt);
  assert.equal(a1.data.license.maxActivations, 1);
  assert.equal(a1.data.license.activationsUsed, 1);
  assert.ok(a1.data.license.activatedAt > 0);
  const a2 = await call('POST', '/api/activate', { body: { key: key.toLowerCase(), installId: 'install-0001-abcd' } });
  assert.equal(a2.status, 200);
  assert.equal(a2.data.valid, true);
  assert.equal(a2.data.license.activationsUsed, 1);
  assert.equal(a2.data.license.activatedAt, a1.data.license.activatedAt);

  const a3 = await call('POST', '/api/activate', { body: { key, installId: 'install-0002-abcd' } });
  assert.equal(a3.status, 403);
  assert.equal(a3.data.valid, false);
  assert.equal(a3.data.code, 'activation_limit');
  assert.equal(a3.data.activationsUsed, 1);
  assert.equal(a3.data.maxActivations, 1);

  assert.equal((await call('POST', '/api/activate', { body: { key, installId: 'short' } })).data.code, 'invalid_install_id');
  assert.equal((await call('POST', '/api/activate', { body: { key: 'SF-AAAA-AAAA-AAAA-AAAA', installId: 'install-0001-abcd' } })).data.code, 'invalid_key');
  assert.equal((await call('POST', '/api/activate', { body: { key: 'garbage', installId: 'install-0001-abcd' } })).data.code, 'invalid_key');
  assert.equal((await call('POST', '/api/activate', { raw: '{oops' })).data.code, 'bad_request');
  const preflight = await call('OPTIONS', '/api/activate');
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), '*');
  const wrongMethod = await call('GET', '/api/activate');
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.data.code, 'method_not_allowed');

  // List, filter and search.
  const list1 = await call('GET', '/api/admin/licenses?status=active', { token: env.ADMIN_TOKEN });
  assert.equal(list1.status, 200);
  assert.equal(list1.data.total, 1);
  assert.equal(list1.data.items.length, 1);
  const item = list1.data.items[0];
  assert.equal(item.id, id);
  assert.equal(item.key, key);
  assert.equal(item.note, 'Client A');
  assert.equal(item.engine, 'lite');
  assert.equal(item.status, 'active');
  assert.equal(item.activationsUsed, 1);
  assert.equal(item.activatedAt, a1.data.license.activatedAt);
  assert.ok(item.lastSeenAt >= item.activatedAt);
  assert.deepEqual(item.activations.map((a) => a.installId), ['install-0001-abcd']);
  assert.equal((await call('GET', '/api/admin/licenses?q=client%20a', { token: env.ADMIN_TOKEN })).data.total, 1);
  assert.equal((await call('GET', '/api/admin/licenses?q=zzz', { token: env.ADMIN_TOKEN })).data.total, 0);
  assert.equal((await call('GET', '/api/admin/licenses?status=expired', { token: env.ADMIN_TOKEN })).data.total, 0);

  // Freeing devices lets a new device activate.
  const reset = await call('POST', `/api/admin/licenses/${id}/reset-activations`, { token: env.ADMIN_TOKEN });
  assert.equal(reset.status, 200);
  assert.equal(reset.data.freed, 1);
  const a4 = await call('POST', '/api/activate', { body: { key, installId: 'install-0002-abcd' } });
  assert.equal(a4.status, 200);
  assert.equal(a4.data.valid, true);
  assert.equal(a4.data.license.activationsUsed, 1);

  // Revocation blocks the key immediately and can be undone.
  const revoked = await call('POST', `/api/admin/licenses/${id}/revoke`, { token: env.ADMIN_TOKEN, body: { revoked: true } });
  assert.equal(revoked.status, 200);
  assert.equal(revoked.data.status, 'revoked');
  assert.ok(revoked.data.revokedAt > 0);
  const a5 = await call('POST', '/api/activate', { body: { key, installId: 'install-0002-abcd' } });
  assert.equal(a5.status, 403);
  assert.equal(a5.data.code, 'revoked');
  assert.equal((await call('GET', '/api/admin/licenses?status=revoked', { token: env.ADMIN_TOKEN })).data.total, 1);
  assert.equal((await call('GET', '/api/admin/licenses?status=active', { token: env.ADMIN_TOKEN })).data.total, 0);
  const unrevoked = await call('POST', `/api/admin/licenses/${id}/revoke`, { token: env.ADMIN_TOKEN, body: { revoked: false } });
  assert.equal(unrevoked.data.status, 'active');
  assert.equal((await call('POST', '/api/activate', { body: { key, installId: 'install-0002-abcd' } })).data.valid, true);

  // Expired keys are refused with their expiry date.
  db.prepare('UPDATE licenses SET expires_at = ? WHERE id = ?').run(Date.now() - 1000, id);
  const expired = await call('POST', '/api/activate', { body: { key, installId: 'install-0002-abcd' } });
  assert.equal(expired.status, 403);
  assert.equal(expired.data.code, 'expired');
  assert.ok(expired.data.expiresAt < Date.now());
  const listExpired = await call('GET', '/api/admin/licenses?status=expired', { token: env.ADMIN_TOKEN });
  assert.equal(listExpired.data.total, 1);
  assert.equal(listExpired.data.items[0].status, 'expired');

  // Unlimited key: any number of devices.
  const created2 = await call('POST', '/api/admin/licenses', { token: env.ADMIN_TOKEN, body: { durationSeconds: 86400, maxActivations: 0 } });
  assert.equal(created2.status, 201);
  const key2 = created2.data.license.key;
  const id2 = created2.data.license.id;
  assert.notEqual(key2, key);
  for (const inst of ['install-1001-abcd', 'install-1002-abcd', 'install-1003-abcd']) {
    const r = await call('POST', '/api/activate', { body: { key: key2, installId: inst } });
    assert.equal(r.status, 200);
    assert.equal(r.data.valid, true);
  }
  assert.equal((await call('POST', '/api/activate', { body: { key: key2, installId: 'install-1004-abcd' } })).data.license.activationsUsed, 4);
  const paged = await call('GET', '/api/admin/licenses?limit=1&offset=0', { token: env.ADMIN_TOKEN });
  assert.equal(paged.data.total, 2);
  assert.equal(paged.data.items.length, 1);
  const page2 = await call('GET', '/api/admin/licenses?limit=1&offset=1', { token: env.ADMIN_TOKEN });
  assert.equal(page2.data.items.length, 1);
  assert.notEqual(page2.data.items[0].id, paged.data.items[0].id);

  const ov = await call('GET', '/api/admin/overview', { token: env.ADMIN_TOKEN });
  assert.deepEqual(ov.data.stats, { total: 2, active: 1, expired: 1, revoked: 0, activations: 5 });

  // Delete removes the key and all its activations.
  const del = await call('DELETE', `/api/admin/licenses/${id2}`, { token: env.ADMIN_TOKEN });
  assert.equal(del.status, 200);
  assert.equal(del.data.ok, true);
  assert.equal((await call('POST', '/api/activate', { body: { key: key2, installId: 'install-1001-abcd' } })).data.code, 'invalid_key');
  const ov2 = await call('GET', '/api/admin/overview', { token: env.ADMIN_TOKEN });
  assert.deepEqual(ov2.data.stats, { total: 1, active: 0, expired: 1, revoked: 0, activations: 1 });
  assert.equal((await call('DELETE', `/api/admin/licenses/${id2}`, { token: env.ADMIN_TOKEN })).status, 404);
  assert.equal((await call('POST', '/api/admin/licenses/not-a-uuid/revoke', { token: env.ADMIN_TOKEN })).status, 404);
  assert.equal((await call('GET', '/api/admin/nope', { token: env.ADMIN_TOKEN })).status, 404);

  // Non-API pages and missing configuration.
  const admin = await builtWorker.fetch(new Request('https://stockfish-license.test/admin'), env);
  assert.equal(admin.status, 200);
  const html = await admin.text();
  assert.ok(html.includes('<!doctype html>') && html.includes('Panneau d’administration'));
  const home = await call('GET', '/');
  assert.equal(home.data.service, 'stockfish-license');
  assert.equal(home.data.admin, '/admin');
  assert.equal((await call('GET', '/missing')).status, 404);
  assert.equal((await call('GET', '/favicon.ico')).status, 204);

  const noToken = await builtWorker.fetch(new Request('https://stockfish-license.test/api/admin/overview'), { DB: env.DB });
  assert.equal(noToken.status, 503);
  const noDbHealth = await builtWorker.fetch(new Request('https://stockfish-license.test/api/health'), {});
  assert.equal(noDbHealth.status, 500);
  assert.equal((await noDbHealth.json()).database, 'missing_binding');
  const noDbActivate = await builtWorker.fetch(new Request('https://stockfish-license.test/api/activate', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key, installId: 'install-9999-abcd' }),
  }), {});
  assert.equal(noDbActivate.status, 500);
  assert.equal((await noDbActivate.json()).code, 'server_error');
});

test('worker + D1: keys are strictly scoped to one engine (lite or full)', { skip: !DatabaseSync && 'node:sqlite unavailable (Node < 22.5)' }, async () => {
  const db = new DatabaseSync(':memory:');
  db.exec(read('license-server/schema.sql'));
  const env = { DB: d1FromSqlite(db), ADMIN_TOKEN: 'admin-token-0123456789abcdef' };
  const call = async (method, urlPath, { body, token } = {}) => {
    const headers = {};
    if (token) headers.Authorization = 'Bearer ' + token;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await builtWorker.fetch(new Request('https://stockfish-license.test' + urlPath, {
      method, headers, body: body !== undefined ? JSON.stringify(body) : undefined,
    }), env);
    let data = null;
    try { data = await res.json(); } catch { data = null; }
    return { status: res.status, data };
  };
  const auth = { token: env.ADMIN_TOKEN };

  // Admin creates a lite key (explicit) and a full key; legacy payload without engine is lite.
  const defaultKeyRes = await call('POST', '/api/admin/licenses', { ...auth, body: { durationSeconds: 3600, engine: '' } });
  assert.equal(defaultKeyRes.status, 201);
  assert.equal(defaultKeyRes.data.license.engine, 'lite');
  const liteRes = await call('POST', '/api/admin/licenses', { ...auth, body: { durationSeconds: 3600, maxActivations: 2, note: 'Lite', engine: 'lite' } });
  assert.equal(liteRes.status, 201);
  assert.equal(liteRes.data.license.engine, 'lite');
  const fullRes = await call('POST', '/api/admin/licenses', { ...auth, body: { durationSeconds: 3600, maxActivations: 1, note: 'Full', engine: ' FULL ' } });
  assert.equal(fullRes.status, 201);
  assert.equal(fullRes.data.license.engine, 'full');
  const liteKey = liteRes.data.license.key;
  const fullKey = fullRes.data.license.key;
  assert.notEqual(liteKey, fullKey);

  // A lite key cannot unlock the full engine, and the refusal consumes no device slot.
  const liteOnFull = await call('POST', '/api/activate', { body: { key: liteKey, installId: 'install-lite-0001', engine: 'full' } });
  assert.equal(liteOnFull.status, 403);
  assert.equal(liteOnFull.data.valid, false);
  assert.equal(liteOnFull.data.code, 'engine_mismatch');
  assert.equal(liteOnFull.data.keyEngine, 'lite');
  assert.equal(liteOnFull.data.requestedEngine, 'full');
  let list = await call('GET', '/api/admin/licenses?q=Lite', auth);
  assert.equal(list.data.items[0].activationsUsed, 0);

  // Correct engine works, returns engine scope, and old clients (no engine) default to lite.
  const liteOnLite = await call('POST', '/api/activate', { body: { key: liteKey, installId: 'install-lite-0001', engine: 'lite' } });
  assert.equal(liteOnLite.status, 200);
  assert.equal(liteOnLite.data.valid, true);
  assert.equal(liteOnLite.data.license.engine, 'lite');
  const oldClient = await call('POST', '/api/activate', { body: { key: liteKey, installId: 'install-lite-0002' } });
  assert.equal(oldClient.status, 200);
  assert.equal(oldClient.data.license.engine, 'lite');
  assert.equal(oldClient.data.license.activationsUsed, 2);

  // A full key cannot unlock lite, with explicit or missing engine (missing defaults to lite).
  const fullOnLite = await call('POST', '/api/activate', { body: { key: fullKey, installId: 'install-full-0001', engine: 'lite' } });
  assert.equal(fullOnLite.status, 403);
  assert.equal(fullOnLite.data.code, 'engine_mismatch');
  assert.equal(fullOnLite.data.keyEngine, 'full');
  assert.equal(fullOnLite.data.requestedEngine, 'lite');
  const fullNoEngine = await call('POST', '/api/activate', { body: { key: fullKey, installId: 'install-full-0001' } });
  assert.equal(fullNoEngine.status, 403);
  assert.equal(fullNoEngine.data.code, 'engine_mismatch');
  assert.equal(fullNoEngine.data.requestedEngine, 'lite');

  // Invalid engine values are rejected before touching activations.
  const invalidEngine = await call('POST', '/api/activate', { body: { key: fullKey, installId: 'install-full-0001', engine: 'ultra' } });
  assert.equal(invalidEngine.status, 400);
  assert.equal(invalidEngine.data.code, 'bad_request');

  // The full key works only for the full engine.
  const fullOnFull = await call('POST', '/api/activate', { body: { key: fullKey, installId: 'install-full-0001', engine: 'full' } });
  assert.equal(fullOnFull.status, 200);
  assert.equal(fullOnFull.data.valid, true);
  assert.equal(fullOnFull.data.license.engine, 'full');
  assert.equal(fullOnFull.data.license.activationsUsed, 1);
  const fullOnLiteAfter = await call('POST', '/api/activate', { body: { key: fullKey, installId: 'install-full-0002', engine: 'lite' } });
  assert.equal(fullOnLiteAfter.status, 403);
  assert.equal(fullOnLiteAfter.data.code, 'engine_mismatch');
  list = await call('GET', '/api/admin/licenses?q=Full', auth);
  assert.equal(list.data.items[0].engine, 'full');
  assert.equal(list.data.items[0].activationsUsed, 1);

  // Engine scope is also exposed in the unfiltered admin list.
  const all = await call('GET', '/api/admin/licenses', auth);
  assert.equal(all.data.total, 3);
  const engines = Object.fromEntries(all.data.items.map((it) => [it.note || 'default', it.engine]));
  assert.deepEqual(engines, { default: 'lite', Lite: 'lite', Full: 'full' });
});

test('migration-engine.sql turns existing keys into lite-only keys on an old D1 database', { skip: !DatabaseSync && 'node:sqlite unavailable (Node < 22.5)' }, async () => {
  const db = new DatabaseSync(':memory:');
  const oldSchema = read('license-server/schema.sql')
    .replace(/^\s*engine\s+TEXT[^\n]*\n/m, '')
    .replace(/^\s*CREATE INDEX[^\n]*idx_licenses_engine[^\n]*\n/m, '');
  assert.ok(!/engine\s+TEXT/.test(oldSchema), 'old schema fixture still has the engine column');
  db.exec(oldSchema);
  const now = Date.now();
  const legacyKey = 'SF-ABCD-EFGH-JKMN-PQRS';
  const legacyId = '11111111-1111-4111-8111-111111111111';
  db.prepare(
    'INSERT INTO licenses (id, license_key, note, created_at, expires_at, revoked_at, max_activations, duration_seconds) VALUES (?, ?, ?, ?, ?, NULL, ?, ?)'
  ).run(legacyId, legacyKey, 'legacy key', now, now + 3600000, 0, 3600);
  const env = { DB: d1FromSqlite(db), ADMIN_TOKEN: 'admin-token-0123456789abcdef' };
  const call = async (method, urlPath, { body, token } = {}) => {
    const headers = {};
    if (token) headers.Authorization = 'Bearer ' + token;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await builtWorker.fetch(new Request('https://stockfish-license.test' + urlPath, {
      method, headers, body: body !== undefined ? JSON.stringify(body) : undefined,
    }), env);
    let data = null;
    try { data = await res.json(); } catch { data = null; }
    return { status: res.status, data };
  };

  // Before the migration the new code reports the missing column instead of crashing.
  const before = await call('GET', '/api/health');
  assert.equal(before.status, 500);
  assert.equal(before.data.database, 'not_initialized');

  // Run the migration file exactly as it is given to the operator.
  db.exec(read('license-server/migration-engine.sql'));
  const after = await call('GET', '/api/health');
  assert.equal(after.status, 200);
  assert.equal(after.data.database, 'ready');
  assert.equal(db.prepare('SELECT engine FROM licenses WHERE id = ?').get(legacyId).engine, 'lite');

  // Existing key is accepted for lite (including old clients with no engine field) and refused for full.
  const legacyLite = await call('POST', '/api/activate', { body: { key: legacyKey, installId: 'install-legacy-0001' } });
  assert.equal(legacyLite.status, 200);
  assert.equal(legacyLite.data.valid, true);
  assert.equal(legacyLite.data.license.engine, 'lite');
  const legacyFull = await call('POST', '/api/activate', { body: { key: legacyKey, installId: 'install-legacy-0001', engine: 'full' } });
  assert.equal(legacyFull.status, 403);
  assert.equal(legacyFull.data.code, 'engine_mismatch');
  assert.equal(legacyFull.data.keyEngine, 'lite');
  assert.equal(legacyFull.data.requestedEngine, 'full');

  // A full key can be created and used after the migration.
  const full = await call('POST', '/api/admin/licenses', { token: env.ADMIN_TOKEN, body: { durationSeconds: 3600, engine: 'full' } });
  assert.equal(full.status, 201);
  assert.equal(full.data.license.engine, 'full');
  const fullActivation = await call('POST', '/api/activate', { body: { key: full.data.license.key, installId: 'install-full-0001', engine: 'full' } });
  assert.equal(fullActivation.status, 200);
  assert.equal(fullActivation.data.license.engine, 'full');
  const listed = await call('GET', '/api/admin/licenses', { token: env.ADMIN_TOKEN });
  assert.equal(listed.data.total, 2);
  assert.deepEqual(listed.data.items.map((it) => it.engine).sort(), ['full', 'lite']);
});

test('worker + D1: sales orders are recorded, listed, filtered, updated and deleted', { skip: !DatabaseSync && 'node:sqlite unavailable (Node < 22.5)' }, async () => {
  const db = new DatabaseSync(':memory:');
  db.exec(read('license-server/schema.sql'));
  const env = { DB: d1FromSqlite(db), ADMIN_TOKEN: 'admin-token-0123456789abcdef' };
  const call = async (method, urlPath, { body, raw, token, headers = {} } = {}) => {
    const reqHeaders = { ...headers };
    if (token) reqHeaders.Authorization = 'Bearer ' + token;
    if (body !== undefined || raw !== undefined) reqHeaders['Content-Type'] = 'application/json';
    const req = new Request('https://stockfish-license.test' + urlPath, {
      method, headers: reqHeaders, body: raw !== undefined ? raw : body !== undefined ? JSON.stringify(body) : undefined,
    });
    const res = await builtWorker.fetch(req, env);
    let data = null;
    try { data = await res.json(); } catch { data = null; }
    return { status: res.status, headers: res.headers, data };
  };

  const health = await call('GET', '/api/health');
  assert.equal(health.status, 200);
  assert.equal(health.data.orders, '/commandes');
  const home = await call('GET', '/');
  assert.equal(home.data.orders, '/commandes');

  // The dedicated orders page is served by the Worker and links to/from the license admin panel.
  const ordersPageRes = await builtWorker.fetch(new Request('https://stockfish-license.test/commandes'), env);
  assert.equal(ordersPageRes.status, 200);
  assert.match(ordersPageRes.headers.get('content-type'), /text\/html/);
  assert.match(ordersPageRes.headers.get('content-security-policy'), /default-src 'none'/);
  const ordersHtml = await ordersPageRes.text();
  assert.ok(ordersHtml.includes('Qui a commandé quoi'));
  assert.ok(ordersHtml.includes('Connexion administrateur'));
  assert.ok(ordersHtml.includes('href="/admin"'));
  const adminHtml = await (await builtWorker.fetch(new Request('https://stockfish-license.test/admin'), env)).text();
  assert.ok(adminHtml.includes('href="/commandes"'));

  // Public order endpoint: CORS preflight, POST only, no request without validation.
  const preflight = await call('OPTIONS', '/api/orders');
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), '*');
  assert.match(preflight.headers.get('access-control-allow-methods'), /POST/);
  const wrongMethod = await call('GET', '/api/orders');
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.data.ok, false);
  assert.equal(wrongMethod.headers.get('access-control-allow-origin'), '*');
  const badBody = await call('POST', '/api/orders', { raw: '{oops' });
  assert.equal(badBody.status, 400);
  assert.equal(badBody.data.ok, false);
  assert.equal(badBody.headers.get('access-control-allow-origin'), '*');
  const badPlan = await call('POST', '/api/orders', { body: { ref: 'CMD-20261226-AB12', pseudo: 'Tester', email: 'a@b.fr', planId: 'gratuit' } });
  assert.equal(badPlan.status, 400);
  const noDb = await builtWorker.fetch(new Request('https://stockfish-license.test/api/orders', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ref: 'CMD-20261226-AB12', pseudo: 'Tester', email: 'a@b.fr', planId: 'jour' }),
  }), {});
  assert.equal(noDb.status, 500);
  assert.equal((await noDb.json()).ok, false);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM orders').get().n, 0);

  // A new order is stored with server-side prices, plan names and status.
  const order1Body = { ref: ' CMD-20261226-AB12 ', pseudo: '  Alice  ', email: ' Client@Example.FR ', planId: 'semaine', addon: true, totalCents: 1 };
  const created1 = await call('POST', '/api/orders', { body: order1Body });
  assert.equal(created1.status, 201);
  assert.equal(created1.headers.get('access-control-allow-origin'), '*');
  assert.equal(created1.headers.get('cache-control'), 'no-store');
  assert.deepEqual(Object.keys(created1.data).sort(), ['createdAt', 'ok', 'ref']);
  assert.equal(created1.data.ok, true);
  assert.equal(created1.data.ref, 'CMD-20261226-AB12');
  assert.ok(created1.data.createdAt > 0);
  const row1 = db.prepare('SELECT * FROM orders WHERE ref = ?').get('CMD-20261226-AB12');
  assert.equal(row1.pseudo, 'Alice');
  assert.equal(row1.email, 'client@example.fr');
  assert.equal(row1.plan_id, 'semaine');
  assert.equal(row1.plan_name, 'Pass Semaine');
  assert.equal(row1.duration_label, '7 jours');
  assert.equal(row1.addon, 1);
  assert.equal(row1.total_cents, 1399);
  assert.equal(row1.currency, 'EUR');
  assert.equal(row1.status, 'pending');
  assert.equal(row1.created_at, row1.updated_at);

  // Retrying the same reference is idempotent and never overwrites the first order.
  const duplicate = await call('POST', '/api/orders', { body: { ...order1Body, pseudo: 'Other', email: 'other@example.fr', planId: 'an', addon: false } });
  assert.equal(duplicate.status, 200);
  assert.equal(duplicate.data.ok, true);
  assert.equal(duplicate.data.ref, 'CMD-20261226-AB12');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM orders').get().n, 1);
  assert.equal(db.prepare('SELECT email FROM orders WHERE ref = ?').get('CMD-20261226-AB12').email, 'client@example.fr');

  // Second order without the addon; force an older timestamp so ordering is deterministic.
  const created2 = await call('POST', '/api/orders', { body: { ref: 'CMD-20261225-ZZ99', pseudo: 'Bob', email: 'second@example.fr', planId: 'jour' } });
  assert.equal(created2.status, 201);
  db.prepare('UPDATE orders SET created_at = ?, updated_at = ? WHERE ref = ?').run(1000, 1000, 'CMD-20261225-ZZ99');

  // The order list and its stats are admin-only.
  assert.equal((await call('GET', '/api/admin/orders')).status, 401);
  assert.equal((await call('GET', '/api/admin/orders', { token: 'wrong-token-1234567890' })).status, 401);
  const auth = { token: env.ADMIN_TOKEN };
  const list = await call('GET', '/api/admin/orders', auth);
  assert.equal(list.status, 200);
  assert.equal(list.data.total, 2);
  assert.equal(list.data.limit, 100);
  assert.equal(list.data.offset, 0);
  assert.deepEqual(list.data.stats, { total: 2, pending: 2, paid: 0, cancelled: 0, paidCents: 0 });
  assert.deepEqual(list.data.items.map((it) => it.ref), ['CMD-20261226-AB12', 'CMD-20261225-ZZ99']);
  const item1 = list.data.items[0];
  const item2 = list.data.items[1];
  assert.equal(item1.pseudo, 'Alice');
  assert.equal(item2.pseudo, 'Bob');
  assert.equal(item1.id, row1.id);
  assert.equal(item1.email, 'client@example.fr');
  assert.equal(item1.planId, 'semaine');
  assert.equal(item1.planName, 'Pass Semaine');
  assert.equal(item1.durationLabel, '7 jours');
  assert.equal(item1.addon, true);
  assert.equal(item1.totalCents, 1399);
  assert.equal(item1.currency, 'EUR');
  assert.equal(item1.status, 'pending');
  assert.equal(item1.createdAt, Number(row1.created_at));
  assert.equal(item1.updatedAt, Number(row1.updated_at));
  assert.equal(item2.email, 'second@example.fr');
  assert.equal(item2.planId, 'jour');
  assert.equal(item2.planName, 'Pass 24 h');
  assert.equal(item2.addon, false);
  assert.equal(item2.totalCents, 199);
  assert.equal(item2.createdAt, 1000);

  // Filters, search and pagination.
  assert.equal((await call('GET', '/api/admin/orders?status=pending', auth)).data.total, 2);
  assert.equal((await call('GET', '/api/admin/orders?status=paid', auth)).data.total, 0);
  const byEmail = await call('GET', '/api/admin/orders?q=client%40example.fr', auth);
  assert.equal(byEmail.data.total, 1);
  assert.equal(byEmail.data.items[0].ref, 'CMD-20261226-AB12');
  assert.equal((await call('GET', '/api/admin/orders?q=20261225', auth)).data.items[0].ref, 'CMD-20261225-ZZ99');
  assert.equal((await call('GET', '/api/admin/orders?q=pass%2024%20h', auth)).data.items[0].ref, 'CMD-20261225-ZZ99');
  assert.equal((await call('GET', '/api/admin/orders?q=zzz', auth)).data.total, 0);
  assert.equal((await call('GET', '/api/admin/orders?q=alice', auth)).data.items[0].ref, 'CMD-20261226-AB12');
  assert.equal((await call('GET', '/api/admin/orders?q=bob', auth)).data.items[0].ref, 'CMD-20261225-ZZ99');
  const byPseudoAsc = await call('GET', '/api/admin/orders?sort=pseudo&dir=asc', auth);
  assert.deepEqual(byPseudoAsc.data.items.map((it) => it.pseudo), ['Alice', 'Bob']);
  const byEmailDesc = await call('GET', '/api/admin/orders?sort=email&dir=desc', auth);
  assert.deepEqual(byEmailDesc.data.items.map((it) => it.email), ['second@example.fr', 'client@example.fr']);
  const page1 = await call('GET', '/api/admin/orders?limit=1&offset=0', auth);
  assert.equal(page1.data.items.length, 1);
  assert.equal(page1.data.total, 2);
  assert.equal(page1.data.items[0].ref, 'CMD-20261226-AB12');
  const page2 = await call('GET', '/api/admin/orders?limit=1&offset=1', auth);
  assert.equal(page2.data.items[0].ref, 'CMD-20261225-ZZ99');

  // Status changes update stats and the paid revenue.
  assert.equal((await call('POST', `/api/admin/orders/${item1.id}/status`, { token: env.ADMIN_TOKEN, body: { status: 'shipped' } })).status, 400);
  assert.equal((await call('POST', '/api/admin/orders/00000000-0000-4000-8000-000000000000/status', { token: env.ADMIN_TOKEN, body: { status: 'paid' } })).status, 404);
  assert.equal((await call('POST', `/api/admin/orders/${item1.id}/status`, { body: { status: 'paid' } })).status, 401);
  const paid = await call('POST', `/api/admin/orders/${item1.id}/status`, { token: env.ADMIN_TOKEN, body: { status: ' PAID ' } });
  assert.equal(paid.status, 200);
  assert.equal(paid.data.order.status, 'paid');
  assert.ok(paid.data.order.updatedAt >= item1.updatedAt);
  let paidList = await call('GET', '/api/admin/orders?status=paid', auth);
  assert.equal(paidList.data.total, 1);
  assert.equal(paidList.data.items[0].ref, 'CMD-20261226-AB12');
  assert.deepEqual(paidList.data.stats, { total: 2, pending: 1, paid: 1, cancelled: 0, paidCents: 1399 });

  const cancelled = await call('POST', `/api/admin/orders/${item2.id}/status`, { token: env.ADMIN_TOKEN, body: { status: 'cancelled' } });
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.data.order.status, 'cancelled');
  const afterStatuses = await call('GET', '/api/admin/orders', auth);
  assert.deepEqual(afterStatuses.data.stats, { total: 2, pending: 0, paid: 1, cancelled: 1, paidCents: 1399 });

  // Deleting an order removes it from the list and stats.
  assert.equal((await call('DELETE', `/api/admin/orders/${item2.id}`)).status, 401);
  const deleted = await call('DELETE', `/api/admin/orders/${item2.id}`, { token: env.ADMIN_TOKEN });
  assert.equal(deleted.status, 200);
  assert.equal(deleted.data.ok, true);
  assert.equal((await call('DELETE', `/api/admin/orders/${item2.id}`, { token: env.ADMIN_TOKEN })).status, 404);
  const afterDelete = await call('GET', '/api/admin/orders', auth);
  assert.equal(afterDelete.data.total, 1);
  assert.deepEqual(afterDelete.data.stats, { total: 1, pending: 0, paid: 1, cancelled: 0, paidCents: 1399 });

  // Best-effort per-IP throttle on new orders.
  const rateHeaders = { 'CF-Connecting-IP': '203.0.113.77' };
  for (let i = 0; i < 20; i++) {
    const ref = 'CMD-20261226-' + String(i).padStart(4, '0');
    const res = await call('POST', '/api/orders', { headers: rateHeaders, body: { ref, pseudo: 'Rate'+i, email: 'rate@example.fr', planId: 'jour' } });
    assert.equal(res.status, 201, 'order ' + i);
  }
  const throttled = await call('POST', '/api/orders', {
    headers: rateHeaders, body: { ref: 'CMD-20261226-9999', pseudo: 'RateX', email: 'rate@example.fr', planId: 'jour' },
  });
  assert.equal(throttled.status, 429);
  assert.equal(throttled.data.ok, false);
  assert.match(throttled.data.error, /Trop de commandes/);
  assert.equal(throttled.headers.get('retry-after'), '60');
  assert.equal(throttled.headers.get('access-control-allow-origin'), '*');
  const otherIp = await call('POST', '/api/orders', {
    headers: { 'CF-Connecting-IP': '203.0.113.78' }, body: { ref: 'CMD-20261226-9999', pseudo: 'RateY', email: 'rate@example.fr', planId: 'jour' },
  });
  assert.equal(otherIp.status, 201);
});

test('migration-orders.sql adds orders to an existing license-only D1 database', { skip: !DatabaseSync && 'node:sqlite unavailable (Node < 22.5)' }, async () => {
  const db = new DatabaseSync(':memory:');
  const oldSchema = read('license-server/schema.sql')
    .replace(/CREATE TABLE IF NOT EXISTS orders \([\s\S]*?\n\);\n/, '')
    .replace(/^CREATE INDEX IF NOT EXISTS idx_orders_[^\n]*\n/gm, '');
  assert.ok(!/CREATE TABLE IF NOT EXISTS orders/.test(oldSchema), 'old schema fixture still has the orders table');
  assert.ok(!/idx_orders_/.test(oldSchema), 'old schema fixture still has orders indexes');
  db.exec(oldSchema);
  const env = { DB: d1FromSqlite(db), ADMIN_TOKEN: 'admin-token-0123456789abcdef' };
  const call = async (method, urlPath, { body, token } = {}) => {
    const headers = {};
    if (token) headers.Authorization = 'Bearer ' + token;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await builtWorker.fetch(new Request('https://stockfish-license.test' + urlPath, {
      method, headers, body: body !== undefined ? JSON.stringify(body) : undefined,
    }), env);
    let data = null;
    try { data = await res.json(); } catch { data = null; }
    return { status: res.status, data };
  };
  const auth = { token: env.ADMIN_TOKEN };

  const now = Date.now();
  const licenseId = '22222222-2222-4222-8222-222222222222';
  db.prepare(
    'INSERT INTO licenses (id, license_key, note, engine, created_at, expires_at, revoked_at, max_activations, duration_seconds) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)'
  ).run(licenseId, 'SF-ABCD-EFGH-JKMN-PQRS', 'existing key', 'full', now, now + 3600000, 1, 3600);

  // Before the migration: health and the orders admin API report the missing table.
  const before = await call('GET', '/api/health');
  assert.equal(before.status, 500);
  assert.equal(before.data.database, 'not_initialized');
  assert.equal((await call('GET', '/api/admin/orders', auth)).status, 500);

  // Run the orders migration exactly as it is given to the operator.
  db.exec(read('license-server/migration-orders.sql'));
  const after = await call('GET', '/api/health');
  assert.equal(after.status, 200);
  assert.equal(after.data.database, 'ready');
  assert.equal(after.data.orders, '/commandes');
  assert.equal(db.prepare('SELECT license_key, engine FROM licenses WHERE id = ?').get(licenseId).license_key, 'SF-ABCD-EFGH-JKMN-PQRS');
  assert.equal(db.prepare('SELECT engine FROM licenses WHERE id = ?').get(licenseId).engine, 'full');

  const created = await call('POST', '/api/orders', { body: { ref: 'CMD-20261226-MG12', pseudo: 'Migrator', email: 'migrate@example.fr', planId: 'an', addon: true } });
  assert.equal(created.status, 201);
  const list = await call('GET', '/api/admin/orders', auth);
  assert.equal(list.status, 200);
  assert.equal(list.data.total, 1);
  assert.equal(list.data.items[0].pseudo, 'Migrator');
  assert.equal(list.data.items[0].planName, 'Pass Année');
  assert.equal(list.data.items[0].addon, true);
  assert.equal(list.data.items[0].totalCents, 7200);
  assert.deepEqual(list.data.stats, { total: 1, pending: 1, paid: 0, cancelled: 0, paidCents: 0 });

  // Running the migration a second time is harmless.
  db.exec(read('license-server/migration-orders.sql'));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM orders').get().n, 1);
});
