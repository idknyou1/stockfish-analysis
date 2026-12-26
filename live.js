// Live analysis panel. Runs inside an extension-origin iframe on chess.com (or a popup window).
// It only analyzes when the host page says the position comes from a bot game or an analysis board.
import { Chess, pvToSan } from './lib/chess.js';
import { BoardView } from './lib/board.js';
import { startEngine, formatScore, winPct, scoreToCp } from './lib/engine.js';
import * as store from './lib/storage.js';
import { t, setLang, applyI18n } from './lib/i18n.js';
import { LicenseGate, licenseErrorText } from './lib/license-ui.js';

const $ = (s) => document.querySelector(s);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const mode = new URLSearchParams(location.search).get('mode') === 'window' ? 'window' : 'iframe';
const COLORS = ['#5ecb6b', '#58a6ff', '#e3b341', '#b392f0', '#f0883e'];

const L = { settings: null, engine: null, enginePromise: null, engineError: null, pos: null, paused: false, override: 'auto', token: 0, hostTab: null, snap: null, lastArrows: '', state: 'waiting', license: null, licenseGate: null, licenseEpoch: 0 };
let mini;

function send(msg) {
  if (mode === 'iframe') window.parent.postMessage({ source: 'sf-live', ...msg }, '*');
  else if (L.hostTab != null) chrome.tabs.sendMessage(L.hostTab, { source: 'sf-live', ...msg }).catch(() => {});
}

function setStatus(state) {
  L.state = state;
  const key = { waiting: 'live.waiting', analyzing: 'live.analyzing', paused: 'live.paused', done: 'live.done', locked: 'live.locked', license: 'live.license', noengine: 'live.noengine', over: 'live.gameover', starting: 'live.starting' }[state];
  $('#live-status').textContent = t(key);
  const dot = $('#live-dot');
  dot.hidden = !(state === 'analyzing' || state === 'paused' || state === 'starting');
  dot.classList.toggle('paused-dot', state === 'paused');
  $('#btn-pause').textContent = t(L.paused ? 'live.resume' : 'live.pause');
  $('#btn-pause').disabled = state === 'locked' || state === 'noengine' || state === 'license';
}

/* ------------------------------------------------------------ engine */
async function getEngine(force = false) {
  if (force && L.engine) { L.engine.destroy(); L.engine = null; }
  if (L.engine) return L.engine;
  if (L.enginePromise) return L.enginePromise;
  const epoch = L.licenseEpoch;
  let p;
  p = (async () => {
    const auth = await L.licenseGate.requireValid();
    if (!auth) { setStatus('license'); return null; }
    setStatus('starting');
    const s = L.settings;
    try {
      const e = await startEngine({ ...s, limitStrength: s.liveLimitStrength, elo: s.liveElo });
      if (epoch !== L.licenseEpoch || (L.license && !L.license.valid)) {
        try { e.destroy(); } catch { /* ignore */ }
        return null;
      }
      L.engine = e; L.engineError = null; $('#live-error').hidden = true; return e;
    } catch (err) {
      if (err && err.name === 'LicenseError') {
        L.license = { valid: false, code: err.code, ...err };
        $('#live-error').hidden = false;
        $('#live-error').textContent = t('err.license', { reason: licenseErrorText(err) });
        setStatus('license');
        return null;
      }
      L.engineError = err;
      $('#live-error').hidden = false;
      $('#live-error').textContent = err.code === 'NO_ENGINE_FILES' ? t('err.nofiles') : t('err.start', { msg: err.message });
      setStatus('noengine');
      return null;
    }
  })().catch((err) => {
    console.error(err);
    L.engineError = err;
    $('#live-error').hidden = false;
    $('#live-error').textContent = t('err.start', { msg: err.message });
    setStatus('noengine');
    return null;
  }).finally(() => { if (L.enginePromise === p) L.enginePromise = null; });
  L.enginePromise = p;
  return p;
}

function onLicenseStatus(res) {
  L.license = res;
  if (res && res.valid) {
    if (L.state === 'license') {
      $('#live-error').hidden = true;
      setStatus(L.pos ? (L.pos.allowed ? (L.paused ? 'paused' : 'starting') : 'locked') : 'waiting');
    }
  } else if (res && L.state !== 'locked') {
    setStatus('license');
  }
}

function handleLicenseLock(res) {
  L.licenseEpoch++;
  L.token++;
  if (L.engine) { try { L.engine.destroy(); } catch { /* ignore */ } L.engine = null; }
  L.enginePromise = null;
  L.snap = null;
  $('#live-lines').replaceChildren();
  const errBox = $('#live-error');
  errBox.hidden = false;
  errBox.textContent = t('err.license', { reason: licenseErrorText(res) });
  setStatus('license');
  if (mini) mini.setArrows([]);
  pushArrows([]);
}

function onLicenseUnlock() {
  $('#live-error').hidden = true;
  if (!L.enginePromise) {
    if (L.pos && L.pos.allowed) {
      if (!L.paused) { L.lastArrows = ''; analyze(); }
    } else setStatus(L.pos ? 'locked' : (L.paused ? 'paused' : 'waiting'));
  }
}

async function applyStrength() {
  if (!L.engine) return;
  await L.engine.stopAndWait();
  await L.engine.configure({ hash: L.settings.hash, threads: 1, limitStrength: L.settings.liveLimitStrength, elo: L.settings.liveElo });
  analyze();
}

/** FEN with the user's side-to-move override applied (castling kept, en passant dropped). */
function effectiveFen() {
  const fen = L.pos.fen;
  if (L.override === 'auto' || fen.split(' ')[1] === L.override) return fen;
  const p = fen.split(' ');
  p[1] = L.override;
  p[3] = '-';
  const f = p.join(' ');
  try { new Chess(f); return f; } catch { return fen; }
}

async function analyze() {
  if (!L.pos || !L.pos.allowed || L.paused) return;
  const token = ++L.token;
  const fen = effectiveFen();
  let g;
  try { g = new Chess(fen); } catch (e) { $('#lock').hidden = false; $('#lock').textContent = t('live.badpos', { msg: e.message }); return; }
  $('#lock').hidden = true;
  renderPosition(g);
  const over = g.gameOverReason();
  if (over === 'checkmate' || over === 'stalemate' || over === 'insufficient') {
    if (L.engine) L.engine.stop();
    setStatus('over');
    renderLines(null, fen);
    pushArrows([]);
    return;
  }
  setStatus('starting');
  const eng = await getEngine();
  if (!eng || token !== L.token) return;
  setStatus('analyzing');
  const cap = L.settings.liveDepth;
  const res = await eng.search({
    fen, depth: cap || undefined, infinite: cap === 0, multipv: L.settings.liveMultipv,
    onInfo: (snap) => { if (token === L.token) queue(snap, fen); },
  }).catch(() => null);
  if (!res || token !== L.token || res.cancelled) return;
  if (res.lines.length) renderLines(res, fen);
  if (!L.paused) setStatus(res.stopped ? 'paused' : 'done');
}

let raf = false;
function queue(snap, fen) {
  L.snap = { snap, fen };
  if (raf) return;
  raf = true;
  const run = () => { if (!raf) return; raf = false; if (L.snap) renderLines(L.snap.snap, L.snap.fen); };
  requestAnimationFrame(run);
  setTimeout(run, 250); // rAF is paused in background tabs; keep results and board arrows flowing there too
}

/* ------------------------------------------------------------ rendering */
function renderPosition(g) {
  $('#live-turn').textContent = t(g.turn === 'w' ? 'turn.w' : 'turn.b') + (g.inCheck() ? ' · ' + t('turn.check') : '');
  if (mini) { mini.setFlipped(!!L.pos.flipped); mini.render(g, {}); }
  const note = [];
  if (L.pos.approx) note.push(t('live.approx'));
  if (L.override !== 'auto') note.push(t('live.overridden'));
  $('#live-note').textContent = note.join(' ');
}

function renderLines(snap, fen) {
  const box = $('#live-lines');
  if (!snap || !snap.lines.length) { box.replaceChildren(); return; }
  $('#live-depth').textContent = t('eng.depth', { d: snap.depth || '–', sd: snap.seldepth || snap.depth || '–' });
  $('#live-time').textContent = (snap.time ? (snap.time / 1000).toFixed(1) + ' s' : '') + (snap.nps ? ' · ' + t('eng.nps', { n: Math.round(snap.nps / 1000) }) : '');
  const cap = L.settings.liveDepth;
  $('#live-progress').style.width = cap ? clamp((snap.depth / cap) * 100, 2, 100) + '%' : '100%';
  box.innerHTML = snap.lines.map((l, i) => {
    const pv = pvToSan(fen, l.pv, 6).map((m) => `${m.num ? `<i>${m.num}</i>` : ''}${esc(m.san)}`);
    const first = pv.shift();
    const sc = formatScore(l.white);
    const cls = l.white.mate !== undefined ? (l.white.mate > 0 ? 'pos' : 'neg') : (l.white.cp > 15 ? 'pos' : l.white.cp < -15 ? 'neg' : '');
    return `<li><span class="swatch" style="background:${COLORS[i]}"></span><span class="ev ${cls}">${esc(sc)}</span><span class="pv"><b>${first}</b> ${pv.join(' ')}</span></li>`;
  }).join('');
  const top = snap.lines[0].white;
  const cp = scoreToCp(top);
  const el = $('#live-eval');
  el.textContent = formatScore(top);
  el.title = t('live.evalTip');
  $('#live-bar .hw').style.width = clamp(winPct(cp), 2, 98) + '%';
  $('#live-bar').style.flexDirection = L.pos && L.pos.flipped ? 'row-reverse' : 'row';
  const arrows = snap.lines.map((l, i) => ({ from: l.pv[0].slice(0, 2), to: l.pv[0].slice(2, 4), rank: i, color: COLORS[i] }));
  if (mini) mini.setArrows(arrows.map((a) => ({ ...a, opacity: a.rank === 0 ? 0.85 : 0.55 })));
  pushArrows(arrows);
}

function pushArrows(arrows) {
  const payload = L.settings.liveBoardArrows ? arrows : [];
  const key = JSON.stringify(payload) + (L.pos ? L.pos.fen : '');
  if (key === L.lastArrows) return;
  L.lastArrows = key;
  send({ type: 'arrows', arrows: payload });
}

/* ------------------------------------------------------------ host messages */
function onHost(msg) {
  if (msg.type === 'position') {
    const changed = !L.pos || L.pos.fen !== msg.fen || L.pos.allowed !== msg.allowed;
    L.pos = msg;
    if (!msg.allowed) {
      $('#lock').hidden = false;
      $('#lock').textContent = t('live.notallowed');
      if (L.engine) L.engine.stop();
      L.token++;
      setStatus('locked');
      pushArrows([]);
      return;
    }
    if (mini) mini.setFlipped(!!msg.flipped);
    if (changed) { L.snap = null; L.lastArrows = ''; analyze(); }
  } else if (msg.type === 'noboard') {
    setStatus('waiting');
    if (L.engine) L.engine.stop();
    L.token++;
    L.pos = null;
    $('#live-lines').replaceChildren();
    pushArrows([]);
  }
}

window.addEventListener('message', (e) => {
  if (mode !== 'iframe' || e.source !== window.parent || !e.data || e.data.source !== 'sf-host') return;
  onHost(e.data);
});
if (mode === 'window' && globalThis.chrome && chrome.runtime) {
  chrome.runtime.onMessage.addListener((msg, sender) => {
    if (!msg || msg.source !== 'sf-host') return;
    if (sender.tab) L.hostTab = sender.tab.id;
    onHost(msg);
  });
}

/* ------------------------------------------------------------ controls */
function togglePause() {
  L.paused = !L.paused;
  if (L.paused) { L.token++; if (L.engine) L.engine.stop(); setStatus('paused'); }
  else { setStatus(L.pos ? 'starting' : 'waiting'); analyze(); }
}

function syncForm() {
  const s = L.settings;
  $('#l-depth').value = s.liveDepth; $('#o-depth').textContent = s.liveDepth === 0 ? '∞' : s.liveDepth;
  $('#l-multipv').value = s.liveMultipv; $('#o-multipv').textContent = s.liveMultipv;
  $('#l-limit').checked = s.liveLimitStrength; $('#l-elo').value = s.liveElo; $('#o-elo').textContent = s.liveElo;
  $('#l-elo').disabled = !s.liveLimitStrength;
  $('#l-arrows').checked = s.liveBoardArrows; $('#l-mini').checked = s.liveMiniBoard;
  $('#mini-wrap').hidden = !s.liveMiniBoard;
}

async function change(patch, then) {
  L.settings = await store.saveSettings(patch);
  syncForm();
  if (then) then();
}

function wire() {
  $('#btn-pause').onclick = togglePause;
  $('#btn-close').onclick = () => send({ type: 'close' });
  $('#btn-min').onclick = () => send({ type: 'minimize' });
  $('#btn-popout').onclick = () => send({ type: 'popout' });
  $('#l-depth').oninput = (e) => change({ liveDepth: +e.target.value });
  $('#l-depth').onchange = () => { L.lastArrows = ''; analyze(); };
  $('#l-multipv').oninput = (e) => change({ liveMultipv: +e.target.value });
  $('#l-multipv').onchange = () => { L.lastArrows = ''; analyze(); };
  $('#l-limit').onchange = (e) => change({ liveLimitStrength: e.target.checked }, applyStrength);
  $('#l-elo').oninput = (e) => change({ liveElo: +e.target.value });
  $('#l-elo').onchange = applyStrength;
  $('#l-arrows').onchange = (e) => change({ liveBoardArrows: e.target.checked }, () => { L.lastArrows = ''; if (!e.target.checked) pushArrows([]); else if (L.snap) renderLines(L.snap.snap, L.snap.fen); });
  $('#l-mini').onchange = (e) => change({ liveMiniBoard: e.target.checked });
  $('#l-side').onchange = (e) => { L.override = e.target.value; L.snap = null; analyze(); };
  window.addEventListener('keydown', (e) => { if (e.key === ' ' && e.target === document.body) { e.preventDefault(); togglePause(); } });
}

async function init() {
  L.settings = await store.getSettings();
  document.documentElement.dataset.theme = L.settings.theme;
  setLang(L.settings.lang);
  applyI18n(document);
  if (mode === 'window') document.body.classList.add('window-mode');
  mini = new BoardView($('#mini-board'), { interactive: false });
  mini.render(new Chess(), {});
  syncForm();
  wire();
  setStatus('waiting');
  L.licenseGate = new LicenseGate({
    getEngine: () => L.settings.engineBuild,
    onStatus: (res) => onLicenseStatus(res),
    onLock: (res) => handleLicenseLock(res),
    onUnlock: () => onLicenseUnlock(),
  });
  await L.licenseGate.init();
  if (globalThis.chrome && chrome.storage) chrome.storage.onChanged.addListener((ch, area) => {
    if (area === 'local' && ch.settings) {
      const prevBuild = L.settings.engineBuild;
      L.settings = { ...L.settings, ...ch.settings.newValue };
      setLang(L.settings.lang); applyI18n(document); L.licenseGate?.refreshTexts(); syncForm(); setStatus(L.state);
      if (L.settings.engineBuild !== prevBuild) {
        // A key only unlocks one engine build: restart the engine with the newly selected one.
        if (L.engine) { try { L.engine.destroy(); } catch { /* ignore */ } L.engine = null; }
        L.enginePromise = null;
        getEngine();
      }
    }
  });
  send({ type: 'ready' });
  if (mode === 'window') chrome.runtime.sendMessage({ source: 'sf-live', type: 'window-ready' }).catch(() => {});
  getEngine();
}

init();
