# Commander Commander Commander

*Commander (his rank) · Commander (the Magic format) · commander (the one calling the shots): a commander for your Commander games, holding the rank of Commander.*

**A Commander sparring partner that plays your real decks, coaches you as you go, and remembers how you play from one game to the next. It runs on its own Fly.io Sprite.**

Hand the agent one of your Commander decks. Shuffle up another one in paper. You call out your plays, and the agent plays its deck: it shuffles, draws, keeps its hand hidden, pays its mana, attacks, and asks you how you block. When you ask, or when you make a real mistake, a coach voice explains the better line. Over time it builds notes on your habits ("taps out on their own turn while holding instants"), and it checks whether you're getting better.

Built for [Fly.io Hacksgiving 2026](https://fly.io/hacksgiving/).

---

## How it works

```
 You + your paper deck                      Fly.io Sprite "mtg-coach"  (persistent Linux VM)
 ┌─────────────────────┐   HTTPS :8080   ┌──────────────────────────────────────────────────┐
 │ Browser / phone     │ ──────────────▶ │ server.js           Node, zero dependencies      │
 │  chat + board view  │ ◀────────────── │  ├─ agent.js        Claude tool-use loop ────────┼──▶ Sprites gateway ──▶ Anthropic connector ──▶ Claude
 │  voice input (mic)  │                 │  ├─ tools.js        25 tools: cast, attack, …    │      (no API key on the Sprite)
 └─────────────────────┘                 │  ├─ game.js         engine for the agent's cards │
                                         │  ├─ cards.js        Oracle text cache ───────────┼──▶ api.scryfall.com
                                         │  ├─ rules.js        Comprehensive Rules search   │
                                         │  └─ profile.js      coach's memory of you        │
                                         │                                                  │
                                         │  data/  games/*.json  profile.json  cards.json   │  ← survives sleep
                                         └──────────────────────────────────────────────────┘
```

**Design choices**

- **Paper on your side, digital on the agent's side.** Writing a full Commander rules engine takes years (look at Forge or XMage). This project doesn't try. You play your real cards and narrate. The agent's deck lives in a small engine (`game.js`) that it controls through tools. Claude acts as the rules judge, and you can correct it in chat.
- **The engine is the source of truth.** Claude can't draw, play or move a card without calling a tool. That keeps it from forgetting its own hand, casting spells it can't afford, or attacking with a summoning-sick creature. Mistakes come back to it as tool errors, and it corrects itself.
- **Coaching is fair.** The coach only uses public information plus whatever you tell it about your hand. It never uses its own hidden cards to advise you. Coach notes appear in a separate, styled voice.
- **Why Sprites.** The Sprite is a persistent computer, so the coach's notebook (`data/profile.json`) and every game log stay on disk across sleep and grow with each game. A stateless chatbot can't notice that you've misplayed the same way three games in a row.
- **Connector.** Every Claude call goes through the Sprites **Anthropic connector**. The Sprite calls `https://api.sprites.dev/v1/gateway/anthropic/<connection>/v1/messages` with no auth header, and the gateway adds the key. The app finds the connector by itself from `/v1/gateway/list`.

---

## Run it on a Sprite (about 30 minutes)

You need a Fly.io account and an Anthropic API key.

**1. Install the Sprites CLI and create the Sprite** (on your Mac)

```bash
curl -fsSL https://sprites.dev/install.sh | sh
sprite login
sprite create mtg-coach
sprite use mtg-coach
```

**2. Add the Anthropic connector** (Fly.io dashboard)

Go to your org, then **Connectors → Add connection → Anthropic**, and paste your API key there. This is the only place the key ever goes. Then, in the connector's **Access Configuration**, set **Name Prefix** to `mtg-` so the `mtg-coach` Sprite can use it. Connectors deny every Sprite by default.

**3. Push this code to GitHub** (you need the link for the submission anyway)

```bash
cd mtg-coach
git init && git add . && git commit -m "Commander Commander Commander starter"
gh repo create mtg-coach --public --source=. --push
```

**4. Clone it on the Sprite and check everything**

```bash
sprite console                     # now you're inside the Sprite
git clone https://github.com/<you>/mtg-coach && cd mtg-coach
node --version                     # needs 18+
npm test                           # offline tests, mock model
npm run check-llm                  # real call through the connector → "Ready to shuffle up."
```

If `check-llm` fails, it prints a hint. You can also run `curl -s https://api.sprites.dev/v1/gateway/list` to see what the Sprite can reach. If the connector's base URL already ends in `/v1`, put `ANTHROPIC_MESSAGES_PATH=/messages` in `.env`.

**5. (Recommended) Turn on rules lookups**

Get the current Comprehensive Rules `.txt` link from <https://magic.wizards.com/en/rules>, then run:

```bash
npm run fetch-rules -- "<that url>"
```

**6. Set a passcode, then run the app as a Service** (still inside the Sprite)

```bash
cp .env.example .env
echo "APP_PASSCODE=pick-something" >> .env
sprite-env services create mtg-coach --cmd node --args "$PWD/server.js"
```

A Service restarts by itself whenever the Sprite wakes up. Run `sprite-env services --help` to see how to restart or remove it after you change code.

**7. Open it** (back on your Mac)

```bash
sprite info                               # shows the Sprite's URL
sprite config update --url-auth public    # so your browser can open it; the passcode protects it
sprite checkpoint create --comment "first working version"
```

### Developing

- **On the Sprite:** Claude Code comes preinstalled. Run `sprite console`, `cd mtg-coach`, then `claude`. `CLAUDE.md` gives it the context.
- **Locally:** `ANTHROPIC_API_KEY=sk-ant-… npm start`, then open <http://localhost:8080>
- **Offline:** `MOCK_LLM=1 npm start` uses a scripted fake model, which is handy for UI work.
- **Tests:** `npm test`

### Getting decks in

In Moxfield, open a deck and choose **Export → Copy plain text** (the MTGA or MTGO formats work too), then paste it into the setup screen. The app finds the commander from a `Commander` section, a `*CMDR*` marker, or an MTGO-style sideboard. Otherwise, type it in the commander box. Tick **Save these decks** to reuse them later.

---

## Weekend plan (deadline: Sun Nov 29, 11:59pm PST)

| When | Goal | Done when |
|---|---|---|
| **Fri night** | Steps 1–7 above. Play 3–4 turns with a real deck. | You've listed every place it got confused. |
| **Sat morning** | Fix the top failure modes in the prompt (`src/prompts.js`) and tools. Likely issues: forgetting to record your plays, mana math, bad attacks. | It plays 5 turns without you correcting it more than once or twice. |
| **Sat afternoon** | Play a full game through `end_game`, then start a second game. | In game 2 the coach mentions a note from game 1. **This is the demo's best moment.** |
| **Sat evening** | Pick **one** stretch goal (see below). | It works in the UI. |
| **Sun morning** | Polish this README. Record a 60–90s demo: setup → a couple of turns → a coach note → the "What it knows about you" panel. | Video exported. |
| **Sun afternoon** | Post the demo on X, Bluesky, LinkedIn or Reddit, tagging **@flydotio**. Submit the form with the code link, the demo link and the description below. | Submitted, with time to spare before midnight. |

**Stretch goals** (each one uses another partner connector):

- **Pinecone:** move `rules.js` to vector search over the Comprehensive Rules and card rulings.
- **Voice:** use Deepgram (speech-to-text) and ElevenLabs (a voice for the agent), so it talks back across the table.
- **Apify:** import a deck straight from a Moxfield URL.
- **Weird Uncle Award bait:** the "weird uncle" personality is already in `src/prompts.js`. Lean into it.

**Submission description (draft):**
> Commander Commander Commander is a personal Magic: The Gathering sparring partner that runs on a Fly.io Sprite. It plays one of your real Commander decks against you while you play another in paper, coaches you as you go, and keeps a notebook of your habits on the Sprite's disk, so it gets to know your play across games. Claude calls go through the Sprites Anthropic connector.

---

## Known limits

- Claude acts as the rules judge, so it will sometimes be wrong. Correct it in chat ("that creature is summoning sick").
- It's 1v1 only.
- It only knows about your side of the table from what you tell it. Narrate as you play.
- The UI shows card text, not images.

## Project layout

```
server.js          HTTP server + API (port 8080)
src/agent.js       Claude tool-use loop, history trimming, coach/opponent split
src/prompts.js     system prompt, personalities, coaching levels
src/tools.js       tool schemas + dispatch
src/game.js        engine: agent zones, turns, mana sources, combat checks, snapshots
src/deck.js        decklist parser (Moxfield / MTGA / MTGO / Archidekt)
src/cards.js       Scryfall lookup + disk cache
src/rules.js       Comprehensive Rules keyword search
src/profile.js     long-term memory of the player
src/llm.js         Anthropic Messages API via the Sprites connector
src/mock-llm.js    scripted model for offline testing
public/            UI (vanilla HTML/CSS/JS)
data/              everything persistent (gitignored)
```

---

Card data comes from [Scryfall](https://scryfall.com). This is an unofficial fan project. Magic: The Gathering is © Wizards of the Coast, and this project is not produced by or endorsed by Wizards.
