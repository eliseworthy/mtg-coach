# Commander Commander Commander

*A commander for your games of Commander, holding the rank of Commander.*

**A Magic: The Gathering sparring partner that plays one of your real Commander decks against you, talks across the table, coaches you as you go, and remembers how you play from one game to the next. It lives on its own Fly.io Sprite.**

You play a deck in paper. Commander William T. Riker plays another one on screen: he shuffles, draws, keeps his hand hidden, pays his mana, attacks, and asks how you'd like to block. You call out your plays out loud, and he answers out loud. A coach with a different voice flags your mistakes, answers "what should I do here?", and can see your hand when you share it. Riker never can. When the game ends, Riker writes notes on your habits ("taps out on your own turn while holding instants"), and the next game he plays and coaches with them.

Built during [Fly.io Hacksgiving 2026](https://fly.io/hacksgiving/).

---

## What you can do

- **Play a real deck against it.** Paste any decklist (Moxfield, MTGA, MTGO or Archidekt text). The agent plays it with real rules tracking, and every card it plays appears in a holo viewer with its art.
- **Talk instead of typing.** Click the mic, hold **Space**, or turn on **Hands-free**. Hands-free follows table talk: on your turn it gathers everything you say, through pauses as long as you need to tap lands and read cards, and sends when you hand off ("go", "your turn", "I'm done"), ask a question, or declare attackers. When Riker asks you something ("Blocks?"), your answer goes after a normal pause. Speech recognition is primed with the card names in your game, so "Talrand, Sky Summoner" doesn't come out as "tall Rand".
- **Get coached privately.** Add the cards in your hand to the hand panel, then ask the coach. The coach sees your hand. Your opponent's instructions never include it.
- **Get rulings with rule numbers.** The full Comprehensive Rules live in Pinecone. Riker and the coach search them by meaning, so a plain-language question ("if I enchant your creature, do I have to pay extra?") finds the right rule (702.21, ward), and they cite the rule that settles it.
- **Choose how much coaching you want:** off, only when you ask, light (big mistakes only) or heavy (a review after every turn).
- **Choose who you're playing:**
  - **Commander Riker**: poker face, calculated risks, the occasional trombone story.
  - **Riker & his Imzadi**: you're Deanna Troi. Expect light, PG flirting with your counselor.
  - **Your weird uncle**: playing since 1993, calls every mana creature "a dork", and almost tells the laundromat story.
  - **Friendly game-store regular** or **Focused grinder**.
- **Turn on learning mode** to see what cards mean. Click any card and a panel beside it explains its keywords in plain English, its always-on abilities, what's true of it right now (tapped, arrived this turn, its size with counters), and what it does when it attacks or blocks. Creatures on the battlefield get tags like "Flying · Deathtouch", so you don't walk into a blocker you forgot about.
- **Never miss Riker's instants.** When he casts an instant or sorcery, it fills the screen for a few seconds, says whether it was on your turn and what it targets, and then waits in a "Spells cast" strip on his side of the table. Click it to look again.
- **Your mana is tapped for you.** Say "I cast Swords to Plowshares" and the app works out which of your lands and mana rocks pay for it (basics for colors, Sol Ring for generic, creatures and Treasures last), taps them, and tells you if you can't afford it. Say what you tapped if you'd rather choose ("tapping Plains and Sol Ring"). Your lands untap when Riker passes the turn.
- **Counters are tracked on the cards:** +1/+1, -1/-1, loyalty and the rest show as badges, with each creature's current size. Hover over the card in the viewer to see it full size.
- **See what it remembers.** "What the coach remembers" shows your record, recent games and every note it has taken on your play.

## How it works

```
 You + your paper deck                     Fly.io Sprite "mtg-coach" (a persistent Linux VM)
 ┌──────────────────────┐  HTTPS   ┌─────────────────────────────────────────────────────┐
 │ Browser (laptop or   │ ───────▶ │ server.js       Node, zero dependencies             │
 │ phone at the table)  │ ◀─────── │ ├ agent.js      Riker: Claude + 30 game tools ──────┼─▶ Sprites gateway ─▶ Anthropic connector ─▶ Claude
 │  chat, board, cards  │          │ ├ coach.js      the private coach ──────────────────┼─▶      ″          ─▶ Anthropic connector
 │  mic + speakers      │          │ ├ voice.js      speech in and out ──────────────────┼─▶      ″          ─▶ Deepgram connector (Nova-3, Aura-2)
 └──────────────────────┘          │ ├ game.js       engine for the agent's cards        │
                                   │ ├ cards.js      card text + images ─────────────────┼─▶ Scryfall
                                   │ ├ rules.js      rules search by meaning ────────────┼─▶      ″          ─▶ Pinecone connector
                                   │ └ profile.js    the coach's notes on you            │
                                   │                                                     │
                                   │ data/  games/  profile.json  cards.json  tts/       │ ← survives sleep
                                   └─────────────────────────────────────────────────────┘
```

**Claude decides and talks. The Sprite keeps score, enforces the rules and remembers.**

- **The engine is the source of truth.** Claude can't draw, play or move a card except through a tool (`play_land`, `cast_spell`, `attack`, `reveal_until`, …). The engine rejects anything illegal, like a second land drop, a spell it can't pay for, or an attack with a summoning-sick creature, and Claude reads the error and corrects itself. It can't cheat or lose track of its hand.
- **Paper on your side, digital on its side.** A full Commander rules engine takes years (see Forge or XMage), so this project doesn't try to build one. You narrate your side, the agent records it, and you can correct it in chat like you would a friend.
- **Hidden information stays hidden.** Riker's instructions never include your hand, and the coach never uses Riker's hidden cards. Each gets its own view of the game.
- **Each character has a voice.** On the Sprite, Deepgram Aura-2 does the speaking: Zeus for Riker, Atlas for the uncle, Harmonia for the coach. Run locally with an ElevenLabs key and it uses ElevenLabs instead.

## Why a Sprite

- **It remembers you.** The coach's notebook (`data/profile.json`) and every game sit on the Sprite's disk and grow game after game. A stateless chatbot can't notice that you've made the same misplay three games in a row.
- **Nothing gets lost.** The game is saved after every message, so you can close the laptop mid-game and pick it up tomorrow. The Sprite sleeps when nobody's playing and wakes up with everything where you left it.
- **No API keys on the machine.** Every outside service goes through **Sprites connectors**:
  - **Anthropic:** every Claude call, for both Riker and the coach.
  - **Deepgram:** listening (`/v1/listen`, Nova-3 with card-name keyterms) and speaking (`/v1/speak`, Aura-2).
  - **Pinecone:** the Comprehensive Rules, one document per rule and glossary entry, embedded by Pinecone itself (llama-text-embed-v2) and searched by meaning.
  - **ElevenLabs** (a custom connector): character voices. Fly's built-in ElevenLabs connector is for voice agents, so a custom one carries text-to-speech.

  The Sprite calls `https://api.sprites.dev/v1/gateway/<provider>/<connection>/…` with no auth header, and the gateway adds the key. The app finds both connectors by itself from `/v1/gateway/list`.
- **A passcode keeps strangers off your credits.** Set `APP_PASSCODE` and the API refuses anyone without it.

---

## Run it on a Sprite

You need a Fly.io account and an Anthropic API key. For voice, a Deepgram key (and optionally ElevenLabs); for rulings, a free Pinecone key.

**1. Create the Sprite** (on your computer)

```bash
curl -fsSL https://sprites.dev/install.sh | sh
sprite login
sprite create mtg-coach
sprite use mtg-coach
```

**2. Add the connectors** (Fly.io dashboard → your org → **Connectors**)

- **Anthropic:** add a connection and paste your API key.
- **Deepgram:** add a connection and paste a project key from console.deepgram.com.
- **Pinecone:** add a connection and paste an API key from app.pinecone.io.
- **ElevenLabs (optional):** add a **Custom API** connection: base URL `https://api.elevenlabs.io`, authentication **Custom header** `xi-api-key`, your key. Then put its gateway URL in `.env` as `ELEVENLABS_BASE_URL=…`.

On each one, open **Access Configuration** and set **Name Prefix** to `mtg-`. Connectors refuse every Sprite until you do.

**3. Clone and check** (inside the Sprite)

```bash
sprite console
git clone https://github.com/<you>/mtg-coach && cd mtg-coach
npm test              # offline tests with a mock model
npm run check-llm     # a real Claude call through the connector
npm run check-voice   # Deepgram speaks a line, then transcribes it
```

If a check fails, it prints what it can see on the gateway. A missing Name Prefix is the usual cause.

**4. Load the rules into Pinecone** (once; about a minute)

```bash
npm run load-rules    # downloads the newest Comprehensive Rules, creates the index, uploads, tests
npm run check-rules   # a few rules questions and what comes back
```

**5. Set a passcode and run it as a Service** (still inside the Sprite)

```bash
echo "APP_PASSCODE=pick-something" >> .env
sprite-env services create mtg-coach --cmd node --args "$PWD/server.js"
```

A Service starts again whenever the Sprite wakes. After pulling new code, run `sprite-env services restart mtg-coach`.

**6. Open it** (back on your computer)

```bash
sprite info                               # shows the URL
sprite config update --url-auth public    # lets a browser open it; the passcode still protects it
sprite checkpoint create --comment "working"
```

### Playing tips

- **Say what you do, in table talk:** "Island, cast Arcane Signet", "I attack Riker with Talrand", "no blocks". Mention cost reductions, X and free casts ("Hydroid Krasis for X equals 4", "cascading into it for free") so the mana comes out right. Then say "go" or press **Pass the turn**. In hands-free, Enter or a mic click sends what it has gathered so far.
- **Ask questions:** **Coach me** asks the coach about your options (with your hand, if you've entered it). **Why that play?** asks Riker to explain his last move.
- **Correct it when it's wrong:** "that creature is summoning sick". It fixes the board and carries on.
- **Bring your decks:** in Moxfield, choose **Export → Copy plain text** and paste it in. Decks are saved for next time unless you untick the box.

### Developing

- **Locally:** put `ANTHROPIC_API_KEY` (plus `DEEPGRAM_API_KEY` and optionally `ELEVENLABS_API_KEY`) in `.env`, run `npm start`, and open <http://localhost:8080>.
- **Without spending tokens:** `MOCK_LLM=1 npm start` uses a scripted fake model.
- **Tests:** `npm test` (offline, no network).
- **Recasting voices:** set `DEEPGRAM_VOICE_OPPONENT` / `DEEPGRAM_VOICE_COACH` (any `aura-2-*-en` voice), or `VOICE_OPPONENT_ID` / `VOICE_COACH_ID` for ElevenLabs.
- **Rules locally:** put `PINECONE_API_KEY` in `.env`. Without Pinecone, rules lookups fall back to keyword search over `data/rules.txt`.

## Known limits

- Claude acts as the rules judge, grounded by the rules it finds in Pinecone, but it can still be wrong about complicated interactions. Correct it in chat.
- 1v1 only.
- It only knows your side of the table from what you tell it. Narrate as you play.
- Tapping your mana is a best guess from each card's text. Mana with strings attached ("spend this mana only on…") is used last and flagged, and pain lands are noted but not taken off your life. Say what you tapped when it matters.
- Fly's ElevenLabs connector is for ElevenLabs voice agents and doesn't allow text-to-speech, so ElevenLabs voices only work locally with your own key.

## Project layout

```
server.js            HTTP server + API, background agent runs, passcode
src/agent.js         Riker: Claude tool-use loop, history trimming, coach/opponent split
src/coach.js         the private coach (sees your hand, never Riker's)
src/prompts.js       rules prompt, personalities, coaching levels
src/tools.js         tool schemas + dispatch
src/game.js          engine: zones, turns, mana, combat checks, per-viewer snapshots
src/mana.js          what each card taps for, and which sources pay a cost
src/voice.js         Deepgram listening + speaking, ElevenLabs, voice casting
src/gateway.js       finds connectors on the Sprites gateway
src/llm.js           Anthropic Messages API (connector, or a key locally)
src/deck.js          decklist parser
src/cards.js         Scryfall lookup + disk cache
src/rules.js         Comprehensive Rules: Pinecone search, keyword fallback
src/pinecone.js      Pinecone documents API (connector, or a key locally)
src/rules-download.js  finds and downloads the newest rules
src/profile.js       long-term memory of the player
scripts/             check-llm, check-voice, fetch-rules, load-rules (+ check-rules)
public/              UI (vanilla HTML/CSS/JS, bundled OFL fonts)
data/                everything persistent (gitignored)
```

---

Card data and images come from [Scryfall](https://scryfall.com). This is an unofficial fan project. Magic: The Gathering is © Wizards of the Coast. Star Trek and Commander Riker are © Paramount; the Riker personality is an affectionate homage. Neither company produced or endorsed this project. Fonts: Oxanium, Exo 2 and Noto Sans Runic, under the SIL Open Font License.
