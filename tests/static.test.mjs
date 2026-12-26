import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { STRINGS } from '../lib/strings.js';
import { parsePgn } from '../lib/chess.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const walk = (d) => fs.readdirSync(path.join(root, d), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (['node_modules', 'tests', 'tools'].includes(e.name) ? [] : walk(path.join(d, e.name))) : [path.join(d, e.name)]));

test('every JavaScript file parses', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sfcheck-'));
  try {
    for (const f of walk('.').filter((x) => x.endsWith('.js'))) {
      const out = path.join(tmp, f.replace(/[\\/]/g, '_') + '.mjs');
      fs.copyFileSync(path.join(root, f), out);
      execFileSync(process.execPath, ['--check', out], { stdio: 'pipe' });
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('manifest references files that exist and uses minimal permissions', () => {
  const m = JSON.parse(read('manifest.json'));
  const files = [m.background.service_worker, m.action.default_popup, ...m.content_scripts.flatMap((c) => c.js), ...Object.values(m.icons), ...Object.values(m.action.default_icon),
    ...m.web_accessible_resources.flatMap((w) => w.resources)];
  for (const f of files) assert.ok(fs.existsSync(path.join(root, f)), 'missing ' + f);
  assert.deepEqual(m.permissions, ['storage']);
  assert.deepEqual(m.host_permissions, ['https://api.chess.com/*', 'https://*.workers.dev/*']);
  assert.ok(m.optional_host_permissions.includes('https://explorer.lichess.ovh/*'));
  assert.ok(m.optional_host_permissions.includes('https://*/*'));
  assert.match(m.content_security_policy.extension_pages, /wasm-unsafe-eval/);
  assert.equal(m.manifest_version, 3);
  for (const l of ['en', 'fr']) {
    const msgs = JSON.parse(read(`_locales/${l}/messages.json`));
    for (const k of ['extName', 'extDescription', 'actionTitle', 'cmdAnalyze', 'cmdLive']) assert.ok(msgs[k], `${l}:${k}`);
  }
});

test('HTML pages reference existing local scripts, styles and images', () => {
  for (const page of ['analysis.html', 'popup.html', 'live.html']) {
    const html = read(page);
    for (const m of html.matchAll(/(?:src|href)="([^"#]+)"/g)) assert.ok(fs.existsSync(path.join(root, m[1])), `${page} -> ${m[1]}`);
    assert.ok(!/<script(?![^>]*src=)/.test(html), page + ' must not use inline scripts (extension CSP)');
  }
});

test('translations: used keys exist in both languages with matching placeholders', () => {
  const keys = new Set();
  for (const f of ['analysis.html', 'popup.html', 'live.html']) for (const m of read(f).matchAll(/data-i18n(?:-title|-placeholder)?="([^"]+)"/g)) keys.add(m[1]);
  for (const f of ['analysis.js', 'live.js', 'popup.js']) {
    for (const m of read(f).matchAll(/\bt\('([^']+)'/g)) if (!m[1].endsWith('.')) keys.add(m[1]);
    for (const m of read(f).matchAll(/'((?:eng|live|chip|turn|pop)\.[a-zA-Z.]+)'/g)) keys.add(m[1]);
  }
  for (const m of read('lib/license-ui.js').matchAll(/\bt\('([^']+)'/g)) if (!m[1].endsWith('.')) keys.add(m[1]);
  for (const m of read('lib/license-ui.js').matchAll(/data-lic="([^"]+)"/g)) keys.add(m[1]);
  for (const c of ['brilliant', 'great', 'best', 'excellent', 'good', 'inaccuracy', 'mistake', 'blunder']) { keys.add('cls.' + c); keys.add('desc.' + c); }
  for (const p of 'pnbrqk') keys.add('piece.' + p);
  for (const r of ['missed_mate', 'allows_mate', 'hangs_piece', 'missed_capture', 'threw_advantage', 'gave_edge', 'worse_position', 'prefer']) keys.add('reason.' + r);
  for (const k of ['pop.game.done', 'pop.game.maybe', 'pop.live.close']) keys.add(k);
  const ph = (s) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(',');
  for (const k of keys) {
    assert.ok(STRINGS.en[k] !== undefined, 'en missing ' + k);
    assert.ok(STRINGS.fr[k] !== undefined, 'fr missing ' + k);
    assert.equal(ph(STRINGS.en[k]), ph(STRINGS.fr[k]), 'placeholder mismatch ' + k);
  }
  assert.deepEqual(Object.keys(STRINGS.en).sort(), Object.keys(STRINGS.fr).sort());
});

test('every id used from analysis.js / live.js / popup.js exists in its HTML', () => {
  for (const [js, html] of [['analysis.js', 'analysis.html'], ['live.js', 'live.html'], ['popup.js', 'popup.html']]) {
    const ids = new Set([...read(html).matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
    const used = new Set([...read(js).matchAll(/\$\('#([\w-]+)'/g)].map((m) => m[1]));
    const dynamic = new Set(['graph', 'g-cursor', 'btn-grant']);
    for (const id of used) if (!dynamic.has(id) && !id.endsWith('-')) assert.ok(ids.has(id), `${js} uses #${id} missing in ${html}`);
  }
});

test('sample PGN in the dashboard is legal', () => {
  const m = read('analysis.js').match(/const SAMPLE_PGN = `([\s\S]*?)`;/);
  const g = parsePgn(m[1])[0];
  assert.equal(g.error, null); assert.equal(g.moves.length, 33); assert.equal(g.moves.at(-1).san, 'Rd8#');
});

test('sales page records order forms without calling the activation API', () => {
  const js = read('vente/vente.js');
  assert.match(js, /CONFIG\.server \+ '\/api\/orders'/);
  assert.match(js, /keepalive:\s*true/);
  assert.ok(!js.includes('/api/activate'), 'the sales page must never call /api/activate');
  const html = read('vente/index.html');
  assert.ok(!/\/api\/activate/.test(html));
  const scripts = [...html.matchAll(/<script([^>]*)>/g)].map((m) => m[1].trim());
  assert.ok(scripts.every((attrs) => attrs === 'src="vente.js"' || attrs === 'type="application/ld+json"'), JSON.stringify(scripts));
  assert.equal([...html.matchAll(/\son[a-z]+\s*=/gi)].length, 0, 'vente/index.html must not use inline event handlers');
});
