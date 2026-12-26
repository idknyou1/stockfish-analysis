// Content script for chess.com. Reads only what is visible on the page.
(() => {
  'use strict';

  if (window.__sfAnalyzerLoaded) return;
  window.__sfAnalyzerLoaded = true;

  let EXT_ORIGIN;
  try {
    EXT_ORIGIN = new URL(chrome.runtime.getURL('')).origin;
  } catch (e) {
    return;
  }

  const NS = 'http://www.w3.org/2000/svg';
  const START_PLACEMENT = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR';

  const ST = {
    settings: {},
    live: null,
    lastKey: '',
    ui: null,
    autoSent: new Set(),
    ctxKey: '',
    arrows: [],
    busy: false,
    obs: null,
    obsBoard: null,
    timer: 0
  };

  const TXT = {
    en: {
      analyze: 'ANALYZE WITH STOCKFISH',
      analyzePos: 'ANALYZE THIS POSITION',
      live: 'LIVE ANALYSIS (BOT)',
      liveOn: 'LIVE ANALYSIS: ON',
      notFinished: 'This game is not finished. Analysis is only offered for completed games.',
      noMoves: 'Could not read the moves from the page. Opening the analysis page so you can paste the PGN.',
      liveBlocked: 'Live analysis is only available in games against Chess.com bots and on analysis boards.',
      opened: 'Opened in Stockfish Analysis.',
      reading: 'Reading the game…',
      noBoard: 'No chessboard found on this page.',
      fromApi: 'Loaded the finished game from the public Chess.com archive.'
    },
    fr: {
      analyze: 'ANALYSER AVEC STOCKFISH',
      analyzePos: 'ANALYSER CETTE POSITION',
      live: 'ANALYSE EN DIRECT (BOT)',
      liveOn: 'ANALYSE EN DIRECT : ACTIVE',
      notFinished: 'Cette partie n’est pas terminée. L’analyse est proposée uniquement pour les parties terminées.',
      noMoves: 'Impossible de lire les coups sur la page. Ouverture de la page d’analyse pour coller le PGN.',
      liveBlocked: 'L’analyse en direct est disponible uniquement contre les bots Chess.com et sur les échiquiers d’analyse.',
      opened: 'Ouvert dans Stockfish Analysis.',
      reading: 'Lecture de la partie…',
      noBoard: 'Aucun échiquier trouvé sur cette page.',
      fromApi: 'Partie terminée chargée depuis l’archive publique de Chess.com.'
    }
  };

  const lang = () =>
    ST.settings.lang === 'fr' ||
    (ST.settings.lang !== 'en' &&
      String(navigator.language).toLowerCase().startsWith('fr'))
      ? 'fr'
      : 'en';

  const tx = (k) => TXT[lang()][k];

  let chessMod = null;

  const chessLib = async () =>
    (chessMod = chessMod ||
      (await import(chrome.runtime.getURL('lib/chess.js'))));

  const safeSend = (msg) => {
    try {
      return chrome.runtime.sendMessage(msg).catch(() => null);
    } catch (e) {
      return Promise.resolve(null);
    }
  };

  /* ------------------------------------------------------------
     PAGE CONTEXT
  ------------------------------------------------------------ */

  function getContext() {
    const p =
      location.pathname.replace(
        /^\/[a-z]{2,3}(?:-[A-Za-z]{2,4})?(?=\/)/,
        ''
      ) || '/';

      if (findBoard()) return { kind: 'bot', temp: true };
      
    return { kind: 'other' };
  }

  const liveAllowed = (ctx) =>
    ctx.kind === 'bot' || ctx.kind === 'analysis';

  function isGameOver() {
    if (
      document.querySelector(
        '[class*="game-over-modal"], [class*="game-over-header"], [data-cy="game-over-modal"]'
      )
    ) {
      return true;
    }

    const r = document.querySelector('.game-result');

    return !!(
      r &&
      /^(1-0|0-1|1\/2-1\/2|½-½)$/.test(
        r.textContent.replace(/\s+/g, '')
      )
    );
  }

  function readResult() {
    const r = document.querySelector('.game-result');
    const s = r ? r.textContent.replace(/\s+/g, '') : '';

    if (s === '½-½') return '1/2-1/2';

    return /^(1-0|0-1|1\/2-1\/2)$/.test(s) ? s : '*';
  }

  /* ------------------------------------------------------------
     DOM READERS
  ------------------------------------------------------------ */

  const findBoard = () =>
    document.querySelector('wc-chess-board') ||
    document.querySelector('chess-board') ||
    document.querySelector('.board');

  function readPieces(board) {
    const map = new Map();

    for (const root of [board, board.shadowRoot]) {
      if (!root) continue;

      for (const el of root.querySelectorAll('.piece')) {
        const cls = el.getAttribute('class') || '';
        const p = /\b([wb])([pnbrqk])\b/.exec(cls);
        const s = /square-(\d)(\d)/.exec(cls);

        if (!p || !s) continue;

        const f = +s[1] - 1;
        const r = +s[2] - 1;

        if (f < 0 || f > 7 || r < 0 || r > 7) continue;

        const sq = 'abcdefgh'[f] + (r + 1);

        if (map.has(sq)) return null;

        map.set(sq, {
          color: p[1],
          type: p[2]
        });
      }
    }

    return map;
  }

  function toPlacement(pieces) {
    let out = '';

    for (let r = 8; r >= 1; r--) {
      let e = 0;

      for (const f of 'abcdefgh') {
        const p = pieces.get(f + r);

        if (!p) {
          e++;
          continue;
        }

        if (e) {
          out += e;
          e = 0;
        }

        out += p.color === 'w'
          ? p.type.toUpperCase()
          : p.type;
      }

      if (e) out += e;
      if (r > 1) out += '/';
    }

    return out;
  }

  function turnFromHighlights(board, pieces) {
    for (const root of [board, board.shadowRoot]) {
      if (!root) continue;

      for (const el of root.querySelectorAll('.highlight')) {
        const s = /square-(\d)(\d)/.exec(
          el.getAttribute('class') || ''
        );

        if (!s) continue;

        const p = pieces.get(
          'abcdefgh'[+s[1] - 1] + s[2]
        );

        if (p) return p.color === 'w' ? 'b' : 'w';
      }
    }

    return null;
  }

  function inferCastling(pieces) {
    const at = (sq, c, t) => {
      const p = pieces.get(sq);
      return p && p.color === c && p.type === t;
    };

    let c = '';

    if (at('e1', 'w', 'k') && at('h1', 'w', 'r')) c += 'K';
    if (at('e1', 'w', 'k') && at('a1', 'w', 'r')) c += 'Q';
    if (at('e8', 'b', 'k') && at('h8', 'b', 'r')) c += 'k';
    if (at('e8', 'b', 'k') && at('a8', 'b', 'r')) c += 'q';

    return c || '-';
  }  const FIG = {
    knight: 'N',
    bishop: 'B',
    rook: 'R',
    queen: 'Q',
    king: 'K'
  };

  function nodeText(node) {
    let out = '';

    for (const c of node.childNodes) {
      if (c.nodeType === 3) out += c.textContent;
      else if (c.nodeType === 1) {
        const cls = c.getAttribute('class') || '';

        if (c.hasAttribute('data-figurine')) {
          out += c.getAttribute('data-figurine');
        } else if (/\b(time|clock|eval)\b/i.test(cls)) {
          continue;
        } else {
          const m = /\b(knight|bishop|rook|queen|king)\b/.exec(cls);

          if (m && !c.textContent.trim()) out += FIG[m[1]];
          else out += nodeText(c);
        }
      }
    }

    return out;
  }

  function moveNodes() {
    const tries = [
      '.node[data-ply]',
      '.white-move, .black-move',
      '.node.white-move, .node.black-move, .white.node, .black.node',
      '.main-line-row .node'
    ];

    for (const sel of tries) {
      let list = [...document.querySelectorAll(sel)];

      if (!list.length) continue;

      if (sel === '.node[data-ply]') {
        list.sort((a, b) => +a.dataset.ply - +b.dataset.ply);
      }

      return list;
    }

    return [];
  }

  function readMoveSans() {
    const out = [];

    for (const n of moveNodes()) {
      const holder = n.querySelector('.node-highlight-content') || n;

      const s = nodeText(holder)
        .replace(/\s+/g, '')
        .replace(/^\d+\.+/, '')
        .replace(/[?!]+$/, '');

      if (s && /^[KQRBNa-h0Ox]/.test(s)) out.push(s);
    }

    return out;
  }

  function readPlayers(flipped) {
    const q = (sel) => {
      const e = document.querySelector(sel);
      return e ? e.textContent.trim() : '';
    };

    const nameSel =
      '.user-username-component, [data-test-element="user-tagline-username"]';

    let top = q(
      `.board-layout-top ${nameSel.split(', ').join(', .board-layout-top ')}`
    );

    let bottom = q(
      `.board-layout-bottom ${nameSel.split(', ').join(', .board-layout-bottom ')}`
    );

    if (!top || !bottom) {
      const all = [...document.querySelectorAll(nameSel)]
        .map((e) => e.textContent.trim())
        .filter(Boolean);

      top = top || all[0] || '';
      bottom = bottom || all[1] || '';
    }

    return {
      white: (flipped ? top : bottom) || '?',
      black: (flipped ? bottom : top) || '?',
      names: [top, bottom].filter(Boolean)
    };
  }

  async function readPosition() {
    const board = findBoard();
    if (!board) return null;

    const pieces = readPieces(board);
    if (!pieces || pieces.size < 2) return null;

    const kings = [...pieces.values()].filter((p) => p.type === 'k');

    if (
      kings.filter((k) => k.color === 'w').length !== 1 ||
      kings.filter((k) => k.color === 'b').length !== 1
    ) return null;

    const placement = toPlacement(pieces);
    const C = await chessLib();
    const flipped = board.classList.contains('flipped');
    const sans = readMoveSans();

    if (sans.length) {
      try {
        const g = new C.Chess();

        if (
          sans.every((s) => g.move(s)) &&
          g.fen().split(' ')[0] === placement
        ) {
          return {
            fen: g.fen(),
            flipped,
            approx: false,
            turnKnown: true,
            plies: sans.length
          };
        }
      } catch (e) {
        // Utilise la position détectée sur le plateau.
      }
    }

    let turn = turnFromHighlights(board, pieces);
    let turnKnown = true;

    if (!turn) {
      if (placement === START_PLACEMENT) turn = 'w';
      else if (sans.length) turn = sans.length % 2 ? 'b' : 'w';
      else {
        turn = 'w';
        turnKnown = false;
      }
    }

    const castling = inferCastling(pieces);

    for (const tr of [turn, turn === 'w' ? 'b' : 'w']) {
      const fen = `${placement} ${tr} ${castling} - 0 1`;

      try {
        new C.Chess(fen);

        return {
          fen,
          flipped,
          approx: true,
          turnKnown: turnKnown && tr === turn,
          plies: sans.length
        };
      } catch (e) {
        // Essaie l'autre camp.
      }
    }

    return null;
  }

  /* ------------------------------------------------------------
     TOOLBAR UI
  ------------------------------------------------------------ */

  function ensureUi() {
    if (ST.ui) return ST.ui;

    const host = document.createElement('div');
    host.id = 'sf-analyzer-host';
    host.style.cssText =
      'all:initial;position:fixed;left:16px;bottom:16px;z-index:2147483000;';

    const root = host.attachShadow({ mode: 'open' });

    root.innerHTML = `
      <style>
        .bar {
          display:flex;
          flex-direction:column;
          gap:8px;
          align-items:flex-start;
          font:600 12.5px/1.2 "Segoe UI",system-ui,sans-serif;
        }

        button {
          cursor:pointer;
          border:1px solid #2f7a3d;
          border-radius:9px;
          padding:10px 14px;
          background:#6dd47e;
          color:#08210e;
          font:inherit;
          letter-spacing:.02em;
          box-shadow:0 6px 20px rgba(0,0,0,.45);
        }

        button:hover {
          filter:brightness(1.07);
        }

        button.alt {
          background:#151816;
          color:#e7ece6;
          border-color:#343b35;
        }

        button.on {
          background:#284a2f;
          color:#e7ece6;
          border-color:#6dd47e;
        }

        .toast {
          max-width:320px;
          background:#151816;
          color:#e7ece6;
          border:1px solid #6dd47e;
          border-radius:9px;
          padding:9px 12px;
          font:500 12.5px/1.35 "Segoe UI",system-ui,sans-serif;
          box-shadow:0 6px 20px rgba(0,0,0,.45);
        }
      </style>

      <div class="toast" hidden></div>
      <div class="bar"></div>
    `;

    document.documentElement.append(host);

    ST.ui = {
      host,
      root,
      bar: root.querySelector('.bar'),
      toast: root.querySelector('.toast')
    };

    return ST.ui;
  }

  function toast(msg, ms = 6000) {
    const ui = ensureUi();

    ui.toast.textContent = msg;
    ui.toast.hidden = false;

    clearTimeout(toast.t);

    toast.t = setTimeout(() => {
      ui.toast.hidden = true;
    }, ms);
  }

  function renderToolbar(ctx) {
    if (ctx.kind === 'other') {
      if (ST.ui) {
        ST.ui.host.remove();
        ST.ui = null;
      }

      return;
    }

    const ui = ensureUi();
    ui.bar.replaceChildren();

    const mk = (label, cls, fn) => {
      const b = document.createElement('button');
      b.textContent = label;

      if (cls) b.className = cls;

      b.addEventListener('click', fn);
      ui.bar.append(b);

      return b;
    };

    if (liveAllowed(ctx)) {
      mk(
        ST.live ? tx('liveOn') : tx('live'),
        ST.live ? 'on' : 'alt',
        () => {
          toggleLive();
        }
      );
    }

    mk(
      ctx.kind === 'analysis' ? tx('analyzePos') : tx('analyze'),
      '',
      () => {
        requestAnalysis({ auto: false });
      }
    );
  }

  /* ------------------------------------------------------------
     ANALYSIS HAND-OFF
  ------------------------------------------------------------ */

  async function fetchFromArchive(ctx) {
    const players = readPlayers(
      !!(findBoard() && findBoard().classList.contains('flipped'))
    );

    const res = await safeSend({
      type: 'FETCH_GAME',
      usernames: players.names,
      gameId: ctx.id
    });

    return res && res.ok ? res : null;
  }  async function requestAnalysis({ auto = false } = {}) {
    const ctx = getContext();

    if (ctx.kind === 'other') {
      return { ok: false, reason: 'unsupported' };
    }

    const C = await chessLib();

    const open = (payload) =>
      safeSend({
        type: 'OPEN_ANALYSIS',
        active: !auto,
        payload: {
          autostart: true,
          ...payload
        }
      });

    if (ctx.kind === 'analysis') {
      const pos = await readPosition();

      if (!pos) {
        toast(tx('noBoard'));
        return { ok: false, reason: 'noboard' };
      }

      await open({
        fen: pos.fen,
        source: 'analysis-board'
      });

      if (!auto) toast(tx('opened'), 3000);

      return { ok: true };
    }

    const over = isGameOver() || ctx.review;

    if (auto && !over) {
      return { ok: false, reason: 'notfinished' };
    }

    if (!auto) toast(tx('reading'), 2500);

    const board = findBoard();
    const flipped = !!(board && board.classList.contains('flipped'));
    const sans = readMoveSans();

    let domGame = null;

    if (sans.length) {
      try {
        const g = new C.Chess();

        if (sans.every((s) => g.move(s))) {
          domGame = g;
        }
      } catch (e) {
        domGame = null;
      }
    }

    if (ctx.kind === 'game' && !over) {
      const api = await fetchFromArchive(ctx);

      if (!api) {
        if (!auto) toast(tx('notFinished'));
        return { ok: false, reason: 'notfinished' };
      }

      await open({
        pgn: api.pgn,
        source: 'chess.com-archive'
      });

      if (!auto) toast(tx('fromApi'), 3500);

      return { ok: true };
    }

    if (domGame) {
      const pl = readPlayers(flipped);
      let result = readResult();

      if (result === '*') {
        if (domGame.isCheckmate()) {
          result = domGame.turn === 'w' ? '0-1' : '1-0';
        } else if (
          domGame.isStalemate() ||
          domGame.isInsufficientMaterial()
        ) {
          result = '1/2-1/2';
        }
      }

      const d = new Date();

      const date =
        ctx.kind === 'bot'
          ? `${d.getFullYear()}.${String(d.getMonth() + 1).padStart(2, '0')}.${String(d.getDate()).padStart(2, '0')}`
          : '????.??.??';

      const pgn = C.buildPgn({
        headers: {
          Event: ctx.kind === 'bot' ? 'Chess.com bot game' : 'Chess.com game',
          Site: 'Chess.com',
          Date: date,
          White: pl.white,
          Black: pl.black,
          Source: 'Chess.com page'
        },
        moves: domGame.moveList.map((m) => ({
          san: m.san
        })),
        result,
        annotate: false
      });

      await open({
        pgn,
        source: 'chess.com-page'
      });

      if (!auto) toast(tx('opened'), 3000);

      return { ok: true };
    }

    if (ctx.kind === 'game') {
      const api = await fetchFromArchive(ctx);

      if (api) {
        await open({
          pgn: api.pgn,
          source: 'chess.com-archive'
        });

        if (!auto) toast(tx('fromApi'), 3500);

        return { ok: true };
      }
    }

    const pos = await readPosition();

    if (!pos) {
      toast(tx('noBoard'));
      return { ok: false, reason: 'noboard' };
    }

    await open({
      fen: pos.fen,
      message: tx('noMoves'),
      source: 'fallback'
    });

    if (!auto) toast(tx('noMoves'));

    return {
      ok: false,
      reason: 'nomoves'
    };
  }

  /* ------------------------------------------------------------
     LIVE ANALYSIS
  ------------------------------------------------------------ */

  function postLive(msg) {
    const live = ST.live;

    if (!live) return;

    if (live.mode === 'iframe' && live.iframe.contentWindow) {
      live.iframe.contentWindow.postMessage({ source: 'sf-host', ...msg }, EXT_ORIGIN);
    } else if (live.mode === 'window') {
      safeSend({ source: 'sf-host', ...msg });
    }
  }

  function openLive() {
    const ctx = getContext();

    if (!liveAllowed(ctx)) {
      toast(tx('liveBlocked'));
      return false;
    }

    if (ST.live) return true;

    const wrap = document.createElement('div');

    wrap.id = 'sf-live-wrap';
    wrap.style.cssText =
      'position:fixed;top:72px;right:16px;width:360px;height:min(640px,calc(100vh - 100px));z-index:2147483001;background:#0e100f;border:1px solid #343b35;border-radius:12px;box-shadow:0 12px 40px rgba(0,0,0,.55);overflow:hidden;';

    const iframe = document.createElement('iframe');

    iframe.src = chrome.runtime.getURL('live.html');
    iframe.title = 'Stockfish live analysis';
    iframe.style.cssText =
      'border:0;width:100%;height:100%;display:block;background:#0e100f;color-scheme:normal;';

    wrap.append(iframe);
    document.documentElement.append(wrap);

    ST.live = { mode: 'iframe', wrap, iframe, min: false };
    ST.lastKey = '';
    renderToolbar(ctx);

    return true;
  }

  function closeLive() {
    const live = ST.live;

    if (!live) return;

    if (live.wrap) live.wrap.remove();

    ST.live = null;
    ST.arrows = [];

    renderArrows();
    renderToolbar(getContext());
  }

  function toggleLive() {
    if (ST.live) {
      closeLive();
      return { ok: true, open: false };
    }

    return { ok: openLive(), open: !!ST.live };
  }

  async function pushPosition(force) {
    if (!ST.live || ST.busy) return;

    ST.busy = true;

    try {
      const ctx = getContext();
      const allowed = liveAllowed(ctx);
      const pos = allowed ? await readPosition() : null;
      const key = !allowed ? 'blocked' : pos ? pos.fen + '|' + pos.flipped : 'none';

      if (!force && key === ST.lastKey) return;

      ST.lastKey = key;

      if (!allowed) {
        postLive({ type: 'position', allowed: false, fen: START_PLACEMENT + ' w KQkq - 0 1', flipped: false });
      } else if (!pos) {
        postLive({ type: 'noboard' });
      } else {
        postLive({ type: 'position', allowed: true, kind: ctx.kind, ...pos });
      }
    } finally {
      ST.busy = false;
    }
  }

  function onLiveMessage(msg) {
    if (!msg || msg.source !== 'sf-live' || !ST.live) return;

    switch (msg.type) {
      case 'ready':
      case 'window-ready':
        ST.lastKey = '';
        pushPosition(true);
        break;
      case 'arrows':
        ST.arrows = Array.isArray(msg.arrows) ? msg.arrows.slice(0, 5) : [];
        renderArrows();
        break;
      case 'close':
        closeLive();
        break;
      case 'minimize': {
        const live = ST.live;

        if (live.mode !== 'iframe') break;

        live.min = !live.min;
        live.wrap.style.height = live.min ? '54px' : 'min(640px,calc(100vh - 100px))';
        break;
      }
      case 'popout': {
        const live = ST.live;

        if (live.wrap) live.wrap.remove();

        ST.live = { mode: 'window' };
        safeSend({ type: 'OPEN_LIVE_WINDOW' });
        break;
      }
      default:
        break;
    }
  }

  window.addEventListener('message', (event) => {
    if (!ST.live || ST.live.mode !== 'iframe' || event.source !== ST.live.iframe.contentWindow || event.origin !== EXT_ORIGIN) return;

    onLiveMessage(event.data);
  });

  /* ------------------------------------------------------------
     BOARD ARROWS
  ------------------------------------------------------------ */

  function arrowPoints(x1, y1, x2, y2) {
    const w = 0.17, head = 0.42, hw = 0.38;

    const dx = x2 - x1, dy = y2 - y1;
    const len = Math.hypot(dx, dy) || 1;
    const ux = dx / len, uy = dy / len, px = -uy, py = ux;
    const sx = x1 + ux * 0.18, sy = y1 + uy * 0.18;
    const bx = x2 - ux * head, by = y2 - uy * head;

    return [[sx + px * w / 2, sy + py * w / 2], [bx + px * w / 2, by + py * w / 2], [bx + px * hw, by + py * hw], [x2, y2], [bx - px * hw, by - py * hw], [bx - px * w / 2, by - py * w / 2], [sx - px * w / 2, sy - py * w / 2]]
      .map((p) => p[0].toFixed(3) + ',' + p[1].toFixed(3)).join(' ');
  }

  function renderArrows() {
    const board = findBoard();

    if (!board) return;

    let svg = board.querySelector('#sf-analyzer-arrows');

    if (!ST.arrows.length) {
      if (svg) svg.remove();
      return;
    }

    if (!svg) {
      if (getComputedStyle(board).position === 'static') board.style.position = 'relative';

      svg = document.createElementNS(NS, 'svg');
      svg.id = 'sf-analyzer-arrows';
      svg.setAttribute('viewBox', '0 0 8 8');
      svg.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:20;';

      board.append(svg);
    }

    const flipped = board.classList.contains('flipped');
    const ctr = (sq) => {
      const f = 'abcdefgh'.indexOf(sq[0]), r = Number(sq[1]) - 1;

      return [(flipped ? 7 - f : f) + 0.5, (flipped ? r : 7 - r) + 0.5];
    };

    svg.replaceChildren();

    for (const a of ST.arrows) {
      if (!a || !/^[a-h][1-8]$/.test(a.from) || !/^[a-h][1-8]$/.test(a.to)) continue;

      const [x1, y1] = ctr(a.from), [x2, y2] = ctr(a.to);
      const poly = document.createElementNS(NS, 'polygon');

      poly.setAttribute('points', arrowPoints(x1, y1, x2, y2));
      poly.setAttribute('fill', /^#[0-9a-f]{6}$/i.test(a.color) ? a.color : '#6dd47e');
      poly.setAttribute('opacity', a.rank === 0 ? '0.85' : '0.55');
      svg.append(poly);
    }
  }

  /* ------------------------------------------------------------
     AUTOMATIC BOARD WATCHER
  ------------------------------------------------------------ */

  function schedulePush() {
    if (ST.timer) clearTimeout(ST.timer);

    ST.timer = setTimeout(() => {
      ST.timer = 0;
      pushPosition();
    }, 250);
  }

  function watchBoard() {
    const board = findBoard();

    if (!board || board === ST.obsBoard) return;

    if (ST.obs) {
      ST.obs.disconnect();
    }

    ST.obsBoard = board;

    ST.obs = new MutationObserver((muts) => {
      if (muts.some((m) => !(m.target.id === 'sf-analyzer-arrows' || (m.target.closest && m.target.closest('#sf-analyzer-arrows'))))) schedulePush();
    });

    ST.obs.observe(board, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class']
    });
  }

  function tick() {
    const ctx = getContext();
    const key = `${ctx.kind}:${ctx.id || ''}`;

    if (key !== ST.ctxKey) {
      ST.ctxKey = key;
      ST.lastKey = '';

      if (ST.live && !liveAllowed(ctx)) closeLive();

      renderToolbar(ctx);
    }

    watchBoard();

    if (ctx.kind === 'other') {
      renderToolbar(ctx);
      return;
    }

    if (ST.live) pushPosition();

    renderArrows();
  }

  /* ------------------------------------------------------------
     RUNTIME MESSAGES AND INITIALIZATION
  ------------------------------------------------------------ */

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || typeof msg !== 'object') return false;

    if (msg.source === 'sf-live') {
      onLiveMessage(msg);
      return false;
    }

    if (msg.type === 'SF_STATUS') {
      const ctx = getContext();

      sendResponse({
        kind: ctx.kind,
        completed: isGameOver() || !!ctx.review,
        liveAllowed: liveAllowed(ctx),
        liveOpen: !!ST.live,
        hasBoard: !!findBoard()
      });
      return false;
    }

    if (msg.type === 'SF_ANALYZE') {
      requestAnalysis({ auto: false }).then(sendResponse);
      return true;
    }

    if (msg.type === 'SF_LIVE_TOGGLE') {
      sendResponse(toggleLive());
      return false;
    }

    if (msg.type === 'SF_SETTINGS') {
      ST.settings = msg.settings || {};
      renderToolbar(getContext());
      sendResponse({ ok: true });
      return false;
    }

    if (msg.type === 'SF_CLOSE_LIVE') {
      closeLive();
      sendResponse({ ok: true });
      return false;
    }

    return false;
  });

  safeSend({ type: 'GET_SETTINGS' }).then((res) => {
    if (res && res.settings) {
      ST.settings = res.settings;
      renderToolbar(getContext());
    }
  });

  setInterval(tick, 1000);
  tick();

})();