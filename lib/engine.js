// UCI wrapper for a Stockfish WebAssembly build running inside a Web Worker.
// The engine runs locally; nothing is sent over the network. Starting it requires
// a license validated by the license server (see lib/license.js).
import { requireValidLicense, LicenseError, normalizeEngine } from './license.js';

export const MATE_CP = 10000;

/** Scores handled here are { cp } or { mate } (mate > 0: side mates). */
export function scoreToCp(s) {
  if (!s) return 0;
  if (s.mate !== undefined && s.mate !== null) return Math.sign(s.mate || 1) * (MATE_CP - Math.min(Math.abs(s.mate), 99) * 50);
  return s.cp || 0;
}

/** Expected-score percentage (0..100) for a centipawn value, from the side's point of view. */
export function winPct(cp) {
  const c = Math.max(-1500, Math.min(1500, cp));
  return 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * c)) - 1);
}

/** Convert a side-to-move score to White's point of view. */
export function toWhite(score, turn) {
  if (!score) return score;
  if (turn === 'w') return score;
  return score.mate !== undefined ? { mate: -score.mate } : { cp: -score.cp };
}

/** Format a White-point-of-view score: +0.35, -1.20, #3 (White mates), -#2 (Black mates). */
export function formatScore(s) {
  if (!s) return '–';
  if (s.terminal === 'checkmate') return s.cp > 0 ? '1-0' : '0-1';
  if (s.terminal) return '½-½';
  if (s.mate !== undefined && s.mate !== null) return (s.mate > 0 ? '#' : '-#') + Math.abs(s.mate);
  const v = s.cp / 100;
  return (v > 0 ? '+' : '') + v.toFixed(2);
}

export function parseInfo(line) {
  const tk = line.split(/\s+/);
  if (tk[0] !== 'info' || tk[1] === 'string') return null;
  const o = { multipv: 1 };
  for (let i = 1; i < tk.length; i++) {
    switch (tk[i]) {
      case 'depth': o.depth = +tk[++i]; break;
      case 'seldepth': o.seldepth = +tk[++i]; break;
      case 'multipv': o.multipv = +tk[++i]; break;
      case 'nodes': o.nodes = +tk[++i]; break;
      case 'nps': o.nps = +tk[++i]; break;
      case 'time': o.time = +tk[++i]; break;
      case 'hashfull': o.hashfull = +tk[++i]; break;
      case 'score': {
        const kind = tk[++i], val = +tk[++i];
        o.score = kind === 'mate' ? { mate: val } : { cp: val };
        if (tk[i + 1] === 'lowerbound' || tk[i + 1] === 'upperbound') o.bound = tk[++i];
        break;
      }
      case 'pv': o.pv = tk.slice(i + 1); i = tk.length; break;
      default: break;
    }
  }
  return o;
}

export class StockfishEngine {
  constructor({ url, wasmUrl, workerFactory, initTimeout = 20000, build = 'lite' } = {}) {
    this.url = url;
    this.wasmUrl = wasmUrl;
    this.build = normalizeEngine(build, 'lite');
    this.workerFactory = workerFactory || null;
    this.blobUrl = null;
    this.initTimeout = initTimeout;
    this.worker = null;
    this.name = '';
    this.optionDefs = {};
    this.failed = null;
    this.job = null;
    this.next = null;
    this._waiters = new Set();
    this._idle = [];
    this._seq = 0;
    this._multipv = 1;
    this.ready_ = false;
  }

  async init() {
    // License gate: throws LicenseError before any worker is created when the key is invalid
    // or was issued for the other engine build.
    await requireValidLicense(this.build);
    this.worker = await this._createWorker();
    this.worker.onmessage = (e) => this._onData(typeof e.data === 'string' ? e.data : (e.data && e.data.data) || '');
    this.worker.onerror = (e) => this._failAll(new Error((e && e.message) || 'The engine worker crashed or could not load its WebAssembly file'));
    const uciok = this._wait((l) => l === 'uciok', this.initTimeout, 'uci handshake');
    this._send('uci');
    await uciok;
    await this.ready();
    this.ready_ = true;
  }

  /**
   * Creates the engine worker. Inside an extension iframe embedded in a page (the live panel on
   * Chess.com), the host page's COEP policy blocks the wasm request of a worker loaded straight
   * from the extension URL. Embedding the engine script in a blob worker, with the wasm URL in
   * the hash (the engine reads location.hash), keeps the same origin as the extension and works.
   */
  async _createWorker() {
    if (this.workerFactory) return this.workerFactory(this.url);
    const embedded = typeof window !== 'undefined' && window.top !== window;
    if (this.wasmUrl && embedded && globalThis.chrome && chrome.runtime && chrome.runtime.id) {
      try {
        const src = await (await fetch(this.url)).text();
        this.blobUrl = URL.createObjectURL(new Blob([src], { type: 'text/javascript' })) + '#' + encodeURIComponent(this.wasmUrl);
        return new Worker(this.blobUrl);
      } catch { /* fall back to the plain worker below */ }
    }
    return new Worker(this.url);
  }

  _send(cmd) { this.worker.postMessage(cmd); }

  _onData(data) {
    for (let l of String(data).split('\n')) {
      l = l.trim();
      if (l) this._onLine(l);
    }
  }

  _wait(pred, ms, label) {
    return new Promise((resolve, reject) => {
      const w = { pred, resolve, reject, timer: setTimeout(() => { this._waiters.delete(w); reject(new Error(`Engine did not answer (${label})`)); }, ms) };
      this._waiters.add(w);
    });
  }

  _failAll(err) {
    this.failed = err;
    for (const w of [...this._waiters]) { clearTimeout(w.timer); w.reject(err); }
    this._waiters.clear();
    if (this.job) { const j = this.job; this.job = null; j.reject(err); }
    if (this.next) { const j = this.next; this.next = null; j.reject(err); }
  }

  _onLine(line) {
    for (const w of [...this._waiters]) {
      if (w.pred(line)) { this._waiters.delete(w); clearTimeout(w.timer); w.resolve(line); }
    }
    if (line.startsWith('id name ')) this.name = line.slice(8);
    else if (line.startsWith('option name ')) {
      const m = line.match(/^option name (.+?) type (\w+)(?: default (\S*))?(?: min (-?\d+))?(?: max (-?\d+))?/);
      if (m) this.optionDefs[m[1]] = { type: m[2], def: m[3], min: m[4] !== undefined ? +m[4] : undefined, max: m[5] !== undefined ? +m[5] : undefined };
    } else if (line.startsWith('info ')) this._onInfo(line);
    else if (line.startsWith('bestmove')) this._onBest(line);
  }

  ready() {
    const p = this._wait((l) => l === 'readyok', 20000, 'isready');
    this._send('isready');
    return p;
  }

  /** Set a UCI option when the engine advertises it (values are clamped to min/max for spin options). */
  setOption(name, value) {
    const def = this.optionDefs[name];
    if (Object.keys(this.optionDefs).length && !def) return false;
    if (def && def.type === 'spin') {
      if (def.min !== undefined) value = Math.max(def.min, value);
      if (def.max !== undefined) value = Math.min(def.max, value);
    }
    this._send(`setoption name ${name} value ${value}`);
    return true;
  }

  async configure({ hash, threads, limitStrength, elo } = {}) {
    if (hash) this.setOption('Hash', hash);
    if (threads) this.setOption('Threads', threads);
    this.setOption('UCI_LimitStrength', limitStrength ? 'true' : 'false');
    if (limitStrength && elo) this.setOption('UCI_Elo', elo);
    await this.ready();
  }

  /**
   * Run a search. Only one search runs at a time; starting a new one stops the current one first.
   * Resolves with { bestmove, lines[], depth, stopped, cancelled, fen, turn, nps, elapsed }.
   */
  search({ fen, depth, movetime, infinite, multipv = 1, onInfo } = {}) {
    return new Promise((resolve, reject) => {
      if (this.failed) return reject(this.failed);
      const job = {
        fen, depth, movetime, infinite, multipv, onInfo, resolve, reject,
        turn: fen.split(' ')[1] === 'b' ? 'b' : 'w', lines: new Map(), depthReached: 0, seldepth: 0,
        nps: 0, nodes: 0, time: 0, hashfull: 0, stopped: false, seq: ++this._seq, started: 0,
      };
      if (this.next) this.next.resolve({ cancelled: true, lines: [], bestmove: null });
      this.next = job;
      if (this.job) this._stopCurrent();
      else this._pump();
    });
  }

  _stopCurrent() {
    if (this.job && !this.job.stopped) { this.job.stopped = true; this._send('stop'); }
  }

  /** Stop the running search (its promise resolves with the best result so far). */
  stop() {
    if (this.next) { this.next.resolve({ cancelled: true, lines: [], bestmove: null }); this.next = null; }
    this._stopCurrent();
  }

  stopAndWait() {
    this.stop();
    if (!this.job) return Promise.resolve();
    return new Promise((r) => this._idle.push(r));
  }

  _pump() {
    if (this.job || !this.next) return;
    const job = this.next;
    this.next = null;
    this.job = job;
    if (this._multipv !== job.multipv) { this._send(`setoption name MultiPV value ${job.multipv}`); this._multipv = job.multipv; }
    this._send(`position fen ${job.fen}`);
    let go = 'go';
    if (job.infinite) go += ' infinite';
    else {
      if (job.depth) go += ` depth ${job.depth}`;
      if (job.movetime) go += ` movetime ${job.movetime}`;
      if (!job.depth && !job.movetime) go += ' depth 16';
    }
    job.started = (globalThis.performance || Date).now();
    this._send(go);
  }

  _snapshot(job) {
    return {
      fen: job.fen, turn: job.turn, depth: job.depthReached, seldepth: job.seldepth, nps: job.nps, nodes: job.nodes,
      time: job.time, hashfull: job.hashfull, lines: [...job.lines.values()].sort((a, b) => a.multipv - b.multipv),
    };
  }

  _onInfo(line) {
    const job = this.job;
    if (!job || job.stopped) return;
    const info = parseInfo(line);
    if (!info) return;
    if (info.nps !== undefined) job.nps = info.nps;
    if (info.nodes !== undefined) job.nodes = info.nodes;
    if (info.time !== undefined) job.time = info.time;
    if (info.hashfull !== undefined) job.hashfull = info.hashfull;
    if (!info.score || !info.pv || !info.pv.length || info.bound) return;
    job.depthReached = Math.max(job.depthReached, info.depth || 0);
    job.seldepth = Math.max(job.seldepth, info.seldepth || 0);
    job.lines.set(info.multipv, {
      multipv: info.multipv, depth: info.depth, seldepth: info.seldepth, score: info.score,
      white: toWhite(info.score, job.turn), pv: info.pv, nodes: info.nodes, nps: info.nps, time: info.time,
    });
    if (job.onInfo) { try { job.onInfo(this._snapshot(job)); } catch { /* UI errors must not break the engine loop */ } }
  }

  _onBest(line) {
    const job = this.job;
    if (!job) return;
    const parts = line.split(/\s+/);
    this.job = null;
    const snap = this._snapshot(job);
    job.resolve({
      ...snap, bestmove: parts[1] && parts[1] !== '(none)' ? parts[1] : null, ponder: parts[3] || null,
      stopped: job.stopped, elapsed: (globalThis.performance || Date).now() - job.started,
    });
    this._pump();
    if (!this.job) { const idle = this._idle.splice(0); idle.forEach((r) => r()); }
  }

  async newGame() {
    await this.stopAndWait();
    this._send('ucinewgame');
    await this.ready();
  }

  destroy() {
    try { this._failAll(new Error('Engine stopped')); } catch { /* ignore */ }
    if (this.worker) { try { this.worker.terminate(); } catch { /* ignore */ } }
    this.worker = null;
    if (this.blobUrl) { try { URL.revokeObjectURL(this.blobUrl.split('#')[0]); } catch { /* ignore */ } this.blobUrl = null; }
  }
}

/**
 * Which engine files are present in /engine. Reads engine/engine.json when the setup tool created it.
 * Strict by default: only the requested build is accepted, because a license key is bound to one
 * engine (Lite or Full) and must never silently start the other build. Pass `{ allowFallback: true }`
 * only for file discovery where the license scope is handled separately.
 */
export async function locateEngineFiles(baseUrl, build = 'lite', { allowFallback = false } = {}) {
  const wanted = normalizeEngine(build, 'lite');
  const exists = async (u) => {
    try {
      const r = await fetch(u);
      const ok = r.ok;
      if (r.body && r.body.cancel) r.body.cancel();
      return ok;
    } catch { return false; }
  };
  let cfg = {};
  try { const r = await fetch(baseUrl + 'engine/engine.json'); if (r.ok) cfg = await r.json(); } catch { /* optional file */ }
  const entry = (b) => {
    const e = cfg[b] || {};
    const js = e.js || (b === 'full' ? 'stockfish-full.js' : 'stockfish.js');
    const wasm = e.wasm || js.replace(/\.js$/, '.wasm');
    return { build: b, js, wasm, jsUrl: baseUrl + 'engine/' + js, wasmUrl: baseUrl + 'engine/' + wasm };
  };
  const order = allowFallback ? (wanted === 'full' ? ['full', 'lite'] : ['lite', 'full']) : [wanted];
  const report = [];
  for (const b of order) {
    const e = entry(b);
    const [hasJs, hasWasm] = [await exists(e.jsUrl), await exists(e.wasmUrl)];
    report.push({ ...e, hasJs, hasWasm });
    if (hasJs && hasWasm) return { ok: true, chosen: e, usedFallback: b !== wanted, report };
  }
  return { ok: false, report };
}

export class EngineSetupError extends Error {
  constructor(message, code, report) { super(message); this.name = 'EngineSetupError'; this.code = code; this.report = report; }
}

/** Locate, start and configure the bundled Stockfish. Throws EngineSetupError with a clear reason. */
export async function startEngine(settings = {}, baseUrl = (globalThis.chrome && chrome.runtime ? chrome.runtime.getURL('') : './')) {
  const build = normalizeEngine(settings.engineBuild, 'lite');
  // Check the license for this exact build before fetching or starting anything;
  // LicenseError (including engine_mismatch) propagates as-is.
  await requireValidLicense(build);
  const found = await locateEngineFiles(baseUrl, build);
  if (!found.ok) throw new EngineSetupError('Stockfish files are missing from the engine folder', 'NO_ENGINE_FILES', found.report);
  const engine = new StockfishEngine({ url: found.chosen.jsUrl, wasmUrl: found.chosen.wasmUrl, build });
  try {
    await engine.init();
    await engine.configure({ hash: settings.hash, threads: settings.threads || 1, limitStrength: settings.limitStrength, elo: settings.elo });
  } catch (e) {
    engine.destroy();
    if (e instanceof LicenseError || (e && e.name === 'LicenseError')) throw e;
    throw new EngineSetupError('Stockfish did not start: ' + e.message, 'START_FAILED', found.report);
  }
  engine.build = found.chosen.build;
  return engine;
}
