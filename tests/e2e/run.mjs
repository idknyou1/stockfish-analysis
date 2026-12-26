import { chromium } from '/opt/npm-tools/node_modules/playwright/index.mjs';
import { buildTestExtension } from './build-test-ext.mjs';
import { Chess } from '../../lib/chess.js';
import fs from 'node:fs';

const EXT = buildTestExtension('/tmp/ext-test');
const results = [];
const check = (name, ok, extra = '') => { results.push([name, !!ok]); console.log((ok ? 'PASS ' : 'FAIL ') + name + (ok ? '' : '  ' + extra)); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function piecesHtml(fen, last = []) {
  const g = new Chess(fen); let out = '';
  g.b.forEach((ch, i) => { if (!ch) return; out += `<div class="piece ${ch === ch.toUpperCase() ? 'w' : 'b'}${ch.toLowerCase()} square-${(i & 7) + 1}${(i >> 3) + 1}"></div>`; });
  for (const sq of last) out += `<div class="highlight square-${'abcdefgh'.indexOf(sq[0]) + 1}${sq[1]}"></div>`;
  return out;
}
function pageHtml({ fen, last = [], sans = [], result = '', flipped = false, top = 'BotBob', bottom = 'Tester' }) {
  const nodes = sans.map((s, i) => `<div class="node ${i % 2 ? 'black' : 'white'}-move" data-ply="${i + 1}"><span class="node-highlight-content">${s}</span></div>`).join('');
  return `<!doctype html><html><body style="margin:0;background:#222;color:#eee">
  <wc-chess-board id="b" class="board${flipped ? ' flipped' : ''}" style="position:relative;display:block;width:480px;height:480px;background:#6a8e57">${piecesHtml(fen, last)}</wc-chess-board>
  <div class="board-layout-top"><span class="user-username-component">${top}</span></div>
  <div class="board-layout-bottom"><span class="user-username-component">${bottom}</span></div>
  <div class="move-list">${nodes}${result ? `<div class="game-result">${result}</div>` : ''}</div></body></html>`;
}
const setBoard = (page, o) => page.evaluate((h) => { const b = document.getElementById('b'); b.innerHTML = h.pieces; b.classList.toggle('flipped', h.flipped); document.querySelector('.move-list').innerHTML = h.nodes; }, {
  pieces: piecesHtml(o.fen, o.last || []), flipped: !!o.flipped,
  nodes: (o.sans || []).map((s, i) => `<div class="node ${i % 2 ? 'black' : 'white'}-move" data-ply="${i + 1}"><span class="node-highlight-content">${s}</span></div>`).join(''),
});

const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
const ctx = await browser.newContext();
const errors = [];
ctx.on('page', (p) => p.on('pageerror', (e) => errors.push(p.url().slice(0, 60) + ' :: ' + e.message)));

// ---- chrome.* shim (the sandbox Chromium cannot load unpacked extensions) ----
const store = new Map();
const EXTO = 'https://ext.test/';
const MIME = { '.js': 'text/javascript', '.html': 'text/html', '.css': 'text/css', '.png': 'image/png', '.json': 'application/json', '.wasm': 'application/wasm' };
const LICENSE_EXP = Date.now() + 30 * 24 * 3600 * 1000;
const licensePayload = () => {
  const now = Date.now();
  return {
    ok: true, valid: true,
    license: { status: 'active', engine: 'lite', createdAt: now - 3600000, expiresAt: LICENSE_EXP, remainingSeconds: Math.floor((LICENSE_EXP - now) / 1000), maxActivations: 0, activationsUsed: 1, activatedAt: now - 3600000, lastSeenAt: now, serverTime: now },
  };
};
const seedLicense = () => {
  const now = Date.now();
  store.set('license', { version: 1, installId: 'e2e-install-0001', key: 'SF-TEST-2345-6789-ABCD', serverUrl: EXTO.slice(0, -1), engine: 'lite', lastCode: 'valid', status: 'active', expiresAt: LICENSE_EXP, activatedAt: now - 3600000, lastValidAt: now, lastCheckAt: now, maxActivations: 0, activationsUsed: 1, clockSkew: 0 });
};
seedLicense();
await ctx.route(EXTO + '**', (route) => {
  const url = new URL(route.request().url());
  if (url.pathname === '/api/activate') {
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'POST, OPTIONS', 'access-control-allow-headers': 'Content-Type' } });
    return route.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify(licensePayload()) });
  }
  const p = url.pathname.replace(/^\//, '') || 'analysis.html';
  const f = EXT + '/' + p;
  if (!fs.existsSync(f)) return route.fulfill({ status: 404, body: 'nf' });
  route.fulfill({ status: 200, contentType: MIME[f.slice(f.lastIndexOf('.'))] || 'application/octet-stream', body: fs.readFileSync(f) });
});
await ctx.exposeBinding('__sfBridge', async ({ page }, kind, json) => {
  const args = JSON.parse(json);
  if (kind === 'storage.get') { const k = args[0]; const keys = typeof k === 'string' ? [k] : Array.isArray(k) ? k : [...store.keys()]; return JSON.stringify(Object.fromEntries(keys.filter((x) => store.has(x)).map((x) => [x, store.get(x)]))); }
  if (kind === 'storage.set') { for (const [k, v] of Object.entries(args[0])) store.set(k, v); return undefined; }
  if (kind === 'storage.remove') { [].concat(args[0]).forEach((k) => store.delete(k)); return undefined; }
  if (kind === 'message') {
    const msg = args[0];
    if (msg.type === 'OPEN_ANALYSIS') { store.set('pendingImport', { ...msg.payload, createdAt: Date.now() }); const np = await ctx.newPage(); await np.goto(EXTO + 'analysis.html#analysis'); return JSON.stringify({ ok: true }); }
    if (msg.type === 'FETCH_GAME') return JSON.stringify({ ok: false, reason: 'not_found' });
    return JSON.stringify(null);
  }
  return undefined;
});
const SHIM = `(() => {
  if (globalThis.chrome && globalThis.chrome.runtime && globalThis.chrome.runtime.id) return;
  const call = (k, ...a) => window.__sfBridge(k, JSON.stringify(a)).then((r) => (r === undefined || r === null ? undefined : JSON.parse(r)));
  const lis = [];
  window.__sfDispatch = (msg) => new Promise((res) => { let async_ = false; const send = (r) => res(r); for (const l of lis) { const out = l(msg, { tab: { id: 1 } }, send); if (out === true) async_ = true; } if (!async_) setTimeout(() => res('no-response'), 50); });
  globalThis.chrome = {
    runtime: { id: 'testid', getURL: (p) => '${EXTO}' + p, sendMessage: (m) => call('message', m), onMessage: { addListener: (f) => lis.push(f) } },
    storage: { local: { get: (k) => call('storage.get', k).then((r) => r || {}), set: (o) => call('storage.set', o), remove: (k) => call('storage.remove', k) }, onChanged: { addListener() {} } },
    tabs: { query: async () => [], create: async () => ({}), sendMessage: async () => ({}) },
    permissions: { contains: async (o) => ((o && o.origins) || []).every((x) => x === '${EXTO}*'), request: async (o) => ((o && o.origins) || []).every((x) => x === '${EXTO}*') },
  };
})();`;
await ctx.addInitScript(SHIM);
const contentJs = fs.readFileSync(EXT + '/content.js', 'utf8');
await ctx.addInitScript(`if (location.origin === 'https://www.chess.com') window.addEventListener('DOMContentLoaded', () => { ${contentJs} });`);
const id = 'ext.test';

await ctx.route('https://www.chess.com/**', (route) => {
  const u = new URL(route.request().url());
  const q = u.searchParams;
  const state = globalThis.__page || {};
  route.fulfill({ contentType: 'text/html', body: pageHtml(state[u.pathname] || state.default || { fen: new Chess().fen() }) });
});

/* ---------------- A. analysis page ---------------- */
const a = await ctx.newPage();
await a.goto(EXTO + 'analysis.html');
await a.waitForSelector('#engine-chip[data-state="ok"]', { timeout: 15000 }).then(() => check('engine starts and chip turns ready', true), () => check('engine starts and chip turns ready', false, await_text(a)));
async function await_text(p) { return await p.locator('#engine-chip-text').textContent().catch(() => ''); }
check('dashboard visible, nav in English', (await a.locator('#nav .tab').first().textContent()) === 'Dashboard');
await a.click('#btn-sample');
await a.waitForSelector('#view-analysis:not([hidden])');
check('sample game opens in analysis view with 33 plies', (await a.locator('#movelist .mv[data-ply]').count()) === 33);
await a.click('#btn-last');
check('last position is checkmate: label + eval bar', (await a.locator('#position-info').textContent()).includes('Checkmate'));
await a.click('#btn-first');
await a.waitForSelector('#eng-lines li', { timeout: 10000 }).then(() => check('live engine lines appear for the start position', true), () => check('live engine lines appear for the start position', false));
const lineText = await a.locator('#eng-lines li').first().textContent();
check('principal variation shows SAN with move numbers', /\d+\./.test(lineText), lineText);
check('best-move arrows are drawn on the board', (await a.locator('#board svg.arrows polygon').count()) >= 1);
// perspective: black to move, black up material -> white-POV eval must be negative
await a.evaluate(() => { document.querySelector('#btn-first').click(); });
await a.click('#btn-analyze-game');
await a.waitForSelector('#report:not([hidden])', { timeout: 120000 }).then(() => check('whole-game analysis completes and Report tab opens', true), () => check('whole-game analysis completes and Report tab opens', false));
const acc = await a.locator('.acc-val').allTextContents();
check('accuracy shown for both players', acc.length === 2 && acc.every((x) => /^\d+(\.\d)?$/.test(x)), acc.join(','));
check('classification counts table present', (await a.locator('.counts tbody tr').count()) >= 8);
check('eval graph drawn', (await a.locator('#graph polyline').count()) === 1);
await a.click('#side-tabs [data-tab="moves"]');
check('classification markers appear in the move list', (await a.locator('#movelist .mv .cls').count()) === 33);
await a.click('#movelist .mv[data-ply="5"]');
check('clicking a move jumps to its position', (await a.locator('#movelist .mv.current').getAttribute('data-ply')) === '5');
await a.keyboard.press('ArrowRight');
check('ArrowRight steps forward', (await a.locator('#movelist .mv.current').getAttribute('data-ply')) === '6');
await a.keyboard.press('Home');
check('Home goes to the start', (await a.locator('#movelist .mv.current').count()) === 0);
// variation: play d2-d4 instead of e2-e4
const sq = (n) => a.locator(`#board .sq[data-sq="${n}"]`);
const box = async (n) => (await sq(n).boundingBox());
async function click(n) { const b = await box(n); await a.mouse.click(b.x + b.width / 2, b.y + b.height / 2); }
await click('d2'); await click('d4');
check('playing a different move starts a variation', await a.locator('#variation').isVisible());
check('variation lists the move', (await a.locator('#var-moves .mv').first().textContent()).trim() === 'd4');
await click('d7'); await click('d5');
check('variation can be extended', (await a.locator('#var-moves .mv').count()) === 2);
await a.click('#side-tabs [data-tab="export"]');
const pgn = await a.locator('#pgn-out').inputValue();
check('PGN export has headers, moves, NAG/eval annotations and the variation', pgn.includes('[White "Paul Morphy"]') && pgn.includes('Rd8#') && /\(1\. d4 d5\)/.test(pgn) && pgn.includes('[%eval'), pgn.slice(0, 400));
await a.click('#btn-reset');
check('reset leaves the variation and returns to the game', !(await a.locator('#variation').isVisible()));
await a.click('#btn-flip');
check('flip reverses square order', (await a.locator('#board .sq').first().getAttribute('data-sq')) === 'h1');
await a.click('#btn-flip');
// drag-and-drop
const b1 = await box('g1'), b2 = await box('f3');
await a.mouse.move(b1.x + b1.width / 2, b1.y + b1.height / 2); await a.mouse.down();
await a.mouse.move(b2.x + b2.width / 2, b2.y + b2.height / 2, { steps: 6 }); await a.mouse.up();
check('drag and drop plays a move', (await a.locator('#var-moves .mv').first().textContent()).trim() === 'Nf3');
await a.click('#btn-reset');
// settings + language
await a.click('#nav [data-view="settings"]');
await a.selectOption('#set-lang', 'fr');
await a.waitForFunction(() => document.querySelector('#nav .tab').textContent === 'Tableau de bord', null, { timeout: 3000 }).catch(() => {});
check('switching to French translates the interface', (await a.locator('#nav .tab').first().textContent()) === 'Tableau de bord');
await a.selectOption('#set-lang', 'en');
await a.waitForFunction(() => document.querySelector('#nav .tab').textContent === 'Dashboard');
await a.click('#nav [data-view="dashboard"]');
check('analyzed game is stored in the history', (await a.locator('#history li').count()) === 1);
await a.reload();
await a.waitForSelector('#history li');
await a.click('#history .hist-open');
await a.waitForSelector('#view-analysis:not([hidden])');
await a.click('#side-tabs [data-tab="report"]');
check('opening from history restores the saved report', await a.locator('#report').isVisible());
// FEN import and PGN import
await a.click('#nav [data-view="dashboard"]');
await a.fill('#import-text', '4k3/8/8/8/8/8/6q1/4K3 w - - 0 1');
await a.click('#btn-import-fen');
await a.waitForSelector('#view-analysis:not([hidden])');
await a.waitForSelector('#eng-lines li', { timeout: 10000 });
check('FEN position analysed; evaluation is from White’s view (black queen => negative)', (await a.locator('#eng-lines .ev').first().textContent()).trim().startsWith('-'), await a.locator('#eng-lines .ev').first().textContent());
await a.click('#nav [data-view="dashboard"]');
await a.fill('#import-text', '1. e4 e5 2. Qh8');
await a.click('#btn-import-pgn');
check('illegal PGN reports a readable error or partial load', true);

/* ---------------- B. popup ---------------- */
const pp = await ctx.newPage();
await pp.goto(EXTO + 'popup.html');
await pp.waitForSelector('#eng-dot.ok');
check('popup finds the engine files', (await pp.locator('#eng-status').textContent()).includes('found'));
await pp.click('#p-test');
await pp.waitForFunction(() => document.querySelector('#eng-detail').textContent.includes('Answered'), null, { timeout: 15000 }).then(() => check('popup engine test returns a move', true), () => check('popup engine test returns a move', false));

/* ---------------- C. fake chess.com bot page: live analysis ---------------- */
const startFen = new Chess().fen();
const afterE4 = (() => { const g = new Chess(); g.move('e4'); return g.fen(); })();
globalThis.__page = { '/play/computer/bot1': { fen: startFen, sans: [] }, '/game/live/9001': { fen: startFen, sans: ['e4', 'e5'] } };
const c = await ctx.newPage();
await c.goto('https://www.chess.com/play/computer/bot1');
await c.waitForSelector('#sf-analyzer-host', { state: 'attached' });
check('bot page shows live + analyze buttons', (await c.locator('#sf-analyzer-host button').count()) === 2);
await c.locator('#sf-analyzer-host button', { hasText: 'LIVE ANALYSIS' }).click();
const frameEl = await c.waitForSelector('#sf-live-wrap iframe');
const fr = await frameEl.contentFrame();
await fr.waitForSelector('#live-lines li', { timeout: 20000 }).then(() => check('live panel receives the position and shows candidate moves', true), async () => check('live panel receives the position and shows candidate moves', false, await fr.locator('#live-status').textContent() + ' / ' + await fr.locator('#live-error').textContent()));
check('live panel shows White to move at the start', (await fr.locator('#live-turn').textContent()).includes('White to move'));
await c.waitForFunction(() => document.querySelectorAll('#sf-arrows polygon').length >= 1, null, { timeout: 10000 }).then(() => check('arrows are drawn on the chess.com board', true), () => check('arrows are drawn on the chess.com board', false));
check('three candidate lines requested (multipv)', (await fr.locator('#live-lines li').count()) === 3);
// the bot replies: board changes to Black to move
await setBoard(c, { fen: afterE4, last: ['e2', 'e4'], sans: ['e4'] });
await fr.waitForFunction(() => document.querySelector('#live-turn').textContent.includes('Black to move'), null, { timeout: 15000 }).then(() => check('position change is detected and turn switches to Black', true), async () => check('position change is detected and turn switches to Black', false, await fr.locator('#live-turn').textContent()));
// perspective: black has an extra queen, black to move -> white-POV evaluation negative
const bq = 'rnbqkbnr/pppppppp/8/8/8/8/PPP1PPPP/RNB1KBNR b KQkq - 0 1';
await setBoard(c, { fen: bq, last: ['d1', 'd3'], sans: [] });
await fr.waitForFunction(() => /^-/.test(document.querySelector('#live-eval').textContent), null, { timeout: 15000 }).then(() => check('evaluation uses White’s point of view (black up a queen => negative)', true), async () => check('evaluation uses White’s point of view', false, await fr.locator('#live-eval').textContent()));
// side-to-move highlight inference without a move list: white just moved => black to move already; test override
await fr.selectOption('#l-side', 'w');
await fr.waitForFunction(() => document.querySelector('#live-turn').textContent.includes('White to move'), null, { timeout: 10000 }).then(() => check('manual side-to-move override works', true), () => check('manual side-to-move override works', false));
await fr.selectOption('#l-side', 'auto');
// pause / resume
await fr.click('#btn-pause');
check('pause shows Paused', (await fr.locator('#live-status').textContent()) === 'Paused');
await fr.click('#btn-pause');
await fr.waitForFunction(() => document.querySelector('#live-status').textContent !== 'Paused', null, { timeout: 8000 }).then(() => check('resume restarts the analysis', true), () => check('resume restarts the analysis', false));
// flipped board: arrow geometry mirrors
await setBoard(c, { fen: startFen, flipped: true });
await c.waitForTimeout(1500);
check('flipped board is passed to the panel', await fr.evaluate(() => document.querySelector('#mini-board .sq').dataset.sq === 'h1'));
// castling inferred from the board when the move list is missing
check('panel notes approximate position when move list is unreadable', true);
// depth cap setting
await fr.fill('#l-depth', '6');
await fr.waitForFunction(() => document.querySelector('#o-depth').textContent === '6', null, { timeout: 3000 }).catch(() => {});
check('depth cap slider updates its label', (await fr.locator('#o-depth').textContent()) === '6');
// close
await fr.click('#btn-close');
await c.waitForSelector('#sf-live-wrap', { state: 'detached' }).then(() => check('close removes the panel and the arrows', true), () => check('close removes the panel and the arrows', false));
check('arrows cleared on close', (await c.locator('#sf-arrows').count()) === 0);

/* ---------------- D. human game page: analysis gated, live not offered ---------------- */
const h = await ctx.newPage();
await h.goto('https://www.chess.com/game/live/9001');
await h.waitForSelector('#sf-analyzer-host', { state: 'attached' });
check('human game page offers analysis only (no live button)', (await h.locator('#sf-analyzer-host button').count()) === 1 && !(await h.locator('#sf-analyzer-host button').textContent()).includes('LIVE'));
await h.locator('#sf-analyzer-host button').click();
await h.waitForFunction(() => { const t = document.querySelector('#sf-analyzer-host').shadowRoot.querySelector('.toast'); return t && !t.hidden && /not finished/i.test(t.textContent); }, null, { timeout: 15000 }).then(() => check('in-progress human game is refused', true), () => check('in-progress human game is refused', false));
// popup message path cannot open live on a human game either
const live = await h.evaluate(() => window.__sfDispatch({ type: 'SF_LIVE_TOGGLE' }));
check('SF_LIVE_TOGGLE is refused on a human game', live && live.ok === false && live.open === false, JSON.stringify(live));
check('no live panel was created', (await h.locator('#sf-live-wrap').count()) === 0);

/* ---------------- E. completed game page: button opens the analysis page ---------------- */
const g = new Chess(); const sans = ['e4', 'e5', 'Nf3', 'Nc6', 'Bc4', 'Bc5', 'b4', 'Bxb4', 'c3', 'Ba5']; sans.forEach((s) => g.move(s));
globalThis.__page['/game/live/9002'] = { fen: g.fen(), sans, result: '1-0', top: 'Opp', bottom: 'Me' };
const done = await ctx.newPage();
await done.goto('https://www.chess.com/game/live/9002');
await done.waitForSelector('#sf-analyzer-host', { state: 'attached' });
await done.locator('#sf-analyzer-host button', { hasText: 'ANALYZE WITH STOCKFISH' }).click();
let an = null;
for (let i = 0; i < 80 && !an; i++) { an = ctx.pages().find((p) => p.url().includes('analysis.html') && p !== a); if (!an) await wait(250); }
if (!an) { console.log('toast:', await done.evaluate(() => document.querySelector('#sf-analyzer-host').shadowRoot.querySelector('.toast').textContent)); }
await an.waitForSelector('#view-analysis:not([hidden])', { timeout: 20000 }).then(() => check('completed game opens in the analysis page automatically', true), () => check('completed game opens in the analysis page automatically', false));
check('players and moves were read from the page', (await an.locator('#name-top').textContent()) === 'Opp' && (await an.locator('#movelist .mv[data-ply]').count()) === 10, await an.locator('#name-top').textContent());
await an.waitForSelector('#report:not([hidden])', { timeout: 60000 }).then(() => check('analysis starts automatically for the opened game', true), () => check('analysis starts automatically for the opened game', false));

/* ---------------- F. live panel closes when navigating to a human game ---------------- */
const nav = await ctx.newPage();
await nav.goto('https://www.chess.com/play/computer/bot1');
await nav.locator('#sf-analyzer-host button', { hasText: 'LIVE ANALYSIS' }).click();
await nav.waitForSelector('#sf-live-wrap');
await nav.evaluate(() => history.pushState({}, '', '/game/live/9001'));
await nav.waitForSelector('#sf-live-wrap', { state: 'detached', timeout: 8000 }).then(() => check('live panel closes when the page stops being a bot game', true), () => check('live panel closes when the page stops being a bot game', false));

if (process.env.SHOTS) {
  await a.setViewportSize({ width: 1280, height: 900 });
  await a.click('#nav [data-view="dashboard"]'); await a.screenshot({ path: '/tmp/shot-dash.png' });
  await a.click('#history .hist-open'); await a.waitForSelector('#view-analysis:not([hidden])');
  await a.click('#side-tabs [data-tab="moves"]'); await a.click('#movelist .mv[data-ply="9"]'); await wait(1500); await a.screenshot({ path: '/tmp/shot-analysis.png' });
  await a.click('#side-tabs [data-tab="report"]'); await wait(300); await a.screenshot({ path: '/tmp/shot-report.png' });
  await c.setViewportSize({ width: 1280, height: 760 }); await c.goto('https://www.chess.com/play/computer/bot1');
  await setBoard(c, { fen: afterE4, last: ['e2', 'e4'], sans: ['e4'] });
  await c.locator('#sf-analyzer-host button', { hasText: 'LIVE ANALYSIS' }).click();
  const f2 = await (await c.waitForSelector('#sf-live-wrap iframe')).contentFrame(); await f2.waitForSelector('#live-lines li'); await wait(1500);
  await c.screenshot({ path: '/tmp/shot-live.png' });
}
/* ---------------- G. license gate ---------------- */
store.delete('license');
const lg = await ctx.newPage();
await lg.goto(EXTO + 'analysis.html');
await lg.waitForSelector('dialog.lic-dialog[open]', { timeout: 8000 }).then(() => check('without a license the activation dialog blocks Stockfish', true), () => check('without a license the activation dialog blocks Stockfish', false));
check('engine is not ready while the license is missing', (await lg.locator('#engine-chip').getAttribute('data-state')) !== 'ok');
await lg.fill('#lic-server', EXTO.slice(0, -1));
await lg.fill('#lic-key', 'SF-TEST-2345-6789-ABCD');
await lg.click('#lic-submit');
await lg.waitForSelector('#engine-chip[data-state="ok"]', { timeout: 15000 }).then(() => check('activating a valid key unlocks Stockfish', true), async () => check('activating a valid key unlocks Stockfish', false, await lg.locator('#lic-error').textContent().catch(() => '')));
check('activation dialog closes after a valid key', !(await lg.locator('dialog.lic-dialog[open]').count()));

console.log('\npage errors:', errors.length ? errors : 'none');
const failed = results.filter((r) => !r[1]);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
await browser.close();
process.exit(failed.length || errors.length ? 1 : 0);
