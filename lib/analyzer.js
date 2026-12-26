// Game analysis: runs the engine over every position, then classifies moves from the evaluations.
// classifyGame() is a pure function so it can be tested without an engine.
import { Chess } from './chess.js';
import { MATE_CP, scoreToCp, winPct } from './engine.js';
import { identifyOpening } from './openings.js';

export const CLASSES = ['brilliant', 'great', 'best', 'excellent', 'good', 'inaccuracy', 'mistake', 'blunder'];
export const NAG = { brilliant: 3, great: 1, inaccuracy: 6, mistake: 2, blunder: 4 };

/** Evaluation record, White's point of view: { cp, mate, depth, best, pv[], second:{cp,mate,move}|null, terminal? } */
export function terminalEval(fen) {
  const g = new Chess(fen);
  if (g.isCheckmate()) return { cp: g.turn === 'w' ? -MATE_CP : MATE_CP, mate: null, depth: 0, best: null, pv: [], second: null, terminal: 'checkmate' };
  if (g.isStalemate() || g.isInsufficientMaterial()) return { cp: 0, mate: null, depth: 0, best: null, pv: [], second: null, terminal: 'draw' };
  return null;
}

export function evalFromResult(res) {
  const l = res.lines[0];
  if (!l) return { cp: 0, mate: null, depth: res.depth || 0, best: res.bestmove, pv: res.bestmove ? [res.bestmove] : [], second: null };
  const l2 = res.lines[1];
  return {
    cp: scoreToCp(l.white), mate: l.white.mate !== undefined ? l.white.mate : null, depth: res.depth || l.depth,
    best: l.pv[0], pv: l.pv.slice(0, 10),
    second: l2 ? { cp: scoreToCp(l2.white), mate: l2.white.mate !== undefined ? l2.white.mate : null, move: l2.pv[0] } : null,
  };
}

/**
 * Analyse every position of a game with the engine.
 * Returns the evaluations gathered so far (shorter than fens when stopped early).
 */
export async function analyzePositions(engine, fens, { depth = 16, movetime = 3000, multipv = 2, onProgress, shouldStop } = {}) {
  const evals = [];
  for (let i = 0; i < fens.length; i++) {
    if (shouldStop && shouldStop()) break;
    const term = terminalEval(fens[i]);
    if (term) { evals.push(term); if (onProgress) onProgress(i + 1, fens.length, null); continue; }
    const res = await engine.search({
      fen: fens[i], depth, movetime, multipv,
      onInfo: (snap) => onProgress && onProgress(i, fens.length, snap),
    });
    if (res.cancelled || (res.stopped && shouldStop && shouldStop())) break;
    evals.push(evalFromResult(res));
    if (onProgress) onProgress(i + 1, fens.length, null);
  }
  return evals;
}

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const moverDiff = (g, color) => { const m = g.material(); return color === 'w' ? m.w - m.b : m.b - m.w; };

function stdev(a) {
  if (a.length < 2) return 0;
  const mean = a.reduce((s, x) => s + x, 0) / a.length;
  return Math.sqrt(a.reduce((s, x) => s + (x - mean) ** 2, 0) / a.length);
}

function moveAccuracy(wb, wa) {
  return clamp(103.1668 * Math.exp(-0.04354 * (wb - wa) * 100) - 3.1669, 0, 100);
}

function gameAccuracy(items) {
  if (!items.length) return null;
  const wsum = items.reduce((s, x) => s + x.weight, 0);
  const weighted = items.reduce((s, x) => s + x.acc * x.weight, 0) / (wsum || 1);
  const harmonic = items.length / items.reduce((s, x) => s + 1 / Math.max(x.acc, 1), 0);
  return (weighted + harmonic) / 2;
}

/** Why a move lost ground, as language-neutral reason codes (rendered by the UI). */
function explainMove({ mv, before, after, fens, i, color, sign, wb, wa, matBefore, reply, isBest }) {
  const reasons = [];
  const mateBefore = before.mate == null ? null : sign * before.mate;
  const mateAfter = after.mate == null ? null : sign * after.mate;
  let bestSan = null, bestCapture = null;
  try {
    const g = new Chess(fens[i]);
    const rec = before.best ? g.move(before.best) : null;
    if (rec) { bestSan = rec.san; bestCapture = rec.captured && rec.to !== mv.to ? rec.captured : null; }
  } catch { /* ignore */ }
  if (mateBefore !== null && mateBefore > 0 && !(mateAfter !== null && mateAfter > 0)) reasons.push({ code: 'missed_mate', n: mateBefore, best: bestSan });
  if (mateAfter !== null && mateAfter < 0 && !(mateBefore !== null && mateBefore < 0)) reasons.push({ code: 'allows_mate', n: -mateAfter });
  if (reply && reply.captured && !reasons.some((r) => r.code === 'allows_mate')) {
    const loss = matBefore - reply.matAfter;
    if (loss >= 2) reasons.push({ code: 'hangs_piece', piece: reply.captured, reply: reply.san });
  }
  if (bestCapture && 'nbrq'.includes(bestCapture) && !reasons.length) reasons.push({ code: 'missed_capture', piece: bestCapture, best: bestSan });
  if (wb >= 0.7 && wa < 0.6) reasons.push({ code: 'threw_advantage' });
  else if (wb >= 0.4 && wb < 0.7 && wa < 0.35) reasons.push({ code: 'gave_edge' });
  else if (wb < 0.4) reasons.push({ code: 'worse_position' });
  if (!isBest && bestSan) reasons.push({ code: 'prefer', best: bestSan });
  return reasons.slice(0, 3);
}

/**
 * Classify every analysed move. game = { startFen, moves:[{san,uci,fen,color,captured,to}] }.
 * evals[i] is the evaluation of the position before ply i (evals[n] is the final position).
 */
export function classifyGame(game, evals) {
  const fens = [game.startFen, ...game.moves.map((m) => m.fen)];
  const n = Math.min(game.moves.length, evals.length - 1);
  const rows = [];
  const series = evals.map((e) => winPct(e.cp));
  for (let i = 0; i < n; i++) {
    const mv = game.moves[i];
    const color = mv.color || (fens[i].split(' ')[1] === 'b' ? 'b' : 'w');
    const sign = color === 'w' ? 1 : -1;
    const before = evals[i], after = evals[i + 1];
    const cpBefore = sign * before.cp;
    let cpAfter = sign * after.cp, mateAfterEval = after;
    const isBest = !!before.best && mv.uci === before.best;
    const isSecond = !isBest && before.second && mv.uci === before.second.move;
    if (isBest) cpAfter = cpBefore;
    else if (isSecond) { cpAfter = sign * before.second.cp; mateAfterEval = { ...after, mate: before.second.mate }; }
    const wb = winPct(cpBefore) / 100, wa = winPct(cpAfter) / 100;
    const delta = Math.max(0, wb - wa);
    const gBefore = new Chess(fens[i]);
    const legalCount = gBefore.legalMoves().length;
    const prev = i > 0 ? game.moves[i - 1] : null;
    const recapture = !!(prev && prev.captured && mv.captured && prev.to === mv.to);

    let reply = null;
    const matBefore = moverDiff(gBefore, color);
    if (after.pv && after.pv[0] && !after.terminal) {
      try {
        const g2 = new Chess(fens[i + 1]);
        const r = g2.move(after.pv[0]);
        if (r) reply = { san: r.san, captured: r.captured, matAfter: moverDiff(g2, color) };
      } catch { /* ignore */ }
    }

    let cls;
    if (isBest) cls = 'best';
    else if (delta <= 0.02) cls = 'excellent';
    else if (delta <= 0.05) cls = 'good';
    else if (delta <= 0.10) cls = 'inaccuracy';
    else if (delta <= 0.20) cls = 'mistake';
    else cls = 'blunder';
    if (legalCount === 1) cls = 'best';

    let gap = 0;
    if (before.second) gap = Math.max(0, (winPct(cpBefore) - winPct(sign * before.second.cp)) / 100);
    const sacrifice = reply ? matBefore - reply.matAfter : 0;
    const deep = (before.depth || 0) >= 8 && (after.depth || 0) >= 8;
    if (deep && legalCount > 1 && !recapture && (isBest || delta <= 0.01) && sacrifice >= 3 && wa >= 0.45 && wb <= 0.9 && !after.terminal) cls = 'brilliant';
    else if (deep && legalCount > 1 && isBest && !recapture && gap >= 0.15 && wb < 0.97) cls = 'great';

    const cpLoss = isBest || legalCount === 1 ? 0 : clamp(cpBefore - cpAfter, 0, 1000);
    const row = {
      ply: i, san: mv.san, uci: mv.uci, color, cls, delta, cpLoss, gap, sacrifice,
      acc: legalCount === 1 ? 100 : moveAccuracy(wb, wa), wb, wa,
      best: before.best, evalBefore: sign * before.cp, evalAfter: cpAfter,
    };
    if (delta >= 0.05 && cls !== 'best') {
      row.reasons = explainMove({ mv, before, after: mateAfterEval, fens, i, color, sign, wb, wa, matBefore, reply, isBest });
      const g = new Chess(fens[i]);
      const b = before.best ? g.move(before.best) : null;
      row.bestSan = b ? b.san : null;
    }
    rows.push(row);
  }

  const win = clamp(Math.floor(game.moves.length / 10), 2, 8);
  const side = { w: [], b: [] };
  rows.forEach((r, i) => side[r.color].push({ acc: r.acc, weight: clamp(stdev(series.slice(i, i + win)), 0.5, 12), row: r }));
  const summary = {};
  for (const c of ['w', 'b']) {
    const list = side[c];
    const counts = Object.fromEntries(CLASSES.map((k) => [k, 0]));
    list.forEach((x) => counts[x.row.cls]++);
    summary[c] = {
      moves: list.length, counts, accuracy: gameAccuracy(list),
      acpl: list.length ? list.reduce((s, x) => s + x.row.cpLoss, 0) / list.length : null,
      inaccuracies: counts.inaccuracy, mistakes: counts.mistake, blunders: counts.blunder,
    };
  }
  const bad = rows.filter((r) => r.cls === 'mistake' || r.cls === 'blunder');
  const good = rows.filter((r) => r.cls === 'brilliant' || r.cls === 'great');
  const worst = { w: null, b: null }, bestOf = { w: null, b: null };
  for (const c of ['w', 'b']) {
    worst[c] = rows.filter((r) => r.color === c && r.delta >= 0.05).sort((a, b) => b.delta - a.delta)[0] || null;
    bestOf[c] = rows.filter((r) => r.color === c && (r.cls === 'brilliant' || r.cls === 'great')).sort((a, b) => (b.cls === 'brilliant') - (a.cls === 'brilliant') || b.gap - a.gap)[0] || null;
  }
  const critical = [
    ...bad.filter((r) => r.delta >= 0.10).map((r) => ({ ply: r.ply, kind: 'bad', weight: r.delta })),
    ...good.map((r) => ({ ply: r.ply, kind: 'good', weight: Math.max(r.gap, 0.1) })),
  ].sort((a, b) => b.weight - a.weight).slice(0, 8).sort((a, b) => a.ply - b.ply);
  const opening = identifyOpening(game.moves.map((m) => m.san));
  return { rows, summary, worst, best: bestOf, critical, opening, series, complete: n === game.moves.length };
}
