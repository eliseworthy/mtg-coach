// One player's seat at the table: their game, the coach's memory of them, and
// every /api route that acts on them. Platform-neutral: it takes a web
// Request and returns a Response, and gets its storage and its way of running
// work in the background from the outside.
//   Node (server.js): one Seat per player in memory; background work just runs.
//   Cloudflare (worker/index.js): one Seat per player in a Durable Object;
//   background work runs in the object's alarm.
import { randomInt } from 'node:crypto';
import { Game } from '../game.js';
import { Profile } from '../profile.js';
import { parseDecklist } from '../deck.js';
import { runAgent } from '../agent.js';
import { askCoach } from '../coach.js';
import { keytermsFor } from '../voice.js';
import { playerStats, deckSlug, gameSummary } from '../users.js';
import { LimitError } from '../usage.js';
import { buildBugReport, BUG_STATUSES, DAILY_BUG_REPORTS } from '../bugs.js';
import { buildDashboard } from '../dashboard.js';

export const SECURITY = { 'x-content-type-options': 'nosniff', 'referrer-policy': 'same-origin', 'x-frame-options': 'DENY' };

export function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...SECURITY, ...headers } });
}

export const fail = (status, message, extra = {}) => Object.assign(new Error(message), { status, ...extra });

export function errorResponse(e) {
  if (e instanceof LimitError) return json({ error: e.message, limit: e.code }, 429);
  if (!e.status || e.status >= 500) console.error(e);
  return json({ error: e.message, ...(e.view !== undefined ? { view: e.view } : {}) }, e.status || 500);
}

async function readBody(request, limit) {
  const len = Number(request.headers.get('content-length') || 0);
  if (len > limit) throw fail(413, 'Request too large');
  const buf = new Uint8Array(await request.arrayBuffer());
  if (buf.length > limit) throw fail(413, 'Request too large');
  return buf;
}

async function readJSONBody(request) {
  const raw = new TextDecoder().decode(await readBody(request, 2_000_000));
  try {
    return raw ? JSON.parse(raw) : {};
  } catch {
    throw fail(400, 'Expected JSON');
  }
}

const publicUser = (u) => ({ id: u.id, name: u.name, email: u.email || '', picture: u.picture || '', admin: !!u.admin, local: !!u.local });

export class Seat {
  // schedule(task, info): run task() in the background; info = { gameId }.
  constructor({ user, store, users, usage, cards, rules, voice, makeLLM, schedule, model = process.env.MODEL || 'claude-sonnet-5-5' }) {
    Object.assign(this, { user, store, users, usage, cards, rules, voice, schedule, model });
    this.game = null;
    this.busy = false;
    this.progressFrom = 0;
    this.lastUsed = Date.now();
    const base = makeLLM(() => this.game);
    // Every Claude call is priced and counted against this player.
    this.llm = {
      get mode() {
        return base.mode;
      },
      create: async (body) => {
        const resp = await base.create(body);
        await this.usage.claude(this.user.id, resp.usage, { model: body.model, game: this.game });
        return resp;
      },
    };
  }

  async load() {
    const data = await this.store.getProfile(this.user.id);
    this.profile = new Profile({ data, save: (d) => this.store.putProfile(this.user.id, d) });
    const id = await this.store.getCurrentGame(this.user.id);
    const s = id ? await this.store.getGame(this.user.id, id) : null;
    // A closed game without a winner or draw was abandoned.
    this.game = s && !(s.over && !s.winner) ? new Game(s, this.cards) : null;
    if (this.game) await this.cards.ensure(this.game.allNames()).catch(() => {});
    return this;
  }

  async save(g = this.game) {
    if (!g) return;
    await this.store.putGame(this.user.id, g.s);
    await this.store.setCurrentGame(this.user.id, g.s.id);
  }

  ctx() {
    return { game: this.game, cards: this.cards, rules: this.rules, profile: this.profile, llm: this.llm };
  }

  // What the browser polls: the public game view, plus whether the opponent is
  // mid-turn and what it has done so far this turn.
  view({ reveal = false } = {}) {
    if (!this.game) return null;
    return {
      ...this.game.publicView({ reveal }),
      busy: this.busy,
      progress: this.busy ? this.game.s.log.slice(this.progressFrom).map((l) => l.text) : [],
    };
  }

  // A slow turn never holds a request open: it runs in the background, saves
  // after every step, and the browser polls GET /api/game.
  async inBackground(label, task) {
    const g = this.game;
    this.busy = true;
    this.progressFrom = g.s.log.length;
    const run = async () => {
      try {
        await task(g);
      } catch (e) {
        console.error(`[${label}] failed:`, e.message);
        g.s.transcript.push({ role: 'system', text: `${label === 'coach' ? 'Coach' : 'Agent'} error: ${e.message}`, ts: Date.now() });
      } finally {
        this.busy = false;
        await this.save(g).catch((e) => console.error('[seat] save failed:', e.message));
        await this.profile.flush();
      }
    };

    try {
      await this.save(g);
      await this.schedule(run, { gameId: g.s.id });
    } catch (e) {
      // No background task will run its finally block if setup failed.
      this.busy = false;
      throw e;
    }
  }

  startRun(text) {
    return this.inBackground('agent', (g) => runAgent({ ...this.ctx(), onStep: () => this.save(g) }, text));
  }

  // A turn that was cut off (the server restarted mid-turn).
  async interrupted() {
    if (!this.game) return;
    this.busy = false;
    this.game.s.transcript.push({ role: 'system', text: "Your opponent's turn was interrupted (the server restarted). Say your last move again.", ts: Date.now() });
    await this.save();
  }

  async handle(request, user = this.user) {
    this.user = user;
    this.lastUsed = Date.now();
    const url = new URL(request.url);
    const key = `${request.method} ${url.pathname}`;
    try {
      return await this.route(key, request, url);
    } catch (e) {
      return errorResponse(e);
    }
  }

  async route(key, request, url) {
    const { user, store } = this;

    // Voice: raw audio in, text out (Deepgram).
    if (key === 'POST /api/listen') {
      await this.usage.checkPlay(user);
      const audio = await readBody(request, 15_000_000);
      if (!audio.length) return json({ error: 'No audio received.' }, 400);
      let text = '';
      try {
        text = await this.voice.listen(Buffer.from(audio), request.headers.get('content-type'), keytermsFor(this.game), { meter: (e) => this.usage.voice(user.id, e, { game: this.game }) });
      } catch (e) {
        // A blip of noise can't be decoded: that's "heard nothing", not an error.
        if (!/returned 400/.test(e.message) || !/corrupt|unsupported|no audio/i.test(e.message)) throw e;
      }
      return json({ text });
    }

    const body = request.method === 'POST' ? await readJSONBody(request) : {};

    switch (key) {
      case 'GET /api/status':
        return json({ llm: this.llm.mode, model: this.model, rulesLoaded: this.rules.loaded, cardsCached: Object.keys(this.cards.cards).length, hasGame: !!this.game, busy: this.busy });

      case 'GET /api/game':
        return json(this.view({ reveal: url.searchParams.get('reveal') === '1' }));

      // Everything for the profile page.
      case 'GET /api/profile': {
        const games = await store.listGames(user.id);
        const decks = await store.listDecks(user.id);
        return json({
          user: publicUser(user),
          coach: { lessons: this.profile.d.lessons, record: this.profile.d.record },
          stats: playerStats(games),
          games: games.slice(0, 60),
          decks: decks.map((d) => ({ id: d.id, cards: d.text.split('\n').filter((l) => /^\s*\d+/.test(l)).length })),
          standing: await this.usage.standing(user),
        });
      }

      // One past game: what was said, and the log.
      case 'GET /api/games/one': {
        const s = await store.getGame(user.id, url.searchParams.get('id'));
        if (!s) throw fail(404, "Couldn't find that game.");
        return json({
          ...gameSummary(s),
          current: this.game?.s.id === s.id,
          transcript: (s.transcript || []).filter((t) => t.role !== 'system' || /^New game/.test(t.text)).map(({ role, text, ts, private: p }) => ({ role, text, ts, private: !!p })),
          log: (s.log || []).slice(-400).map((l) => l.text),
        });
      }

      case 'POST /api/games/abandon': {
        if (this.busy) throw fail(409, 'Your opponent is still thinking. Try again in a moment.');
        const s = await store.getGame(user.id, body.id);
        if (!s) throw fail(404, "Couldn't find that game.");
        if (s.over) throw fail(409, 'That game is already over.');
        s.over = true;
        s.winner = null;
        // Saving through this.save would replace the current game with this one.
        await store.putGame(user.id, s);
        const current = this.game?.s.id === s.id;
        if (current) this.game = null;
        return json({ current });
      }

      case 'POST /api/games/resume': {
        if (this.busy) throw fail(409, 'Your opponent is still thinking. Try again in a moment.');
        const s = await store.getGame(user.id, body.id);
        if (!s) throw fail(404, "Couldn't find that game.");
        if (s.over) throw fail(400, 'That game is over.');
        this.game = new Game(s, this.cards);
        await this.cards.ensure(this.game.allNames()).catch(() => {});
        await this.save();
        return json({ view: this.view() });
      }

      case 'GET /api/voice':
        return json(await this.voice.status());

      case 'GET /api/decks':
        return json(await store.listDecks(user.id));

      case 'POST /api/decks': {
        if (!body.name || !body.text) throw fail(400, 'name and text are required');
        if (String(body.text).length > 60_000) throw fail(413, 'That decklist is too long.');
        const id = deckSlug(body.name);
        const decks = await store.listDecks(user.id);
        if (decks.length >= 60 && !decks.some((d) => d.id === id)) throw fail(400, 'You have 60 saved decks. Delete one to save another.');
        await store.putDeck(user.id, id, String(body.text));
        return json({ id });
      }

      case 'POST /api/decks/delete':
        return json({ deleted: await store.deleteDeck(user.id, String(body.id || '')) });

      case 'POST /api/parse-deck':
        return json(parseDecklist(body.text, body.commander));

      // Forget one of the coach's notes about you.
      case 'POST /api/profile/forget': {
        const lessons = this.profile.d.lessons;
        const i = lessons.findIndex((l) => l.text === body.text);
        if (i < 0) throw fail(404, 'The coach has no such note.');
        lessons.splice(i, 1);
        await this.profile.save();
        return json({ lessons });
      }

      // Delete the account and everything stored for it.
      case 'POST /api/account/delete': {
        if (user.local) throw fail(400, 'Local play has no account to delete.');
        if (body.confirm !== 'delete') throw fail(400, 'Confirm by sending {"confirm":"delete"}.');
        if (this.busy) throw fail(409, 'Your opponent is still thinking. Try again in a moment.');
        await store.deleteUser(user.id);
        console.log(`[users] deleted account ${user.id}`);
        this.deleted = true;
        this.game = null;
        return json({ deleted: true });
      }

      // A bug report. It works over a limit and mid-turn: it doesn't touch the
      // game, and a report is most useful right when something goes wrong.
      case 'POST /api/bug-reports': {
        const text = String(body.text || '').trim();
        if (!text) throw fail(400, 'Say what went wrong.');
        if (!user.admin) {
          const since = new Date(Date.now() - 24 * 3600_000).toISOString();
          if ((await store.countBugReports({ userId: user.id, since })) >= DAILY_BUG_REPORTS) throw fail(429, `You've sent ${DAILY_BUG_REPORTS} reports today. Thank you! You can send more tomorrow.`);
        }
        const report = buildBugReport({ user, text, game: body.includeGame ? this.game : null, client: body.client, busy: this.busy });
        await store.addBugReport(report);
        console.log(`[bugs] ${user.id} reported ${report.id}`);
        return json({ id: report.id }, 201);
      }

      case 'GET /api/admin/bug-reports': {
        if (!user.admin) throw fail(403, 'Admins only.');
        const reports = await store.listBugReports(200);
        return json({ reports, newCount: reports.filter((r) => r.status === 'new').length });
      }

      case 'GET /api/admin/bug-reports/one': {
        if (!user.admin) throw fail(403, 'Admins only.');
        const report = await store.getBugReport(url.searchParams.get('id'));
        if (!report) throw fail(404, "Couldn't find that report.");
        return json(report);
      }

      case 'POST /api/admin/bug-reports/status': {
        if (!user.admin) throw fail(403, 'Admins only.');
        if (!BUG_STATUSES.includes(body.status)) throw fail(400, `status is one of: ${BUG_STATUSES.join(', ')}`);
        if (!(await store.setBugReportStatus(String(body.id || ''), body.status))) throw fail(404, "Couldn't find that report.");
        return json({ id: body.id, status: body.status });
      }

      // Everything for the admin dashboard (/admin).
      case 'GET /api/admin/dashboard': {
        if (!user.admin) throw fail(403, 'Admins only.');
        const [usage, users, games, counts, days, newBugReports] = await Promise.all([
          this.usage.summary(),
          user.local ? [user] : this.users.list(),
          store.listAllGames(),
          store.countsByPlayer(),
          this.usage.recentDays(30),
          store.countBugReports({ status: 'new' }),
        ]);
        return json(buildDashboard({ users, games, counts, usage, days, newBugReports }));
      }

      case 'GET /api/admin': {
        if (!user.admin) throw fail(403, 'Admins only.');
        const usage = await this.usage.summary();
        const list = user.local ? [user] : await this.users.list();
        return json({
          usage,
          players: list
            .map((u) => {
              const all = usage.players[u.id];
              return { name: u.name, email: u.email || '', admin: !!u.admin, joined: u.createdAt || null, lastSeen: u.lastSeenAt || null, games: all?.games || 0, cost: Math.round((all?.cost || 0) * 100) / 100, today: usage.todayByPlayer[u.id] || null };
            })
            .sort((a, b) => b.cost - a.cost),
        });
      }

      // Voice: text in, mp3 out (ElevenLabs, or Deepgram as a fallback).
      case 'POST /api/speak': {
        await this.usage.checkPlay(user);
        const audio = await this.voice.speak(String(body.text || ''), {
          persona: this.game?.s.persona,
          role: body.role === 'coach' ? 'coach' : 'opponent',
          meter: (e) => this.usage.voice(user.id, e, { game: this.game }),
        });
        return new Response(audio, { headers: { 'content-type': 'audio/mpeg', 'cache-control': 'no-store', ...SECURITY } });
      }

      case 'POST /api/game':
        return this.newGame(body);

      case 'POST /api/message': {
        if (!this.game) throw fail(400, 'Start a game first.');
        if (this.busy) throw fail(409, 'Your opponent is still working on the last message.', { view: this.view() });
        await this.usage.checkPlay(user);
        const text = String(body.text || '').trim().slice(0, 4000);
        if (!text) throw fail(400, 'Say something.');
        this.game.s.transcript.push({ role: 'user', text, ts: Date.now() });
        const spoken = body.voice
          ? '\n\n(The player is playing by voice, and what you say is read aloud. Keep it to one or two short spoken sentences: no lists, card ids, or mana symbols. Still say clearly what you need from them.)'
          : '';
        await this.startRun(`${this.game.s.playerName}: ${text}${spoken}`);
        return json({ view: this.view() }, 202);
      }

      // Your hand: stored for the private coach only. The opponent's snapshot
      // and messages never include it.
      case 'POST /api/hand': {
        if (!this.game) throw fail(400, 'Start a game first.');
        const names = Array.isArray(body.hand) ? body.hand.slice(0, 30) : [];
        const canonical = [];
        for (const n of names) canonical.push((await this.cards.lookup(String(n)))?.name || String(n).trim());
        this.game.setPrivateHand(canonical);
        await this.save();
        return json({ view: this.view() });
      }

      case 'POST /api/coach': {
        if (!this.game) throw fail(400, 'Start a game first.');
        if (this.busy) throw fail(409, 'Still working on the last message.', { view: this.view() });
        await this.usage.checkPlay(user);
        const question = String(body.question || '').trim().slice(0, 1000);
        const hand = this.game.s.human.privateHand || [];
        this.game.s.transcript.push({
          role: 'user',
          private: true,
          text: `${question || 'What are my options?'}${hand.length ? `\n(Hand: ${hand.join(', ')})` : ''}`,
          ts: Date.now(),
        });
        const asked = question || 'What are my best options right now? Compare the alternatives and recommend one.';
        const spokenQ = body.voice ? `${asked}\n\n(Your answer is read aloud: 3–4 short spoken sentences. Recommend one line and why, then mention the best alternative. No bullets or symbols.)` : asked;
        await this.inBackground('coach', () => askCoach(this.ctx(), spokenQ, { rulesQuery: question }));
        return json({ view: this.view() }, 202);
      }

      default:
        return json({ error: 'Not found' }, 404);
    }
  }

  async newGame(body) {
    if (this.busy) throw fail(409, 'Your opponent is still thinking. Try again in a moment.');
    await this.usage.checkNewGame(this.user);
    const agentDeck = parseDecklist(body.agentDeck, body.agentCommander);
    const humanDeck = body.humanDeck || body.humanCommander ? parseDecklist(body.humanDeck || '', body.humanCommander) : { cards: [], commanders: [] };
    if (!agentDeck.cards.length) throw fail(400, "Your opponent's decklist is empty.");
    if (!agentDeck.commanders.length) throw fail(400, "Couldn't find your opponent's commander. Add a \"Commander\" section to the list or fill in the commander field.");

    const names = [...agentDeck.commanders, ...agentDeck.cards.map((c) => c.name), ...humanDeck.commanders, ...humanDeck.cards.map((c) => c.name)];
    const { notFound } = await this.cards.ensure(names);

    const firstPlayer = body.firstPlayer === 'random' ? (randomInt(2) ? 'agent' : 'human') : body.firstPlayer === 'agent' ? 'agent' : 'human';
    const playerName = (String(body.playerName || '').trim() || this.user.name?.split(' ')[0] || 'Player').slice(0, 40);
    this.game = Game.create(
      { agentDeck, humanDeck, playerName, coaching: body.coaching, persona: body.persona, firstPlayer, agentDeckName: body.agentDeckName, humanDeckName: body.humanDeckName },
      this.cards,
    );
    await this.usage.gameStarted(this.user.id);
    this.game.s.transcript.push({
      role: 'system',
      text: `New game: ${this.game.s.agent.deckName} (your opponent) vs ${this.game.s.human.deckName || playerName}. ${firstPlayer === 'agent' ? 'Your opponent goes first.' : `${playerName} goes first.`}${[...agentDeck.warnings].map((w) => ` Opponent's deck: ${w}`).join('')}${notFound.length ? ` Unknown cards: ${notFound.join(', ')}.` : ''}`,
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

    await this.startRun(intro);
    return json({ view: this.view(), standing: await this.usage.standing(this.user) }, 202);
  }
}
