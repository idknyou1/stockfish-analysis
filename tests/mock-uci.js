// A tiny UCI engine used ONLY by the test-suite (material + 2-ply search). It lets the protocol
// handling, queueing and analysis pipeline be tested without the real Stockfish binary.
export function createMockUci(send, Chess) {
  const MATE = 100000;
  let fen = null, multipv = 1, timers = [], searching = false, pendingBest = null;
  const evalMat = (g) => { const m = g.material(); const a = g.turn === 'w' ? m.w - m.b : m.b - m.w; return a * 100; };
  function negamax(g, d) {
    if (d === 0) return g.inCheck() && g.legalMoves().length === 0 ? -MATE : evalMat(g);
    const ms = g.legalMoves();
    if (!ms.length) return g.inCheck() ? -MATE : 0;
    let best = -Infinity;
    for (const m of ms) { g._make(m); const v = -negamax(g, d - 1); g._unmake(); if (v > best) best = v; }
    return best;
  }
  function rootLines(f) {
    const g = new Chess(f), out = [];
    for (const m of g.legalMoves()) {
      const uci = (x) => 'abcdefgh'[x.from & 7] + ((x.from >> 3) + 1) + 'abcdefgh'[x.to & 7] + ((x.to >> 3) + 1) + (x.promotion || '');
      g._make(m);
      const replies = g.legalMoves();
      let val, pv = [uci(m)];
      if (!replies.length) val = g.inCheck() ? MATE : 0;
      else {
        let bv = -Infinity, bm = null;
        for (const r of replies) { g._make(r); const v = -negamax(g, 0); g._unmake(); if (v > bv) { bv = v; bm = r; } }
        val = -bv; pv.push(uci(bm));
      }
      g._unmake();
      out.push({ uci: pv[0], pv, val });
    }
    return out.sort((a, b) => b.val - a.val);
  }
  const scoreStr = (v) => (Math.abs(v) >= MATE - 10 ? `mate ${v > 0 ? 1 : -1}` : `cp ${v}`);
  function go(args) {
    const dm = args.match(/depth (\d+)/); const infinite = /infinite/.test(args);
    const maxDepth = dm ? Math.min(+dm[1], 12) : 12;
    const g = new Chess(fen);
    const lines = rootLines(fen);
    searching = true;
    if (!lines.length) { send(`info depth 0 score ${g.inCheck() ? 'mate 0' : 'cp 0'}`); pendingBest = 'bestmove (none)'; finish(); return; }
    let d = 0;
    const step = () => {
      d++;
      lines.slice(0, multipv).forEach((l, i) => send(`info depth ${d} seldepth ${d + 2} multipv ${i + 1} score ${scoreStr(l.val)} nodes ${d * 1000} nps 500000 time ${d * 2} pv ${l.pv.join(' ')}`));
      if (d >= maxDepth && !infinite) { pendingBest = `bestmove ${lines[0].uci}${lines[0].pv[1] ? ' ponder ' + lines[0].pv[1] : ''}`; finish(); return; }
      if (d >= 12 && infinite) { pendingBest = `bestmove ${lines[0].uci}`; return; }
      timers.push(setTimeout(step, 2));
    };
    pendingBest = `bestmove ${lines[0].uci}`;
    timers.push(setTimeout(step, 1));
  }
  function finish() { timers.forEach(clearTimeout); timers = []; searching = false; const b = pendingBest; pendingBest = null; timers.push(setTimeout(() => send(b), 1)); }
  return {
    handle(cmd) {
      const [c, ...rest] = cmd.split(' ');
      if (c === 'uci') {
        ['id name MockFish 1.0', 'option name Hash type spin default 16 min 1 max 1024', 'option name Threads type spin default 1 min 1 max 1',
          'option name MultiPV type spin default 1 min 1 max 5', 'option name UCI_LimitStrength type check default false',
          'option name UCI_Elo type spin default 1320 min 1320 max 3190', 'uciok'].forEach(send);
      } else if (c === 'isready') send('readyok');
      else if (c === 'setoption') { const m = cmd.match(/name (.+?) value (.+)$/); if (m && m[1] === 'MultiPV') multipv = +m[2]; }
      else if (c === 'position') fen = cmd.replace(/^position fen /, '');
      else if (c === 'go') go(rest.join(' '));
      else if (c === 'stop') { if (searching || pendingBest) { const b = pendingBest || 'bestmove (none)'; pendingBest = b; finish(); } }
    },
    dispose() { timers.forEach(clearTimeout); timers = []; },
  };
}
