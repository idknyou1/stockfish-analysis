// Compact legal-move chess library: FEN, move generation, SAN, PGN parsing and export.
// Original code written for this extension (MIT). No external dependency.

export const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
export const PIECE_VALUE = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };
const FILES = 'abcdefgh';
const KN = [[1, 2], [2, 1], [2, -1], [1, -2], [-1, -2], [-2, -1], [-2, 1], [-1, 2]];
const KG = [[1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1]];
const DIAG = [[1, 1], [-1, 1], [-1, -1], [1, -1]];
const ORTH = [[1, 0], [0, 1], [-1, 0], [0, -1]];

const colorOf = (ch) => (ch === ch.toUpperCase() ? 'w' : 'b');
const onBoard = (f, r) => f >= 0 && f < 8 && r >= 0 && r < 8;
export const sqName = (i) => FILES[i & 7] + ((i >> 3) + 1);
export const sqIndex = (s) => FILES.indexOf(s[0]) + (Number(s[1]) - 1) * 8;

export class Chess {
  constructor(fen = START_FEN) {
    this.b = new Array(64).fill('');
    this.turn = 'w';
    this.castling = '';
    this.ep = -1;
    this.half = 0;
    this.full = 1;
    this.stack = [];
    this.moveList = [];
    this.keys = [];
    this.error = null;
    this.startFen = START_FEN;
    if (!this.load(fen)) throw new Error(this.error);
  }

  /** Load a FEN. Returns true on success; on failure keeps the old position and sets this.error. */
  load(fen) {
    const fail = (m) => { this.error = m; return false; };
    const p = String(fen || '').trim().split(/\s+/);
    if (!p[0]) return fail('Empty FEN');
    while (p.length < 6) p.push(['', 'w', '-', '-', '0', '1'][p.length]);
    const rows = p[0].split('/');
    if (rows.length !== 8) return fail('A FEN needs 8 ranks');
    const b = new Array(64).fill('');
    for (let r = 0; r < 8; r++) {
      let f = 0;
      for (const ch of rows[r]) {
        if (/[1-8]/.test(ch)) f += Number(ch);
        else if (/[pnbrqkPNBRQK]/.test(ch)) {
          if (f > 7) return fail('Rank too long');
          b[(7 - r) * 8 + f++] = ch;
        } else return fail('Unexpected character in FEN: ' + ch);
      }
      if (f !== 8) return fail('Rank ' + (8 - r) + ' does not have 8 files');
    }
    if (p[1] !== 'w' && p[1] !== 'b') return fail('Side to move must be w or b');
    if (b.filter((x) => x === 'K').length !== 1 || b.filter((x) => x === 'k').length !== 1) return fail('Each side needs exactly one king');
    for (let i = 0; i < 8; i++) if (/[Pp]/.test(b[i]) || /[Pp]/.test(b[56 + i])) return fail('Pawn on the first or last rank');
    let c = '';
    for (const ch of 'KQkq') if (p[2] !== '-' && p[2].includes(ch)) c += ch;
    if (b[4] !== 'K' || b[7] !== 'R') c = c.replace('K', '');
    if (b[4] !== 'K' || b[0] !== 'R') c = c.replace('Q', '');
    if (b[60] !== 'k' || b[63] !== 'r') c = c.replace('k', '');
    if (b[60] !== 'k' || b[56] !== 'r') c = c.replace('q', '');
    const save = [this.b, this.turn, this.castling, this.ep, this.half, this.full];
    this.b = b;
    this.turn = p[1];
    this.castling = c;
    this.ep = /^[a-h][36]$/.test(p[3]) ? sqIndex(p[3]) : -1;
    this.half = Math.max(0, parseInt(p[4], 10) || 0);
    this.full = Math.max(1, parseInt(p[5], 10) || 1);
    const idle = this.turn === 'w' ? 'b' : 'w';
    if (this._attacked(this._kingSq(idle), this.turn)) {
      [this.b, this.turn, this.castling, this.ep, this.half, this.full] = save;
      return fail('Illegal position: the side that just moved left its king in check');
    }
    this.stack = [];
    this.moveList = [];
    this.startFen = this.fen();
    this.keys = [this._key()];
    this.error = null;
    return true;
  }

  fen() {
    let s = '';
    for (let r = 7; r >= 0; r--) {
      let e = 0;
      for (let f = 0; f < 8; f++) {
        const ch = this.b[r * 8 + f];
        if (!ch) e++;
        else { if (e) { s += e; e = 0; } s += ch; }
      }
      if (e) s += e;
      if (r) s += '/';
    }
    return `${s} ${this.turn} ${this.castling || '-'} ${this._epFen()} ${this.half} ${this.full}`;
  }

  _epFen() {
    if (this.ep < 0) return '-';
    const f = this.ep & 7, r = this.ep >> 3;
    const pr = this.turn === 'w' ? r - 1 : r + 1;
    const pawn = this.turn === 'w' ? 'P' : 'p';
    for (const df of [-1, 1]) if (f + df >= 0 && f + df < 8 && this.b[pr * 8 + f + df] === pawn) return sqName(this.ep);
    return '-';
  }

  _key() { return this.fen().split(' ').slice(0, 4).join(' '); }
  _kingSq(color) { return this.b.indexOf(color === 'w' ? 'K' : 'k'); }

  get(square) {
    const ch = this.b[sqIndex(square)];
    return ch ? { type: ch.toLowerCase(), color: colorOf(ch) } : null;
  }

  _attacked(sq, by) {
    const b = this.b, f = sq & 7, r = sq >> 3;
    const pr = by === 'w' ? r - 1 : r + 1;
    if (pr >= 0 && pr < 8) {
      for (const df of [-1, 1]) {
        if (f + df >= 0 && f + df < 8 && b[pr * 8 + f + df] === (by === 'w' ? 'P' : 'p')) return true;
      }
    }
    const N = by === 'w' ? 'N' : 'n', K = by === 'w' ? 'K' : 'k';
    for (const [df, dr] of KN) if (onBoard(f + df, r + dr) && b[(r + dr) * 8 + f + df] === N) return true;
    for (const [df, dr] of KG) if (onBoard(f + df, r + dr) && b[(r + dr) * 8 + f + df] === K) return true;
    const B = by === 'w' ? 'B' : 'b', R = by === 'w' ? 'R' : 'r', Q = by === 'w' ? 'Q' : 'q';
    for (const [df, dr] of DIAG) {
      let nf = f + df, nr = r + dr;
      while (onBoard(nf, nr)) {
        const ch = b[nr * 8 + nf];
        if (ch) { if (ch === B || ch === Q) return true; break; }
        nf += df; nr += dr;
      }
    }
    for (const [df, dr] of ORTH) {
      let nf = f + df, nr = r + dr;
      while (onBoard(nf, nr)) {
        const ch = b[nr * 8 + nf];
        if (ch) { if (ch === R || ch === Q) return true; break; }
        nf += df; nr += dr;
      }
    }
    return false;
  }

  _pawnMove(out, from, to, cap, promo) {
    const piece = this.b[from];
    const captured = cap ? cap.toLowerCase() : '';
    if (promo) for (const p of 'qrbn') out.push({ from, to, piece, captured, promotion: p, flags: cap ? 'c' : 'n' });
    else out.push({ from, to, piece, captured, promotion: '', flags: cap ? 'c' : 'n' });
  }

  _gen() {
    const out = [], us = this.turn, them = us === 'w' ? 'b' : 'w', b = this.b;
    for (let i = 0; i < 64; i++) {
      const ch = b[i];
      if (!ch || colorOf(ch) !== us) continue;
      const t = ch.toLowerCase(), f = i & 7, r = i >> 3;
      if (t === 'p') {
        const d = us === 'w' ? 1 : -1, r1 = r + d, last = us === 'w' ? 7 : 0;
        if (!b[r1 * 8 + f]) {
          this._pawnMove(out, i, r1 * 8 + f, '', r1 === last);
          if (r === (us === 'w' ? 1 : 6) && !b[(r + 2 * d) * 8 + f]) {
            out.push({ from: i, to: (r + 2 * d) * 8 + f, piece: ch, captured: '', promotion: '', flags: 'b' });
          }
        }
        for (const df of [-1, 1]) {
          const nf = f + df;
          if (nf < 0 || nf > 7) continue;
          const to = r1 * 8 + nf, cap = b[to];
          if (cap && colorOf(cap) === them) this._pawnMove(out, i, to, cap, r1 === last);
          else if (!cap && to === this.ep) out.push({ from: i, to, piece: ch, captured: 'p', promotion: '', flags: 'e' });
        }
      } else if (t === 'n' || t === 'k') {
        for (const [df, dr] of (t === 'n' ? KN : KG)) {
          const nf = f + df, nr = r + dr;
          if (!onBoard(nf, nr)) continue;
          const to = nr * 8 + nf, cap = b[to];
          if (cap && colorOf(cap) === us) continue;
          out.push({ from: i, to, piece: ch, captured: cap ? cap.toLowerCase() : '', promotion: '', flags: cap ? 'c' : 'n' });
        }
        if (t === 'k') this._castles(out, i, us, them);
      } else {
        const dirs = t === 'b' ? DIAG : t === 'r' ? ORTH : DIAG.concat(ORTH);
        for (const [df, dr] of dirs) {
          let nf = f + df, nr = r + dr;
          while (onBoard(nf, nr)) {
            const to = nr * 8 + nf, cap = b[to];
            if (cap) {
              if (colorOf(cap) === them) out.push({ from: i, to, piece: ch, captured: cap.toLowerCase(), promotion: '', flags: 'c' });
              break;
            }
            out.push({ from: i, to, piece: ch, captured: '', promotion: '', flags: 'n' });
            nf += df; nr += dr;
          }
        }
      }
    }
    return out;
  }

  _castles(out, i, us, them) {
    const home = us === 'w' ? 4 : 60;
    if (i !== home || this._attacked(home, them)) return;
    const b = this.b, K = us === 'w' ? 'K' : 'k', Q = us === 'w' ? 'Q' : 'q';
    if (this.castling.includes(K) && !b[home + 1] && !b[home + 2] && !this._attacked(home + 1, them) && !this._attacked(home + 2, them)) {
      out.push({ from: home, to: home + 2, piece: b[home], captured: '', promotion: '', flags: 'k' });
    }
    if (this.castling.includes(Q) && !b[home - 1] && !b[home - 2] && !b[home - 3] && !this._attacked(home - 1, them) && !this._attacked(home - 2, them)) {
      out.push({ from: home, to: home - 2, piece: b[home], captured: '', promotion: '', flags: 'q' });
    }
  }

  _make(m) {
    const us = this.turn, b = this.b;
    const u = { m, castling: this.castling, ep: this.ep, half: this.half, full: this.full };
    b[m.to] = m.promotion ? (us === 'w' ? m.promotion.toUpperCase() : m.promotion) : m.piece;
    b[m.from] = '';
    if (m.flags === 'e') b[m.to + (us === 'w' ? -8 : 8)] = '';
    if (m.flags === 'k') { b[m.to - 1] = b[m.to + 1]; b[m.to + 1] = ''; }
    if (m.flags === 'q') { b[m.to + 1] = b[m.to - 2]; b[m.to - 2] = ''; }
    let c = this.castling;
    const strip = (chs) => { for (const ch of chs) c = c.replace(ch, ''); };
    if (m.piece === 'K') strip('KQ');
    if (m.piece === 'k') strip('kq');
    for (const sq of [m.from, m.to]) {
      if (sq === 0) strip('Q');
      if (sq === 7) strip('K');
      if (sq === 56) strip('q');
      if (sq === 63) strip('k');
    }
    this.castling = c;
    this.ep = m.flags === 'b' ? (m.from + m.to) / 2 : -1;
    this.half = (m.piece.toLowerCase() === 'p' || m.captured) ? 0 : this.half + 1;
    if (us === 'b') this.full++;
    this.turn = us === 'w' ? 'b' : 'w';
    this.stack.push(u);
  }

  _unmake() {
    const u = this.stack.pop(), m = u.m, b = this.b;
    this.turn = this.turn === 'w' ? 'b' : 'w';
    const us = this.turn;
    b[m.from] = m.piece;
    b[m.to] = '';
    if (m.flags === 'e') b[m.to + (us === 'w' ? -8 : 8)] = us === 'w' ? 'p' : 'P';
    else if (m.captured) b[m.to] = us === 'w' ? m.captured : m.captured.toUpperCase();
    if (m.flags === 'k') { b[m.to + 1] = b[m.to - 1]; b[m.to - 1] = ''; }
    if (m.flags === 'q') { b[m.to - 2] = b[m.to + 1]; b[m.to + 1] = ''; }
    this.castling = u.castling; this.ep = u.ep; this.half = u.half; this.full = u.full;
  }

  /** Legal moves as internal move objects. */
  legalMoves() {
    const us = this.turn;
    return this._gen().filter((m) => {
      this._make(m);
      const bad = this._attacked(this._kingSq(us), this.turn);
      this._unmake();
      return !bad;
    });
  }

  /** Legal moves with square names, for UIs. */
  moves({ square } = {}) {
    return this.legalMoves()
      .filter((m) => !square || sqName(m.from) === square)
      .map((m) => ({ from: sqName(m.from), to: sqName(m.to), promotion: m.promotion, piece: m.piece.toLowerCase(), captured: m.captured, flags: m.flags }));
  }

  inCheck() { return this._attacked(this._kingSq(this.turn), this.turn === 'w' ? 'b' : 'w'); }
  isCheckmate() { return this.inCheck() && this.legalMoves().length === 0; }
  isStalemate() { return !this.inCheck() && this.legalMoves().length === 0; }
  isFiftyMove() { return this.half >= 100; }
  isThreefold() { const k = this._key(); return this.keys.filter((x) => x === k).length >= 3; }
  isInsufficientMaterial() {
    const rest = [];
    this.b.forEach((ch, i) => { if (ch && ch.toLowerCase() !== 'k') rest.push({ t: ch.toLowerCase(), sq: i }); });
    if (!rest.length) return true;
    if (rest.some((x) => x.t === 'p' || x.t === 'r' || x.t === 'q')) return false;
    if (rest.length === 1) return true;
    if (rest.every((x) => x.t === 'b')) {
      const shade = (i) => ((i & 7) + (i >> 3)) % 2;
      return rest.every((x) => shade(x.sq) === shade(rest[0].sq));
    }
    return false;
  }
  gameOverReason() {
    if (this.isCheckmate()) return 'checkmate';
    if (this.isStalemate()) return 'stalemate';
    if (this.isInsufficientMaterial()) return 'insufficient';
    if (this.isThreefold()) return 'repetition';
    if (this.isFiftyMove()) return 'fifty';
    return null;
  }
  isGameOver() { return this.gameOverReason() !== null; }

  sanOf(m, legal = this.legalMoves()) {
    let s;
    if (m.flags === 'k') s = 'O-O';
    else if (m.flags === 'q') s = 'O-O-O';
    else {
      const t = m.piece.toLowerCase();
      if (t === 'p') s = m.captured ? FILES[m.from & 7] + 'x' + sqName(m.to) : sqName(m.to);
      else {
        s = t.toUpperCase();
        const others = legal.filter((o) => o.piece === m.piece && o.to === m.to && o.from !== m.from);
        if (others.length) {
          const sameFile = others.some((o) => (o.from & 7) === (m.from & 7));
          const sameRank = others.some((o) => (o.from >> 3) === (m.from >> 3));
          if (!sameFile) s += FILES[m.from & 7];
          else if (!sameRank) s += (m.from >> 3) + 1;
          else s += sqName(m.from);
        }
        if (m.captured) s += 'x';
        s += sqName(m.to);
      }
      if (m.promotion) s += '=' + m.promotion.toUpperCase();
    }
    this._make(m);
    const check = this.inCheck();
    const mate = check && this.legalMoves().length === 0;
    this._unmake();
    return s + (mate ? '#' : check ? '+' : '');
  }

  /** Find a legal move from SAN or UCI text. Returns the internal move or null. */
  parseMove(str) {
    const legal = this.legalMoves();
    let s = String(str).trim();
    const uci = s.match(/^([a-h][1-8])([a-h][1-8])([qrbnQRBN])?$/);
    if (uci) {
      const from = sqIndex(uci[1]), to = sqIndex(uci[2]), pr = (uci[3] || '').toLowerCase();
      return legal.find((m) => m.from === from && m.to === to && (m.promotion || '') === pr) || null;
    }
    s = s.replace(/e\.p\./g, '').replace(/[+#!?]+$/g, '').replace(/0/g, 'O').replace(/\s+/g, '');
    if (/^O-O-O$/i.test(s)) return legal.find((m) => m.flags === 'q') || null;
    if (/^O-O$/i.test(s)) return legal.find((m) => m.flags === 'k') || null;
    const mt = s.match(/^([NBRQK])?([a-h])?([1-8])?[x:-]?([a-h][1-8])(?:=?([NBRQnbrq]))?$/);
    if (!mt) return null;
    const [, pc, ff, fr, to, pr] = mt;
    const toI = sqIndex(to), type = (pc || 'P').toLowerCase();
    const pick = (promo) => legal.filter((x) => x.piece.toLowerCase() === type && x.to === toI && (x.promotion || '') === promo &&
      (!ff || (x.from & 7) === FILES.indexOf(ff)) && (!fr || (x.from >> 3) === Number(fr) - 1));
    let c = pick(pr ? pr.toLowerCase() : '');
    if (!c.length && !pr && type === 'p') c = pick('q');
    return c.length === 1 ? c[0] : null;
  }

  /** Play a move given as SAN/UCI text or {from,to,promotion}. Returns a move record or null. */
  move(input) {
    const m = typeof input === 'string' ? this.parseMove(input) : this.parseMove(input.from + input.to + (input.promotion || ''));
    if (!m) return null;
    const san = this.sanOf(m);
    const color = this.turn;
    this._make(m);
    const rec = {
      san, uci: sqName(m.from) + sqName(m.to) + m.promotion, from: sqName(m.from), to: sqName(m.to),
      piece: m.piece.toLowerCase(), captured: m.captured, promotion: m.promotion, flags: m.flags, color, fen: this.fen(),
    };
    this.moveList.push(rec);
    this.keys.push(this._key());
    return rec;
  }

  undo() {
    if (!this.moveList.length) return null;
    this._unmake();
    this.keys.pop();
    return this.moveList.pop();
  }

  /** Material in pawn units: { w, b }. */
  material() {
    const o = { w: 0, b: 0 };
    for (const ch of this.b) if (ch) o[colorOf(ch)] += PIECE_VALUE[ch.toLowerCase()];
    return o;
  }

  perft(depth) {
    if (depth === 0) return 1;
    let n = 0;
    for (const m of this.legalMoves()) {
      this._make(m);
      n += this.perft(depth - 1);
      this._unmake();
    }
    return n;
  }
}

/** Convert a UCI principal variation to SAN entries with move numbers. */
export function pvToSan(fen, pv, max = 12) {
  const out = [];
  let g;
  try { g = new Chess(fen); } catch { return out; }
  for (const u of pv.slice(0, max)) {
    const turn = g.turn, num = g.full;
    const rec = g.move(u);
    if (!rec) break;
    out.push({ san: rec.san, uci: rec.uci, num: turn === 'w' ? `${num}.` : (out.length === 0 ? `${num}...` : ''), color: turn });
  }
  return out;
}

const RESULTS = ['1-0', '0-1', '1/2-1/2', '*'];

/** Parse PGN text into a list of games: { headers, startFen, moves[], result, error }. */
export function parsePgn(text) {
  const src = String(text || '').replace(/^\uFEFF/, '').replace(/\r/g, '');
  const raws = [];
  let cur = null;
  for (const line of src.split('\n')) {
    const h = line.match(/^\s*\[(\w+)\s+"((?:[^"\\]|\\.)*)"\]\s*$/);
    if (h) {
      if (!cur || cur.moveText.trim()) { cur = { headers: {}, moveText: '' }; raws.push(cur); }
      cur.headers[h[1]] = h[2].replace(/\\(["\\])/g, '$1');
    } else if (line.trim()) {
      if (!cur) { cur = { headers: {}, moveText: '' }; raws.push(cur); }
      cur.moveText += line + '\n';
    }
  }
  return raws.map((raw) => {
    const startFen = raw.headers.FEN && raw.headers.SetUp !== '0' ? raw.headers.FEN : START_FEN;
    let chess;
    try { chess = new Chess(startFen); } catch (e) { return { headers: raw.headers, startFen, moves: [], result: '*', error: 'Invalid FEN header: ' + e.message }; }
    let t = raw.moveText.replace(/;[^\n]*/g, ' ').replace(/\{[^}]*\}/g, ' ');
    let depth = 0, flat = '';
    for (const ch of t) { if (ch === '(') depth++; else if (ch === ')') depth = Math.max(0, depth - 1); else if (!depth) flat += ch; }
    let result = raw.headers.Result && RESULTS.includes(raw.headers.Result) ? raw.headers.Result : '*';
    let error = null;
    for (let tok of flat.replace(/\$\d+/g, ' ').split(/\s+/)) {
      tok = tok.replace(/^\d+\.+/, '');
      if (!tok || /^[!?]+$/.test(tok)) continue;
      if (RESULTS.includes(tok)) { result = tok; break; }
      if (!chess.move(tok)) { error = `Illegal or unreadable move "${tok}" after ${chess.moveList.length} plies`; break; }
    }
    return { headers: raw.headers, startFen, moves: chess.moveList.map((m) => ({ ...m })), result, error };
  }).filter((g) => g.moves.length || g.error || Object.keys(g.headers).length);
}

function pgnSeq(startNum, startTurn, moves, annotate) {
  const parts = [];
  let num = startNum, turn = startTurn, first = true;
  for (const m of moves) {
    if (turn === 'w') parts.push(`${num}.`);
    else if (first) parts.push(`${num}...`);
    parts.push(m.san + (m.nag ? ` $${m.nag}` : ''));
    if (annotate && m.comment) parts.push(`{${String(m.comment).replace(/[{}]/g, '')}}`);
    if (m.variation && m.variation.moves.length) {
      parts.push('(' + pgnSeq(num, turn, m.variation.moves, annotate) + ')');
      first = true;
    } else first = false;
    if (turn === 'b') num++;
    turn = turn === 'w' ? 'b' : 'w';
  }
  return parts.join(' ');
}

/** Build PGN. moves: [{san, nag?, comment?, variation?:{moves:[{san}]}}] */
export function buildPgn({ headers = {}, startFen = START_FEN, moves, result = '*', annotate = true }) {
  const h = { Event: '?', Site: '?', Date: '????.??.??', Round: '?', White: '?', Black: '?', Result: result, ...headers };
  if (startFen !== START_FEN) { h.SetUp = '1'; h.FEN = startFen; }
  const esc = (v) => String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const head = Object.entries(h).map(([k, v]) => `[${k} "${esc(v)}"]`).join('\n');
  const fp = startFen.split(' ');
  const body = pgnSeq(parseInt(fp[5], 10) || 1, fp[1] === 'b' ? 'b' : 'w', moves, annotate) + (moves.length ? ' ' : '') + result;
  const wrapped = [];
  let line = '';
  for (const w of body.split(' ')) {
    if ((line + ' ' + w).trim().length > 80) { wrapped.push(line); line = w; } else line = (line + ' ' + w).trim();
  }
  if (line) wrapped.push(line);
  return `${head}\n\n${wrapped.join('\n')}\n`;
}
