// Betta under Node: the web app with plain files in
// data/ (src/storage/files.js). The same app runs on Cloudflare from
// worker/index.js. Zero dependencies: Node's http module + fetch.
//
// Without Google sign-in set up it plays for one local player, from this
// computer only.
import http from 'node:http';
import { isMain } from './src/cli.js';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { ROOT, loadEnv } from './src/store.js';

// SKIP_DOTENV: run with only the environment you give it (the tests do).
if (!process.env.SKIP_DOTENV) loadEnv();

const { CardDB } = await import('./src/cards.js');
const { Rules } = await import('./src/rules.js');
const { makeLLM } = await import('./src/llm.js');
const { makeVoice } = await import('./src/voice.js');
const { makePinecone } = await import('./src/pinecone.js');
const { makeAuth } = await import('./src/auth.js');
const { Users } = await import('./src/users.js');
const { Usage } = await import('./src/usage.js');
const { FileStore } = await import('./src/storage/files.js');
const { Seat, SECURITY } = await import('./src/web/seat.js');
const { createApp } = await import('./src/web/app.js');

const PORT = Number(process.env.PORT || 8080);
const PUBLIC = path.join(ROOT, 'public');

const store = new FileStore();
const users = new Users(store);
const usage = new Usage(store);
const auth = makeAuth();
const cards = new CardDB();
const rules = new Rules(undefined, { pinecone: makePinecone() });
const voice = makeVoice();
const sharedLLM = process.env.MOCK_LLM ? null : makeLLM();

if (!auth.enabled) {
  console.log('Google sign-in is not set up (GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, PUBLIC_URL), so this runs for one local player, from localhost only.');
}

// One seat per player, in memory. Background work just runs.
const seats = new Map();
async function seatFor(user) {
  let entry = seats.get(user.id);
  if (!entry) {
    const seat = new Seat({
      user,
      store,
      users,
      usage,
      cards,
      rules,
      voice,
      makeLLM: (getGame) => sharedLLM || makeLLM({ getGame }),
      // After the response goes out, like the Durable Object's alarm.
      schedule: (task) => {
        setImmediate(task);
      },
    });
    entry = { seat, ready: seat.load() };
    seats.set(user.id, entry);
  }
  await entry.ready;
  const { seat } = entry;
  return {
    fetch: async (request, u) => {
      const res = await seat.handle(request, u);
      if (seat.deleted) seats.delete(user.id);
      return res;
    },
  };
}

// Seats nobody has used for a while are let go (their games are on disk).
setInterval(() => {
  for (const [id, { seat }] of seats) if (!seat.busy && Date.now() - seat.lastUsed > 2 * 3600_000) seats.delete(id);
}, 10 * 60_000).unref();

// Local play only answers on this machine, so a server that's reachable from
// the internet can't be played on your account by accident.
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const localAllowed = (request) => process.env.ALLOW_LOCAL_MODE === '1' || LOCAL_HOSTS.has(new URL(request.url).hostname.toLowerCase());

const app = createApp({ auth, users, usage, seatFor, localAllowed });

// ---------- Node ⇄ web Request/Response ----------
function toRequest(req) {
  const url = `http://${req.headers.host || 'localhost'}${req.url}`;
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (Array.isArray(v)) for (const x of v) headers.append(k, x);
    else if (v !== undefined) headers.set(k, v);
  }
  const init = { method: req.method, headers };
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    init.body = Readable.toWeb(req);
    init.duplex = 'half';
  }
  return new Request(url, init);
}

async function sendResponse(res, response) {
  const headers = {};
  response.headers.forEach((v, k) => {
    if (k !== 'set-cookie') headers[k] = v;
  });
  const cookies = response.headers.getSetCookie?.() || [];
  if (cookies.length) headers['set-cookie'] = cookies;
  res.writeHead(response.status, headers);
  res.end(response.body ? Buffer.from(await response.arrayBuffer()) : undefined);
}

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8' };

function serveStatic(res, pathname) {
  const name = pathname === '/' ? 'index.html' : pathname === '/privacy' || pathname === '/admin' ? `${pathname}.html` : pathname;
  const file = path.normalize(path.join(PUBLIC, name));
  const notFound = () => {
    res.writeHead(404, { 'content-type': 'text/plain', ...SECURITY });
    res.end('Not found');
  };
  // _headers is Cloudflare's config for these files, not a page.
  if (!file.startsWith(PUBLIC) || path.basename(file).startsWith('_') || !fs.existsSync(file) || fs.statSync(file).isDirectory()) return notFound();
  const cache = pathname.startsWith('/fonts/') ? 'public, max-age=604800' : 'no-store';
  res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'cache-control': cache, ...SECURITY });
  res.end(fs.readFileSync(file));
}

export async function handleRequest(req, res) {
  const pathname = new URL(req.url, 'http://localhost').pathname;
  try {
    if (pathname.startsWith('/api/') || pathname.startsWith('/auth/')) return await sendResponse(res, await app.fetch(toRequest(req)));
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'content-type': 'text/plain', ...SECURITY });
      return res.end('Method not allowed');
    }
    return serveStatic(res, pathname);
  } catch (e) {
    console.error(e);
    if (!res.headersSent) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
  }
}

export const server = http.createServer(handleRequest);

if (isMain(import.meta.url)) {
  server.listen(PORT, () => {
    console.log(`Betta listening on :${PORT} — LLM: ${sharedLLM?.mode || 'mock'}, ${auth.enabled ? 'Google sign-in on' : 'local play only'}, rules ${rules.loaded ? 'loaded' : 'not loaded'}, ${Object.keys(cards.cards).length} cards cached`);
  });

  // Save the spending ledger on the way out.
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => {
      store.saveUsage();
      process.exit(0);
    });
  }
}
