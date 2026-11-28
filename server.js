// MTG Coach — HTTP server. Runs on a Fly.io Sprite on port 8080.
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
const { makeLLM } = await import('./src/llm.js');

const PORT = Number(process.env.PORT || 8080);
const PASSCODE = process.env.APP_PASSCODE || '';
const PUBLIC = path.join(ROOT, 'public');

const cards = new CardDB();
const rules = new Rules();
const profile = new Profile();
let current = loadCurrent();
const llm = makeLLM({ getGame: () => current });
let busy = false;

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
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };

function send(res, status, body, type = 'application/json') {
  const data = type === 'application/json' ? JSON.stringify(body) : body;
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(data);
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
  send(res, 200, fs.readFileSync(file), TYPES[path.extname(file)] || 'application/octet-stream');
}

function slug(s) {
  return String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'deck';
}

async function withAgent(res, fn) {
  if (busy) return send(res, 409, { error: 'The agent is still thinking about the last message.' });
  busy = true;
  try {
    const result = await fn();
    saveGame(current);
    send(res, 200, { ...result, view: current.publicView() });
  } catch (e) {
    console.error(e);
    if (current) {
      current.s.transcript.push({ role: 'system', text: `Agent error: ${e.message}`, ts: Date.now() });
      saveGame(current);
    }
    send(res, 500, { error: e.message, view: current?.publicView() });
  } finally {
    busy = false;
  }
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

  'GET /api/game': async (req, url) => (current ? current.publicView({ reveal: url.searchParams.get('reveal') === '1' }) : null),

  'GET /api/profile': async () => profile.d,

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

  await withAgent(res, () => runAgent(ctx(), intro));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const key = `${req.method} ${url.pathname}`;
  try {
    if (url.pathname.startsWith('/api/')) {
      if (PASSCODE && req.headers['x-passcode'] !== PASSCODE) return send(res, 401, { error: 'Passcode required' });
      const body = req.method === 'POST' ? await readBody(req) : {};

      if (key === 'POST /api/game') return await newGame(res, body);
      if (key === 'POST /api/message') {
        if (!current) return send(res, 400, { error: 'Start a game first.' });
        const text = String(body.text || '').trim().slice(0, 4000);
        if (!text) return send(res, 400, { error: 'Say something.' });
        current.s.transcript.push({ role: 'user', text, ts: Date.now() });
        return await withAgent(res, () => runAgent(ctx(), `${current.s.playerName}: ${text}`));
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
  console.log(`MTG Coach listening on :${PORT} — LLM: ${llm.mode}, rules ${rules.loaded ? 'loaded' : 'not loaded'}, ${Object.keys(cards.cards).length} cards cached`);
});
