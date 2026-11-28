# CLAUDE.md: Commander Commander Commander (repo and Sprite: mtg-coach)

## What this is
An entry for Fly.io Hacksgiving 2026. The deadline is **Sunday Nov 29, 2026, 11:59pm PST**. The agent plays 1v1 Commander against a human who uses paper cards, coaches them, and remembers their habits across games. It runs on a Fly.io Sprite.

## Hard constraints (from the hackathon rules)
- It must run on a Sprite, and it must use at least one **Sprites connector**. Today that's the Anthropic connector: `src/llm.js` calls `https://api.sprites.dev/v1/gateway/...` with **no API key**. Never add an API key to code or to the Sprite.
- All work has to happen during Hacksgiving week (Nov 23–29).
- Keep the app **zero-dependency** (Node built-ins + `fetch`). There's no build step, so it can't break on the Sprite.

## Architecture
- `src/game.js` is the source of truth for the **agent's** cards. The player's side is whatever they've reported. Library index 0 is the top card. Card ids: `c…` for the agent's cards, `p…` for the player's, `t…` for tokens.
- `src/tools.js` holds the tool schemas and dispatch. Engine methods throw `Error`s with helpful messages, and the agent loop returns those to Claude as `is_error` tool results so it can fix its own mistakes. Prefer adding checks in the engine over adding rules to the prompt.
- `src/agent.js` runs the loop. Every player message gets a fresh `<game_state>` snapshot. Older snapshots are stripped. History is trimmed at clean boundaries. Coach text goes in `<coach>…</coach>` and is split out for the UI.
- `src/prompts.js` holds the system prompt: core rules (cached), then per-game info (decks, personality, coaching level, memory).
- `src/profile.js` is the long-term memory in `data/profile.json`. This is the "why Sprites" feature, so protect it.
- Everything persistent lives in `data/` (gitignored). Games are saved after every message.

## Commands
- `npm test` runs the offline smoke tests (mock model, no network). Run them after every change.
- `npm run check-llm` makes a real call through the connector.
- `MOCK_LLM=1 npm start` runs the UI without spending tokens.

## Priorities right now
1. Make real games reliable: fix the prompt and tools wherever Claude gets confused in play-testing.
2. Make sure `end_game` → profile → the next game uses those notes. This is the demo's centerpiece.
3. Pick one stretch goal: the Pinecone rules RAG, voice (Deepgram/ElevenLabs), or Moxfield import via Apify.
4. Polish the README and demo.

## Style
Vanilla JS (ESM), two-space indent, single quotes. Keep messages to the model short and specific. Don't add frameworks.
