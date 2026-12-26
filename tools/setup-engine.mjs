#!/usr/bin/env node
// Copies the Stockfish WebAssembly files from the npm package "stockfish" into ./engine
// and writes engine/engine.json so the extension knows the file names.
//
//   npm install stockfish            (in this folder)
//   node tools/setup-engine.mjs      (or: node tools/setup-engine.mjs path/to/node_modules/stockfish)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = path.resolve(process.argv[2] || path.join(root, 'node_modules', 'stockfish'));
const out = path.join(root, 'engine');

function walk(dir, depth = 0) {
  if (!fs.existsSync(dir) || depth > 3) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? (e.name === 'node_modules' ? [] : walk(p, depth + 1)) : [p];
  });
}

if (!fs.existsSync(pkg)) {
  console.error(`Could not find ${pkg}\nRun "npm install stockfish" in ${root} first, or pass the package folder as an argument.`);
  process.exit(1);
}
const files = walk(pkg);
const js = files.filter((f) => f.endsWith('.js') && /stockfish/i.test(path.basename(f)) && /single/.test(f) && !/asm/.test(f) && !/\.min\./.test(f) && !/worker/i.test(path.basename(f)));
const pick = (list) => list.sort((a, b) => path.basename(b).localeCompare(path.basename(a), undefined, { numeric: true }))[0];
const lite = pick(js.filter((f) => /lite/.test(path.basename(f))));
const full = pick(js.filter((f) => !/lite/.test(path.basename(f))));

fs.mkdirSync(out, { recursive: true });
const cfg = {};
function install(label, jsFile) {
  if (!jsFile) { console.log(`- ${label}: not found in the package (skipped)`); return; }
  const base = jsFile.replace(/\.js$/, '');
  const wasm = [base + '.wasm', ...files.filter((f) => f.startsWith(base + '-part-') && f.endsWith('.wasm'))].filter((f) => fs.existsSync(f));
  if (!wasm.length) { console.log(`- ${label}: ${path.basename(jsFile)} has no matching .wasm next to it (skipped)`); return; }
  fs.copyFileSync(jsFile, path.join(out, path.basename(jsFile)));
  for (const w of wasm) fs.copyFileSync(w, path.join(out, path.basename(w)));
  cfg[label] = { js: path.basename(jsFile), wasm: path.basename(base + '.wasm') };
  console.log(`- ${label}: ${path.basename(jsFile)} (+ ${wasm.length} wasm file${wasm.length > 1 ? 's' : ''})`);
}
install('lite', lite);
install('full', full);
if (!cfg.lite && !cfg.full) {
  console.error('\nNo single-threaded Stockfish WebAssembly build was found. Look for files such as stockfish-*-lite-single.js and the matching .wasm in the package, and copy them into engine/ (see README.md).');
  process.exit(1);
}
const lic = path.join(root, 'LICENSES');
fs.mkdirSync(lic, { recursive: true });
for (const f of fs.readdirSync(pkg)) {
  if (/^(copying|license|authors)/i.test(f) && fs.statSync(path.join(pkg, f)).isFile()) { fs.copyFileSync(path.join(pkg, f), path.join(lic, 'stockfish-' + f)); console.log('- copied licence file ' + f + ' to LICENSES/'); }
}
fs.writeFileSync(path.join(out, 'engine.json'), JSON.stringify(cfg, null, 2) + '\n');
console.log('\nWrote engine/engine.json. Reload the extension in chrome://extensions, then press "Test Stockfish" on the dashboard.');
