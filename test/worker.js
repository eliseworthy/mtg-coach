// End-to-end test of the Cloudflare version in Cloudflare's own runtime,
// locally: `wrangler dev` with a local D1 database, R2 bucket and Durable
// Objects, and the scripted mock model (no network, no tokens).
//   npm run test:worker      (needs `npm install` first, for wrangler)
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIX = (f) => path.join(ROOT, 'test', 'fixtures', f);
const WRANGLER = path.join(ROOT, 'node_modules', '.bin', 'wrangler');
if (!fs.existsSync(WRANGLER)) {
  console.log('wrangler is not installed: run `npm install` first.');
  process.exit(1);
}

const { makeAuth } = await import('../src/auth.js');
const { userIdFor } = await import('../src/users.js');

const state = fs.mkdtempSync(path.join(os.tmpdir(), 'mtg-coach-worker-'));
const env = { ...process.env, WRANGLER_SEND_METRICS: 'false', NO_COLOR: '1' };
const wrangler = (...args) => execFileSync(WRANGLER, args, { cwd: ROOT, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const sql = (command) => JSON.parse(wrangler('d1', 'execute', 'mtg-coach', '--local', '--persist-to', state, '--json', '--command', command))[0].results;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let passed = 0;
const test = async (name, fn) => {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    console.error(`  ✗ ${name}\n    ${e.stack}`);
    process.exitCode = 1;
  }
};

console.log('cloudflare worker (local runtime)');
wrangler('d1', 'migrations', 'apply', 'mtg-coach', '--local', '--persist-to', state);

// Two players, as if they had signed in with Google.
const SECRET = 'worker-test-secret';
const pat = { id: userIdFor('pat'), email: 'pat@example.com', name: 'Pat Player' };
const owner = { id: userIdFor('own'), email: 'owner@example.com', name: 'Owner' };
for (const u of [pat, owner]) {
  sql(`INSERT INTO users (id, google_sub, email, email_verified, name, created_at) VALUES ('${u.id}', 'x', '${u.email}', 1, '${u.name}', '2026-12-20T00:00:00Z')`);
}

// A stand-in for ElevenLabs and Deepgram, so voice runs without keys or network.
const http = await import('node:http');
const voiceHits = { speak: 0, listen: 0 };
const fakeVoice = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => (body += d));
  req.on('end', () => {
    if (req.url.endsWith('/v1/voices')) return res.end(JSON.stringify({ voices: [{ voice_id: 'v1', name: 'Liam', labels: { gender: 'male', accent: 'american' } }] }));
    if (req.url.includes('/v1/text-to-speech/')) {
      voiceHits.speak++;
      res.setHeader('content-type', 'audio/mpeg');
      return res.end(Buffer.from(`MP3:${JSON.parse(body).text}`));
    }
    if (req.url.includes('/v1/listen')) {
      voiceHits.listen++;
      return res.end(JSON.stringify({ metadata: { duration: 6 }, results: { channels: [{ alternatives: [{ transcript: `I play Island (${body.length} bytes)` }] }] } }));
    }
    res.statusCode = 404;
    res.end('nope');
  });
});
await new Promise((r) => fakeVoice.listen(0, '127.0.0.1', r));
const voiceBase = `http://127.0.0.1:${fakeVoice.address().port}`;

const port = 18800 + Math.floor(Math.random() * 1000);
const base = `http://127.0.0.1:${port}`;
const vars = { MOCK_LLM: '1', CARDS_OFFLINE: '1', RULES_OFFLINE: '1', GOOGLE_CLIENT_ID: 'cid', GOOGLE_CLIENT_SECRET: 'shh', SESSION_SECRET: SECRET, ADMIN_EMAILS: 'owner@example.com', DAILY_GAMES: '1', ELEVENLABS_BASE_URL: voiceBase, DEEPGRAM_BASE_URL: voiceBase };
const child = spawn(WRANGLER, ['dev', '--local', '--infer-origin-from-routes', 'false', '--persist-to', state, '--port', String(port), '--ip', '127.0.0.1', ...Object.entries(vars).flatMap(([k, v]) => ['--var', `${k}:${v}`])], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
let log = '';
child.stdout.on('data', (d) => (log += d));
child.stderr.on('data', (d) => (log += d));

try {
  for (let i = 0; i < 300 && !/Ready on/.test(log); i++) await sleep(100);
  assert.match(log, /Ready on/, log);

  const auth = makeAuth({ clientId: 'cid', clientSecret: 'shh', publicUrl: base, secret: SECRET });
  const as = (u) => ({ cookie: auth.sessionCookie(u.id, 0).split(';')[0] });
  const get = (p, u) => fetch(base + p, { headers: u ? as(u) : {} }).then(async (r) => ({ status: r.status, data: await r.json().catch(() => null) }));
  const post = (p, b, u) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', origin: base, ...as(u) }, body: JSON.stringify(b) }).then(async (r) => ({ status: r.status, data: await r.json().catch(() => null), headers: r.headers }));
  const idle = async (u) => {
    for (let i = 0; i < 200; i++) {
      const v = (await get('/api/game', u)).data;
      if (!v?.busy) return v;
      await sleep(100);
    }
    throw new Error('the opponent never finished');
  };
  const DECKS = { agentDeck: fs.readFileSync(FIX('agent-deck.txt'), 'utf8'), humanDeck: fs.readFileSync(FIX('human-deck.txt'), 'utf8') };
  // The local runtime has no card database to fetch from, so seed the cache.
  const cards = JSON.parse(fs.readFileSync(FIX('cards.json'), 'utf8'));
  sql(`INSERT INTO cards (key, data) VALUES ${Object.entries(cards).map(([k, c]) => `('${k.replace(/'/g, "''")}', '${JSON.stringify(c).replace(/'/g, "''")}')`).join(', ')}`);

  await test('the page, its files and the privacy page are served with security headers', async () => {
    const page = await fetch(base);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Wizards of the Coast/);
    const js = await fetch(`${base}/app.js`);
    assert.equal(js.headers.get('x-frame-options'), 'DENY');
    assert.equal((await fetch(`${base}/privacy`)).status, 200);
  });

  await test('signed out: the API asks you to sign in; sign-in goes to Google', async () => {
    const me = await get('/api/me');
    assert.deepEqual([me.data.authEnabled, me.data.signedIn], [true, false]);
    assert.equal((await get('/api/game')).status, 401);
    const go = await fetch(`${base}/auth/google`, { redirect: 'manual' });
    assert.equal(go.status, 302);
    assert.match(go.headers.get('location'), /^https:\/\/accounts\.google\.com\//);
    assert.equal(new URL(go.headers.get('location')).searchParams.get('redirect_uri'), `${base}/auth/google/callback`, 'without PUBLIC_URL, sign-in comes back to this address');
    const forged = await fetch(`${base}/api/game`, { headers: { cookie: 'mtgc_session=eyJ1IjoiZzAwIn0.nope', 'x-mtgc-user': JSON.stringify(owner) } });
    assert.equal(forged.status, 401, 'a made-up session or user header gets nowhere');
  });

  let gameId;
  await test("a game: the opponent's turns run in the player's Durable Object, and everything is saved in D1", async () => {
    const me = (await get('/api/me', pat)).data;
    assert.deepEqual([me.signedIn, me.user.name, me.standing.gamesLeft], [true, 'Pat Player', 1]);
    const start = await post('/api/game', { ...DECKS, firstPlayer: 'human' }, pat);
    assert.equal(start.status, 202, JSON.stringify(start.data));
    assert.equal(start.data.view.playerName, 'Pat');
    assert.equal(start.data.view.busy, true);
    gameId = start.data.view.id;
    let v = await idle(pat);
    assert.ok(v.transcript.some((t) => t.role === 'opponent'), 'the opponent greeted');
    const turn = await post('/api/message', { text: "I'm done — passing the turn to you." }, pat);
    assert.equal(turn.status, 202, JSON.stringify(turn.data));
    v = await idle(pat);
    assert.equal(v.agent.battlefield.length, 1);
    assert.equal(v.active, 'human');
    const hand = await post('/api/hand', { hand: ['counterspell', 'Island'] }, pat);
    assert.deepEqual(hand.data.view.human.privateHand.map((c) => c.name), ['Counterspell', 'Island']);
    assert.equal((await post('/api/coach', { question: 'Should I hold up mana?' }, pat)).status, 202);
    v = await idle(pat);
    assert.equal(v.transcript.at(-1).role, 'coach');
    assert.match(v.transcript.at(-1).text, /cast Counterspell/);
    const rows = sql(`SELECT id, over, turn, opponent_deck, messages, cost, length(state) AS size FROM games WHERE user_id = '${pat.id}'`);
    assert.equal(rows.length, 1);
    assert.deepEqual([rows[0].id, rows[0].opponent_deck, rows[0].messages], [gameId, 'Omnath, Locus of Mana', 2]);
    assert.ok(rows[0].cost > 0, 'what the game cost is kept with it');
    assert.equal(sql(`SELECT game_id FROM current_games WHERE user_id = '${pat.id}'`)[0].game_id, gameId);
  });

  await test('voice: lines are spoken once and then come from R2; speech is transcribed; both are counted', async () => {
    const say = () => fetch(`${base}/api/speak`, { method: 'POST', headers: { 'content-type': 'application/json', origin: base, ...as(pat) }, body: JSON.stringify({ text: 'Your turn. {2}{G}', role: 'opponent' }) });
    const first = await say();
    assert.equal(first.status, 200, await first.clone().text());
    assert.equal(first.headers.get('content-type'), 'audio/mpeg');
    assert.equal(Buffer.from(await first.arrayBuffer()).toString(), 'MP3:Your turn. two green');
    const again = await say();
    assert.equal(Buffer.from(await again.arrayBuffer()).toString(), 'MP3:Your turn. two green');
    assert.equal(voiceHits.speak, 1, 'the second time came from the R2 cache');
    const audio = Buffer.alloc(5000, 7);
    const heard = await fetch(`${base}/api/listen`, { method: 'POST', headers: { 'content-type': 'audio/webm', origin: base, ...as(pat) }, body: audio });
    assert.equal(heard.status, 200);
    assert.equal((await heard.json()).text, 'I play Island (5000 bytes)', 'the audio arrives whole');
    const spent = sql(`SELECT voice, listen FROM usage_months`)[0];
    assert.ok(spent.voice > 0 && spent.listen > 0, JSON.stringify(spent));
  });

  await test('profiles, decks and past games come from the database', async () => {
    assert.equal((await post('/api/decks', { name: 'Talrand', text: DECKS.humanDeck }, pat)).status, 200);
    const prof = (await get('/api/profile', pat)).data;
    assert.equal(prof.games.length, 1);
    assert.equal(prof.stats.unfinished, 1);
    assert.deepEqual(prof.decks.map((d) => d.id), ['talrand']);
    const one = (await get(`/api/games/one?id=${gameId}`, pat)).data;
    assert.equal(one.current, true);
    assert.ok(one.transcript.some((t) => t.role === 'coach' && t.private));
    // Nothing of Pat's is the owner's.
    assert.equal((await get('/api/game', owner)).data, null);
    assert.deepEqual((await get('/api/decks', owner)).data, []);
    assert.equal((await get(`/api/games/one?id=${gameId}`, owner)).status, 404);
  });

  await test('limits: one game a day for Pat (and no ask to pay); none for the admin', async () => {
    const over = await post('/api/game', { ...DECKS }, pat);
    assert.equal(over.status, 429);
    assert.deepEqual(Object.keys(over.data).sort(), ['error', 'limit']);
    assert.equal(over.data.limit, 'daily-games');
    for (let i = 0; i < 2; i++) {
      assert.equal((await post('/api/game', { ...DECKS, firstPlayer: 'agent' }, owner)).status, 202);
      await idle(owner);
    }
    assert.equal((await get('/api/admin', pat)).status, 403);
    const adm = (await get('/api/admin', owner)).data;
    assert.equal(adm.usage.games, 3);
    assert.ok(adm.usage.spent > 0);
    assert.equal(adm.players.find((p) => p.email === 'pat@example.com').games, 1);
  });

  await test('bug reports: Pat sends one with her game, the admin reads it in D1', async () => {
    const sent = await post('/api/bug-reports', { text: 'My life total looks wrong.', includeGame: true, client: { page: 'table' } }, pat);
    assert.equal(sent.status, 201, JSON.stringify(sent.data));
    assert.equal((await get('/api/admin/bug-reports', pat)).status, 403);
    const list = (await get('/api/admin/bug-reports', owner)).data;
    assert.deepEqual([list.newCount, list.reports[0].name, list.reports[0].text], [1, 'Pat Player', 'My life total looks wrong.']);
    const one = (await get(`/api/admin/bug-reports/one?id=${sent.data.id}`, owner)).data;
    assert.match(one.details.board, /Round \d/);
    assert.equal((await post('/api/admin/bug-reports/status', { id: sent.data.id, status: 'done' }, owner)).status, 200);
    assert.equal((await get('/api/admin/bug-reports', owner)).data.newCount, 0);
  });

  await test('the admin dashboard reads every player from D1', async () => {
    assert.equal((await get('/api/admin/dashboard', pat)).status, 403);
    const d = (await get('/api/admin/dashboard', owner)).data;
    assert.deepEqual([d.totals.players, d.totals.gamesThisMonth, d.days.length], [2, 3, 30]);
    const row = d.players.find((p) => p.email === 'pat@example.com');
    assert.deepEqual([row.games, row.decks, row.bugReports], [1, 1, 1]);
    assert.equal((await fetch(`${base}/admin`)).status, 200, 'the page itself is a static file');
  });

  await test('abandoning an owned game preserves history without recording a result', async () => {
    const id = gameId;
    assert.equal((await post('/api/games/abandon', { id }, owner)).status, 404);
    assert.equal((await post('/api/games/abandon', { id }, pat)).data.current, true);
    assert.equal((await get('/api/game', pat)).data, null);
    const history = (await get('/api/games/one?id=' + id, pat)).data;
    assert.ok(history.over && history.transcript.length);
    assert.equal(history.winner, null);
    const { stats } = (await get('/api/profile', pat)).data;
    assert.deepEqual([stats.played, stats.unfinished, stats.draws], [0, 0, 0]);
    assert.equal((await post('/api/games/resume', { id }, pat)).status, 400);
  });

  await test('cross-site posts are refused; deleting the account erases it', async () => {
    const csrf = await fetch(`${base}/api/message`, { method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://evil.example', ...as(pat) }, body: '{"text":"concede"}' });
    assert.equal(csrf.status, 403);
    const del = await post('/api/account/delete', { confirm: 'delete' }, pat);
    assert.equal(del.status, 200);
    assert.match(del.headers.get('set-cookie'), /Max-Age=0/);
    assert.equal(sql(`SELECT COUNT(*) AS n FROM games WHERE user_id = '${pat.id}'`)[0].n, 0);
    assert.equal(sql(`SELECT COUNT(*) AS n FROM users WHERE id = '${pat.id}'`)[0].n, 0);
    assert.equal(sql(`SELECT COUNT(*) AS n FROM bug_reports WHERE user_id = '${pat.id}'`)[0].n, 0, 'her bug report goes too');
    assert.equal((await get('/api/me', pat)).data.signedIn, false);
  });
} finally {
  child.kill();
  fakeVoice.close();
  await sleep(300);
  fs.rmSync(state, { recursive: true, force: true });
}

console.log(`\n${passed} passed${process.exitCode ? ', some FAILED' : ''}`);
if (process.exitCode) console.log(log.split('\n').filter((l) => /error|Error|✘/.test(l)).slice(-20).join('\n'));
