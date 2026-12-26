// Interactive chessboard: pieces drawn with text glyphs, SVG arrow overlay, click/drag moves.
const GLYPH = { k: '♚', q: '♛', r: '♜', b: '♝', n: '♞', p: '♟' };
const FILES = 'abcdefgh';
export const BADGE = { brilliant: '!!', great: '!', best: '★', excellent: '✓', good: '•', inaccuracy: '?!', mistake: '?', blunder: '??' };

/** Polygon points for an arrow from (x1,y1) to (x2,y2) in board units (1 = one square). */
export function arrowPoints(x1, y1, x2, y2, w = 0.17, head = 0.42, hw = 0.38) {
  const dx = x2 - x1, dy = y2 - y1, len = Math.hypot(dx, dy) || 1;
  const ux = dx / len, uy = dy / len, px = -uy, py = ux;
  const sx = x1 + ux * 0.18, sy = y1 + uy * 0.18;
  const bx = x2 - ux * head, by = y2 - uy * head;
  const pts = [
    [sx + px * w / 2, sy + py * w / 2], [bx + px * w / 2, by + py * w / 2], [bx + px * hw, by + py * hw],
    [x2, y2], [bx - px * hw, by - py * hw], [bx - px * w / 2, by - py * w / 2], [sx - px * w / 2, sy - py * w / 2],
  ];
  return pts.map((p) => p[0].toFixed(3) + ',' + p[1].toFixed(3)).join(' ');
}

export class BoardView {
  constructor(root, { onMove = null, interactive = true } = {}) {
    this.root = root;
    this.onMove = onMove;
    this.interactive = interactive;
    this.flipped = false;
    this.chess = null;
    this.selected = null;
    this.lastMove = null;
    this.arrows = [];
    this.cells = new Map();
    this.root.classList.add('board');
    this.root.replaceChildren();
    for (let r = 7; r >= 0; r--) {
      for (let f = 0; f < 8; f++) {
        const name = FILES[f] + (r + 1);
        const el = document.createElement('div');
        el.className = 'sq ' + ((f + r) % 2 ? 'light' : 'dark');
        el.dataset.sq = name;
        el.innerHTML = '<span class="pc"></span><i class="coord file"></i><i class="coord rank"></i><b class="badge" hidden></b>';
        this.cells.set(name, el);
      }
    }
    this.svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    this.svg.setAttribute('class', 'arrows');
    this.svg.setAttribute('viewBox', '0 0 8 8');
    this.promo = document.createElement('div');
    this.promo.className = 'promo';
    this.promo.hidden = true;
    this._layout();
    if (interactive) {
      this.root.addEventListener('pointerdown', (e) => this._down(e));
      window.addEventListener('pointermove', (e) => this._move(e));
      window.addEventListener('pointerup', (e) => this._up(e));
    }
  }

  _layout() {
    this.root.replaceChildren();
    for (let row = 0; row < 8; row++) {
      for (let col = 0; col < 8; col++) {
        const f = this.flipped ? 7 - col : col, r = this.flipped ? row : 7 - row;
        const el = this.cells.get(FILES[f] + (r + 1));
        el.querySelector('.file').textContent = row === 7 ? FILES[f] : '';
        el.querySelector('.rank').textContent = col === 0 ? String(r + 1) : '';
        this.root.append(el);
      }
    }
    this.root.append(this.svg, this.promo);
  }

  setFlipped(flag) { this.flipped = !!flag; this._layout(); this._drawArrows(); }

  render(chess, { lastMove = null } = {}) {
    this.chess = chess;
    this.lastMove = lastMove;
    this.selected = null;
    for (const [name, el] of this.cells) {
      const p = chess.get(name);
      const pc = el.firstChild;
      pc.textContent = p ? GLYPH[p.type] + '\uFE0E' : '';
      pc.className = 'pc' + (p ? ' ' + p.color : '');
      el.classList.remove('last', 'check', 'sel', 'dest', 'cap');
      el.querySelector('.badge').hidden = true;
    }
    if (lastMove) { this.cells.get(lastMove.from)?.classList.add('last'); this.cells.get(lastMove.to)?.classList.add('last'); }
    if (chess.inCheck()) {
      const k = chess.turn === 'w' ? 'K' : 'k';
      const i = chess.b.indexOf(k);
      if (i >= 0) this.cells.get(FILES[i & 7] + ((i >> 3) + 1))?.classList.add('check');
    }
    this.promo.hidden = true;
  }

  setBadge(square, cls) {
    for (const el of this.cells.values()) el.querySelector('.badge').hidden = true;
    if (!square || !cls) return;
    const b = this.cells.get(square)?.querySelector('.badge');
    if (!b) return;
    b.hidden = false;
    b.textContent = BADGE[cls] || '';
    b.className = 'badge ' + cls;
  }

  /** arrows: [{from:'e2', to:'e4', color:'#5ecb6b', opacity:0.85}] */
  setArrows(arrows) { this.arrows = arrows || []; this._drawArrows(); }

  _center(sq) {
    const f = FILES.indexOf(sq[0]), r = Number(sq[1]) - 1;
    return [(this.flipped ? 7 - f : f) + 0.5, (this.flipped ? r : 7 - r) + 0.5];
  }

  _drawArrows() {
    const NS = 'http://www.w3.org/2000/svg';
    this.svg.replaceChildren();
    for (const a of this.arrows) {
      const [x1, y1] = this._center(a.from), [x2, y2] = this._center(a.to);
      const poly = document.createElementNS(NS, 'polygon');
      poly.setAttribute('points', arrowPoints(x1, y1, x2, y2));
      poly.setAttribute('fill', a.color || '#5ecb6b');
      poly.setAttribute('opacity', String(a.opacity ?? 0.8));
      this.svg.append(poly);
    }
  }

  _clearMarks() {
    for (const el of this.cells.values()) el.classList.remove('sel', 'dest', 'cap');
  }

  _select(sq) {
    this._clearMarks();
    this.selected = sq;
    if (!sq) return;
    this.cells.get(sq).classList.add('sel');
    const seen = new Set();
    for (const m of this.chess.moves({ square: sq })) {
      if (seen.has(m.to)) continue;
      seen.add(m.to);
      this.cells.get(m.to).classList.add(m.captured ? 'cap' : 'dest');
    }
  }

  _sqAt(x, y) {
    const el = document.elementFromPoint(x, y);
    const c = el && el.closest && el.closest('.sq');
    return c && this.root.contains(c) ? c.dataset.sq : null;
  }

  _down(e) {
    if (!this.chess || e.button > 0) return;
    if (e.target.closest('.promo')) return;
    this.promo.hidden = true;
    const sq = this._sqAt(e.clientX, e.clientY);
    if (!sq) return;
    if (this.selected && this.selected !== sq) {
      const hit = this.chess.moves({ square: this.selected }).some((m) => m.to === sq);
      if (hit) { this._try(this.selected, sq); return; }
    }
    const p = this.chess.get(sq);
    if (p && p.color === this.chess.turn) {
      this._select(sq);
      this.drag = { from: sq, ghost: null, x: e.clientX, y: e.clientY, moved: false };
      e.preventDefault();
    } else this._select(null);
  }

  _move(e) {
    const d = this.drag;
    if (!d) return;
    if (!d.moved && Math.hypot(e.clientX - d.x, e.clientY - d.y) < 4) return;
    d.moved = true;
    if (!d.ghost) {
      const src = this.cells.get(d.from).firstChild;
      d.ghost = src.cloneNode(true);
      d.ghost.className = src.className + ' ghost';
      const size = this.root.clientWidth / 8;
      d.ghost.style.cssText = `position:fixed;pointer-events:none;z-index:50;width:${size}px;height:${size}px;font-size:${size * 0.82}px;`;
      document.body.append(d.ghost);
      src.style.opacity = '0.25';
    }
    const size = this.root.clientWidth / 8;
    d.ghost.style.left = e.clientX - size / 2 + 'px';
    d.ghost.style.top = e.clientY - size / 2 + 'px';
  }

  _up(e) {
    const d = this.drag;
    if (!d) return;
    this.drag = null;
    if (d.ghost) { d.ghost.remove(); this.cells.get(d.from).firstChild.style.opacity = ''; }
    if (!d.moved) return;
    const to = this._sqAt(e.clientX, e.clientY);
    if (to && to !== d.from) this._try(d.from, to);
  }

  _try(from, to) {
    const opts = this.chess.moves({ square: from }).filter((m) => m.to === to);
    if (!opts.length) { this._select(null); return; }
    if (opts.length > 1 && opts[0].promotion) { this._askPromotion(from, to); return; }
    this._select(null);
    if (this.onMove) this.onMove({ from, to, promotion: opts[0].promotion || '' });
  }

  _askPromotion(from, to) {
    const color = this.chess.turn;
    this.promo.replaceChildren();
    for (const t of ['q', 'r', 'b', 'n']) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'pc ' + color;
      b.textContent = GLYPH[t] + '\uFE0E';
      b.addEventListener('click', (ev) => {
        ev.stopPropagation();
        this.promo.hidden = true;
        this._select(null);
        if (this.onMove) this.onMove({ from, to, promotion: t });
      });
      this.promo.append(b);
    }
    this.promo.hidden = false;
  }
}
