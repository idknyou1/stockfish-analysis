#!/usr/bin/env node
// ============================================================
// empaqueter-vente.mjs — archive de distribution de l'extension
// ------------------------------------------------------------
// Construit le fichier ZIP proposé au téléchargement sur la page
// de vente : vente/telecharger/Stockfish-Analysis-<version>.zip
//
// - version « site » par défaut : moteur lite uniquement (~2 Mo),
//   compatible avec tous les hébergeurs statiques (Cloudflare Pages
//   limite les fichiers à 25 Mio) ;
// - option --complet : ajoute le moteur Stockfish 19 complet
//   (~76 Mo, à héberger séparément, hors de vente/ : Cloudflare Pages
//   limite les fichiers à 25 Mio) dans
//   dist/Stockfish-Analysis-<version>-complet.zip ;
// - ne copie que les fichiers nécessaires à l'exécution de
//   l'extension (pas de tests, tools, license-server, node_modules,
//   emails, docs de développement ni page de vente) ;
// - minifie les scripts de l'extension avec esbuild ;
// - ajoute un LISEZMOI d'installation et adapte la notice
//   LICENSES/THIRD-PARTY.md au paquet distribué ;
// - écrit un ZIP standard (déflate) sans dépendance npm.
//
// Usage : node tools/empaqueter-vente.mjs
//         node tools/empaqueter-vente.mjs --complet
// ============================================================
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
const version = String(manifest.version);
const args = process.argv.slice(2);
if (args.includes('--help') || args.includes('-h')) {
  console.log('Usage : node tools/empaqueter-vente.mjs [--complet]');
  console.log('  (sans option)  archive lite (~1,3 Mo) pour vente/telecharger/');
  console.log('  --complet      archive avec le moteur complet (~76 Mo) pour dist/');
  process.exit(0);
}
const complet = args.includes('--complet');
const builds = complet ? ['lite', 'full'] : ['lite'];
const folderName = 'Stockfish-Analysis';
/* L'archive complète ne doit jamais être déployée avec la page de
   vente (limite de 25 Mio par fichier sur Cloudflare Pages). */
const outDir = complet ? path.join(root, 'dist') : path.join(root, 'vente', 'telecharger');
const outFile = path.join(outDir, `${folderName}-${version}${complet ? '-complet' : ''}.zip`);
const pageFile = path.join(root, 'vente', 'index.html');

/* ---------- 1. Préparation du dossier temporaire ---------- */
const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-vente-'));
const pkg = path.join(stage, folderName);
fs.mkdirSync(pkg, { recursive: true });

function copyFile(rel) {
  const src = path.join(root, rel);
  const dest = path.join(pkg, rel);
  if (!fs.existsSync(src)) throw new Error('Fichier manquant : ' + rel);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
}

function copyDir(relDir, filter) {
  const base = path.join(root, relDir);
  for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
    const rel = relDir + '/' + entry.name;
    if (entry.isDirectory()) copyDir(rel, filter);
    else if (!filter || filter(rel)) copyFile(rel);
  }
}

try {
  /* ---------- 2. Fichiers d'exécution uniquement ---------- */
  const TOP_FILES = [
    'manifest.json', 'LICENSE',
    'popup.html', 'popup.css',
    'analysis.html', 'analysis.css',
    'live.html', 'live.css', 'common.css'
  ];
  TOP_FILES.forEach(copyFile);
  copyDir('icons');
  copyDir('_locales');
  copyDir('LICENSES', (rel) => rel.endsWith('stockfish-Copying.txt'));

  // Moteur : on ne garde que les builds choisis, et engine.json n'en
  // déclare que les fichiers réellement présents.
  const sourceEngineCfg = JSON.parse(fs.readFileSync(path.join(root, 'engine', 'engine.json'), 'utf8'));
  const engineCfg = {};
  for (const build of builds) {
    const entry = sourceEngineCfg[build];
    if (!entry) throw new Error('Build moteur absent de engine/engine.json : ' + build);
    copyFile('engine/' + entry.js);
    copyFile('engine/' + entry.wasm);
    engineCfg[build] = { js: entry.js, wasm: entry.wasm };
  }
  fs.writeFileSync(path.join(pkg, 'engine', 'engine.json'), JSON.stringify(engineCfg, null, 2) + '\n', 'utf8');

  /* ---------- 3. Minification des scripts de l'extension ---------- */
  // Le moteur (engine/*.js) est un glu Emscripten tiers : laissé intact.
  const entryPoints = [
    'background.js', 'content.js', 'popup.js', 'analysis.js', 'live.js',
    ...fs.readdirSync(path.join(root, 'lib')).filter((f) => f.endsWith('.js')).sort().map((f) => 'lib/' + f)
  ];
  const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx';
  const esbuildArgs = [
    '--yes', 'esbuild',
    ...entryPoints.map((f) => path.join(root, f)),
    '--outdir=' + pkg,
    '--outbase=' + root,
    '--minify',
    '--format=esm',
    '--target=chrome110',
    '--charset=utf8',
    '--legal-comments=none',
    '--log-level=warning'
  ];
  const res = spawnSync(npx, esbuildArgs, {
    stdio: 'inherit',
    shell: process.platform === 'win32'
  });
  if (res.status !== 0) throw new Error('esbuild a échoué (code ' + res.status + ').');
  for (const rel of entryPoints) {
    if (!fs.existsSync(path.join(pkg, rel))) throw new Error('Sortie esbuild manquante : ' + rel);
  }

  /* ---------- 4. LISEZMOI d'installation ---------- */
  const lisezmoi = [
    `Stockfish Analysis — version ${version}`,
    'Extension Chrome d’analyse d’échecs (Stockfish 19 en local)',
    '',
    'INSTALLATION',
    '1. Décompressez ce dossier s’il est encore dans une archive ZIP.',
    '2. Dans Chrome, ouvrez chrome://extensions',
    '3. Activez « Mode développeur » (en haut à droite).',
    '4. Cliquez sur « Charger l’extension non empaquetée » et sélectionnez le dossier « Stockfish-Analysis »',
    '   (celui qui contient manifest.json).',
    '5. Ouvrez le tableau de bord de l’extension (icône dans la barre d’outils).',
    '',
    'ACTIVATION',
    '• L’extension est verrouillée sans clé de licence : Stockfish ne démarre pas.',
    '• Chaque clé ne débloque qu’un seul moteur : une clé Lite n’ouvre que le moteur Lite,',
    '  une clé Complet n’ouvre que le moteur Complet.',
    '• Dans le tableau de bord → « Réglages » → « Version de Stockfish », choisissez la version',
    '  correspondant à votre clé : « Légère » pour une clé Lite, « Complète » pour une clé Complet.',
    '• Ouvrez « Activation de la licence » (bouton « Licence »), vérifiez que le moteur indiqué',
    '  correspond à votre clé et que l’adresse du serveur de licences est :',
    '  https://api.stockfish-license.workers.dev',
    '• Collez votre clé SF-XXXX-XXXX-XXXX-XXXX reçue par e-mail, puis cliquez sur « Activer ».',
    '• Cliquez ensuite sur « Tester Stockfish » dans le tableau de bord.',
    '',
    'BON À SAVOIR',
    '• Analyse des parties Chess.com terminées et analyse en direct réservée aux parties contre les bots',
    '  et à l’échiquier d’analyse — jamais pendant une partie contre un humain.',
    `• ${complet
      ? 'Les moteurs Stockfish 19 lite (par défaut) et complet (WebAssembly) sont inclus, mais une clé'
      : 'Le moteur Stockfish 19 lite (WebAssembly) est inclus ; c’est le moteur sélectionné par défaut. Une clé'}`,
    '  ne débloque qu’un seul moteur : Lite pour une clé Lite, Complet pour une clé Complet.',
    ...(complet ? [] : ['  Le moteur Complet nécessite l’archive complète (ZIP 76,4 Mo) et la version « Complète ».']),
    '• Le moteur calcule en local dans votre navigateur ; la licence transmet uniquement la clé, un',
    '  identifiant d’installation aléatoire et la version de l’extension.',
    '• Une clé est prévue pour un appareil. Ne la partagez pas.',
    '• Navigateurs : Chrome ou Chromium, version 110 minimum.',
    '',
    'LICENCES',
    '• Stockfish et Stockfish.js (WebAssembly) : GNU GPL v3 — texte complet dans LICENSES/stockfish-Copying.txt.',
    '• Sources officielles de Stockfish : https://github.com/official-stockfish/Stockfish',
    '  et https://github.com/nmrugg/stockfish.js',
    '• Le code source correspondant de cette extension est disponible sur demande pendant au moins',
    '  trois ans à compter de la livraison : stockfish.analysis.licence@gmail.com',
    '• Stockfish Analysis n’est ni affilié à Chess.com, ni à PayPal.',
    ''
  ].join('\r\n');
  fs.writeFileSync(path.join(pkg, 'LISEZMOI.txt'), '\uFEFF' + lisezmoi, 'utf8');

  /* ---------- 5. Notice tierce adaptée au paquet ---------- */
  const buildsNote = complet
    ? 'The Stockfish 19 lite and full WebAssembly builds are included in `engine/` (`stockfish-19-lite-single.*` and `stockfish-19-single.*`).'
    : 'The Stockfish 19 lite WebAssembly build is included in `engine/` (`stockfish-19-lite-single.*`). The lite build is the default; it is the only engine shipped in this lighter archive.';
  const thirdParty = [
    '# Third-party software and licences',
    '',
    '## Stockfish (bundled in engine/)',
    '- **Stockfish** chess engine, © the Stockfish developers, licensed under the **GNU GPL v3**. https://stockfishchess.org',
    '- **Stockfish.js** (WebAssembly port from the npm package `stockfish`), by Nathan Rugg and contributors, GPL v3. https://github.com/nmrugg/stockfish.js',
    `- ${buildsNote} The GPL text is in \`LICENSES/stockfish-Copying.txt\`.`,
    '- This extension is distributed together with Stockfish: the combined work is therefore offered under GPL v3. Keep these notices and make the complete corresponding source available. Stockfish sources are available at the links above; the source of this extension is offered on request for at least three years at stockfish.analysis.licence@gmail.com.',
    '',
    '## Original code in this project',
    'Move generation, SAN/PGN handling, the UCI wrapper, analysis and classification logic, the interface and the Chess.com integration were written for this extension (MIT licence; see `LICENSE`). No chess.js, no external JavaScript libraries and no remote fonts or images are used.',
    '',
    '## Assets',
    '- Pieces are drawn with Unicode chess glyphs from the fonts installed on your system.',
    '- Icons were generated for this project.',
    '',
    '## Opening names',
    'The opening table in `lib/openings.js` is a small hand-written subset of well-known ECO-style names. It is not copied from any database.',
    '',
    '## Chess.com',
    'This extension is not affiliated with or endorsed by Chess.com. It reads only what is visible on the page, plus the public Published-Data API (`api.chess.com/pub`) to retrieve your finished games.',
    ''
  ].join('\n');
  fs.writeFileSync(path.join(pkg, 'LICENSES', 'THIRD-PARTY.md'), thirdParty, 'utf8');

  /* ---------- 6. Contrôles avant emballage ---------- */
  for (const rel of entryPoints) {
    if (!fs.existsSync(path.join(pkg, rel))) throw new Error('Script manquant : ' + rel);
  }
  for (const forbidden of ['tests', 'tools', 'license-server', 'node_modules', 'emails', 'vente', 'README.md', 'package.json', 'package-lock.json']) {
    if (fs.existsSync(path.join(pkg, forbidden))) throw new Error('Fichier de développement inclus par erreur : ' + forbidden);
  }
  for (const rel of entryPoints) {
    const src = fs.readFileSync(path.join(root, rel), 'utf8');
    const built = fs.readFileSync(path.join(pkg, rel), 'utf8');
    if (built.length >= src.length) throw new Error('Script non minifié : ' + rel);
  }

  /* ---------- 7. Écriture du ZIP (déflate, ZIP32) ---------- */
  const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      t[n] = c >>> 0;
    }
    return t;
  })();
  function crc32(buf) {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  }
  function dosDateTime(d) {
    const year = Math.max(1980, d.getFullYear());
    return {
      time: ((d.getHours() & 31) << 11) | ((d.getMinutes() & 63) << 5) | ((d.getSeconds() >> 1) & 31),
      date: (((year - 1980) & 127) << 9) | (((d.getMonth() + 1) & 15) << 5) | (d.getDate() & 31)
    };
  }

  const now = dosDateTime(new Date());
  const entries = [];
  (function walk(dir, rel) {
    const items = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const item of items) {
      const abs = path.join(dir, item.name);
      const relPath = rel ? rel + '/' + item.name : item.name;
      if (item.isDirectory()) {
        entries.push({ name: folderName + '/' + relPath + '/', dir: true });
        walk(abs, relPath);
      } else {
        entries.push({ name: folderName + '/' + relPath, dir: false, abs });
      }
    }
  })(pkg, '');

  fs.mkdirSync(outDir, { recursive: true });
  const fd = fs.openSync(outFile, 'w');
  const central = [];
  let offset = 0;
  let fileCount = 0;
  try {
    for (const e of entries) {
      const nameBuf = Buffer.from(e.name, 'utf8');
      let method = 0, crc = 0, compSize = 0, size = 0, payload = Buffer.alloc(0);
      if (!e.dir) {
        const data = fs.readFileSync(e.abs);
        size = data.length;
        crc = crc32(data);
        const deflated = zlib.deflateRawSync(data, { level: 9 });
        if (deflated.length < data.length) { method = 8; payload = deflated; }
        else { payload = data; }
        compSize = payload.length;
        fileCount++;
      }

      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50, 0);
      local.writeUInt16LE(20, 4);
      local.writeUInt16LE(0x0800, 6);            // noms UTF-8
      local.writeUInt16LE(method, 8);
      local.writeUInt16LE(now.time, 10);
      local.writeUInt16LE(now.date, 12);
      local.writeUInt32LE(crc, 14);
      local.writeUInt32LE(compSize, 18);
      local.writeUInt32LE(size, 22);
      local.writeUInt16LE(nameBuf.length, 26);
      local.writeUInt16LE(0, 28);
      fs.writeSync(fd, local);
      fs.writeSync(fd, nameBuf);
      if (payload.length) fs.writeSync(fd, payload);

      const cd = Buffer.alloc(46);
      cd.writeUInt32LE(0x02014b50, 0);
      cd.writeUInt16LE(0x031E, 4);               // créé sous Unix, v3.0
      cd.writeUInt16LE(20, 6);
      cd.writeUInt16LE(0x0800, 8);
      cd.writeUInt16LE(method, 10);
      cd.writeUInt16LE(now.time, 12);
      cd.writeUInt16LE(now.date, 14);
      cd.writeUInt32LE(crc, 16);
      cd.writeUInt32LE(compSize, 20);
      cd.writeUInt32LE(size, 24);
      cd.writeUInt16LE(nameBuf.length, 28);
      cd.writeUInt16LE(0, 30);
      cd.writeUInt16LE(0, 32);
      cd.writeUInt16LE(0, 34);
      cd.writeUInt16LE(0, 36);
      cd.writeUInt32LE(e.dir ? 0x41ED0010 : 0x81A40000, 38); // permissions Unix + attributs DOS
      cd.writeUInt32LE(offset, 42);
      central.push(cd, nameBuf);

      offset += local.length + nameBuf.length + payload.length;
    }

    const cdBuf = Buffer.concat(central);
    fs.writeSync(fd, cdBuf);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(entries.length, 8);
    eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(cdBuf.length, 12);
    eocd.writeUInt32LE(offset, 16);
    eocd.writeUInt16LE(0, 20);
    fs.writeSync(fd, eocd);
  } finally {
    fs.closeSync(fd);
  }

  const bytes = fs.statSync(outFile).size;
  const mb = (bytes / 1048576).toFixed(bytes < 10 * 1048576 ? 2 : 1).replace('.', ',');
  console.log(`ZIP créé : ${outFile}`);
  console.log(`${entries.length} entrées (${fileCount} fichiers), ${mb} Mo`);
  console.log('Scripts minifiés : ' + entryPoints.join(', '));
  console.log('Moteur embarqué : ' + Object.keys(engineCfg).map((b) => `${b} (${engineCfg[b].js})`).join(', '));
  if (!complet) {
    const page = fs.readFileSync(pageFile, 'utf8');
    const relUrl = `telecharger/${folderName}-${version}.zip`;
    if (!page.includes(relUrl)) {
      console.log(`ATTENTION : vente/index.html ne référence pas encore ${relUrl}`);
    } else {
      console.log(`Référencé dans vente/index.html : ${relUrl}`);
    }
  } else {
    console.log('Archive complète créée hors de vente/ : hébergez-la séparément (MEGA, R2…) et reportez son lien dans MOTEUR_COMPLET.url (vente/vente.js).');
  }
} finally {
  fs.rmSync(stage, { recursive: true, force: true });
}
