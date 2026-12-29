# Betta

*Goldfishing practice that fights back.*

**Goldfishing is playing your Commander deck against nobody to see how it runs. Betta sits across the table instead: paste in any decklist (yours, a friend's, or one you found online) and it plays that deck against yours in paper, talks across the table, coaches you as you go, and remembers how you play from one game to the next.**

Your opponent shuffles, draws, keeps its hand hidden, pays its mana, attacks and asks how you block. You call out your plays, by typing or out loud. A coach flags your mistakes, answers "what should I do here?", and can see your hand when you share it; your opponent never can. When a game ends, the coach writes notes on your habits ("taps out on your own turn while holding instants") and uses them in the next game.

It began as an entry in [Fly.io Hacksgiving 2026](https://fly.io/hacksgiving/), where it took second place.

There are two ways to run it:

- **The web app**: the full table in a browser, with voice, card art, a private coach and player profiles. Host it on Cloudflare for other people, with Google sign-in, or run it on your own computer.
- **The MCP server** (`src/mcp.js`): Claude itself is the Opponent, in the Claude desktop app or any MCP client. See [Play inside Claude](#play-inside-claude).

---

## What you can do

- **Play a real deck against it.** Paste any decklist (Moxfield, MTGA, MTGO or Archidekt text). It plays through a rules-tracking engine (one land a turn, summoning sickness, commander tax, honest mana), and every card it plays appears in the viewer with its art.
- **Talk instead of typing.** Click the mic, hold **Space**, or turn on **Hands-free**, which listens through long pauses while you tap lands and read cards, and sends when you hand off ("go", "your turn"). Speech recognition is primed with the card names in your game.
- **Get coached privately.** Add the cards in your hand to the hand panel, then ask the coach. Your opponent's instructions never include your hand.
- **Your mana is tapped for you.** "I cast Swords to Plowshares" taps the likeliest sources, or tells you you can't afford it.
- **Never miss an instant.** Your opponent's spells fill the screen for a moment, then wait in a "Spells cast" strip.
- **Learning mode** explains keywords and always-on abilities in plain English, and tags creatures with what matters in combat.
- **Get rulings with rule numbers**, from the Comprehensive Rules (searched by meaning, with Pinecone).
- **Choose who you're playing:** a friendly game-store regular, a focused grinder, or your weird uncle (playing since 1993).
- **Report a bug** from the button at the top of every screen, or from "Report this" on an error. The report can carry your game (decks, board, log and last messages), so whoever runs the table can see what went wrong.
- **Your profile** keeps your record and win rate, streaks, how you do with each deck and against each of your opponent's decks, every game (read it back, or resume one you didn't finish), your saved decks, and the coach's notes on you.

## Play on your own computer

You need [Node.js](https://nodejs.org) 18 or newer and an [Anthropic API key](https://platform.claude.com). Voice needs a Deepgram key (ElevenLabs is optional).

1. Put your keys in a file named `.env` in this folder (see `.env.example`):

   ```
   ANTHROPIC_API_KEY=your-anthropic-key
   DEEPGRAM_API_KEY=your-deepgram-key
   ```

2. Start it:

   ```bash
   npm start
   ```

3. Open http://localhost:8080.

With no Google sign-in set up, the app plays for one person, and only answers on this computer (requests from anywhere else get a sign-in-isn't-set-up message). Your games, decks and the coach's notes go in `data/`, the same folder the MCP server uses.

## Host it on Cloudflare

Hosted, anyone can sign in with Google and play a few games a day for free. You pay for the AI time, within a daily limit per player and a monthly budget.

It runs on Cloudflare:

- **A Worker** answers sign-in and hands each request to the player's own **Durable Object**, which runs their opponent's turns.
- **D1** is the database: players, games, decks, the coach's notes, spending, the card cache.
- **R2** holds the rules text and cached voice lines.
- The page itself is served from `public/`.

### What it costs

- **Cloudflare:** the Workers Paid plan, $5 a month, which Durable Objects need. A table this size stays inside what the plan includes.
- **Claude:** on Claude Sonnet 5.5, a game costs about **$0.30–$0.55** (about $0.41 on average over six real games), because the history of the game is cached between turns.
- **Voice:** adds roughly **$0.15–$0.35** a game. That's about 3,000–6,000 characters of speech at ElevenLabs' $0.04 per 1,000 (characters included in an ElevenLabs plan cost nothing extra), plus 5–12 minutes of listening at under a cent a minute on Deepgram. Lines the app has spoken before are cached and free.

The app counts every call: tokens from each Claude response, characters actually spoken, and seconds actually transcribed. It prices them at list rates, so its numbers are slightly pessimistic.

### 1. Make a Google sign-in client

In the [Google Cloud console](https://console.cloud.google.com):

1. Create a project (or pick one).
2. Open **Google Auth Platform**, click **Get started**, and fill in the app name and a support email. For **Audience**, choose **External**.
3. Under **Clients**, click **Create client** and choose **Web application**. You'll add the redirect URI in step 4, once you know your address.
4. Copy the **Client ID** and **Client secret**. Google shows the secret once.
5. Under **Audience**, click **Publish app** so anyone can sign in, not just test users. The app asks only for name, email and profile picture, which doesn't need Google's verification.

### 2. Set up Cloudflare

You need a Cloudflare account on the **Workers Paid** plan (Dashboard → **Workers & Pages** → **Plans**). Then, in Terminal, in this folder:

```bash
npm install
npx wrangler login
npx wrangler d1 create mtg-coach
```

The last command prints a `database_id`. Open `wrangler.jsonc` and paste it in place of `PUT-YOUR-DATABASE-ID-HERE`. Then:

```bash
npx wrangler r2 bucket create mtg-coach
npm run db:migrate
npm run deploy
```

`npm run deploy` prints your address, like `https://mtg-coach.YOUR-NAME.workers.dev`.

### 3. Add your keys

Each of these asks you to paste a value (it's never shown or stored in this folder):

```bash
npx wrangler secret put ANTHROPIC_API_KEY
npx wrangler secret put GOOGLE_CLIENT_ID
npx wrangler secret put GOOGLE_CLIENT_SECRET
npx wrangler secret put ADMIN_EMAILS
npx wrangler secret put DEEPGRAM_API_KEY
```

- **`ADMIN_EMAILS`**: your Google email (comma-separated for more people). Admins have no limits and see the **Bug reports** and **Spending** tabs in their profile. A badge on the profile button counts new bug reports. Admins also get a dashboard at `/admin` (linked from the profile): this month's totals, games per day, and a sortable table of every player with when they joined and last played, their games, record, win rate, time played, most-played deck, saved decks, bug reports and AI spend.
- **Optional:** `ELEVENLABS_API_KEY` for better voices and `PINECONE_API_KEY` for rules search by meaning.

### 4. Finish Google sign-in

In your Google client, under **Authorized redirect URIs**, add your address followed by `/auth/google/callback`, for example `https://mtg-coach.YOUR-NAME.workers.dev/auth/google/callback`. Open your address and sign in.

### 5. Bring your games over (optional)

This copies the games, decks, coach's notes and card cache from a `data/` folder (yours, from local play) into the database:

```bash
node scripts/export-d1.js data > import.sql
npx wrangler d1 execute mtg-coach --remote --file import.sql
npx wrangler r2 object put mtg-coach/rules/rules.txt --file data/rules.txt --remote
```

The next time an admin signs in, those games and notes move into their account. (Without the last line, the app downloads the rules itself the first time it needs them.)

### 6. Use your domain

Once your domain is in your Cloudflare account (**Domain Registration** → **Register Domains**), set it in `"routes"` in `wrangler.jsonc` (this copy uses `bettamtg.com`):

```jsonc
"routes": [{ "pattern": "YOUR-DOMAIN.com", "custom_domain": true }],
```

Add `https://YOUR-DOMAIN.com/auth/google/callback` to your Google client's **Authorized redirect URIs**, then run `npm run deploy`. Cloudflare makes the DNS record and the certificate.

Sign-in comes back to whichever address a player opened, so the workers.dev address keeps working too. Don't set `PUBLIC_URL` on Cloudflare: it would send every sign-in to that one address, and sign-ins started anywhere else would fail.

### Limits

Set these in `"vars"` in `wrangler.jsonc`, then deploy:

| Setting | Default | What it does |
|---|---|---|
| `DAILY_GAMES` | 3 | New games each player can start per day |
| `DAILY_USER_USD` | 4 | What one player's games may cost per day |
| `MONTHLY_BUDGET_USD` | 50 | The whole app, per month. New games stop here |
| `MONTHLY_HARD_CAP_USD` | budget + 20% | Games already going may finish, up to this |
| `LIMIT_TZ` | America/Los_Angeles | When "today" starts |

At the defaults, $50 a month is roughly 70–120 games, depending on how many players use voice.

### Players' data

Players can forget a single coach's note, delete saved decks, or delete their account and everything in it, bug reports included. `/privacy` explains what's stored, and the sign-in page links to it. Deploying while someone is mid-turn interrupts that turn; the table tells them to say their last move again.

### Updating

After pulling changes, run `npm run db:migrate` (it applies only new tables, and does nothing if there are none), then `npm run deploy`.

### Running it under Node instead

`npm start` runs the same app under Node, with files in `data/` instead of a database. With `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `PUBLIC_URL` and `ADMIN_EMAILS` in `.env`, it hosts sign-in and limits the same way.

## Play inside Claude

The MCP server lets Claude itself play the Opponent in the Claude desktop app, Claude Code, or any MCP client. It keeps the game on your machine, in the same `data/` folder as local web play.

1. In Terminal, run `which node`. It prints something like `/opt/homebrew/bin/node`.
2. In the Claude desktop app: **Settings → Developer → Edit Config**.
3. Add this, replacing `NODE_PATH` with what step 1 printed and `FOLDER` with the full path to this folder:

   ```json
   {
     "mcpServers": {
       "mtg-coach": {
         "command": "NODE_PATH",
         "args": ["FOLDER/src/mcp.js"]
       }
     }
   }
   ```

4. Quit Claude completely and open it again.
5. Start a new chat and say "Let's play Commander".

Allow the server's tools for good when Claude asks, or a game turns into a lot of clicking. **Claude Code:** `claude mcp add mtg-coach -- node FOLDER/src/mcp.js`. If it doesn't show up, check `~/Library/Logs/Claude/mcp-server-mtg-coach.log`.

In Claude, hidden information is on the honor system: Claude sees its own hand in the `game_state` results, which the app shows folded up.

## Rules search by meaning (optional)

The opponent and private coach can look up mechanics mentioned in play, including newly entered permanents and combat keywords. The app sends only predefined rules terms to Pinecone. Exact rule numbers, unrecognized queries and failed searches use the local Comprehensive Rules. The Worker reads its fallback from R2 at `rules/rules.txt`. Refresh that object when updating the Pinecone index.

Put a free [Pinecone](https://app.pinecone.io) key in `.env` as `PINECONE_API_KEY`, then load the rules once with `npm run load-rules`. Without it, rules lookups use a keyword search, which handles rule numbers and most plain questions.

## Playing tips

- **Narrate as you play.** It only knows your side of the table from what you tell it. Mention cost reductions, X and free casts ("Hydroid Krasis for X equals 4") so the mana comes out right. Then say "go" or press **Pass the turn**.
- **Correct it when it's wrong:** "that creature is summoning sick". It fixes the board and carries on.
- **Bring your decks:** in Moxfield, choose **Export → Copy plain text** and paste it in.

## Developing

Use Node 22.19+ or Node 24 LTS for development and run `npm ci` to install the locked tools. The Node app and MCP server still run directly from source.

| Command | What it does |
| --- | --- |
| `npm run build` | Vite bundles the game, admin dashboard and privacy page into `dist/` with their assets. |
| `npm run test:unit` | Run focused Vitest cases with local fixtures, mocked providers and jsdom for browser behavior. |
| `npm run test:smoke` | Run the existing offline suite, including local HTTP, SQLite and MCP stdio checks. |
| `npm test` | Run both Vitest suites. |
| `npm run coverage` | Run both suites and write the V8 report to `coverage/index.html`. Child processes and the separate Worker run are outside this report. |
| `npm run test:second-wave` | Run 480 seeded creature races and 24 checks using 16 additional MTGJSON precons. The first run downloads the deck lists. Replay one seed with `npm run test:second-wave -- node_modules/.cache/betta-next 10002`. These games skip blockers, most triggers and noncreature spells. |
| `npm run test:precons` | Download twelve public MTGJSON decks on first run, then check 132 ordered pairings and 35 focused scenarios. Pass a cache directory after `--` to reuse existing downloads. |
| `npm run test:worker` | Play through the local Cloudflare runtime using Wrangler, D1, R2 and Durable Objects. |

The build is optional. Both the local server and Wrangler continue to serve `public/`. A static host for `dist/` still needs the API and authentication routes. To run the smoke tests without installing development dependencies, use `node test/smoke.js`.

- `MOCK_LLM=1 npm start` runs the web app under Node without spending tokens. `npm run dev` runs the Cloudflare version locally; put its settings in `.dev.vars` (see `.dev.vars.example`).
- `npm run mcp` runs the MCP server on stdio, the way Claude starts it.
- `npm run check-llm` and `npm run check-voice` make one real call each.

```
worker/index.js      Cloudflare: the Worker, and SeatDO (one Durable Object per player)
wrangler.jsonc       Cloudflare settings: D1, R2, Durable Objects, limits
migrations/          the D1 database's tables
server.js            the same web app under Node
src/web/app.js       sign-in, sessions, and handing requests to a player's seat
src/web/seat.js      a player's seat: their game, coach and every /api route
src/storage/d1.js    the database (D1) and files (R2) on Cloudflare
src/storage/files.js the same, as plain files in data/ under Node
src/auth.js          Google sign-in (OpenID Connect + PKCE) and signed session cookies
src/users.js         players, game summaries, stats
src/bugs.js          what a bug report carries
src/dashboard.js     the numbers on the admin dashboard
src/usage.js         what each call costs, and the daily and monthly limits
src/agent.js         the opponent: Claude + the game tools, with cached history
src/coach.js         the private coach
src/prompts.js       the opponent's and coach's instructions
src/voice.js         speech in (Deepgram) and out (ElevenLabs or Deepgram)
src/mcp.js           the MCP server
src/table.js         the MCP server's game, decks and table tools
src/playbook.js      how Claude plays the Opponent in the MCP server
src/tools.js         the 30 game tools
src/game.js          engine: zones, turns, mana, combat checks, snapshots
src/mana.js          what each card taps for, and which sources pay a cost
src/deck.js          decklist parser
src/cards.js         Scryfall lookup + cache
src/rules.js         Comprehensive Rules search
src/profile.js       the coach's long-term memory of a player
public/              the table, sign-in screen, profile, bug reports and the admin dashboard (optional Vite build)
scripts/             export-d1 (data/ → D1), rules download and Pinecone loading, checks
```

## Known limits

- The engine tracks the opponent's cards; your side is what you tell it. It can be wrong about complicated interactions. Correct it in chat.
- 1v1 only.
- Tapping your mana is a best guess from each card's text.

---

Card data and images come from [Scryfall](https://scryfall.com). Betta is unofficial Fan Content permitted under the Fan Content Policy. Not approved/endorsed by Wizards. Portions of the materials used are property of Wizards of the Coast. ©Wizards of the Coast LLC.
