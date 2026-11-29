// Commander Commander Commander: HTTP server. Runs on a Fly.io Sprite on port 8080.
// Zero dependencies: Node's http module + fetch.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { randomInt } from 'node:crypto';
import { ROOT, dataPath, readJSON, writeJSON, loadEnv } from './src/store.js';

loadEnv();

const { CardDB } = await import('./src/cards.js');
const { Rules } = await import('./src/rules.js');
const { Profile } = await import('./src/profile.js');
const { Game } = await import('./src/game.js');
const { parseDecklist } = await import('./src/deck.js');
const { runAgent } = await import('./src/agent.js');
const { askCoach } = await import('./src/coach.js');
const { makeLLM } = await import('./src/llm.js');
const { makeVoice, keytermsFor } = await import('./src/voice.js');

const PORT = Number(process.env.PORT || 8080);
const PASSCODE = process.env.APP_PASSCODE || '';
const PUBLIC = path.join(ROOT, 'public');

const cards = new CardDB();
const { makePinecone } = await import('./src/pinecone.js');
const rules = new Rules(undefined, { pinecone: makePinecone() });
const profile = new Profile();
let current = loadCurrent();
// Games saved before card images existed: fetch the images in the background.
if (current) cards.ensure(current.allNames()).catch(() => {});
const llm = makeLLM({ getGame: () => current });
const voice = makeVoice();
let busy = false;
let progressFrom = 0; // log index where the current agent run started

function loadCurrent() {
  const ref = readJSON(dataPath('current.json'), null);
  if (!ref) return null;
  const s = readJSON(dataPath('games', `${ref.id}.json`), null);
  return s ? new Game(s, cards) : null;
}

function saveGame(g) {
  writeJSON(dataPath('games', `${g.s.id}.json`), g.s);
  writeJSON(dataPath('current.json'), { id: g.s.id });
}

const ctx = () => ({ game: current, cards, rules, profile, llm });

// ---------- http helpers ----------
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8' };

function send(res, status, body, type = 'application/json') {
  const data = type === 'application/json' ? JSON.stringify(body) : body;
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(data);
}

async function readRaw(req, limit) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw Object.assign(new Error('Request too large'), { status: 413 });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readBody(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 2_000_000) throw Object.assign(new Error('Request too large'), { status: 413 });
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? JSON.parse(raw) : {};
}

function serveStatic(req, res, pathname) {
  const file = path.normalize(path.join(PUBLIC, pathname === '/' ? 'index.html' : pathname));
  if (!file.startsWith(PUBLIC) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) return send(res, 404, 'Not found', 'text/plain');
  if (pathname.startsWith('/fonts/')) {
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'cache-control': 'public, max-age=604800' });
    return res.end(fs.readFileSync(file));
  }
  send(res, 200, fs.readFileSync(file), TYPES[path.extname(file)] || 'application/octet-stream');
}

function slug(s) {
  return String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'deck';
}

// What the browser polls: the public game view, plus whether the agent is
// mid-turn and what it has done so far this turn.
function viewPayload({ reveal = false } = {}) {
  if (!current) return null;
  return {
    ...current.publicView({ reveal }),
    busy,
    progress: busy ? current.s.log.slice(progressFrom).map((l) => l.text) : [],
  };
}

// Run the agent in the background so a slow turn never holds an HTTP request
// open (the Sprite's proxy, or the browser, may give up on long requests).
// Progress is saved after every step; the UI polls GET /api/game.
function inBackground(label, task) {
  const g = current;
  busy = true;
  progressFrom = g.s.log.length;
  saveGame(g);
  (async () => {
    try {
      await task(g);
    } catch (e) {
      console.error(`[${label}] failed:`, e.message);
      g.s.transcript.push({ role: 'system', text: `${label === 'coach' ? 'Coach' : 'Agent'} error: ${e.message}`, ts: Date.now() });
    } finally {
      busy = false;
      saveGame(g);
    }
  })();
}

function startRun(text) {
  inBackground('agent', (g) => runAgent({ ...ctx(), onStep: () => saveGame(g) }, text));
}

// ---------- routes ----------
const routes = {
  'GET /api/status': async () => ({
    llm: llm.mode,
    model: process.env.MODEL || 'claude-sonnet-5-5',
    rulesLoaded: rules.loaded,
    cardsCached: Object.keys(cards.cards).length,
    hasGame: !!current,
    busy,
  }),

  'GET /api/game': async (req, url) => viewPayload({ reveal: url.searchParams.get('reveal') === '1' }),

  'GET /api/profile': async () => profile.d,

  'GET /api/voice': async () => voice.status(),

  'GET /api/decks': async () => {
    const dir = dataPath('decks');
    if (!fs.existsSync(dir)) return [];
    return fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.txt'))
      .map((f) => ({ id: f.replace(/\.txt$/, ''), text: fs.readFileSync(path.join(dir, f), 'utf8') }));
  },

  'POST /api/decks': async (req, url, body) => {
    if (!body.name || !body.text) throw Object.assign(new Error('name and text are required'), { status: 400 });
    const file = dataPath('decks', `${slug(body.name)}.txt`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body.text);
    return { id: slug(body.name) };
  },

  'POST /api/parse-deck': async (req, url, body) => parseDecklist(body.text, body.commander),
};

async function newGame(res, body) {
  if (busy) return send(res, 409, { error: 'The agent is still thinking — try again in a moment.' });
  const agentDeck = parseDecklist(body.agentDeck, body.agentCommander);
  const humanDeck = body.humanDeck || body.humanCommander ? parseDecklist(body.humanDeck || '', body.humanCommander) : { cards: [], commanders: [] };
  if (!agentDeck.cards.length) return send(res, 400, { error: "The agent's decklist is empty." });
  if (!agentDeck.commanders.length) return send(res, 400, { error: "Couldn't find the agent deck's commander. Add a \"Commander\" section to the list or fill in the commander field." });

  const names = [...agentDeck.commanders, ...agentDeck.cards.map((c) => c.name), ...humanDeck.commanders, ...humanDeck.cards.map((c) => c.name)];
  const { notFound } = await cards.ensure(names);

  const firstPlayer = body.firstPlayer === 'random' ? (randomInt(2) ? 'agent' : 'human') : body.firstPlayer === 'agent' ? 'agent' : 'human';
  const playerName = (body.playerName || 'Player').trim().slice(0, 40);
  current = Game.create(
    {
      agentDeck,
      humanDeck,
      playerName,
      coaching: body.coaching,
      persona: body.persona,
      firstPlayer,
      agentDeckName: body.agentDeckName,
      humanDeckName: body.humanDeckName,
    },
    cards,
  );
  current.s.transcript.push({
    role: 'system',
    text: `New game: ${current.s.agent.deckName} (agent) vs ${current.s.human.deckName || playerName}. ${firstPlayer === 'agent' ? 'The agent goes first.' : `${playerName} goes first.`}${[...agentDeck.warnings].map((w) => ` Agent deck: ${w}`).join('')}${notFound.length ? ` Unknown cards: ${notFound.join(', ')}.` : ''}`,
    ts: Date.now(),
  });

  const intro = [
    `New game against ${playerName}. You've shuffled and drawn your opening 7 (see game_state).`,
    'First decide whether to keep: in Commander, keep hands with 3–4 lands and something to do early. If you mulligan, use the mulligan tool (and put_on_bottom if it tells you to).',
    firstPlayer === 'agent'
      ? 'You go first: after keeping, call start_my_turn and play turn 1, then end_my_turn.'
      : `${playerName} goes first. Greet them in one or two sentences and tell them to take their turn.`,
    notFound.length ? `These cards weren't found in the card database, so ask about them if they matter: ${notFound.join(', ')}.` : '',
  ]
    .filter(Boolean)
    .join(' ');

  startRun(intro);
  send(res, 202, { view: viewPayload() });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const key = `${req.method} ${url.pathname}`;
  try {
    if (url.pathname.startsWith('/api/')) {
      if (PASSCODE && req.headers['x-passcode'] !== PASSCODE) return send(res, 401, { error: 'Passcode required' });

      // Voice: raw audio in, text out (Deepgram).
      if (key === 'POST /api/listen') {
        const audio = await readRaw(req, 15_000_000);
        if (!audio.length) return send(res, 400, { error: 'No audio received.' });
        let text = '';
        try {
          text = await voice.listen(audio, req.headers['content-type'], keytermsFor(current));
        } catch (e) {
          // A blip of noise can't be decoded: that's "heard nothing", not an error.
          if (!/returned 400/.test(e.message) || !/corrupt|unsupported|no audio/i.test(e.message)) throw e;
          console.log(`[voice] unreadable clip (${audio.length} bytes, ${req.headers['content-type']}), ignored`);
        }
        console.log(`[voice] heard: ${text || '(nothing)'}`);
        return send(res, 200, { text });
      }

      const body = req.method === 'POST' ? await readBody(req) : {};

      // Voice: text in, mp3 out (ElevenLabs, or Deepgram as a fallback).
      if (key === 'POST /api/speak') {
        const audio = await voice.speak(String(body.text || ''), { persona: current?.s.persona, role: body.role === 'coach' ? 'coach' : 'opponent' });
        res.writeHead(200, { 'content-type': 'audio/mpeg', 'cache-control': 'no-store' });
        return res.end(audio);
      }

      if (key === 'POST /api/game') return await newGame(res, body);
      if (key === 'POST /api/message') {
        if (!current) return send(res, 400, { error: 'Start a game first.' });
        if (busy) return send(res, 409, { error: 'The agent is still working on the last message.', view: viewPayload() });
        const text = String(body.text || '').trim().slice(0, 4000);
        if (!text) return send(res, 400, { error: 'Say something.' });
        current.s.transcript.push({ role: 'user', text, ts: Date.now() });
        console.log(`[${current.s.playerName}] ${text}`);
        const spoken = body.voice
          ? '\n\n(The player is playing by voice, and what you say is read aloud. Keep it to one or two short spoken sentences: no lists, card ids, or mana symbols. Still say clearly what you need from them.)'
          : '';
        startRun(`${current.s.playerName}: ${text}${spoken}`);
        return send(res, 202, { view: viewPayload() });
      }

      // Your hand: stored for the private coach only. The opponent agent's
      // snapshot and messages never include it.
      if (key === 'POST /api/hand') {
        if (!current) return send(res, 400, { error: 'Start a game first.' });
        const names = Array.isArray(body.hand) ? body.hand.slice(0, 30) : [];
        const canonical = [];
        for (const n of names) canonical.push((await cards.lookup(String(n)))?.name || String(n).trim());
        current.setPrivateHand(canonical);
        saveGame(current);
        return send(res, 200, { view: viewPayload() });
      }
      if (key === 'POST /api/coach') {
        if (!current) return send(res, 400, { error: 'Start a game first.' });
        if (busy) return send(res, 409, { error: 'Still working on the last message.', view: viewPayload() });
        const question = String(body.question || '').trim().slice(0, 1000);
        const hand = current.s.human.privateHand || [];
        current.s.transcript.push({
          role: 'user',
          private: true,
          text: `${question || 'What are my options?'}${hand.length ? `\n(Hand: ${hand.join(', ')})` : ''}`,
          ts: Date.now(),
        });
        console.log(`[${current.s.playerName} → coach] ${question || '(options?)'} | hand: ${hand.join(', ') || '(none)'}`);
        const asked = question || 'What are my best options right now? Compare the alternatives and recommend one.';
        const spokenQ = body.voice ? `${asked}\n\n(Your answer is read aloud: 3–4 short spoken sentences. Recommend one line and why, then mention the best alternative. No bullets or symbols.)` : asked;
        inBackground('coach', () => askCoach(ctx(), spokenQ, { rulesQuery: question }));
        return send(res, 202, { view: viewPayload() });
      }

      const route = routes[key];
      if (!route) return send(res, 404, { error: 'Not found' });
      return send(res, 200, await route(req, url, body));
    }
    if (req.method !== 'GET') return send(res, 405, 'Method not allowed', 'text/plain');
    return serveStatic(req, res, url.pathname);
  } catch (e) {
    console.error(e);
    send(res, e.status || 500, { error: e.message });
  }
});

server.listen(PORT, () => {
  console.log(`Commander Commander Commander listening on :${PORT} — LLM: ${llm.mode}, rules ${rules.loaded ? 'loaded' : 'not loaded'}, ${Object.keys(cards.cards).length} cards cached`);
});
