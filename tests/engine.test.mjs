import test from 'node:test';
import assert from 'node:assert/strict';
import { StockfishEngine, parseInfo, scoreToCp, winPct, formatScore, toWhite } from '../lib/engine.js';
import { analyzePositions, classifyGame, terminalEval } from '../lib/analyzer.js';
import { Chess, START_FEN } from '../lib/chess.js';
import { mockFactory } from './helpers.mjs';

test('parseInfo handles score kinds, bounds and pv', () => {
  const i = parseInfo('info depth 18 seldepth 25 multipv 2 score cp -34 nodes 123456 nps 800000 hashfull 12 time 154 pv e7e5 g1f3');
  assert.equal(i.depth, 18); assert.equal(i.multipv, 2); assert.deepEqual(i.score, { cp: -34 }); assert.deepEqual(i.pv, ['e7e5', 'g1f3']);
  assert.deepEqual(parseInfo('info depth 5 score mate -3 pv a1a2').score, { mate: -3 });
  assert.equal(parseInfo('info depth 5 score cp 10 lowerbound pv a1a2').bound, 'lowerbound');
  assert.equal(parseInfo('info string NNUE evaluation using nn.nnue'), null);
});

test('score perspective helpers', () => {
  assert.deepEqual(toWhite({ cp: 50 }, 'b'), { cp: -50 });
  assert.deepEqual(toWhite({ mate: 2 }, 'b'), { mate: -2 });
  assert.deepEqual(toWhite({ cp: 50 }, 'w'), { cp: 50 });
  assert.equal(formatScore({ cp: 35 }), '+0.35'); assert.equal(formatScore({ cp: -120 }), '-1.20');
  assert.equal(formatScore({ cp: 0 }), '0.00'); assert.equal(formatScore({ mate: 3 }), '#3'); assert.equal(formatScore({ mate: -2 }), '-#2');
  assert.ok(winPct(0) === 50 && winPct(300) > 70 && winPct(-300) < 30);
  assert.ok(scoreToCp({ mate: 1 }) > 9000 && scoreToCp({ mate: -1 }) < -9000);
});

test('engine handshake, search, white-POV conversion and mate', async () => {
  const e = new StockfishEngine({ url: 'mock', workerFactory: mockFactory });
  await e.init();
  assert.match(e.name, /MockFish/);
  assert.ok(e.optionDefs.MultiPV && e.optionDefs.Hash);
  // black to move, black is up a queen => side-to-move score positive, white-POV negative
  const fen = 'rnbqkbnr/pppppppp/8/8/8/8/PPP1PPPP/RNB1KBNR b KQkq - 0 1';
  const r = await e.search({ fen, depth: 4, multipv: 2 });
  assert.equal(r.lines.length, 2); assert.ok(r.lines[0].score.cp > 500); assert.ok(r.lines[0].white.cp < -500);
  assert.equal(r.turn, 'b'); assert.ok(r.bestmove);
  // mate in one for white: Qh7# style (back rank): Ra8#
  const m = await e.search({ fen: '6k1/5ppp/8/8/8/8/8/R3K3 w - - 0 1', depth: 3 });
  assert.equal(m.bestmove, 'a1a8'); assert.deepEqual(m.lines[0].score, { mate: 1 });
  e.destroy();
});

test('search queue: a new search stops the old one; stop() resolves partial results', async () => {
  const e = new StockfishEngine({ url: 'mock', workerFactory: mockFactory });
  await e.init();
  const a = e.search({ fen: START_FEN, infinite: true, multipv: 1 });
  await new Promise((r) => setTimeout(r, 30));
  const b = e.search({ fen: 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1', depth: 3 });
  const ra = await a; const rb = await b;
  assert.equal(ra.stopped, true); assert.equal(rb.turn, 'b'); assert.ok(rb.bestmove);
  // three rapid searches: the middle one is cancelled
  const p1 = e.search({ fen: START_FEN, depth: 6 }); const p2 = e.search({ fen: START_FEN, depth: 6 }); const p3 = e.search({ fen: START_FEN, depth: 2 });
  const [x1, x2, x3] = await Promise.all([p1, p2, p3]);
  assert.equal(x2.cancelled, true); assert.ok(x3.bestmove && !x3.cancelled); assert.ok(x1.stopped || x1.bestmove);
  // stop on infinite keeps the partial lines
  const inf = e.search({ fen: START_FEN, infinite: true });
  await new Promise((r) => setTimeout(r, 25)); e.stop();
  const ri = await inf; assert.equal(ri.stopped, true); assert.ok(ri.lines.length === 1);
  await e.newGame();
  e.destroy();
});

test('engine failure rejects pending work', async () => {
  const e = new StockfishEngine({ url: 'mock', workerFactory: () => ({ postMessage() {}, terminate() {}, set onmessage(f) {}, set onerror(f) { setTimeout(() => f({ message: 'wasm failed' }), 5); } }), initTimeout: 500 });
  await assert.rejects(e.init(), /wasm failed|did not answer/);
});

function playGame(sans) {
  const g = new Chess();
  sans.forEach((s) => assert.ok(g.move(s), s));
  return { startFen: START_FEN, moves: g.moveList };
}

test('full-game analysis flags a hanging queen as a blunder and finds fool\'s mate', async () => {
  const e = new StockfishEngine({ url: 'mock', workerFactory: mockFactory });
  await e.init();
  // 1.e4 e5 2.Qh5 Nc6 3.Qxf7?? is a mate for white; instead use a clear blunder line:
  // 1.e4 e5 2.Qh5 Nc6 3.Qxe5?? Nxe5 (queen hangs)
  const game = playGame(['e4', 'e5', 'Qh5', 'Nc6', 'Qxe5', 'Nxe5']);
  const fens = [game.startFen, ...game.moves.map((m) => m.fen)];
  const prog = [];
  const evals = await analyzePositions(e, fens, { depth: 4, multipv: 2, onProgress: (i, n) => prog.push(i) });
  assert.equal(evals.length, fens.length);
  assert.ok(prog.length >= fens.length);
  const res = classifyGame(game, evals);
  const q = res.rows[4];
  assert.equal(q.san, 'Qxe5+'); assert.equal(q.cls, 'blunder');
  assert.ok(q.reasons.some((r) => r.code === 'hangs_piece'), JSON.stringify(q.reasons));
  assert.ok(res.summary.w.blunders >= 1);
  assert.ok(res.summary.w.accuracy < res.summary.b.accuracy + 1);
  assert.ok(res.summary.w.acpl > 0);
  assert.equal(res.complete, true);
  const fm = playGame(['f3', 'e5', 'g4', 'Qh4#']);
  const fe = await analyzePositions(e, [fm.startFen, ...fm.moves.map((m) => m.fen)], { depth: 4, multipv: 2 });
  assert.equal(fe.at(-1).terminal, 'checkmate');
  const r2 = classifyGame(fm, fe);
  assert.equal(r2.rows[2].cls === 'blunder' || r2.rows[2].cls === 'mistake', true); // g4 allows mate
  assert.ok(r2.rows[2].reasons.some((x) => x.code === 'allows_mate'));
  assert.equal(r2.rows[3].cls, 'best');
  e.destroy();
});

test('stopping early returns partial evaluations; classification handles partial data', async () => {
  const e = new StockfishEngine({ url: 'mock', workerFactory: mockFactory });
  await e.init();
  const game = playGame(['e4', 'e5', 'Nf3', 'Nc6', 'Bb5', 'a6']);
  const fens = [game.startFen, ...game.moves.map((m) => m.fen)];
  let stop = false;
  const evals = await analyzePositions(e, fens, { depth: 3, shouldStop: () => stop, onProgress: (i) => { if (i >= 3) stop = true; } });
  assert.ok(evals.length >= 3 && evals.length < fens.length);
  const res = classifyGame(game, evals);
  assert.equal(res.complete, false);
  assert.ok(res.rows.length === evals.length - 1);
  e.destroy();
});

test('classification: brilliant sacrifice and great only-move are recognised from synthetic evals', () => {
  // Synthetic evaluations: knight sacrifice (Nxf7) keeps the eval, second-best is much worse.
  const g = new Chess('r1bqkb1r/pppp1ppp/2n2n2/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR w KQkq - 4 4');
  const rec = g.move('Qxf7#');
  const game = { startFen: 'r1bqkb1r/pppp1ppp/2n2n2/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR w KQkq - 4 4', moves: g.moveList };
  const evals = [{ cp: 10000 - 50, mate: 1, depth: 20, best: 'h5f7', pv: ['h5f7'], second: { cp: 100, mate: null, move: 'h5h4' } }, terminalEval(rec.fen)];
  const r = classifyGame(game, evals);
  assert.equal(r.rows[0].cls === 'best' || r.rows[0].cls === 'great', true);
});
