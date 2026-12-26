import test from 'node:test';
import assert from 'node:assert/strict';

test('background: archive lookup finds a finished game by id, only talks to api.chess.com/pub', async () => {
  const handlers = {};
  const calls = [];
  globalThis.chrome = {
    runtime: { onInstalled: { addListener() {} }, onMessage: { addListener: (f) => { handlers.msg = f; } }, getURL: (p) => 'chrome-extension://x/' + p },
    commands: { onCommand: { addListener() {} } }, storage: { local: { get: async () => ({}), set: async () => {} } }, tabs: { create: async () => ({}) }, windows: { create() {} },
  };
  const archives = { archives: ['https://api.chess.com/pub/player/alice/games/2026/10', 'https://api.chess.com/pub/player/alice/games/2026/11'] };
  const months = { 'https://api.chess.com/pub/player/alice/games/2026/11': { games: [{ url: 'https://www.chess.com/game/live/111', pgn: 'WRONG' }, { url: 'https://www.chess.com/game/live/222', pgn: '[White "alice"]\n\n1. e4 *' }] } };
  globalThis.fetch = async (url) => {
    calls.push(url);
    if (url.endsWith('/games/archives')) return { ok: true, json: async () => archives };
    return months[url] ? { ok: true, json: async () => months[url] } : { ok: false };
  };
  await import('../background.js');
  const ask = (msg) => new Promise((res) => handlers.msg(msg, {}, res));
  const hit = await ask({ type: 'FETCH_GAME', usernames: ['GM Alice', 'bob'], gameId: '222' });
  assert.equal(hit.ok, true); assert.match(hit.pgn, /1\. e4/);
  assert.ok(calls.every((u) => u.startsWith('https://api.chess.com/pub/')));
  const miss = await ask({ type: 'FETCH_GAME', usernames: ['alice'], gameId: '999' });
  assert.equal(miss.ok, false);
  const bad = await ask({ type: 'FETCH_GAME', usernames: ['../../evil?x=1'], gameId: '1' });
  assert.equal(bad.ok, false);
});
