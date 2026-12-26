# Stockfish Analysis for Chess.com (Chrome extension, Manifest V3)

Free chess analysis with Stockfish compiled to WebAssembly. The engine runs locally in a Web Worker inside your browser. A valid license key, verified online by the Cloudflare Worker you deploy (section 4), is required before Stockfish can start.

- **Completed games**: an **ANALYZE WITH STOCKFISH** button on finished Chess.com games opens the game in a full analysis page (best moves, evaluation bar, move classification, accuracy, critical moments, explanations).
- **Live analysis for bot games**: a Stockfish panel for `chess.com/play/computer` (and the Chess.com analysis board) with candidate moves, evaluation, depth, arrows on the board, pause/resume and strength settings.
- **Licensed engine**: Stockfish is blocked until an online license check succeeds. Each key is bound to one engine build (`lite` or `full`): a Lite key never unlocks the Full engine and a Full key never unlocks the Lite engine. The activation dialog appears on first launch, the key is remembered, re-checked every 60 seconds and at every engine start, and the engine locks automatically when the key expires or is revoked.
- **Not for competitive games**: the extension never offers move suggestions in games against humans. Live analysis is gated by page type (bot games and analysis boards only), and analysis of a human game is only offered once the game is over. Using engine assistance in a game against a human can get your account banned on Chess.com (or on any other chess platform).

> This is a learning and training tool. Using engine assistance in games against other people breaks Chess.com's fair-play rules, and this extension is built so it cannot be used that way.

## 1. Project structure

```
stockfish-analysis/
├── manifest.json            MV3 manifest (permissions: storage; host: api.chess.com, *.workers.dev)
├── background.js            service worker: hand-off to the analysis page, public-archive lookup
├── content.js               chess.com integration: detection, board/move reading, button, live panel host, arrows
├── popup.html/.css/.js      toolbar popup: page status, analyze, live toggle, engine test
├── analysis.html/.css/.js   dashboard, analysis board, report, settings
├── live.html/.css/.js       live analysis panel (runs in an iframe on chess.com, or a popup window)
├── common.css               shared design tokens, board, components
├── lib/
│   ├── chess.js             rules, FEN, SAN, PGN (original code, perft-tested)
│   ├── engine.js            UCI wrapper, search queue, score helpers, engine loader
│   ├── analyzer.js          whole-game analysis, move classification, accuracy, explanations
│   ├── board.js             interactive board (click, drag, promotion, arrows, badges)
│   ├── openings.js          offline opening names
│   ├── storage.js           settings + history (chrome.storage.local)
│   ├── license-config.js    default license server URL (optional, empty by default)
│   ├── license.js           license client: activate, validate, permissions, storage, cache
│   ├── license-ui.js        activation dialog / LicenseGate and license display helpers
│   ├── i18n.js / strings.js English and French
├── license-server/          Cloudflare Worker + D1 license server and admin panel
│   ├── worker.js            generated single-file Worker to paste in the Cloudflare editor
│   ├── src/worker.js        Worker source (API, admin API, `/admin` and `/commandes` pages)
│   ├── admin.html           admin panel for license keys (bundled into worker.js)
│   ├── commandes.html       dedicated orders page, « Qui a commandé quoi » (bundled into worker.js)
│   ├── schema.sql           D1 tables (`licenses`, `activations`, `orders`) for a new database
│   ├── migration-engine.sql adds the `engine` column to an existing D1 database
│   ├── migration-orders.sql adds the `orders` table to an existing D1 database
│   ├── build.mjs            rebuilds worker.js from src/worker.js + admin.html + commandes.html
│   └── README.md            step-by-step Cloudflare deployment (French)
├── engine/                  put the Stockfish .js + .wasm files here (step 3)
├── tools/setup-engine.mjs   copies Stockfish from the npm package into engine/
├── _locales/en, fr          extension name/description
├── icons/                   16/32/48/128 px
├── LICENSES/                third-party notices
└── tests/                   unit tests (node) and a browser end-to-end test
                             (`license.test.mjs`: client, engine gate, Worker + D1 integration)
```

## 2. Install in Chrome

1. Open `chrome://extensions`.
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and select this folder (the one containing `manifest.json`).
4. Pin the extension from the puzzle-piece menu if you like.

## 3. Get and configure Stockfish (WASM)

The Stockfish binaries are not included in this folder (they are separate GPL v3 software). Get them once:

```bash
cd stockfish-analysis
npm install stockfish           # downloads the Stockfish.js package
node tools/setup-engine.mjs     # copies the single-threaded builds into engine/ and writes engine/engine.json
```

The tool picks the **lite** build (small, fast to load, default) and the **full** build when present, and copies the licence texts. Then go to `chrome://extensions`, click **Reload** on the extension, open the dashboard and press **Test Stockfish**.

The selected build is loaded strictly: if its files are missing, Stockfish reports that the engine files are missing instead of falling back to the other build. The Lite archive only ships the Lite engine; a Full key requires the full archive (which ships both Lite and Full) and **Settings → Stockfish build → Full**.

Manual alternative: copy a single-threaded build, for example `stockfish-17-lite-single.js` and its `.wasm`, into `engine/` and rename them `stockfish.js` / `stockfish.wasm` (same base name; the loader looks for the `.wasm` next to the `.js`). For the larger build use `stockfish-full.js` / `stockfish-full.wasm`, or list your own file names in `engine/engine.json`:

```json
{
  "lite": { "js": "stockfish-17-lite-single.js", "wasm": "stockfish-17-lite-single.wasm" },
  "full": { "js": "stockfish-17-single.js", "wasm": "stockfish-17-single.wasm" }
}
```

Use **single-threaded** builds: they work without cross-origin isolation. The page CSP already allows WebAssembly (`'wasm-unsafe-eval'`).

## 4. Set up the license server and activate

Stockfish only starts with a valid key verified online by your own Cloudflare Worker (Workers + D1). Each key is bound to one engine build: `lite` or `full`. A Lite key only unlocks the Lite engine, a Full key only unlocks the Full engine, and there is no cross-build unlock or silent fallback. The server code, the French admin panel and the step-by-step Cloudflare dashboard procedure are in [`license-server/`](license-server/README.md):

1. Set up D1. On a **new** database run `license-server/schema.sql`. On an **existing** database run `license-server/migration-engine.sql` once (it adds the `engine` column and turns every existing key into a `lite` key) and `license-server/migration-orders.sql` once (it adds the `orders` table used by the sales page and the orders page). Add the secret `ADMIN_TOKEN`, and paste `license-server/worker.js` into the `stockfish-license` Worker (Cloudflare → Workers & Pages → Edit code → Deploy). To change the Worker later, edit `license-server/src/worker.js`, `admin.html` or `commandes.html` and run `node license-server/build.mjs`.
2. Open `https://<your-worker>.workers.dev/admin`, sign in with `ADMIN_TOKEN` and generate a key: choose the **engine** (`Lite only` or `Full only`), the duration (1 hour, 1 day, 7 days, 30 days, 90 days or custom) and the device limit (one device, a device limit or unlimited). The same panel can revoke/restore, free devices and delete keys. For a customer who bought the +2 € full-engine option, issue one Lite key for the pass and a separate Full key for the option (same duration); the two keys are not interchangeable.
   To see who ordered what, open `https://<your-worker>.workers.dev/commandes` (same `ADMIN_TOKEN`; a **Commandes** button links it from `/admin` and vice versa). Every click on “Payer avec PayPal” on the sales page records an order: reference `CMD-YYYYMMDD-XXXX`, customer e-mail, plan, +2 € full-engine option and server-computed amount, starting in **À vérifier** (`pending`). Check the payment in PayPal, mark it **Payée** (`paid`) or **Annulée** (`cancelled`), search/filter orders, copy the customer e-mail and delete orders; the page totals orders and paid revenue. Orders never generate or send keys automatically and never block PayPal.
3. Install the matching archive and select the matching build in **Settings → Stockfish build**: **Lite** for a Lite key, **Full** for a Full key. The Lite archive only contains the Lite engine; the full archive (76.4 MB) contains Lite and Full, which is required for a Full key. Reload the extension after changing archives.
4. On first launch a dialog asks for the Worker URL (without `/admin`) and the key. It shows the target engine (**Engine to unlock: Lite/Full**): if it does not match your key, close the dialog, change the build in Settings, then reopen the dialog with the **License** button. Optional: pre-fill the URL in `lib/license-config.js` (`LICENSE_SERVER_URL`).
5. The key and server URL are stored in `chrome.storage.local`; validation results are cached per key, server and engine. The license is re-checked for the selected engine at every engine start and every 60 seconds while a page is open; once expired, revoked or requested for the other engine (`engine_mismatch`), the engine stops and the dialog reopens (a mismatch does not erase the stored key, so switching back to its matching build restores access). An already validated session tolerates up to 5 minutes offline, never past its expiration date. The key can be changed or removed from **Settings → Stockfish license** in the dashboard.

`https://*.workers.dev/*` is already allowed in `manifest.json`. For a custom domain, Chrome prompts for access when you click **Activate** (`optional_host_permissions: ["https://*/*"]`); you can also add the domain to `host_permissions`.

## 5. Using it

**Analyze a finished game.** Open a game on Chess.com (`/game/live/...`, `/game/daily/...`, or Game Review). When it is over, press **ANALYZE WITH STOCKFISH** (bottom left of the page), use the toolbar popup, or `Alt+Shift+A`. The game opens in the analysis page and the whole-game analysis starts. Moves come from the page; if they cannot be read, the extension looks the game up in your public monthly archive (`api.chess.com/pub`, documented and unauthenticated), and otherwise opens the import box so you can paste the PGN.

**Live analysis in bot games.** Open `chess.com/play/computer`, press **LIVE ANALYSIS (BOT)** (or `Alt+Shift+L`). The panel shows the evaluation (always from White's point of view), depth, candidate lines and a mini board; arrows are drawn on the real board. Use **Pause/Resume**, the depth cap, number of candidate moves and an optional Elo limit. If the page's side to move cannot be detected you can set it manually.

**Analysis page.** Dashboard (import PGN/FEN/file, history, engine status, presets), Analysis (board, eval bar, engine lines, move list with classifications, report, openings, export), Settings. Click any move in an engine line to play it as a variation. Keyboard: `←/→`, `Home/End`, `F` flip, `Space` engine on/off, `A` analyze, `S` stop, `R` back to the game, `1–4` tabs, `?` help.

**Move classification.** Computed from the engine's win-probability change for the player who moved (best, excellent, good, inaccuracy, mistake, blunder). *Great* = the only move that keeps a clear edge over the second-best line. *Brilliant* = a sacrifice of at least a minor piece that the engine rates as (nearly) best, in a position that was not already won and is not lost afterwards. Accuracy uses a Lichess-style win-probability formula. These are estimates from a depth-limited engine and can differ from other tools.

## 6. Privacy and permissions

- Permission `storage` (settings, history and license stay on your device). Host access to `https://api.chess.com/*` only to read your finished games from the public archive. No account data, cookies or passwords are read.
- **License server:** host access to `https://*.workers.dev/*` for your Cloudflare Worker; for a custom domain Chrome asks for permission when you click **Activate**. License calls send only the key, a random installation id, the requested engine scope (`lite`/`full`) and the extension version to the Worker URL you configure — no games or positions. The key and URL are stored in `chrome.storage.local` and can be removed from Settings.
- Content script matches `https://www.chess.com/*` and reads only the visible board, move list and player names.
- The opening explorer (Lichess) is **off by default**; if you enable it, Chrome asks for access to `explorer.lichess.ovh` and only the displayed position (FEN) is sent.
- Analysis runs locally. Games are saved in `chrome.storage.local` (up to 100) and can be deleted from the dashboard.

## 7. Testing checklist

Automated (from this folder, Node 18+; the Worker + D1 integration test needs Node 22.5+ for `node:sqlite` and is skipped otherwise):

```bash
npm test                      # 53 tests: rules (perft), SAN/PGN, UCI handling, classification, i18n, manifest, background, license client/gate/UI, engine-scoped keys, orders, Worker + D1
```

Manual, in Chrome with Stockfish installed and the license server deployed:

- [ ] Extension loads with no errors on `chrome://extensions`.
- [ ] Without a key, the activation dialog blocks the dashboard and Stockfish does not start (engine chip shows locked, Test Stockfish reports the license error).
- [ ] Wrong or unknown key shows a readable error and keeps the dialog open; a valid key (from `/admin`) unlocks the engine and is remembered after reopening the extension or Chrome.
- [ ] Admin panel: generate keys with different durations, engine scopes and device limits; active/expired/revoked filters and search work; **Revoke** locks an open page within 60 s, **Restore** unlocks it again, **Free devices** allows activating on another profile, **Delete** invalidates the key.
- [ ] Orders page: click “Payer avec PayPal” on the sales page (with and without the +2 € option) and confirm the order appears in `/commandes` with the right e-mail, plan, option and amount; status changes (À vérifier / Payée / Annulée), stats, revenue, filters, search, copy e-mail and delete work; the PayPal tab still opens even if the Worker is unreachable; `/admin` and `/commandes` share the login in the same tab.
- [ ] Engine-scoped keys: a Lite key unlocks **Lite** but is refused on **Full** (`engine_mismatch`, no device slot consumed); a Full key unlocks **Full** (with the full archive installed) but is refused on **Lite**. The dialog names the target engine and the key's engine. After migration, an existing key works as a Lite key only.
- [ ] Strict build selection: a Full key requires the full archive and **Settings → Stockfish build → Full**; switching to a build without the matching key locks the engine and reopening the dialog offers activation for that build. The Lite archive with **Full** selected reports missing engine files (no fallback to Lite); switching back to the matching build restores access without erasing the stored key.
- [ ] An expired key locks the engine at its expiration time; Settings → *Stockfish license* shows status, key engine, expiry and device count, and allows changing or removing the key.
- [ ] Dashboard → **Test Stockfish** reports the engine name and a first move.
- [ ] Dashboard → *Try a sample game* → **Analyze whole game** finishes; Report shows accuracy for both sides.
- [ ] Mistakes/blunders in the Moves tab show a plain-language explanation; clicking a critical moment jumps to it.
- [ ] Import: paste a PGN, a FEN, open a `.pgn` file; export PGN with annotations; copy FEN.
- [ ] Play a different move on the board: a variation appears; **Back to the game** restores the line.
- [ ] Finished game on Chess.com: button appears, game opens, analysis starts. Try `/game/live/…`, `/game/daily/…` and Game Review.
- [ ] A game in progress against a human: button refuses ("not finished"); no live button is shown.
- [ ] `chess.com/play/computer`: live panel opens, candidate moves and arrows update after each move, turn indicator is correct for both colours, flipped board arrows are correct, Pause/Resume, depth cap and Elo limit work.
- [ ] Navigating from a bot game to a human game closes the live panel.
- [ ] Language switch (English/French) in the popup and Settings.
- [ ] Interface stays responsive during a long analysis; **Stop** keeps partial results.

## 8. Known limitations (read this)

- **Chess.com page structure.** Detection reads class names such as `wc-chess-board`, `.piece.wp.square-52`, `.highlight`, `.node` and `.game-result`. Chess.com can change them without notice. The extension degrades gracefully (archive lookup, PGN paste, manual side-to-move), but if the live panel or button stops working after a site update, the selectors in the "DOM readers" section of `content.js` are the place to adjust.
- **Chess.com selectors were written from the site's known structure and tested against a faithful replica, not against the live site** (see "How this was tested").
- **Live position details.** When the move list cannot be replayed exactly, castling rights are inferred from piece placement and en passant is ignored; the panel tells you when this happens.
- **Single-threaded engine.** Multi-threaded builds need cross-origin isolation and are not configured. The lite build is the fastest to load; use the full build (full archive, Full key, **Settings → Stockfish build → Full**) and a higher depth for deeper work.
- **Opening explorer** uses a third-party service whose access rules may change; it fails gracefully.
- Game-review quality labels are heuristics and will not match Chess.com's or Lichess's exactly.

## 9. How this was tested

Unit tests cover the rules engine (perft on five reference positions), SAN/PGN round trips, the UCI layer (queueing, cancellation, perspective conversion, mate scores, failure), classification, translations, manifest integrity, the background worker, and the license system: key/URL normalisation (client and Worker parity), engine scope parsing and validation, activation and validation against a mocked server, device limits, offline grace and expiration timers, engine-scoped keys (Lite/Full acceptance, 403 `engine_mismatch` with `keyEngine`/`requestedEngine` and no extra activation slot, mismatch not overwriting the stored key), the UI helpers/strings for target engine and mismatch guidance, strict engine loading (`EngineSetupError` without cross-build fallback), the generated `license-server/worker.js` being in sync with its sources, the existing-database migrations (`engine` column and `orders` table), order payload validation with server-side prices, the orders API (public order capture with CORS, idempotent references, per-IP throttle, admin-only list/stats/filters/search/status/delete, `/commandes` page serving and security headers), the sales page recording orders without calling `/api/activate`, and the Worker API (activation, admin authentication, create/revoke/restore/reset/delete/list/overview, engine selection) against a D1-compatible adapter backed by SQLite. A browser end-to-end test ran the real pages and the real `content.js` in Chromium against a replica Chess.com page, using a small stand-in engine instead of Stockfish and a mocked `/api/activate` endpoint (engine start, whole-game analysis, report, variations, drag and drop, export, language switch, history, live panel, arrows, side-to-move, flipped board, pause/resume, gating on human games, auto-open of finished games, license dialog blocking Stockfish and activation unlocking it). That harness replaces the `chrome.*` APIs with a shim, because the build environment could not load unpacked extensions. **Not tested here:** loading the unpacked extension in Chrome itself, the real Stockfish WASM files, a real Cloudflare Workers/D1 deployment, and the live Chess.com site. Use the manual checklist above for those.

Run the e2e test yourself with Playwright installed: `node tests/e2e/run.mjs`.
