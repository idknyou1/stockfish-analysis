# Third-party software and licences

## Stockfish (not bundled in this folder)
- **Stockfish** chess engine, © the Stockfish developers, licensed under the **GNU GPL v3**. https://stockfishchess.org
- **Stockfish.js** (WebAssembly port used through the npm package `stockfish`), by Nathan Rugg and contributors, GPL v3. https://github.com/nmrugg/stockfish.js
- `tools/setup-engine.mjs` copies the engine files and the licence texts shipped with the npm package into `engine/` and `LICENSES/`.
- If you **redistribute** this extension together with the Stockfish files (for example in the Chrome Web Store), the combined work must be offered under GPL v3: include the GPL text, keep these notices, and make the complete source of the extension available. For personal use on your own machine there is nothing extra to do.

## Original code in this project
Move generation, SAN/PGN handling, the UCI wrapper, analysis and classification logic, the interface and the Chess.com integration were written for this extension (MIT licence unless you decide otherwise; remember the GPL note above when redistributing with Stockfish). No chess.js, no external JavaScript libraries and no remote fonts or images are used.

## Assets
- Pieces are drawn with Unicode chess glyphs from the fonts installed on your system.
- Icons were generated for this project.

## Opening names
The opening table in `lib/openings.js` is a small hand-written subset of well-known ECO-style names. It is not copied from any database.

## Chess.com
This extension is not affiliated with or endorsed by Chess.com. It reads only what is visible on the page, plus the public Published-Data API (`api.chess.com/pub`) to retrieve your finished games.
