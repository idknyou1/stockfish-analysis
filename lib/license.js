// Client side of the Stockfish license system.
// The key and server URL are stored in chrome.storage.local; every engine launch is
// validated online against the Cloudflare Worker (see license-server/).
import { LICENSE_SERVER_URL } from './license-config.js';

export { LICENSE_SERVER_URL };

export const LICENSE_CACHE_TTL_MS = 15000;
export const OFFLINE_GRACE_MS = 5 * 60 * 1000;
export const ENGINE_SCOPES = ['lite', 'full'];
const STORE_KEY = 'license';
const memory = { record: null };
let lastValidated = null; // { key, serverUrl, engine, at, result }

/** Normalizes an engine scope to 'lite' or 'full'; returns fallback for missing/unknown values. */
export function normalizeEngine(input, fallback = 'lite') {
  const v = typeof input === 'string' ? input.trim().toLowerCase() : input;
  if (v === 'lite' || v === 'full') return v;
  return fallback;
}

export class LicenseError extends Error {
  constructor(code, data = {}) {
    super(data.message || ('License check failed: ' + code));
    this.name = 'LicenseError';
    this.code = code || 'invalid_key';
    for (const [k, v] of Object.entries(data || {})) if (k !== 'message' && k !== 'code') this[k] = v;
  }
}

const hasStorage = () => !!(globalThis.chrome && chrome.storage && chrome.storage.local && typeof chrome.storage.local.get === 'function');
const hasExtensionRuntime = () => !!(globalThis.chrome && chrome.runtime && chrome.runtime.id);

function randomId() {
  try {
    if (globalThis.crypto && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
    const b = new Uint8Array(16);
    crypto.getRandomValues(b);
    return [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  } catch {
    return 'inst-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 12);
  }
}

/** Same normalization as the Worker: accepts SF-xxxx-..., with or without dashes/prefix. */
export function normalizeKey(input) {
  if (typeof input !== 'string' && typeof input !== 'number') return null;
  let raw = String(input).toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (raw.length === 16) raw = 'SF' + raw;
  if (raw.length !== 18 || !raw.startsWith('SF') || !/^SF[0-9A-Z]{16}$/.test(raw)) return null;
  return 'SF-' + raw.slice(2).match(/.{4}/g).join('-');
}

/** Returns the https origin of the Worker, or null. http is only accepted for local development. */
export function normalizeServerUrl(input) {
  let s = String(input == null ? '' : input).trim();
  if (!s) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = 'https://' + s;
  let u;
  try { u = new URL(s); } catch { return null; }
  const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]';
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) return null;
  if (u.username || u.password) return null;
  return u.origin;
}

function extensionVersion() {
  try { return (chrome.runtime.getManifest && chrome.runtime.getManifest().version) || ''; } catch { return ''; }
}

async function readRaw() {
  if (hasStorage()) {
    const data = await chrome.storage.local.get(STORE_KEY);
    return data && data[STORE_KEY] ? data[STORE_KEY] : null;
  }
  return memory.record;
}

async function writeRaw(record) {
  if (hasStorage()) await chrome.storage.local.set({ [STORE_KEY]: record });
  else memory.record = record;
}

/** Full local record, always with a stable installId. */
export async function getRecord() {
  const raw = await readRaw();
  let changed = false;
  let rec = raw && typeof raw === 'object' ? { ...raw } : null;
  if (!rec) {
    rec = { version: 1, installId: randomId(), key: '', serverUrl: '', lastCode: 'no_key' };
    changed = true;
  }
  if (typeof rec.installId !== 'string' || !/^[A-Za-z0-9_-]{8,128}$/.test(rec.installId)) {
    rec.installId = randomId();
    changed = true;
  }
  if (typeof rec.key !== 'string') rec.key = '';
  if (typeof rec.serverUrl !== 'string') rec.serverUrl = '';
  if (!rec.lastCode) rec.lastCode = rec.key ? 'unknown' : 'no_key';
  if (changed) await writeRaw(rec);
  return rec;
}

function defaultServerUrl() { return normalizeServerUrl(LICENSE_SERVER_URL) || ''; }

function applyValid(rec, data, key, serverUrl, engine) {
  const now = Date.now();
  const lic = (data && data.license) || {};
  const num = (v, fallback) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);
  return {
    ...rec,
    key,
    serverUrl,
    engine,
    lastCode: 'valid',
    status: lic.status || 'active',
    lastCheckAt: now,
    lastValidAt: now,
    activatedAt: num(lic.activatedAt, rec.activatedAt ?? null),
    expiresAt: num(lic.expiresAt, rec.expiresAt ?? null),
    maxActivations: num(lic.maxActivations, rec.maxActivations ?? null),
    activationsUsed: num(lic.activationsUsed, rec.activationsUsed ?? null),
    clockSkew: num(lic.serverTime, now) - now,
  };
}

/** Checks that the server explicitly confirms the key is allowed for the requested engine. */
function verifyEngineScope(data, requestedEngine) {
  const lic = (data && data.license) || {};
  const announced = normalizeEngine(lic.engine, null);
  if (!announced) return { ok: false, code: 'bad_response' };
  if (announced !== requestedEngine) {
    return { ok: false, code: 'engine_mismatch', keyEngine: announced, requestedEngine };
  }
  return { ok: true, engine: announced };
}

function resultFromRecord(rec) {
  return {
    valid: true,
    code: 'valid',
    key: rec.key,
    serverUrl: normalizeServerUrl(rec.serverUrl || defaultServerUrl()) || '',
    engine: normalizeEngine(rec.engine, null),
    activatedAt: rec.activatedAt ?? null,
    expiresAt: rec.expiresAt ?? null,
    maxActivations: rec.maxActivations ?? null,
    activationsUsed: rec.activationsUsed ?? null,
    lastCheckAt: rec.lastCheckAt ?? null,
    lastValidAt: rec.lastValidAt ?? null,
    clockSkew: rec.clockSkew || 0,
    status: 'active',
  };
}

async function postActivate(serverUrl, key, installId, engine, timeoutMs = 10000) {
  if (typeof fetch !== 'function') return { valid: false, code: 'offline' };
  const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : 0;
  try {
    const body = { key, installId, engine };
    const ver = extensionVersion();
    if (ver) body.extensionVersion = ver;
    const resp = await fetch(serverUrl + '/api/activate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body),
      credentials: 'omit',
      cache: 'no-store',
      signal: ctrl ? ctrl.signal : undefined,
    });
    let data = null;
    try { data = await resp.json(); } catch { data = null; }
    if (data && typeof data.valid === 'boolean') return { ...data, httpStatus: resp.status };
    return { valid: false, code: 'bad_response', httpStatus: resp.status };
  } catch (e) {
    return { valid: false, code: 'offline', detail: e && e.name === 'AbortError' ? 'timeout' : String((e && e.message) || e) };
  } finally {
    clearTimeout(timer);
  }
}

/** Validate an explicit key + server URL, and persist them only if the server accepts the key for that engine. */
export async function activateLicense({ key: rawKey, serverUrl: rawUrl, timeoutMs = 10000, engine = 'lite' } = {}) {
  const scope = normalizeEngine(engine, null);
  if (!scope) return { valid: false, code: 'bad_request' };
  const key = normalizeKey(rawKey);
  if (!key) return { valid: false, code: rawKey && String(rawKey).trim() ? 'invalid_key' : 'no_key' };
  const serverUrl = normalizeServerUrl(rawUrl);
  if (!serverUrl) return { valid: false, code: 'bad_server_url' };
  const rec = await getRecord();
  const data = await postActivate(serverUrl, key, rec.installId, scope, timeoutMs);
  if (!data.valid) {
    lastValidated = null;
    return { ...data, valid: false, key, serverUrl, engine: scope };
  }
  const checked = verifyEngineScope(data, scope);
  if (!checked.ok) {
    lastValidated = null;
    return { ...data, ...checked, valid: false, key, serverUrl, engine: scope };
  }
  const next = applyValid({ ...rec, serverUrl }, data, key, serverUrl, checked.engine);
  await writeRaw(next);
  const result = resultFromRecord(next);
  lastValidated = { key, serverUrl, engine: checked.engine, at: Date.now(), result };
  return result;
}

/**
 * Validate the stored license with the server for a given engine build. A 15 s in-memory cache
 * avoids duplicate requests inside the same page; `force: true` always asks the server.
 */
export async function validateLicense({ force = false, timeoutMs = 10000, engine = 'lite' } = {}) {
  const scope = normalizeEngine(engine, null);
  if (!scope) return { valid: false, code: 'bad_request' };
  // Outside the extension (Node unit tests) there is no license server to ask.
  if (!hasExtensionRuntime()) return { valid: true, code: 'valid', test: true, engine: scope };
  const rec = await getRecord();
  const serverUrl = normalizeServerUrl(rec.serverUrl || defaultServerUrl()) || '';
  const base = {
    key: rec.key,
    serverUrl,
    engine: normalizeEngine(rec.engine, null),
    activatedAt: rec.activatedAt ?? null,
    expiresAt: rec.expiresAt ?? null,
    maxActivations: rec.maxActivations ?? null,
    activationsUsed: rec.activationsUsed ?? null,
    lastValidAt: rec.lastValidAt ?? null,
    clockSkew: rec.clockSkew || 0,
  };
  if (!rec.key) return { ...base, valid: false, code: 'no_key' };
  if (!serverUrl) return { ...base, valid: false, code: 'bad_server_url' };
  if (!force && lastValidated && lastValidated.key === rec.key && lastValidated.serverUrl === serverUrl
      && lastValidated.engine === scope
      && Date.now() - lastValidated.at < LICENSE_CACHE_TTL_MS) return lastValidated.result;

  let data = await postActivate(serverUrl, rec.key, rec.installId, scope, timeoutMs);
  if (data.valid) {
    const checked = verifyEngineScope(data, scope);
    if (!checked.ok) data = { ...data, ...checked, valid: false };
  }
  const now = Date.now();
  base.lastCheckAt = now;
  if (data.valid) {
    const next = applyValid({ ...rec, serverUrl }, data, rec.key, serverUrl, scope);
    await writeRaw(next);
    const result = resultFromRecord(next);
    lastValidated = { key: rec.key, serverUrl, engine: scope, at: now, result };
    return result;
  }
  lastValidated = null;
  // A key that belongs to the other engine is still valid for its own build: keep the stored
  // record untouched so switching back to the matching build restores access immediately.
  if (data.code === 'engine_mismatch') {
    return {
      ...base,
      valid: false,
      code: 'engine_mismatch',
      lastCheckAt: now,
      serverTime: typeof data.serverTime === 'number' ? data.serverTime : null,
      keyEngine: normalizeEngine(data.keyEngine, null),
      requestedEngine: normalizeEngine(data.requestedEngine, scope),
    };
  }
  const next = { ...rec, serverUrl, lastCheckAt: now, lastCode: data.code || 'invalid_key', status: data.code || 'invalid_key' };
  if (typeof data.expiresAt === 'number') next.expiresAt = data.expiresAt;
  await writeRaw(next);
  return {
    ...base,
    valid: false,
    code: next.lastCode,
    expiresAt: next.expiresAt ?? null,
    serverTime: typeof data.serverTime === 'number' ? data.serverTime : null,
  };
}

/** Local summary for UI before/without a network round-trip. */
export async function getStoredSummary() {
  const rec = await getRecord();
  const serverUrl = normalizeServerUrl(rec.serverUrl || defaultServerUrl()) || '';
  const base = {
    key: rec.key || '',
    serverUrl,
    engine: normalizeEngine(rec.engine, null),
    activatedAt: rec.activatedAt ?? null,
    expiresAt: rec.expiresAt ?? null,
    maxActivations: rec.maxActivations ?? null,
    activationsUsed: rec.activationsUsed ?? null,
    lastCheckAt: rec.lastCheckAt ?? null,
    lastValidAt: rec.lastValidAt ?? null,
    clockSkew: rec.clockSkew || 0,
  };
  if (!rec.key) return { ...base, valid: false, code: 'no_key' };
  const nowServer = Date.now() + (rec.clockSkew || 0);
  if (rec.lastCode === 'valid' && rec.expiresAt && nowServer >= rec.expiresAt) return { ...base, valid: false, code: 'expired' };
  if (rec.lastCode === 'valid' && rec.expiresAt) return { ...base, valid: true, code: 'valid' };
  return { ...base, valid: false, code: rec.lastCode && rec.lastCode !== 'unknown' ? rec.lastCode : 'checking' };
}

/** Saved form values for the activation dialog. */
export async function getStoredConfig() {
  const rec = await getRecord();
  return { key: rec.key || '', serverUrl: normalizeServerUrl(rec.serverUrl || defaultServerUrl()) || '', installId: rec.installId };
}

/** Remove the key from this device (the activation stays on the server; admins can free it with “Libérer”). */
export async function removeLicenseKey() {
  const rec = await getRecord();
  await writeRaw({ version: 1, installId: rec.installId, key: '', serverUrl: rec.serverUrl || defaultServerUrl(), lastCode: 'no_key' });
  lastValidated = null;
}

/**
 * The server URL must be covered by the extension host permissions before fetching it.
 * *.workers.dev is covered by manifest.json; custom domains need an optional permission
 * declared in the manifest (see README).
 */
export async function ensureServerPermission(serverUrl) {
  const srv = normalizeServerUrl(serverUrl);
  if (!srv) return false;
  if (!hasExtensionRuntime() || !chrome.permissions || typeof chrome.permissions.contains !== 'function') return true;
  const origin = new URL(srv).origin + '/*';
  try {
    if (await chrome.permissions.contains({ origins: [origin] })) return true;
    if (typeof chrome.permissions.request !== 'function') return false;
    return !!(await chrome.permissions.request({ origins: [origin] }));
  } catch {
    return false;
  }
}

/** Called by lib/engine.js before Stockfish starts. Throws LicenseError when not valid for this engine. */
export async function requireValidLicense(engine = 'lite') {
  const scope = normalizeEngine(engine, null);
  if (!scope) throw new LicenseError('bad_request', { code: 'bad_request' });
  if (!hasExtensionRuntime()) return { valid: true, code: 'valid', test: true, engine: scope };
  const res = await validateLicense({ force: false, engine: scope });
  if (!res.valid) throw new LicenseError(res.code || 'invalid_key', res);
  return res;
}

/** Test helper: forget the in-memory validation cache. */
export function resetLicenseCacheForTests() { lastValidated = null; }
