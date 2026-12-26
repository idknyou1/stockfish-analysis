import { Chess, START_FEN, parsePgn, buildPgn, pvToSan } from './lib/chess.js';
import { BoardView } from './lib/board.js';
import { startEngine, EngineSetupError, formatScore, winPct, scoreToCp } from './lib/engine.js';
import { analyzePositions, classifyGame, CLASSES, NAG } from './lib/analyzer.js';
import { identifyOpening } from './lib/openings.js';
import * as store from './lib/storage.js';
import { t, setLang, applyI18n } from './lib/i18n.js';
import { LicenseGate, licenseErrorText, licenseSummaryText, licenseDetailsText, licenseStatusLabel } from './lib/license-ui.js';

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const hasChrome = !!(globalThis.chrome && chrome.runtime && chrome.runtime.id);

const SAMPLE_PGN = `[Event "Paris opera house"]
[Site "Paris FRA"]
[Date "1858.??.??"]
[White "Paul Morphy"]
[Black "Duke of Brunswick and Count Isouard"]
[Result "1-0"]

1. e4 e5 2. Nf3 d6 3. d4 Bg4 4. dxe5 Bxf3 5. Qxf3 dxe5 6. Bc4 Nf6 7. Qb3 Qe7 8. Nc3 c6 9. Bg5 b5 10. Nxb5 cxb5 11. Bxb5+ Nbd7 12. O-O-O Rd8 13. Rxd7 Rxd7 14. Rd1 Qe6 15. Bxd7+ Nxd7 16. Qb8+ Nxb8 17. Rd8# 1-0`;

const S = {
  settings: null, engine: null, enginePromise: null, engineState: 'off', engineError: null, engineOn: true,
  game: null, analysis: null, evals: [],
  ply: 0, inVar: false, varMoves: [], varFrom: 0,
  flipped: false, batch: false, stopBatch: false, token: 0, snap: null, chess: null, view: 'dashboard', tab: 'moves',
  pending: null, license: null, licenseGate: null, licenseEpoch: 0,
};
let board;

/* ---------------------------------------------------------------- helpers */
function toast(msg, ms = 3200) {
  const el = $('#toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toast.t);
  toast.t = setTimeout(() => { el.hidden = true; }, ms);
}
const pieceName = (p) => t('piece.' + p);
function fmtMover(cp) {
  if (Math.abs(cp) >= 9000) return (cp > 0 ? '#' : '-#') + Math.round((10000 - Math.abs(cp)) / 50);
  return (cp > 0 ? '+' : '') + (cp / 100).toFixed(2);
}
const evalScore = (ev) => (ev.terminal ? ev : ev.mate != null ? { mate: ev.mate } : { cp: ev.cp });
const mainMoves = () => (S.game ? S.game.moves : []);
const curMoves = () => (S.inVar ? S.varMoves : mainMoves());
const curFen = () => (S.ply === 0 ? S.game.startFen : curMoves()[S.ply - 1].fen);
function startInfo() {
  const p = S.game.startFen.split(' ');
  return { num: parseInt(p[5], 10) || 1, turn: p[1] === 'b' ? 'b' : 'w' };
}

/* ---------------------------------------------------------------- engine */
function setChip(state, text) {
  const chip = $('#engine-chip');
  chip.dataset.state = state;
  $('#engine-chip-text').textContent = text;
}

async function ensureEngine({ force = false } = {}) {
  if (force && S.engine) { S.engine.destroy(); S.engine = null; S.enginePromise = null; }
  if (S.engine) return S.engine;
  if (S.enginePromise) return S.enginePromise;
  S.engineState = 'starting';
  setChip('busy', t('chip.starting'));
  const epoch = S.licenseEpoch;
  let p;
  p = (async () => {
    // No Stockfish without a key validated by the license server; prompt when missing/invalid.
    const auth = await S.licenseGate.requireValid();
    if (!auth) {
      S.engineState = 'locked';
      setChip('error', t('chip.locked'));
      setEngineState('locked');
      renderDashEngine();
      return null;
    }
    try {
      const e = await startEngine(S.settings);
      if (epoch !== S.licenseEpoch || (S.license && !S.license.valid)) {
        try { e.destroy(); } catch { /* ignore */ }
        return null;
      }
      S.engine = e;
      S.engineState = 'ready';
      S.engineError = null;
      setChip('ok', t('chip.ready', { name: shortName(e.name) }));
      renderDashEngine();
      return e;
    } catch (err) {
      if (epoch !== S.licenseEpoch) return null;
      if (err && err.name === 'LicenseError') {
        S.engineState = 'locked';
        S.engineError = err;
      } else {
        S.engineState = 'error';
        S.engineError = err;
      }
      setChip('error', t(S.engineState === 'locked' ? 'chip.locked' : 'chip.error'));
      renderDashEngine();
      showEngineError();
      return null;
    }
  })().catch((err) => {
    S.engineState = 'error';
    S.engineError = err;
    setChip('error', t('chip.error'));
    renderDashEngine();
    showEngineError();
    return null;
  }).finally(() => { if (S.enginePromise === p) S.enginePromise = null; });
  S.enginePromise = p;
  return p;
}
const shortName = (n) => (n || 'Stockfish').replace(/\s+by\b.*$/i, '').replace(/^Stockfish\s*/i, 'Stockfish ').trim();

function engineErrorText(err) {
  if (!err) return '';
  if (err.name === 'LicenseError' || err.license) return t('err.license', { reason: licenseErrorText(err) });
  if (err.code === 'NO_ENGINE_FILES') return t('err.nofiles');
  return t('err.start', { msg: err.message });
}

function showEngineError() {
  const el = $('#eng-error');
  if (!S.engineError) { el.hidden = true; return; }
  el.hidden = false;
  el.textContent = engineErrorText(S.engineError);
  setEngineState(S.engineState === 'locked' ? 'locked' : 'error');
}

function handleLicenseLock(res) {
  S.licenseEpoch++;
  S.stopBatch = true;
  S.token++;
  if (S.engine) { try { S.engine.destroy(); } catch { /* ignore */ } S.engine = null; }
  S.enginePromise = null;
  S.engineState = 'locked';
  S.engineError = null;
  if (S.batch) {
    S.batch = false;
    $('#btn-analyze-game').hidden = false;
    $('#btn-stop-game').hidden = true;
    $('#run-progress').hidden = true;
    $('#run-text').textContent = t('lic.locked', { reason: licenseErrorText(res) });
  }
  setChip('error', t('chip.locked'));
  setEngineState('locked');
  renderDashEngine();
}

function renderLicense() {
  const res = S.license;
  const dash = $('#dash-license');
  if (dash) {
    dash.hidden = !res;
    if (res) {
      $('#dash-license-dot').className = 'dot ' + (res.valid && res.code !== 'checking' ? 'ok' : 'bad');
      $('#dash-license-text').textContent = licenseSummaryText(res);
    }
  }
  const dot = $('#license-dot'), st = $('#license-status'), det = $('#license-details');
  if (dot && st) {
    dot.className = 'dot ' + (res && res.valid ? 'ok' : res ? 'bad' : '');
    st.textContent = res ? licenseStatusLabel(res) : t('lic.status.checking');
    det.textContent = res ? licenseDetailsText(res) : '';
  }
}

async function applyEngineSettings() {
  if (!S.engine) return;
  await S.engine.stopAndWait();
  await S.engine.configure({ hash: S.settings.hash, threads: S.settings.threads, limitStrength: S.settings.limitStrength, elo: S.settings.elo });
  scheduleSearch();
}

function setEngineState(state) {
  const label = { idle: 'eng.idle', starting: 'eng.starting', analyzing: 'eng.analyzing', done: 'eng.done', off: 'eng.off', error: 'eng.error', over: 'eng.over', batch: 'eng.batch', locked: 'eng.locked' }[state];
  $('#engine-state').textContent = t(label);
  $('#analyzing-dot').hidden = !(state === 'analyzing' || state === 'batch');
  $('#engine-state').dataset.state = state;
}

let searchTimer = 0;
function scheduleSearch() {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(runSearch, 120);
}

async function runSearch() {
  if (S.view !== 'analysis' || !S.game || S.batch) return;
  const token = ++S.token;
  S.snap = null;
  renderEngine(cachedSnap());
  if (!S.engineOn) { if (S.engine) S.engine.stop(); setEngineState('off'); return; }
  const g = S.chess;
  const over = g.gameOverReason();
  if (over === 'checkmate' || over === 'stalemate' || over === 'insufficient') { if (S.engine) S.engine.stop(); setEngineState('over'); renderEngine(null); return; }
  setEngineState('starting');
  const eng = await ensureEngine();
  if (!eng || token !== S.token) return;
  setEngineState('analyzing');
  const fen = g.fen();
  const res = await eng.search({
    fen, depth: S.settings.exploreDepth, multipv: S.settings.exploreMultipv,
    onInfo: (snap) => { if (token === S.token) queueRender(snap); },
  }).catch(() => null);
  if (!res || token !== S.token || res.cancelled) return;
  if (res.lines.length) renderEngine(res);
  setEngineState(res.stopped ? 'idle' : 'done');
  $('#eng-progress').hidden = true;
}

let rafPending = false;
function queueRender(snap) {
  S.snap = snap;
  if (rafPending) return;
  rafPending = true;
  requestAnimationFrame(() => { rafPending = false; renderEngine(S.snap); });
}

/** Cached evaluation of the displayed main-line position, so analysed games show instantly. */
function cachedSnap() {
  if (S.inVar || !S.evals[S.ply]) return null;
  const ev = S.evals[S.ply];
  if (ev.terminal || !ev.pv.length) return { cached: true, depth: ev.depth, lines: [], terminal: ev };
  return { cached: true, depth: ev.depth, fen: curFen(), lines: [{ multipv: 1, depth: ev.depth, white: evalScore(ev), pv: ev.pv }] };
}

function renderEngine(snap) {
  const box = $('#eng-lines');
  const fen = curFen();
  if (!snap || (!snap.lines.length && !snap.terminal)) {
    box.replaceChildren();
    $('#eng-depth').textContent = '–';
    $('#eng-nps').textContent = '';
    board.setArrows([]);
    setEvalBar(null);
    return;
  }
  if (snap.terminal) { setEvalBar(snap.terminal); board.setArrows([]); box.innerHTML = `<li class="line"><span class="ev">${esc(formatScore(snap.terminal))}</span><span class="pv">${esc(t(snap.terminal.terminal === 'checkmate' ? 'turn.mate' : 'turn.draw'))}</span></li>`; return; }
  $('#eng-depth').textContent = t('eng.depth', { d: snap.depth || '–', sd: snap.seldepth || snap.depth || '–' });
  $('#eng-nps').textContent = snap.nps ? t('eng.nps', { n: Math.round(snap.nps / 1000) }) : '';
  const bar = $('#eng-progress');
  bar.hidden = !!snap.cached || snap.stopped !== undefined || !(snap.depth && S.settings.exploreDepth);
  if (!bar.hidden) $('i', bar).style.width = clamp((snap.depth / S.settings.exploreDepth) * 100, 2, 100) + '%';
  box.innerHTML = snap.lines.map((l, li) => {
    const pv = pvToSan(fen, l.pv, 10);
    const moves = pv.map((m, k) => `<span class="pvm" data-line="${li}" data-k="${k}">${m.num ? `<i>${m.num}</i>` : ''}${esc(m.san)}</span>`).join(' ');
    const sc = formatScore(l.white);
    const cls = l.white.mate !== undefined ? (l.white.mate > 0 ? 'pos' : 'neg') : (l.white.cp > 15 ? 'pos' : l.white.cp < -15 ? 'neg' : '');
    return `<li class="line"><span class="ev ${cls}">${esc(sc)}</span><span class="pv">${moves}</span></li>`;
  }).join('');
  box._lines = snap.lines;
  setEvalBar(snap.lines[0].white);
  if (S.settings.showArrows) {
    const colors = ['#5ecb6b', '#58a6ff', '#e3b341', '#b392f0', '#f0883e'];
    board.setArrows(snap.lines.map((l, i) => ({ from: l.pv[0].slice(0, 2), to: l.pv[0].slice(2, 4), color: colors[i] || '#999', opacity: i === 0 ? 0.85 : 0.55 })));
  } else board.setArrows([]);
}

function setEvalBar(score) {
  const w = $('#evalbar-white'), b = $('#evalbar-black'), label = $('#evalbar-label');
  if (!score) { w.style.height = '50%'; b.style.height = '50%'; label.textContent = '0.0'; return; }
  const cp = score.terminal ? score.cp : scoreToCp(score);
  const pct = clamp(winPct(cp), 2, 98);
  w.style.height = pct + '%';
  b.style.height = 100 - pct + '%';
  const txt = formatScore(score);
  label.textContent = txt.replace(/^\+/, '');
  label.dataset.side = cp >= 0 ? 'w' : 'b';
  $('#evalbar').title = t('eval.bar', { v: txt });
}

/* ---------------------------------------------------------------- game loading */
function plyLabel(i) {
  const { num, turn } = startInfo();
  const off = turn === 'b' ? 1 : 0;
  return { n: num + Math.floor((i + off) / 2), white: (i + off) % 2 === 0 };
}

async function openGame(parsed, { autostart = false, source = '' } = {}) {
  const headers = { ...parsed.headers };
  const sans = parsed.moves.map((m) => m.san);
  const id = store.gameId(headers, sans, parsed.startFen);
  S.game = { id, headers, startFen: parsed.startFen, moves: parsed.moves, result: parsed.result || headers.Result || '*', source };
  S.analysis = null; S.evals = []; S.inVar = false; S.varMoves = []; S.varFrom = 0; S.ply = 0;
  const stored = await store.getGame(id);
  if (stored && stored.analysis) { S.analysis = stored.analysis; S.evals = stored.evals || []; }
  if (S.engine) S.engine.newGame().catch(() => {});
  showView('analysis');
  renderPlayers();
  refresh();
  renderReport();
  renderOpeningTab();
  $('#btn-analyze-game').textContent = t(S.analysis && S.analysis.complete ? 'run.again' : 'run.start');
  if (!stored) await persistGame();
  if (autostart && !(S.analysis && S.analysis.complete)) analyzeWholeGame();
}

function compactMoves(ms) { return ms.map((m) => ({ san: m.san, uci: m.uci, from: m.from, to: m.to, fen: m.fen, color: m.color, piece: m.piece, captured: m.captured, promotion: m.promotion })); }

async function persistGame() {
  const g = S.game;
  const opening = identifyOpening(g.moves.map((m) => m.san));
  await store.saveGame({
    id: g.id, headers: g.headers, startFen: g.startFen, moves: compactMoves(g.moves), result: g.result,
    analysis: S.analysis, evals: S.evals, opening: opening ? opening.name : '',
  });
  renderHistory();
}

function loadFen(fen) {
  let c;
  try { c = new Chess(fen.trim()); } catch (e) { return showImportMessage(t('imp.badfen', { msg: e.message })); }
  openGame({ headers: { Event: 'Position', White: t('pos.white'), Black: t('pos.black') }, startFen: c.fen(), moves: [], result: '*' });
}

function importText(text, opts = {}) {
  const raw = (text || '').trim();
  if (!raw) return showImportMessage(t('imp.empty'));
  const looksFen = /^[pnbrqkPNBRQK1-8]{1,8}(\/[pnbrqkPNBRQK1-8]{1,8}){7}(\s|$)/.test(raw);
  if (looksFen && !/\[/.test(raw)) return loadFen(raw.split('\n')[0]);
  const games = parsePgn(raw);
  if (!games.length) return showImportMessage(t('imp.nogame'));
  if (games.length > 1) return pickGame(games, opts);
  const g = games[0];
  if (!g.moves.length && g.error) return showImportMessage(t('imp.error', { msg: g.error }));
  if (g.error) toast(t('imp.partial', { n: g.moves.length, msg: g.error }), 6000);
  hideImportMessage();
  return openGame(g, opts);
}

function pickGame(games, opts) {
  const list = $('#pick-list');
  list.innerHTML = games.map((g, i) => `<li><button class="btn wide" data-i="${i}">${esc(g.headers.White || '?')} – ${esc(g.headers.Black || '?')} <span class="muted">${esc(g.result)} · ${t('hist.plies', { n: g.moves.length })}</span></button></li>`).join('');
  list.onclick = (e) => {
    const b = e.target.closest('button[data-i]');
    if (!b) return;
    $('#dlg-pick').close();
    openGame(games[+b.dataset.i], opts);
  };
  $('#dlg-pick').showModal();
}

function showImportMessage(msg) { const el = $('#import-msg'); el.textContent = msg; el.hidden = false; showView('dashboard'); }
function hideImportMessage() { $('#import-msg').hidden = true; }

/* ---------------------------------------------------------------- navigation & board */
function goTo(ply) {
  ply = clamp(ply, 0, curMoves().length);
  if (S.inVar && ply <= S.varFrom) S.inVar = false;
  S.ply = clamp(ply, 0, curMoves().length);
  refresh();
}

function refresh() {
  if (!S.game) return;
  const fen = curFen();
  S.chess = new Chess(fen);
  const ms = curMoves();
  const last = S.ply > 0 ? { from: ms[S.ply - 1].from, to: ms[S.ply - 1].to } : null;
  board.render(S.chess, { lastMove: last });
  const row = !S.inVar && S.analysis && S.ply > 0 ? S.analysis.rows[S.ply - 1] : null;
  board.setBadge(row ? last.to : null, row ? row.cls : null);
  renderMoveList();
  renderVariation();
  renderInsight(row);
  renderPositionInfo();
  renderEngine(cachedSnap());
  updateGraphCursor();
  $('#btn-reset').disabled = !S.varMoves.length;
  if (S.tab === 'export') renderExport();
  if (S.tab === 'explorer') renderOpeningTab();
  scheduleSearch();
}

function renderPlayers() {
  const h = S.game.headers;
  const w = { name: h.White || t('pos.white'), elo: h.WhiteElo ? `(${h.WhiteElo})` : '' };
  const b = { name: h.Black || t('pos.black'), elo: h.BlackElo ? `(${h.BlackElo})` : '' };
  const [top, bot] = S.flipped ? [w, b] : [b, w];
  $('#name-top').textContent = top.name; $('#elo-top').textContent = top.elo;
  $('#name-bottom').textContent = bot.name; $('#elo-bottom').textContent = bot.elo;
  $('.player.top').dataset.color = S.flipped ? 'w' : 'b';
  $('.player.bottom').dataset.color = S.flipped ? 'b' : 'w';
  $('#evalbar').classList.toggle('flipped', S.flipped);
}

function renderPositionInfo() {
  const g = S.chess, el = $('#position-info');
  const over = g.gameOverReason();
  let txt;
  if (over === 'checkmate') txt = t('turn.mate');
  else if (over) txt = t('turn.draw');
  else txt = t(g.turn === 'w' ? 'turn.w' : 'turn.b') + (g.inCheck() ? ' · ' + t('turn.check') : '');
  if (S.ply === curMoves().length && !S.inVar && S.game.result !== '*') txt += ' · ' + S.game.result;
  el.textContent = txt;
}

function renderMoveList() {
  const ms = mainMoves();
  const rows = S.analysis ? S.analysis.rows : [];
  const el = $('#movelist');
  if (!ms.length) { el.innerHTML = `<p class="empty">${esc(t('moves.none'))}</p>`; return; }
  let html = '';
  const { num, turn } = startInfo();
  const btn = (i) => {
    const r = rows[i];
    const cur = !S.inVar && S.ply === i + 1 ? ' current' : '';
    const badge = r ? `<i class="cls ${r.cls}" title="${esc(t('cls.' + r.cls))}"></i>` : '';
    return `<button class="mv${cur}" data-ply="${i + 1}">${esc(ms[i].san)}${badge}</button>`;
  };
  let i = 0;
  let n = num;
  if (turn === 'b') { html += `<div class="mrow"><span class="num">${n}.</span><span class="mv ghosty">…</span>${btn(0)}</div>`; i = 1; n++; }
  for (; i < ms.length; i += 2, n++) html += `<div class="mrow"><span class="num">${n}.</span>${btn(i)}${i + 1 < ms.length ? btn(i + 1) : ''}</div>`;
  el.innerHTML = html;
  const cur = $('.mv.current', el);
  if (cur) cur.scrollIntoView({ block: 'nearest' });
}

function renderVariation() {
  const box = $('#variation');
  const extra = S.varMoves.slice(S.varFrom);
  box.hidden = !extra.length;
  if (!extra.length) return;
  const { num, turn } = startInfo();
  const off = turn === 'b' ? 1 : 0;
  $('#var-moves').innerHTML = extra.map((m, k) => {
    const idx = S.varFrom + k;
    const white = (idx + off) % 2 === 0, n = num + Math.floor((idx + off) / 2);
    const label = white ? `${n}.` : (k === 0 ? `${n}...` : '');
    const cur = S.inVar && S.ply === idx + 1 ? ' current' : '';
    return `${label ? `<i class="num">${label}</i>` : ''}<button class="mv${cur}" data-vply="${idx + 1}">${esc(m.san)}</button>`;
  }).join(' ');
}

function renderInsight(row) {
  const el = $('#insight');
  if (!row) { el.hidden = true; return; }
  const parts = [];
  parts.push(`<div class="ins-head"><i class="cls ${row.cls}"></i><strong>${esc(row.san)}</strong><span class="cls-name ${row.cls}">${esc(t('cls.' + row.cls))}</span><span class="ins-eval">${esc(fmtMover(row.evalBefore))} → ${esc(fmtMover(row.evalAfter))}</span></div>`);
  if (row.reasons && row.reasons.length) {
    const lines = row.reasons.map((r) => t('reason.' + r.code, { ...r, piece: r.piece ? pieceName(r.piece) : '' }));
    parts.push(`<ul class="ins-reasons">${lines.map((l) => `<li>${esc(l)}</li>`).join('')}</ul>`);
  } else parts.push(`<p class="muted small">${esc(t('desc.' + row.cls))}</p>`);
  el.innerHTML = parts.join('');
  el.hidden = false;
}

function playUci(uci) {
  const g = new Chess(curFen());
  const rec = g.move(uci);
  if (!rec) return false;
  const ms = curMoves();
  if (S.ply < ms.length && ms[S.ply].uci === rec.uci) { S.ply++; refresh(); return true; }
  if (S.inVar && S.ply === S.varMoves.length) S.varMoves.push(rec);
  else { S.varMoves = ms.slice(0, S.ply).concat([rec]); S.varFrom = S.inVar ? S.varFrom : S.ply; S.inVar = true; }
  S.ply++;
  refresh();
  return true;
}

function exitVariation({ clear = false } = {}) {
  if (!S.varMoves.length) return;
  const from = S.varFrom;
  S.inVar = false;
  if (clear) { S.varMoves = []; S.varFrom = 0; }
  S.ply = Math.min(from, mainMoves().length);
  refresh();
}

/* ---------------------------------------------------------------- whole-game analysis */
async function analyzeWholeGame() {
  if (S.batch || !S.game) return;
  if (!S.game.moves.length) return toast(t('run.nomoves'));
  const eng = await ensureEngine();
  if (!eng) { showEngineError(); return toast(t('run.noengine')); }
  S.batch = true; S.stopBatch = false;
  S.token++;
  await eng.stopAndWait();
  await eng.newGame();
  setEngineState('batch');
  $('#btn-analyze-game').hidden = true; $('#btn-stop-game').hidden = false;
  $('#run-progress').hidden = false;
  const g = S.game;
  const fens = [g.startFen, ...g.moves.map((m) => m.fen)];
  const t0 = performance.now();
  const evals = await analyzePositions(eng, fens, {
    depth: S.settings.analysisDepth, movetime: S.settings.analysisMovetime, multipv: S.settings.analysisMultipv,
    shouldStop: () => S.stopBatch,
    onProgress: (i, n, snap) => {
      $('#run-progress i').style.width = clamp(((i + (snap ? 0.5 : 0)) / n) * 100, 1, 100) + '%';
      $('#run-text').textContent = t('run.progress', { i: Math.min(i + 1, n), n, d: snap ? snap.depth : '–' });
      if (snap && snap.lines.length) { setEvalBar(snap.lines[0].white); $('#eng-depth').textContent = t('eng.depth', { d: snap.depth, sd: snap.seldepth }); }
    },
  }).catch((e) => { if (!(S.license && !S.license.valid)) toast(t('err.start', { msg: e.message })); return []; });
  S.batch = false;
  $('#btn-analyze-game').hidden = false; $('#btn-stop-game').hidden = true;
  $('#run-progress').hidden = true;
  if (evals.length >= 2) {
    S.evals = evals;
    S.analysis = classifyGame(g, evals);
    const done = S.analysis.complete;
    $('#run-text').textContent = done ? t('run.done', { s: Math.round((performance.now() - t0) / 1000) }) : t('run.partial', { n: evals.length - 1 });
    if (done) await persistGame();
    $('#btn-analyze-game').textContent = t('run.again');
    renderReport();
    if (done) switchTab('report');
  } else if (!(S.license && !S.license.valid)) $('#run-text').textContent = t('run.stopped');
  S.stopBatch = false;
  refresh();
}

/* ---------------------------------------------------------------- report */
const fmt1 = (v) => (v == null ? '–' : v.toFixed(1));

function renderReport() {
  const empty = $('#report-empty'), box = $('#report');
  if (!S.analysis || !S.game) { empty.textContent = t('rep.empty'); empty.hidden = false; box.hidden = true; return; }
  empty.hidden = true; box.hidden = false;
  const a = S.analysis, h = S.game.headers;
  const names = { w: h.White || t('pos.white'), b: h.Black || t('pos.black') };
  const accCard = (c) => `<div class="acc-card"><span class="acc-name">${esc(names[c])}</span><strong class="acc-val">${a.summary[c].accuracy == null ? '–' : a.summary[c].accuracy.toFixed(1)}</strong><span class="muted small">${esc(t('rep.accuracy'))}</span></div>`;
  const rows = CLASSES.map((k) => `<tr><td><i class="cls ${k}"></i>${esc(t('cls.' + k))}</td><td>${a.summary.w.counts[k]}</td><td>${a.summary.b.counts[k]}</td></tr>`).join('');
  const hl = (r) => (r ? `<button class="chip-btn" data-goto="${r.ply + 1}"><i class="cls ${r.cls}"></i>${plyText(r.ply)} ${esc(r.san)}</button>` : '<span class="muted">–</span>');
  const crit = a.critical.map((c) => {
    const r = a.rows[c.ply];
    const why = r.reasons && r.reasons.length ? t('reason.' + r.reasons[0].code, { ...r.reasons[0], piece: r.reasons[0].piece ? pieceName(r.reasons[0].piece) : '' }) : t('desc.' + r.cls);
    return `<li><button class="crit" data-goto="${r.ply + 1}"><i class="cls ${r.cls}"></i><span><strong>${plyText(r.ply)} ${esc(r.san)}</strong> <em>${esc(t('cls.' + r.cls))}</em><br><span class="muted small">${esc(why)}</span></span></button></li>`;
  }).join('');
  box.innerHTML = `
    <div class="acc-row">${accCard('w')}${accCard('b')}</div>
    <div id="graph-wrap" class="graph-wrap"><svg id="graph" viewBox="0 0 400 90" preserveAspectRatio="none"></svg></div>
    ${a.opening ? `<p class="muted small">${esc(t('rep.opening'))}: <strong>${esc(a.opening.name)}</strong> (${esc(a.opening.eco)})</p>` : ''}
    <table class="counts"><thead><tr><th></th><th>${esc(names.w)}</th><th>${esc(names.b)}</th></tr></thead><tbody>${rows}
      <tr class="sum"><td>${esc(t('rep.acpl'))}</td><td>${fmt1(a.summary.w.acpl)}</td><td>${fmt1(a.summary.b.acpl)}</td></tr></tbody></table>
    <div class="best-worst">
      <div><span class="label">${esc(t('rep.bestmove'))}</span><div>${hl(a.best.w)} ${hl(a.best.b)}</div></div>
      <div><span class="label">${esc(t('rep.worstmove'))}</span><div>${hl(a.worst.w)} ${hl(a.worst.b)}</div></div>
    </div>
    <h3>${esc(t('rep.critical'))}</h3>
    ${crit ? `<ul class="crit-list">${crit}</ul>` : `<p class="muted">${esc(t('rep.nocritical'))}</p>`}
    ${a.complete ? '' : `<p class="msg warn">${esc(t('rep.partial'))}</p>`}`;
  drawGraph();
}

function plyText(i) { const l = plyLabel(i); return l.white ? `${l.n}.` : `${l.n}...`; }

function drawGraph() {
  const svg = $('#graph');
  if (!svg || !S.analysis) return;
  const ser = S.analysis.series, n = ser.length;
  const W = 400, H = 90, x = (i) => (n <= 1 ? 0 : (i / (n - 1)) * W), y = (v) => H - (v / 100) * H;
  const pts = ser.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`);
  const marks = S.analysis.critical.map((c) => `<circle cx="${x(c.ply + 1).toFixed(1)}" cy="${y(ser[c.ply + 1] ?? 50).toFixed(1)}" r="3" class="mk ${c.kind}"/>`).join('');
  svg.innerHTML = `<rect x="0" y="0" width="${W}" height="${H}" class="g-bg"/><polygon points="0,${H} ${pts.join(' ')} ${W},${H}" class="g-area"/><line x1="0" y1="${H / 2}" x2="${W}" y2="${H / 2}" class="g-mid"/><polyline points="${pts.join(' ')}" class="g-line"/>${marks}<line id="g-cursor" x1="0" y1="0" x2="0" y2="${H}" class="g-cursor"/>`;
  svg.onclick = (e) => {
    const r = svg.getBoundingClientRect();
    goToMain(Math.round(((e.clientX - r.left) / r.width) * (n - 1)));
  };
  updateGraphCursor();
}

function updateGraphCursor() {
  const c = $('#g-cursor');
  if (!c || !S.analysis) return;
  const n = S.analysis.series.length;
  const px = S.inVar ? S.varFrom : S.ply;
  const xx = n <= 1 ? 0 : (px / (n - 1)) * 400;
  c.setAttribute('x1', xx); c.setAttribute('x2', xx);
}

function goToMain(ply) { S.inVar = false; goTo(ply); }

/* ---------------------------------------------------------------- opening tab / explorer */
async function renderOpeningTab() {
  if (!S.game) return;
  const sans = mainMoves().slice(0, S.inVar ? S.varFrom : S.ply).map((m) => m.san);
  const op = identifyOpening(sans);
  $('#opening-name').textContent = op ? `${op.name} (${op.eco})` : (sans.length ? t('opening.unknown') : t('opening.start'));
  const box = $('#explorer-box');
  if (!S.settings.openingExplorer) { box.innerHTML = `<p class="muted small">${esc(t('exp.off'))}</p>`; return; }
  const origin = 'https://explorer.lichess.ovh/*';
  if (hasChrome && chrome.permissions && !(await chrome.permissions.contains({ origins: [origin] }))) {
    box.innerHTML = `<p class="muted small">${esc(t('exp.permission'))}</p><button id="btn-grant" class="btn small">${esc(t('exp.grant'))}</button>`;
    $('#btn-grant').onclick = async () => { const ok = await chrome.permissions.request({ origins: [origin] }); if (ok) renderOpeningTab(); };
    return;
  }
  const fen = curFen();
  box.innerHTML = `<p class="muted small">${esc(t('exp.loading'))}</p>`;
  try {
    const r = await fetch(`https://explorer.lichess.ovh/lichess?variant=standard&fen=${encodeURIComponent(fen)}&moves=8&topGames=0&recentGames=0`);
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const d = await r.json();
    if (fen !== curFen()) return;
    const tot = (m) => m.white + m.draws + m.black || 1;
    const rows = (d.moves || []).map((m) => {
      const n = tot(m);
      return `<tr><td>${esc(m.san)}</td><td>${n.toLocaleString()}</td><td><div class="wdl"><i class="w" style="width:${(m.white / n) * 100}%"></i><i class="d" style="width:${(m.draws / n) * 100}%"></i><i class="b" style="width:${(m.black / n) * 100}%"></i></div></td></tr>`;
    }).join('');
    box.innerHTML = rows ? `<table class="explorer"><tbody>${rows}</tbody></table><p class="fineprint">${esc(t('exp.source'))}</p>` : `<p class="muted small">${esc(t('exp.none'))}</p>`;
  } catch (e) {
    box.innerHTML = `<p class="msg error">${esc(t('exp.error', { msg: e.message }))}</p>`;
  }
}

/* ---------------------------------------------------------------- export */
function evalComment(ev) {
  if (!ev) return '';
  if (ev.terminal) return '';
  return `[%eval ${ev.mate != null ? '#' + ev.mate : (ev.cp / 100).toFixed(2)}]`;
}

function buildExport(annotate) {
  const g = S.game;
  const rows = S.analysis ? S.analysis.rows : [];
  const moves = g.moves.map((m, i) => {
    const o = { san: m.san };
    const r = rows[i];
    if (annotate && r) {
      if (NAG[r.cls]) o.nag = NAG[r.cls];
      const c = [evalComment(S.evals[i + 1]), r.bestSan ? `Best: ${r.bestSan}` : ''].filter(Boolean).join(' ');
      if (c) o.comment = c;
    }
    return o;
  });
  if (annotate && S.varMoves.length > S.varFrom && S.varFrom < moves.length) moves[S.varFrom].variation = { moves: S.varMoves.slice(S.varFrom).map((m) => ({ san: m.san })) };
  const headers = { ...g.headers };
  if (annotate && S.analysis) headers.Annotator = 'Stockfish (local, browser extension)';
  return buildPgn({ headers, startFen: g.startFen, moves, result: g.result });
}

function renderExport() { if (S.game) $('#pgn-out').value = buildExport($('#exp-annot').checked); }

async function copyText(text, okMsg) {
  try { await navigator.clipboard.writeText(text); toast(okMsg); } catch { $('#pgn-out').select(); toast(t('exp.copyfail')); }
}

/* ---------------------------------------------------------------- dashboard */
async function renderHistory() {
  const list = await store.listGames();
  $('#history-empty').hidden = list.length > 0;
  $('#btn-clear-history').hidden = !list.length;
  $('#history').innerHTML = list.map((g) => {
    const acc = g.analyzed ? `<span class="acc-chip">${g.accW != null ? g.accW.toFixed(0) : '–'} / ${g.accB != null ? g.accB.toFixed(0) : '–'}</span>` : `<span class="muted small">${esc(t('hist.notanalyzed'))}</span>`;
    return `<li data-id="${esc(g.id)}"><button class="hist-open"><span class="h-players">${esc(g.white)} – ${esc(g.black)}</span><span class="h-meta">${esc(g.result)} · ${esc(t('hist.plies', { n: g.plies }))}${g.opening ? ' · ' + esc(g.opening) : ''}</span></button>${acc}<button class="hist-del icon-btn" title="${esc(t('common.delete'))}" aria-label="${esc(t('common.delete'))}">✕</button></li>`;
  }).join('');
}

function renderDashEngine() {
  const el = $('#dash-engine');
  if (!el) return;
  const e = S.engine, err = S.engineError;
  if (e) el.innerHTML = `<p><span class="dot ok"></span><strong>${esc(shortName(e.name))}</strong></p><p class="muted small">${esc(t('dash.engine.build', { b: e.build === 'full' ? t('set.build.full') : t('set.build.lite') }))}</p>`;
  else if (err) el.innerHTML = `<p><span class="dot bad"></span><strong>${esc(t(err.name === 'LicenseError' ? 'chip.locked' : 'chip.error'))}</strong></p><p class="muted small">${esc(engineErrorText(err))}</p>${err.report ? `<ul class="files">${err.report.map((r) => `<li class="${r.hasJs && r.hasWasm ? 'ok' : 'bad'}">engine/${esc(r.js)} ${r.hasJs ? '✓' : '✗'} · engine/${esc(r.wasm)} ${r.hasWasm ? '✓' : '✗'}</li>`).join('')}</ul>` : ''}`;
  else if (S.license && !S.license.valid) el.innerHTML = `<p><span class="dot bad"></span><strong>${esc(t('chip.locked'))}</strong></p><p class="muted small">${esc(licenseErrorText(S.license))}</p>`;
  else el.innerHTML = `<p class="muted">${esc(t(S.engineState === 'starting' ? 'chip.starting' : 'dash.engine.notstarted'))}</p>`;
  $$('#depth-presets button').forEach((b) => b.classList.toggle('active', +b.dataset.depth === S.settings.analysisDepth));
  $('#depth-hint').textContent = t('dash.depth.hint', { d: S.settings.analysisDepth, s: (S.settings.analysisMovetime / 1000).toFixed(1) });
}

async function testEngine() {
  const btn = $('#btn-engine-test');
  btn.disabled = true;
  const eng = await ensureEngine({ force: true });
  if (eng) {
    const t0 = performance.now();
    const r = await eng.search({ fen: START_FEN, depth: 10, multipv: 1 }).catch(() => null);
    const g = new Chess();
    const ok = r && r.bestmove && g.move(r.bestmove);
    toast(ok ? t('test.ok', { name: shortName(eng.name), move: ok.san, ms: Math.round(performance.now() - t0) }) : t('test.fail'), 6000);
  }
  btn.disabled = false;
  renderDashEngine();
}

/* ---------------------------------------------------------------- views, tabs, settings */
function showView(name) {
  if (name === 'analysis' && !S.game) name = 'dashboard';
  const prev = S.view;
  S.view = name;
  $$('.view').forEach((v) => { v.hidden = v.id !== 'view-' + name; });
  $$('#nav .tab').forEach((b) => b.classList.toggle('active', b.dataset.view === name));
  if (location.hash.slice(1) !== name) history.replaceState(null, '', '#' + name);
  if (name === 'analysis') { if (prev !== 'analysis') refresh(); }
  else if (S.engine && !S.batch) S.engine.stop();
  if (name === 'dashboard') { renderHistory(); renderDashEngine(); }
  if (name === 'settings') syncSettingsForm();
}

function switchTab(name) {
  S.tab = name;
  $$('#side-tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
  $$('.tab-pane').forEach((p) => { p.hidden = p.id !== 'tab-' + name; });
  if (name === 'export') renderExport();
  if (name === 'explorer') renderOpeningTab();
}

function applyTheme() { document.documentElement.dataset.theme = S.settings.theme; }
function applyLanguage() {
  setLang(S.settings.lang);
  applyI18n(document);
  $('#lang-quick').value = S.settings.lang;
  if (S.game) { renderPlayers(); refresh(); renderReport(); renderOpeningTab(); $('#btn-analyze-game').textContent = t(S.analysis && S.analysis.complete ? 'run.again' : 'run.start'); }
  setEngineState($('#engine-state').dataset.state || 'idle');
  renderHistory(); renderDashEngine(); renderLicense(); syncOutputs();
  S.licenseGate?.refreshTexts();
  if (S.engine) setChip('ok', t('chip.ready', { name: shortName(S.engine.name) }));
  else if (S.engineState === 'error') setChip('error', t('chip.error'));
  else if (S.engineState === 'locked') setChip('error', t('chip.locked'));
  else if (S.engineState === 'starting') setChip('busy', t('chip.starting'));
  else setChip('idle', t('chip.idle'));
}

const RANGES = [
  ['set-depth', 'analysisDepth', (v) => String(v)], ['set-movetime', 'analysisMovetime', (v) => (v / 1000).toFixed(1) + ' s'],
  ['set-multipv-game', 'analysisMultipv', (v) => String(v)], ['set-explore', 'exploreDepth', (v) => String(v)],
  ['set-multipv', 'exploreMultipv', (v) => String(v)], ['set-elo', 'elo', (v) => String(v)],
  ['set-live-depth', 'liveDepth', (v) => (v === 0 ? '∞' : String(v))], ['set-live-multipv', 'liveMultipv', (v) => String(v)], ['set-live-elo', 'liveElo', (v) => String(v)],
];
const CHECKS = [['set-arrows', 'showArrows'], ['set-auto', 'autoAnalyze'], ['set-explorer', 'openingExplorer'], ['set-limit', 'limitStrength'], ['set-live-limit', 'liveLimitStrength'], ['set-live-board', 'liveBoardArrows'], ['set-live-mini', 'liveMiniBoard']];
const SELECTS = [['set-lang', 'lang'], ['set-theme', 'theme'], ['set-build', 'engineBuild'], ['set-hash', 'hash', Number]];

function syncOutputs() {
  for (const [id, key, f] of RANGES) { const o = $('#out-' + id.slice(4)); if (o) o.textContent = f(S.settings[key]); }
}

function syncSettingsForm() {
  const s = S.settings;
  for (const [id, key] of RANGES) $('#' + id).value = s[key];
  for (const [id, key] of CHECKS) $('#' + id).checked = !!s[key];
  for (const [id, key] of SELECTS) $('#' + id).value = String(s[key]);
  syncOutputs();
  $('#set-elo').disabled = !s.limitStrength;
  $('#set-live-elo').disabled = !s.liveLimitStrength;
}

async function updateSetting(patch) {
  S.settings = await store.saveSettings(patch);
  syncOutputs();
  $('#set-elo').disabled = !S.settings.limitStrength;
  $('#set-live-elo').disabled = !S.settings.liveLimitStrength;
}

function bindSettings() {
  for (const [id, key] of RANGES) $('#' + id).addEventListener('input', (e) => updateSetting({ [key]: +e.target.value }).then(() => { if (key === 'elo') applyEngineSettings(); }));
  for (const [id, key] of CHECKS) {
    $('#' + id).addEventListener('change', async (e) => {
      await updateSetting({ [key]: e.target.checked });
      if (key === 'limitStrength') applyEngineSettings();
      if (key === 'showArrows') refresh();
    });
  }
  for (const [id, key, conv] of SELECTS) {
    $('#' + id).addEventListener('change', async (e) => {
      await updateSetting({ [key]: conv ? conv(e.target.value) : e.target.value });
      if (key === 'lang') applyLanguage();
      if (key === 'theme') applyTheme();
      if (key === 'engineBuild') {
        // Each license key is bound to one build: re-check the key for the newly selected build.
        if (S.engine) await ensureEngine({ force: true });
        else await S.licenseGate?.requireValid({ open: false, force: true });
      } else if (key === 'hash') { if (S.engine) await ensureEngine({ force: true }); }
    });
  }
  $('#set-explore').addEventListener('change', scheduleSearch);
  $('#set-multipv').addEventListener('change', scheduleSearch);
  $('#btn-reset-settings').onclick = async () => { S.settings = await store.resetSettings(); syncSettingsForm(); applyLanguage(); applyTheme(); if (S.engine) await ensureEngine({ force: true }); toast(t('set.resetdone')); };
}

async function confirmClear() {
  if (!confirm(t('dash.recent.confirm'))) return;
  await store.clearGames();
  renderHistory();
  toast(t('dash.recent.cleared'));
}

/* ---------------------------------------------------------------- wiring */
function wire() {
  $('#nav').onclick = (e) => { const b = e.target.closest('[data-view]'); if (b) showView(b.dataset.view); };
  $('#lang-quick').onchange = async (e) => { await updateSetting({ lang: e.target.value }); applyLanguage(); };
  $('#btn-help').onclick = () => $('#dlg-help').showModal();
  $('#btn-import-pgn').onclick = () => importText($('#import-text').value);
  $('#btn-import-fen').onclick = () => { const v = $('#import-text').value.trim(); if (!v) return showImportMessage(t('imp.empty')); loadFen(v.split('\n')[0]); };
  $('#btn-sample').onclick = () => importText(SAMPLE_PGN);
  $('#file-pgn').onchange = async (e) => { const f = e.target.files[0]; if (f) { importText(await f.text()); e.target.value = ''; } };
  $('#btn-clear-history').onclick = confirmClear;
  $('#btn-clear-history2').onclick = confirmClear;
  $('#btn-engine-test').onclick = testEngine;
  $('#btn-go-settings').onclick = () => showView('settings');
  $('#btn-license').onclick = () => S.licenseGate?.open();
  $('#btn-license-change').onclick = () => S.licenseGate?.open();
  $('#btn-license-check').onclick = async () => {
    const btn = $('#btn-license-check');
    btn.disabled = true;
    try {
      const res = await S.licenseGate?.checkNow();
      if (res && res.valid) toast(t('lic.checked'));
    } finally { btn.disabled = false; }
  };
  $('#depth-presets').onclick = async (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    await updateSetting({ analysisDepth: +b.dataset.depth, analysisMovetime: +b.dataset.movetime });
    renderDashEngine();
  };
  $('#history').onclick = async (e) => {
    const li = e.target.closest('li[data-id]');
    if (!li) return;
    if (e.target.closest('.hist-del')) { await store.deleteGame(li.dataset.id); renderHistory(); return; }
    const rec = await store.getGame(li.dataset.id);
    if (rec) openGame({ headers: rec.headers, startFen: rec.startFen, moves: rec.moves, result: rec.result });
  };

  $('#btn-first').onclick = () => goTo(0);
  $('#btn-prev').onclick = () => goTo(S.ply - 1);
  $('#btn-next').onclick = () => goTo(S.ply + 1);
  $('#btn-last').onclick = () => goTo(curMoves().length);
  $('#btn-flip').onclick = flip;
  $('#btn-reset').onclick = () => exitVariation({ clear: true });
  $('#btn-var-exit').onclick = () => exitVariation();
  $('#engine-toggle').onchange = (e) => { S.engineOn = e.target.checked; scheduleSearch(); };
  $('#btn-analyze-game').onclick = analyzeWholeGame;
  $('#btn-stop-game').onclick = () => { S.stopBatch = true; if (S.engine) S.engine.stop(); };
  $('#side-tabs').onclick = (e) => { const b = e.target.closest('[data-tab]'); if (b) switchTab(b.dataset.tab); };
  $('#movelist').onclick = (e) => { const b = e.target.closest('.mv[data-ply]'); if (b) goToMain(+b.dataset.ply); };
  $('#var-moves').onclick = (e) => { const b = e.target.closest('.mv[data-vply]'); if (b) { S.inVar = true; goTo(+b.dataset.vply); } };
  $('#report').onclick = (e) => { const b = e.target.closest('[data-goto]'); if (b) { goToMain(+b.dataset.goto); switchTab('moves'); } };
  $('#eng-lines').onclick = (e) => {
    const m = e.target.closest('.pvm');
    if (!m) return;
    const lines = $('#eng-lines')._lines;
    if (!lines) return;
    const pv = lines[+m.dataset.line].pv.slice(0, +m.dataset.k + 1);
    for (const u of pv) if (!playUci(u)) break;
  };
  $('#exp-annot').onchange = renderExport;
  $('#btn-copy-pgn').onclick = () => copyText(buildExport($('#exp-annot').checked), t('exp.copied'));
  $('#btn-save-pgn').onclick = () => {
    const h = S.game.headers;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([buildExport($('#exp-annot').checked)], { type: 'application/x-chess-pgn' }));
    a.download = `${(h.White || 'white')}-vs-${(h.Black || 'black')}.pgn`.replace(/[^\w.\-]+/g, '_');
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  };
  $('#btn-copy-fen').onclick = () => copyText(curFen(), t('exp.copiedfen'));
  window.addEventListener('keydown', onKey);
  window.addEventListener('hashchange', () => { const v = location.hash.slice(1); if (['dashboard', 'analysis', 'settings'].includes(v) && v !== S.view) showView(v); });
  if (hasChrome && chrome.storage) chrome.storage.onChanged.addListener((ch, area) => {
    if (area === 'local' && ch.gameIndex && S.view === 'dashboard') renderHistory();
  });
}

function flip() { S.flipped = !S.flipped; board.setFlipped(S.flipped); renderPlayers(); }

function onKey(e) {
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  const tag = (e.target.tagName || '').toLowerCase();
  if (tag === 'input' || tag === 'textarea' || tag === 'select' || $('dialog[open]')) { if (e.key === 'Escape') return; if (tag !== 'body') return; }
  if (e.key === '?') { $('#dlg-help').showModal(); return; }
  if (S.view !== 'analysis' || !S.game) return;
  const k = e.key.toLowerCase();
  const act = {
    arrowleft: () => goTo(S.ply - 1), arrowright: () => goTo(S.ply + 1), home: () => goTo(0), end: () => goTo(curMoves().length),
    f: flip, ' ': () => { $('#engine-toggle').checked = !$('#engine-toggle').checked; S.engineOn = $('#engine-toggle').checked; scheduleSearch(); },
    a: analyzeWholeGame, s: () => { S.stopBatch = true; if (S.engine) S.engine.stop(); }, r: () => exitVariation({ clear: true }),
    1: () => switchTab('moves'), 2: () => switchTab('report'), 3: () => switchTab('explorer'), 4: () => switchTab('export'),
  }[k];
  if (act) { e.preventDefault(); act(); }
}

async function init() {
  S.settings = await store.getSettings();
  applyTheme();
  board = new BoardView($('#board'), { onMove: (m) => playUci(m.from + m.to + (m.promotion || '')) });
  S.licenseGate = new LicenseGate({
    getEngine: () => S.settings.engineBuild,
    onStatus: (res) => { S.license = res; renderLicense(); },
    onLock: (res) => { handleLicenseLock(res); },
    onUnlock: () => {
      renderLicense();
      toast(t('lic.activated'));
      if (!S.enginePromise) ensureEngine();
    },
  });
  await S.licenseGate.init();
  wire();
  bindSettings();
  applyLanguage();
  setChip('idle', t('chip.idle'));
  setEngineState('idle');
  const q = new URLSearchParams(location.search);
  const startView = location.hash.slice(1);
  showView(['settings', 'dashboard'].includes(startView) ? startView : 'dashboard');
  const pending = hasChrome ? await store.takePendingImport() : null;
  if (pending) {
    if (pending.pgn) await importText(pending.pgn, { autostart: !!pending.autostart || q.get('autostart') === '1', source: pending.source });
    else if (pending.fen) loadFen(pending.fen);
    if (pending.message) { toast(pending.message, 8000); if (!pending.pgn && !pending.fen) showImportMessage(pending.message); }
  }
  ensureEngine();
}

init();
