# CLAUDE.md: Betta (repo: mtg-coach)

## What this is
A Magic: The Gathering 1v1 Commander opponent and coach for a human who plays paper cards. The opponent ("the Opponent", no character name) plays a real decklist through the engine, coaches the player, and remembers their habits across games. Two front ends share the engine:
- **The web app**: the table in a browser, voice, a private coach, Google sign-in, per-player profiles, spending limits and bug reports. It's free to play: the owner pays for Claude (Sonnet 5.5), within daily and monthly limits, and there's no donation or payment ask anywhere. Hosted on **Cloudflare** (Worker + Durable Objects + D1 + R2); the same app also runs under Node (`server.js`) with files in `data/`.
- **The MCP server** (`src/mcp.js`): Claude itself is the Opponent in the Claude desktop app or any MCP client. Files in `data/`.
It started as a Fly.io Hacksgiving 2026 entry (second place).

## Constraints
- The app has **no runtime dependencies** (Node built-ins, web APIs, `fetch`). `wrangler` is the only package, a dev dependency for running and deploying on Cloudflare. No frameworks, no build step of our own (wrangler bundles the Worker).
- Shared code must run in both Node and Cloudflare's runtime (`nodejs_compat`): no file access outside `src/store.js`, `src/storage/files.js` and the file defaults of `CardDB`, `Rules`, `Profile` and `makeVoice`, which Cloudflare replaces with D1/R2 sources.
- Never put API keys in code, in `wrangler.jsonc`, or in anything sent to the browser. On Cloudflare they're secrets (`wrangler secret put`).
- D1 limits: statements ≤ 100 KB, ≤ 100 bound parameters, rows ≤ 2 MB. Games are stored gzipped (base64) in `games.state`.
- The Opponent has no name or persona from outside IP. Personalities are original (`friendly`, `weird_uncle`, `focused`).
- Wizards' Fan Content Policy: the app stays free to play; keep the Fan Content notice on the sign-in page, privacy page and README.
- MCP server: stdout belongs to the protocol. Write logs with `console.error`.

## Web app architecture
- `src/web/app.js` (platform-neutral, web Request → Response): Google sign-in, sessions, `/api/me`, the same-origin check on POSTs, then hands the request to the player's seat.
- `src/web/seat.js`: one player's seat: game, busy flag, coach memory, an LLM wrapper that prices every response into the ledger, and every other `/api` route. Background work (an opponent's turn, a coach's answer) goes through an injected `schedule(task)`; the browser polls `GET /api/game`.
- `worker/index.js` (Cloudflare): the Worker builds the app; `SeatDO` is a Durable Object per player (`idFromName(userId)`), reached only through the Worker, with the user passed in `x-mtgc-user`. `schedule` keeps the task in memory, notes it in DO storage and sets an alarm; `alarm()` runs it (up to 15 minutes). An alarm with no task in memory means a restart cut a turn off: the seat posts a note.
- `server.js` (Node): the same app with `FileStore`, seats in a Map, background work run in-process, static files from `public/`.
- `src/storage/d1.js` and `src/storage/files.js`: the same async interface (users, profiles, games, current game, decks, usage ledger; D1 also cards, meta, R2 blobs). Tables: `migrations/`. Pre-accounts data is filed under `legacy` (D1) or `data/` itself (files) and moves to the first admin who signs in.
- `src/auth.js`: Google OpenID Connect (authorization code + PKCE, state and nonce in a short-lived signed cookie) and HMAC-signed session cookies (`SESSION_SECRET`, or a key kept in D1 `meta` / `data/session-secret`).
- `src/users.js`: `Users` (sign-in, admins from `ADMIN_EMAILS`), `gameSummary`, `playerStats`. `src/usage.js`: prices (Claude per model, speech per character, listening per minute) and limits (`DAILY_GAMES`, `DAILY_USER_USD`, `MONTHLY_BUDGET_USD`, `MONTHLY_HARD_CAP_USD`); admins are unlimited; over a limit → 429 with `limit`.
- `src/bugs.js` builds a bug report: the player's words, `meta` (decks, round, browser, settings; shown in the admin list) and `details` (last 30 messages, last 60 log lines, the Opponent's snapshot, the private hand, the page's last errors; read one at a time). Routes: `POST /api/bug-reports` (any signed-in player, 20 a day, works over limits and mid-turn), `GET /api/admin/bug-reports[/one]`, `POST /api/admin/bug-reports/status` (`new`/`done`). Table `bug_reports` (migration 0002) or `data/bug-reports.json`; deleted with the account.
- `src/agent.js`: the opponent's loop. Each player message is two blocks: their words, then a `<game_state>` snapshot. Older snapshots are dropped. History is a window that moves in steps of 24 messages. Cache points: last turn's words, this turn's words, the end of the request (the system prompt has the 4th). Thinking from earlier turns is dropped; the current turn's is kept unchanged.
- Admin dashboard: `public/admin.html` + `admin.js` at `/admin`, fed by `GET /api/admin/dashboard` (admins only), built by `src/dashboard.js` from `listAllGames()`, `countsByPlayer()`, `usageDays()` (both stores) and `Usage.recentDays(30)`.
- `public/`: `app.js` (the table), `account.js` (sign-in screen, profile tabs incl. the admin's Bug reports, limit notice), `bugs.js` (the Report a bug button and form), `api.js` (fetch helpers, and the page's last 10 errors for reports), `learning.js`; `_headers` sets security headers on Cloudflare.

## Shared
- `src/game.js` is the source of truth for the Opponent's cards (internally the `agent` side). The player's side (`human`) is whatever they've reported. Library index 0 is the top card. Card ids: `c…` for the Opponent's, `p…` for the player's, `t…` for tokens. In tool schemas the Opponent's side is `you`.
- Combat damage to a player goes through `combat_damage` (one call per combat). It counts commander damage per commander under the commander's real name ("Talrand" finds "Talrand, Sky Summoner"; old spellings merge in `commanderDamageTally`). `change_life` refuses negative amounts whose reason mentions combat or attacking; `commander_damage` is for fixes (missed damage, negative corrections, `life_already_changed`).
- Equipment and Auras: the attachment stores `attachedTo` (the host's id). `attach` checks timing (equip is sorcery speed unless `free`), pays the equip cost (Opponent: `tap` list; player: auto via `payForPlayer`), and moves it off the old host. `attachmentBonus` parses "Equipped/Enchanted creature gets +X/+Y and has …" into size and keywords (haste for `isSick`, vigilance for `attack`, "can't attack" auras). `runTool` ends every call with `settleAttachments()`: an Aura whose host left goes to the graveyard, Equipment stays unattached. `cast_spell`/`player_cast` take `attach_to` for Auras.
- Sizes: `sizeBreakdown(c)` = printed + counters + `attachmentBonus` + `staticBonus`, with the reasons (`parts`) shown to the Opponent, on chip hovers and in learning mode. `staticEffects()` parses always-on lines on battlefield permanents ("Artifact creatures you control get +2/+2", "Other Merfolk get +1/+1 and have islandwalk", "Creatures you control have haste") and skips conditional/temporary ones; `affects()` matches types (including an assimilated card's note), colors (by mana cost), token/nontoken, "other" and whose. Memoized per battlefield layout in `this.fx`.
- Untap steps go through `untapStep(side)`, which skips anything `doesntUntap()` (its own "doesn't untap during your untap step" text, an Aura saying so, or a note; a "next untap step" note holds once). Such rocks are marked `stays` in `manaSources`, and `planPayment` taps them last.
- Poison: `x.poison` per side, 10 loses. `combat_damage` turns infect damage into poison (still commander damage if it's a commander) and adds toxic N; `poison_counters` is for proliferate and fixes.
- Hone counters on an Equipment add +1/+0 each to the equipped creature (in `attachmentBonus`). Counters stay on the card until it leaves the battlefield.
- The player's hand is `handCount` (events keep it: +1 on their draw in `endTurn`, `joinedHand` when a card returns to their hand, `leftHand` for casts from hand, land drops via `player_permanent` (default `from: hand` for lands) and discards) plus `privateHand`, the names they listed for the coach. `leftHand` also takes the card off that list. Listing cards never lowers the count. The client doesn't prune the list itself.
- `src/tools.js` holds the game tool schemas and dispatch. Engine methods throw `Error`s with helpful messages, returned to Claude as error results so it can fix its call. Prefer adding checks in the engine over adding rules to prompts.
- `src/profile.js` is the coach's long-term memory of a player.
- MCP: `src/mcp.js` (stdio JSON-RPC, both protocol eras), `src/table.js` (game, decks, table tools), `src/playbook.js` (the rules of the table for Claude).

## Commands
- `npm test`: offline tests (mock model, no network): engine, agent, voice, both stores (D1 via `test/d1-shim.js` on `node:sqlite`), the Node web server with and without sign-in, an MCP stdio session. Run after every change.
- `npm run test:worker`: the Cloudflare version in `wrangler dev` (local D1/R2/DOs) with a mock model and a stand-in voice service. Run after changing anything the Worker uses.
- `npm start` (Node web app), `npm run dev` (Cloudflare locally; settings in `.dev.vars`), `npm run deploy`, `npm run db:migrate`, `npm run mcp`.
- `node scripts/export-d1.js data > import.sql` turns a `data/` folder into SQL for `wrangler d1 execute --remote --file`.

## Style
Vanilla JS (ESM), two-space indent, single quotes. Keep messages to the model short and specific. Don't add frameworks.
