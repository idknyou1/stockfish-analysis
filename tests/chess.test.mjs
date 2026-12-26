import test from 'node:test';
import assert from 'node:assert/strict';
import { Chess, START_FEN, parsePgn, buildPgn, pvToSan } from '../lib/chess.js';

const PERFT = [
  ['startpos', START_FEN, [20, 400, 8902, 197281]],
  ['kiwipete', 'r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1', [48, 2039, 97862]],
  ['position3', '8/2p5/3p4/KP5r/1R3p1k/8/4P1P1/8 w - - 0 1', [14, 191, 2812, 43238]],
  ['position4', 'r3k2r/Pppp1ppp/1b3nbN/nP6/BBP1P3/q4N2/Pp1P2PP/R2Q1RK1 w kq - 0 1', [6, 264, 9467]],
  ['position5', 'rnbq1k1r/pp1Pbppp/2p5/8/2B5/8/PPP1NnPP/RNBQK2R w KQ - 1 8', [44, 1486, 62379]],
];
for (const [name, fen, counts] of PERFT) {
  test('perft ' + name, () => {
    const g = new Chess(fen);
    counts.forEach((n, i) => assert.equal(g.perft(i + 1), n, `${name} depth ${i + 1}`));
  });
}

test('FEN round trip + validation', () => {
  assert.equal(new Chess().fen(), START_FEN);
  assert.throws(() => new Chess('8/8/8/8/8/8/8/8 w - - 0 1'));
  assert.throws(() => new Chess('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBN w KQkq - 0 1'));
  const g = new Chess();
  assert.equal(g.load('4k3/8/8/8/8/8/8/4K2R b K - 0 1'), true);
  assert.equal(g.load('4k3/8/8/8/8/8/4R3/4K3 w - - 0 1'), false); // black king in check with white to move
});

test('SAN generation and parsing', () => {
  const g = new Chess();
  for (const s of ['e4', 'e5', 'Nf3', 'Nc6', 'Bb5', 'a6', 'Bxc6', 'dxc6', 'O-O', 'Bg4']) assert.ok(g.move(s), s);
  assert.equal(g.moveList.at(-1).san, 'Bg4');
  assert.equal(g.moveList[8].san, 'O-O');
  const d = new Chess('4k3/8/8/8/8/8/8/R4RK1 w - - 0 1');
  assert.equal(d.move('Rad1').san, 'Rad1');
  const d2 = new Chess('4k3/8/8/8/8/8/8/R4RK1 w - - 0 1');
  assert.equal(d2.move('Rfd1').san, 'Rfd1');
  assert.equal(d2.parseMove('Rd1'), null); // ambiguous without the file
  const p = new Chess('7k/P7/8/8/8/8/8/K7 w - - 0 1');
  assert.equal(p.move('a8=Q+').san, 'a8=Q+');
  const q = new Chess('7k/P7/8/8/8/8/8/K7 w - - 0 1');
  assert.equal(q.move({ from: 'a7', to: 'a8', promotion: 'n' }).san, 'a8=N');
  const e = new Chess('rnbqkbnr/ppp1p1pp/8/3pPp2/8/8/PPPP1PPP/RNBQKBNR w KQkq f6 0 3');
  assert.equal(e.move('exf6').san, 'exf6');
  assert.equal(e.b[sq('f5')], '');
  function sq(s) { return 'abcdefgh'.indexOf(s[0]) + (s[1] - 1) * 8; }
});

test('mate, stalemate, draws, undo', () => {
  const g = new Chess();
  ['f3', 'e5', 'g4', 'Qh4#'].forEach((m) => g.move(m));
  assert.equal(g.isCheckmate(), true);
  assert.equal(g.moveList.at(-1).san, 'Qh4#');
  g.undo();
  assert.equal(g.isCheckmate(), false);
  assert.equal(g.turn, 'b');
  assert.equal(new Chess('7k/5Q2/6K1/8/8/8/8/8 b - - 0 1').isStalemate(), true);
  assert.equal(new Chess('8/8/8/4k3/8/8/8/4K3 w - - 0 1').isInsufficientMaterial(), true);
  const r = new Chess();
  for (let i = 0; i < 2; i++) ['Nf3', 'Nf6', 'Ng1', 'Ng8'].forEach((m) => r.move(m));
  assert.equal(r.isThreefold(), true);
});

test('PGN parse with comments, variations, NAGs, multiple games', () => {
  const pgn = `[Event "Test"]\n[White "Alice"]\n[Black "Bob"]\n[Result "1-0"]\n\n1. e4 {best by test} e5 2. Nf3 (2. f4 exf4) 2... Nc6 $1 3. Bb5 a6 ; line comment\n4. Ba4 Nf6 5. O-O Be7 1-0\n\n[Event "Second"]\n[Result "0-1"]\n\n1.d4 d5 2.c4 e6 0-1\n`;
  const games = parsePgn(pgn);
  assert.equal(games.length, 2);
  assert.equal(games[0].moves.length, 10);
  assert.equal(games[0].result, '1-0');
  assert.equal(games[0].headers.White, 'Alice');
  assert.equal(games[1].moves.length, 4);
  const bad = parsePgn('1. e4 e5 2. Qh8 Nc6');
  assert.ok(bad[0].error && bad[0].moves.length === 2);
});

test('PGN with FEN header and export round trip incl. variation', () => {
  const fen = '4k3/8/8/8/8/8/4P3/4K3 w - - 0 1';
  const g = parsePgn(`[SetUp "1"]\n[FEN "${fen}"]\n\n1. e4 Kd7 *`)[0];
  assert.equal(g.startFen, fen);
  assert.equal(g.moves.length, 2);
  const out = buildPgn({ headers: { White: 'A', Black: 'B' }, startFen: fen, moves: [{ san: 'e4', nag: 1, variation: { moves: [{ san: 'e3' }] } }, { san: 'Kd7', comment: '[%eval -0.1]' }], result: '*' });
  assert.match(out, /\[FEN "4k3/);
  assert.match(out, /1\. e4 \$1 \(1\. e3\) 1\.\.\. Kd7 \{\[%eval -0\.1\]\} \*/);
  const back = parsePgn(out)[0];
  assert.equal(back.moves.length, 2);
});

test('pvToSan', () => {
  const pv = pvToSan(START_FEN, ['e2e4', 'e7e5', 'g1f3']);
  assert.deepEqual(pv.map((x) => x.san), ['e4', 'e5', 'Nf3']);
  assert.deepEqual(pv.map((x) => x.num), ['1.', '', '2.']);
});
