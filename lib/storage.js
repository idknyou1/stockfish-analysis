// Settings and analysis history. Everything stays in chrome.storage.local on this device.

export const DEFAULT_SETTINGS = {
  lang: 'auto', theme: 'dark',
  engineBuild: 'lite', hash: 32, threads: 1,
  analysisDepth: 16, analysisMovetime: 3000, analysisMultipv: 2,
  exploreDepth: 22, exploreMultipv: 3,
  limitStrength: false, elo: 2000,
  showArrows: true, autoAnalyze: false, openingExplorer: false,
  liveDepth: 22, liveMultipv: 3, liveLimitStrength: false, liveElo: 2000, liveBoardArrows: true, liveMiniBoard: true,
};

export const MAX_HISTORY = 100;

const memory = {};
const area = () => (globalThis.chrome && chrome.storage && chrome.storage.local) || {
  get: async (k) => (typeof k === 'string' ? { [k]: memory[k] } : Object.fromEntries((k ? [].concat(k) : Object.keys(memory)).map((x) => [x, memory[x]]))),
  set: async (o) => { Object.assign(memory, o); },
  remove: async (k) => { [].concat(k).forEach((x) => delete memory[x]); },
};

export async function getSettings() {
  const { settings } = await area().get('settings');
  return { ...DEFAULT_SETTINGS, ...(settings || {}) };
}

export async function saveSettings(patch) {
  const next = { ...(await getSettings()), ...patch };
  await area().set({ settings: next });
  return next;
}

export async function resetSettings() {
  await area().set({ settings: { ...DEFAULT_SETTINGS } });
  return { ...DEFAULT_SETTINGS };
}

/** Stable id for a game, from its moves and players. */
export function gameId(headers, sans, startFen = '') {
  const s = `${startFen}|${headers.White || ''}|${headers.Black || ''}|${headers.Date || ''}|${sans.join(' ')}`;
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return 'g' + (h >>> 0).toString(36) + sans.length.toString(36);
}

export async function listGames() {
  const { gameIndex } = await area().get('gameIndex');
  return (gameIndex || []).slice().sort((a, b) => b.updated - a.updated);
}

export async function getGame(id) {
  const key = 'game:' + id;
  const o = await area().get(key);
  return o[key] || null;
}

/** Save a game record { id, headers, startFen, moves[], result, analysis|null, opening }. */
export async function saveGame(rec) {
  const meta = {
    id: rec.id, white: rec.headers.White || '?', black: rec.headers.Black || '?', result: rec.result || '*',
    date: rec.headers.Date || '', opening: rec.opening || '', analyzed: !!(rec.analysis && rec.analysis.complete),
    accW: rec.analysis && rec.analysis.summary.w.accuracy, accB: rec.analysis && rec.analysis.summary.b.accuracy,
    plies: rec.moves.length, updated: Date.now(),
  };
  let idx = (await listGames()).filter((g) => g.id !== rec.id);
  idx.unshift(meta);
  const dropped = idx.slice(MAX_HISTORY);
  idx = idx.slice(0, MAX_HISTORY);
  await area().set({ ['game:' + rec.id]: rec, gameIndex: idx });
  if (dropped.length) await area().remove(dropped.map((g) => 'game:' + g.id));
  return meta;
}

export async function deleteGame(id) {
  const idx = (await listGames()).filter((g) => g.id !== id);
  await area().set({ gameIndex: idx });
  await area().remove('game:' + id);
}

export async function clearGames() {
  const idx = await listGames();
  await area().remove(idx.map((g) => 'game:' + g.id));
  await area().set({ gameIndex: [] });
}

/** One-shot hand-off from the content script / background to the analysis page. */
export async function takePendingImport() {
  const { pendingImport } = await area().get('pendingImport');
  if (pendingImport) await area().remove('pendingImport');
  return pendingImport || null;
}
