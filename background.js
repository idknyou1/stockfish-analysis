// Service worker: hands games over to the analysis page and reads finished games from the
// public Chess.com Published-Data API (documented, no authentication). Nothing else leaves the device.
import { DEFAULT_SETTINGS } from './lib/storage.js';

chrome.runtime.onInstalled.addListener(async () => {
  const { settings } = await chrome.storage.local.get('settings');
  if (!settings) await chrome.storage.local.set({ settings: DEFAULT_SETTINGS });
});

async function openAnalysis({ payload, active }) {
  await chrome.storage.local.set({ pendingImport: { ...payload, createdAt: Date.now() } });
  await chrome.tabs.create({ url: chrome.runtime.getURL('analysis.html#analysis'), active: active !== false });
}

async function getJson(url) {
  if (!url.startsWith('https://api.chess.com/pub/')) return null;
  try {
    const r = await fetch(url, { credentials: 'omit', headers: { Accept: 'application/json' } });
    return r.ok ? await r.json() : null;
  } catch { return null; }
}

/** Look for a finished game by id in the most recent monthly archives of the players shown on the page. */
async function fetchGame({ usernames, gameId }) {
  const seen = new Set();
  for (const raw of usernames || []) {
    const u = String(raw).trim().replace(/^(GM|IM|FM|NM|CM|WGM|WIM|WFM|WCM|WNM)\s+/i, '').split(/\s/)[0].toLowerCase();
    if (!/^[a-z0-9_-]{2,40}$/.test(u) || seen.has(u)) continue;
    seen.add(u);
    const arch = await getJson(`https://api.chess.com/pub/player/${encodeURIComponent(u)}/games/archives`);
    if (!arch || !Array.isArray(arch.archives)) continue;
    for (const url of arch.archives.slice(-4).reverse()) {
      const month = await getJson(url);
      for (const g of (month && month.games) || []) {
        if (g.pgn && g.url && g.url.split('/').pop() === String(gameId)) return { ok: true, pgn: g.pgn };
      }
    }
  }
  return { ok: false, reason: 'not_found' };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg) return false;
  if (msg.type === 'OPEN_ANALYSIS') { openAnalysis(msg).then(() => sendResponse({ ok: true })); return true; }
  if (msg.type === 'FETCH_GAME') { fetchGame(msg).then(sendResponse).catch((e) => sendResponse({ ok: false, reason: String(e) })); return true; }
  if (msg.type === 'OPEN_LIVE_WINDOW') {
    chrome.windows.create({ url: chrome.runtime.getURL('live.html?mode=window'), type: 'popup', width: 400, height: 780 });
    sendResponse({ ok: true });
  }
  return false;
});

chrome.commands.onCommand.addListener(async (cmd) => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || tab.id == null) return;
  chrome.tabs.sendMessage(tab.id, { type: cmd === 'toggle-live' ? 'SF_LIVE_TOGGLE' : 'SF_ANALYZE' }).catch(() => {});
});
