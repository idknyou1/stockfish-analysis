// Activation dialog and license status helpers shared by the dashboard, popup and live panel.
import * as lic from './license.js';
import { t, getLang } from './i18n.js';

export function formatLicenseDate(ms) {
  if (!ms) return '–';
  const locale = getLang() === 'fr' ? 'fr-FR' : 'en-GB';
  try {
    return new Intl.DateTimeFormat(locale, { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date(ms));
  } catch {
    return new Date(ms).toLocaleString();
  }
}

export function maskKey(key) {
  const k = String(key || '');
  if (!k) return '';
  return k.length > 10 ? k.slice(0, 7) + '-••••-••••' + k.slice(-5) : k;
}

/** Short display name of a key/build engine scope. */
export function engineLabel(engine) {
  return engine === 'full' ? t('lic.engine.full') : t('lic.engine.lite');
}

export function licenseReason(code, data = {}) {
  const d = data || {};
  switch (code) {
    case 'no_key': return t('lic.reason.no_key');
    case 'invalid_key': return t('lic.reason.invalid');
    case 'revoked': return t('lic.reason.revoked');
    case 'expired':
      return d.expiresAt ? t('lic.reason.expired', { date: formatLicenseDate(d.expiresAt) }) : t('lic.reason.expiredGeneric');
    case 'activation_limit': return t('lic.reason.activation_limit');
    case 'engine_mismatch':
      return t('lic.reason.engine_mismatch', {
        keyEngine: engineLabel(lic.normalizeEngine(d.keyEngine, 'lite')),
        requestedEngine: engineLabel(lic.normalizeEngine(d.requestedEngine, 'lite')),
      });
    case 'offline': return t('lic.reason.offline');
    case 'bad_server_url': return t('lic.reason.bad_server');
    case 'bad_response': return t('lic.reason.bad_response');
    case 'no_server': return t('lic.reason.no_server');
    case 'server_error': return t('lic.reason.server');
    case 'permission': return t('lic.reason.permission');
    default: return t('lic.reason.invalid');
  }
}

export function licenseErrorText(res) {
  if (!res) return t('lic.reason.invalid');
  if (typeof res === 'string') return licenseReason(res);
  return licenseReason(res.code || 'invalid_key', res);
}

export function licenseStatusLabel(res) {
  const code = res && res.valid ? 'valid' : ((res && res.code) || 'invalid_key');
  const key = {
    valid: 'lic.status.valid', no_key: 'lic.status.missing', expired: 'lic.status.expired', revoked: 'lic.status.revoked',
    activation_limit: 'lic.status.limit', offline: 'lic.status.offline', server_error: 'lic.status.server',
    bad_response: 'lic.status.server', engine_mismatch: 'lic.status.engine_mismatch', checking: 'lic.status.checking',
  }[code] || 'lic.status.invalid';
  return t(key);
}

/** Compact one-line summary for the dashboard and popup. */
export function licenseSummaryText(res) {
  if (!res) return t('lic.status.checking');
  if (res.valid) {
    if (res.engine && res.expiresAt) return t('lic.summary.validEngine', { engine: engineLabel(res.engine), date: formatLicenseDate(res.expiresAt) });
    return res.expiresAt ? t('lic.summary.valid', { date: formatLicenseDate(res.expiresAt) }) : licenseStatusLabel(res);
  }
  const reason = licenseErrorText(res);
  const label = licenseStatusLabel(res);
  return reason && reason !== label ? `${label} — ${reason}` : label;
}

/** Extra details for the settings card: key engine, expiry, devices used, masked key. */
export function licenseDetailsText(res) {
  if (!res || !res.key) return '';
  const parts = [];
  if (res.engine) parts.push(t('lic.keyEngine', { engine: engineLabel(res.engine) }));
  if (res.expiresAt) parts.push(t('lic.expiresOn', { date: formatLicenseDate(res.expiresAt) }));
  if (res.maxActivations === 0) parts.push(t('lic.devicesUnlimited', { used: res.activationsUsed ?? '–' }));
  else if (typeof res.maxActivations === 'number') parts.push(t('lic.devices', { used: res.activationsUsed ?? '–', max: res.maxActivations }));
  parts.push(maskKey(res.key));
  return parts.join(' · ');
}

export class LicenseGate {
  /**
   * @param {object} opts
   * @param {(res:object)=>void} [opts.onStatus]  called whenever the license state changes
   * @param {(res:object)=>void} [opts.onLock]    license became invalid while in use
   * @param {(res:object)=>void} [opts.onUnlock]  a valid key was submitted in the dialog
   */
  constructor(opts = {}) {
    this.opts = opts;
    this._engine = typeof opts.getEngine === 'function' ? opts.getEngine : () => opts.engine || 'lite';
    this.dialog = null;
    this._modalPromise = null;
    this._resolveModal = null;
    this._pending = null;
    this._pendingEngine = null;
    this._busy = false;
    this._valid = false;
    this.lastResult = null;
    this.lastError = null;
    this._watchTimer = 0;
    this._expiryTimer = 0;
    this._ticking = false;
    this._titleKey = 'lic.title';
    this._errorCode = '';
    this._errorReason = null;
  }

  summary() { return this.lastResult; }
  get isOpen() { return !!(this.dialog && this.dialog.open); }
  _scope() { return lic.normalizeEngine(this._engine(), 'lite'); }

  async init() {
    this._mount();
    if (!this.lastResult) {
      let cached;
      try { cached = await lic.getStoredSummary(); }
      catch { cached = { valid: false, code: 'checking' }; }
      if (!this.lastResult) this._emitStatus(cached);
    }
  }

  /* ---------------------------------------------------------- public API */
  async checkOnStart({ prompt = false } = {}) {
    const res = await lic.validateLicense({ force: true, engine: this._scope() });
    if (res.valid) { this._markValid(res); return res; }
    this._markInvalid(res);
    if (!prompt) return res;
    return await this._openModal({ code: res.code, reason: res });
  }

  async requireValid({ force = false, open = true } = {}) {
    const scope = this._scope();
    if (this._pending && this._pendingEngine === scope) return this._pending;
    const p = (async () => {
      const res = await lic.validateLicense({ force, engine: scope });
      if (res.valid) { this._markValid(res); return res; }
      this._markInvalid(res);
      if (!open) return null;
      return await this._openModal({ code: res.code, reason: res });
    })().finally(() => {
      if (this._pending === p) { this._pending = null; this._pendingEngine = null; }
    });
    this._pending = p;
    this._pendingEngine = scope;
    return p;
  }

  async checkNow() {
    const res = await lic.validateLicense({ force: true, engine: this._scope() });
    if (res.valid) { this._markValid(res); return res; }
    this._markInvalid(res);
    const out = await this._openModal({ code: res.code, reason: res });
    return out || res;
  }

  /** Open the dialog manually (e.g. “Changer de clé”). Resolves with the valid result, or null if closed. */
  async open(opts = {}) {
    return await this._openModal(opts);
  }

  stop() {
    this._stopWatch();
    this._valid = false;
    if (this._resolveModal) this._settleModal(null);
  }

  /** Re-apply translations while the dialog is mounted (language switch). */
  refreshTexts() {
    if (!this.dialog) return;
    this._applyTexts();
    this._q('#lic-title').textContent = t(this._titleKey || 'lic.title');
    this._showError(this._errorCode, this._errorReason);
  }

  /* ---------------------------------------------------------- state */
  _emitStatus(res) {
    this.lastResult = res;
    if (res.valid) this.lastError = null; else this.lastError = res;
    if (this.opts.onStatus) { try { this.opts.onStatus(res); } catch (e) { console.error(e); } }
  }
  _markValid(res) {
    this._valid = true;
    this._emitStatus(res);
    this._startWatch(res);
  }
  _markInvalid(res) {
    this._valid = false;
    this._stopWatch();
    this._emitStatus(res);
  }
  _startWatch(res) {
    if (!this._watchTimer) this._watchTimer = setInterval(() => { this._tick(); }, 60000);
    if (this._expiryTimer) { clearTimeout(this._expiryTimer); this._expiryTimer = 0; }
    const exp = res && typeof res.expiresAt === 'number' ? res.expiresAt : 0;
    if (!exp) return;
    const delay = Math.max(0, exp - (Date.now() + (res.clockSkew || 0))) + 200;
    // setTimeout overflows above ~24.8 days; the 60 s poll will re-arm the timer by then.
    if (delay <= 2147483647) {
      this._expiryTimer = setTimeout(() => {
        this._expiryTimer = 0;
        if (this._valid && !this._modalPromise && !this._busy) this._lock({ code: 'expired', expiresAt: exp });
      }, delay);
    }
  }
  _stopWatch() {
    if (this._watchTimer) { clearInterval(this._watchTimer); this._watchTimer = 0; }
    if (this._expiryTimer) { clearTimeout(this._expiryTimer); this._expiryTimer = 0; }
  }
  async _tick() {
    if (this._ticking || this._busy || this._modalPromise || !this._valid) return;
    this._ticking = true;
    try {
      const res = await lic.validateLicense({ force: true, engine: this._scope() });
      if (res.valid) { this._markValid(res); return; }
      if (res.code === 'offline') {
        // Network hiccup: keep a validated session alive for a short grace period, never past expiry.
        let rec = null;
        try { rec = await lic.getRecord(); } catch { rec = null; }
        const nowSrv = Date.now() + ((rec && rec.clockSkew) || (res.clockSkew || 0));
        const expiresAt = (rec && rec.expiresAt) || res.expiresAt;
        if (expiresAt && nowSrv >= expiresAt) { await this._lock({ ...res, code: 'expired', expiresAt }); return; }
        const lastOk = (rec && rec.lastValidAt) || 0;
        if (!lastOk || Date.now() - lastOk > lic.OFFLINE_GRACE_MS) { await this._lock(res); return; }
        return;
      }
      await this._lock(res);
    } finally {
      this._ticking = false;
    }
  }
  async _lock(res) {
    res = { ...(res || {}), valid: false };
    this._markInvalid(res);
    if (this.opts.onLock) { try { this.opts.onLock(res); } catch (e) { console.error(e); } }
    this._openModal({ code: res.code, reason: res }).catch(() => {});
  }

  /* ---------------------------------------------------------- dialog DOM */
  _mount() {
    if (this.dialog) return;
    const dialog = document.createElement('dialog');
    dialog.className = 'lic-dialog';
    dialog.setAttribute('aria-labelledby', 'lic-title');
    dialog.innerHTML = `
      <form class="lic-form" novalidate>
        <div class="lic-head">
          <span class="lic-icon" aria-hidden="true">🔑</span>
          <h2 id="lic-title" class="lic-title"></h2>
        </div>
        <p id="lic-desc" class="muted small lic-desc" data-lic="lic.intro"></p>
        <p id="lic-engine" class="lic-engine"></p>
        <p class="fineprint lic-engine-hint" data-lic="lic.engine.hint"></p>
        <div id="lic-info" class="lic-banner" hidden></div>
        <label class="lic-field"><span data-lic="lic.server"></span>
          <input id="lic-server" type="text" inputmode="url" autocomplete="off" spellcheck="false">
        </label>
        <p class="fineprint lic-hint" data-lic="lic.server.hint"></p>
        <label class="lic-field"><span data-lic="lic.key"></span>
          <input id="lic-key" class="lic-key-input" type="text" autocomplete="off" spellcheck="false" autocapitalize="characters">
        </label>
        <p class="fineprint lic-hint" data-lic="lic.key.hint"></p>
        <p id="lic-error" class="msg error lic-error" role="alert" hidden></p>
        <div class="lic-actions">
          <button id="lic-cancel" class="btn ghost" type="button"></button>
          <button id="lic-submit" class="btn primary" type="submit"></button>
        </div>
      </form>`;
    document.body.append(dialog);
    this.dialog = dialog;
    dialog.querySelector('form').addEventListener('submit', (e) => { e.preventDefault(); this._submit(); });
    dialog.querySelector('#lic-cancel').addEventListener('click', () => { if (!this._busy) this._settleModal(null); });
    dialog.addEventListener('cancel', (e) => {
      e.preventDefault();
      if (!this._busy) this._settleModal(null);
    });
    dialog.addEventListener('close', () => {
      if (this._resolveModal) this._settleModal(null);
    });
  }

  _q(sel) { return this.dialog.querySelector(sel); }

  _applyTexts() {
    for (const el of this.dialog.querySelectorAll('[data-lic]')) el.textContent = t(el.dataset.lic);
    this._q('#lic-engine').textContent = t('lic.engineTarget', { engine: engineLabel(this._scope()) });
    this._q('#lic-server').placeholder = t('lic.server.placeholder');
    this._q('#lic-key').placeholder = t('lic.key.placeholder');
    this._q('#lic-cancel').textContent = t('lic.close');
    this._q('#lic-submit').textContent = this._busy ? t('lic.activating') : t('lic.activate');
  }

  _setBusy(busy) {
    this._busy = busy;
    const q = (s) => this._q(s);
    q('#lic-cancel').disabled = busy;
    q('#lic-submit').disabled = busy;
    q('#lic-submit').textContent = busy ? t('lic.activating') : t('lic.activate');
    q('#lic-server').readOnly = busy;
    q('#lic-key').readOnly = busy;
  }

  _showError(code, reason) {
    this._errorCode = code || '';
    this._errorReason = reason || null;
    const el = this._q('#lic-error');
    if (!code) { el.hidden = true; el.textContent = ''; return; }
    el.textContent = licenseReason(code, reason || {});
    el.hidden = false;
  }

  async _openModal({ code = '', reason = null, prefill = true, titleKey = '', infoKey = '' } = {}) {
    this._mount();
    if (this._modalPromise) {
      if (code) this._showError(code, reason);
      return this._modalPromise;
    }

    let cfg = { key: '', serverUrl: '' };
    try { cfg = await lic.getStoredConfig(); } catch { /* defaults */ }
    if (this._modalPromise) {
      if (code) this._showError(code, reason);
      return this._modalPromise;
    }

    this._titleKey = titleKey || 'lic.title';
    this._applyTexts();
    this._q('#lic-title').textContent = t(this._titleKey);
    const serverInput = this._q('#lic-server');
    const keyInput = this._q('#lic-key');
    serverInput.value = cfg.serverUrl || lic.normalizeServerUrl(lic.LICENSE_SERVER_URL) || '';
    keyInput.value = prefill ? (cfg.key || '') : '';
    const info = this._q('#lic-info');
    if (infoKey) {
      info.hidden = false; info.className = 'lic-banner'; info.textContent = t(infoKey);
    } else {
      info.hidden = true; info.textContent = '';
    }
    this._setBusy(false);
    this._showError(code, reason);

    this._modalPromise = new Promise((resolve) => { this._resolveModal = resolve; });
    this.dialog.showModal();
    const target = serverInput.value ? keyInput : serverInput;
    setTimeout(() => { try { target.focus(); if (target === keyInput && keyInput.value) keyInput.select(); } catch { /* ignore */ } }, 0);
    return this._modalPromise;
  }

  _settleModal(result) {
    const resolve = this._resolveModal;
    this._resolveModal = null;
    this._modalPromise = null;
    this._busy = false;
    if (this.dialog && this.dialog.open) { try { this.dialog.close(); } catch { /* ignore */ } }
    if (resolve) resolve(result);
  }

  async _submit() {
    if (this._busy) return;
    const rawServer = this._q('#lic-server').value.trim();
    const rawKey = this._q('#lic-key').value.trim();
    const serverUrl = lic.normalizeServerUrl(rawServer);
    const key = lic.normalizeKey(rawKey);
    if (!rawServer) return this._showError('no_server');
    if (!serverUrl) return this._showError('bad_server_url');
    if (!rawKey) return this._showError('no_key');
    if (!key) return this._showError('invalid_key');

    this._showError('');
    this._setBusy(true);
    let res;
    try {
      const allowed = await lic.ensureServerPermission(serverUrl);
      if (!allowed) {
        this._setBusy(false);
        return this._showError('permission');
      }
      res = await lic.activateLicense({ key, serverUrl, engine: this._scope() });
    } catch {
      res = { valid: false, code: 'server_error' };
    }
    if (!this._resolveModal) return; // dialog was closed while the request was running
    if (!res || !res.valid) {
      this._setBusy(false);
      return this._showError((res && res.code) || 'invalid_key', res || {});
    }
    this._setBusy(false);
    this._markValid(res);
    this._settleModal(res);
    if (this.opts.onUnlock) { try { this.opts.onUnlock(res); } catch (e) { console.error(e); } }
  }
}
