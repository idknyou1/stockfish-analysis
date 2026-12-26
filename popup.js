import { locateEngineFiles, StockfishEngine } from './lib/engine.js';
import * as store from './lib/storage.js';
import { t, setLang, applyI18n } from './lib/i18n.js';
import { LicenseGate, licenseErrorText, licenseSummaryText } from './lib/license-ui.js';

const $ = (s) => document.querySelector(s);
let settings, tab = null, status = null, gate = null;

function renderLicense() {
  const el = $('#eng-license');
  if (!el) return;
  const res = gate && gate.summary();
  el.textContent = res ? licenseSummaryText(res) : t('lic.status.checking');
}

async function activeTab() {
  const [t0] = await chrome.tabs.query({ active: true, currentWindow: true });
  return t0 && t0.url && /^https:\/\/www\.chess\.com\//.test(t0.url) ? t0 : null;
}

function renderPage() {
  const dot = $('#page-dot'), txt = $('#page-status'), a = $('#p-analyze'), l = $('#p-live');
  a.disabled = true; l.disabled = true; dot.className = 'dot';
  $('#p-hint').textContent = '';
  if (!tab) { txt.textContent = t('pop.notchess'); return; }
  if (!status) { dot.classList.add('warn'); txt.textContent = t('pop.reload'); return; }
  const k = status.kind;
  if (k === 'game') { dot.classList.add(status.completed ? 'ok' : 'warn'); txt.textContent = t(status.completed ? 'pop.game.done' : 'pop.game.maybe'); a.disabled = false; }
  else if (k === 'bot') { dot.classList.add('ok'); txt.textContent = t('pop.bot'); a.disabled = false; l.disabled = false; }
  else if (k === 'analysis') { dot.classList.add('ok'); txt.textContent = t('pop.analysisboard'); a.disabled = false; l.disabled = false; }
  else { txt.textContent = t('pop.other'); $('#p-hint').textContent = t('pop.hint.other'); }
  l.textContent = t(status.liveOpen ? 'pop.live.close' : 'pop.live');
}

async function refreshStatus() {
  tab = await activeTab();
  status = null;
  if (tab) { try { status = await chrome.tabs.sendMessage(tab.id, { type: 'SF_STATUS' }); } catch { status = null; } }
  renderPage();
}

async function checkEngine(handshake) {
  const dot = $('#eng-dot'), txt = $('#eng-status'), det = $('#eng-detail');
  dot.className = 'dot'; det.textContent = '';
  const found = await locateEngineFiles(chrome.runtime.getURL(''), settings.engineBuild);
  if (!found.ok) { dot.classList.add('bad'); txt.textContent = t('chip.error'); det.textContent = t('err.nofiles'); return; }
  const build = found.chosen.build;
  if (!handshake) { dot.classList.add('ok'); txt.textContent = t('pop.engine.found'); det.textContent = 'engine/' + found.chosen.js; return; }
  // Stockfish must not start without a key validated by the license server.
  const auth = await gate.requireValid();
  if (!auth) {
    dot.classList.add('bad');
    txt.textContent = t('chip.locked');
    const cur = gate.summary();
    det.textContent = cur && !cur.valid ? licenseErrorText(cur) : '';
    return;
  }
  txt.textContent = t('chip.starting');
  const eng = new StockfishEngine({ url: found.chosen.jsUrl, wasmUrl: found.chosen.wasmUrl, initTimeout: 15000, build });
  try {
    const t0 = performance.now();
    await eng.init();
    const r = await eng.search({ fen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', depth: 8 });
    dot.classList.add('ok');
    txt.textContent = (eng.name || 'Stockfish').replace(/\s+by\b.*$/i, '');
    det.textContent = t('pop.engine.ok', { move: r.bestmove, ms: Math.round(performance.now() - t0) });
  } catch (e) {
    dot.classList.add('bad');
    if (e && e.name === 'LicenseError') { txt.textContent = t('chip.locked'); det.textContent = t('err.license', { reason: licenseErrorText(e) }); }
    else { txt.textContent = t('chip.error'); det.textContent = t('err.start', { msg: e.message }); }
  }
  eng.destroy();
  renderLicense();
}

async function init() {
  settings = await store.getSettings();
  document.documentElement.dataset.theme = settings.theme;
  setLang(settings.lang); applyI18n(document);
  gate = new LicenseGate({
    getEngine: () => settings.engineBuild,
    onStatus: () => renderLicense(),
    onLock: () => renderLicense(),
    onUnlock: () => renderLicense(),
  });
  await gate.init();
  renderLicense();
  $('#p-lang').value = settings.lang;
  $('#p-lang').onchange = async (e) => { settings = await store.saveSettings({ lang: e.target.value }); setLang(settings.lang); applyI18n(document); gate.refreshTexts(); renderPage(); renderLicense(); checkEngine(false); };
  $('#p-analyze').onclick = async () => { if (!tab) return; await chrome.tabs.sendMessage(tab.id, { type: 'SF_ANALYZE' }).catch(() => {}); window.close(); };
  $('#p-live').onclick = async () => { if (!tab) return; await chrome.tabs.sendMessage(tab.id, { type: 'SF_LIVE_TOGGLE' }).catch(() => {}); await refreshStatus(); };
  $('#p-dashboard').onclick = () => { chrome.tabs.create({ url: chrome.runtime.getURL('analysis.html#dashboard') }); window.close(); };
  $('#p-license').onclick = () => gate.open();
  $('#p-settings').onclick = () => { chrome.tabs.create({ url: chrome.runtime.getURL('analysis.html#settings') }); window.close(); };
  $('#p-test').onclick = () => checkEngine(true);
  await refreshStatus();
  checkEngine(false);
}
init();
