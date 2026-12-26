// Builds a throw-away copy of the extension with a stand-in engine (tests/mock-uci.js) in engine/.
// The real Stockfish binary is NOT bundled; this only exercises the extension code around it.
import fs from 'node:fs';
import path from 'node:path';
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
export function buildTestExtension(dest) {
  fs.rmSync(dest, { recursive: true, force: true });
  fs.cpSync(root, dest, { recursive: true, filter: (s) => !/node_modules|\/tests|\.zip$/.test(s) });
  const strip = (f) => fs.readFileSync(path.join(root, f), 'utf8').replace(/^export /gm, '');
  fs.mkdirSync(path.join(dest, 'engine'), { recursive: true });
  fs.writeFileSync(path.join(dest, 'engine/stockfish.js'), `${strip('lib/chess.js')}\n${strip('tests/mock-uci.js')}\nconst core = createMockUci((l) => postMessage(l), Chess);\nonmessage = (e) => core.handle(e.data);\n`);
  fs.writeFileSync(path.join(dest, 'engine/stockfish.wasm'), Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]));
  return dest;
}
