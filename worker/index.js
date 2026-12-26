// Betta on Cloudflare.
//   • The Worker answers sign-in and "who am I", and hands every other /api
//     request to the player's own Durable Object (SeatDO).
//   • Each SeatDO holds one player's seat at the table (src/web/seat.js) and
//     runs their opponent's turns in its alarm, so a turn can take minutes
//     while the browser polls for progress.
//   • D1 (binding DB) is the database; R2 (binding FILES) holds the rules text
//     and cached voice lines. Static files come from public/ (assets).
// The same app runs under Node from server.js.
import { DurableObject } from 'cloudflare:workers';
import crypto from 'node:crypto';
import { CardDB } from '../src/cards.js';
import { Rules } from '../src/rules.js';
import { makeLLM } from '../src/llm.js';
import { makeVoice } from '../src/voice.js';
import { makePinecone } from '../src/pinecone.js';
import { makeAuth } from '../src/auth.js';
import { Users } from '../src/users.js';
import { Usage } from '../src/usage.js';
import { D1Store } from '../src/storage/d1.js';
import { Seat, json } from '../src/web/seat.js';
import { createApp } from '../src/web/app.js';

// Settings and secrets reach the shared code through process.env.
function useEnv(env) {
  for (const [k, v] of Object.entries(env)) if (typeof v === 'string') process.env[k] = v;
}

// Shared by every request this isolate serves (and every seat in it): the
// card cache and the parsed rules stay warm between requests.
let shared = null;
async function services(env) {
  useEnv(env);
  if (shared) return shared;
  const store = new D1Store(env.DB, env.FILES);
  let secret = env.SESSION_SECRET;
  if (!secret) {
    secret = await store.getMeta('session_secret');
    if (!secret) {
      secret = crypto.randomBytes(32).toString('base64url');
      await store.setMeta('session_secret', secret);
    }
  }
  shared = {
    store,
    secret,
    users: new Users(store),
    usage: new Usage(store),
    cards: new CardDB(store.cardStore()),
    rules: new Rules(store.rulesSource(), { pinecone: process.env.PINECONE_API_KEY || process.env.PINECONE_BASE_URL ? makePinecone() : null }),
    voice: makeVoice({ cache: store.voiceCache() }),
    llm: process.env.MOCK_LLM ? null : makeLLM(),
  };
  return shared;
}

export default {
  async fetch(request, env) {
    const s = await services(env);
    // Sign-in comes back to the address this request came to (your domain, or
    // the workers.dev address), unless PUBLIC_URL pins one.
    const publicUrl = env.PUBLIC_URL || new URL(request.url).origin;
    const auth = makeAuth({ clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET, publicUrl, secret: s.secret });
    if (!auth.enabled) {
      return json({ error: 'Google sign-in is not set up yet: set the GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET secrets.', signIn: false }, 503);
    }
    const app = createApp({
      auth,
      users: s.users,
      usage: s.usage,
      publicUrl,
      // Each player's requests go to their own Durable Object, with who they
      // are attached (the object is only reachable through this Worker).
      seatFor: (user) => ({
        fetch: (req, u) => {
          const headers = new Headers(req.headers);
          headers.set('x-mtgc-user', JSON.stringify(u));
          return env.SEAT.get(env.SEAT.idFromName(user.id)).fetch(new Request(req, { headers }));
        },
      }),
    });
    return app.fetch(request);
  },
};

export class SeatDO extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.seat = null;
    this.ready = null;
    this.task = null;
  }

  async seatFor(user) {
    const s = await services(this.env);
    if (!this.seat || this.seat.user.id !== user.id) {
      this.seat = new Seat({
        user,
        store: s.store,
        users: s.users,
        usage: s.usage,
        cards: s.cards,
        rules: s.rules,
        voice: s.voice,
        makeLLM: (getGame) => s.llm || makeLLM({ getGame }),
        schedule: (task, info) => this.schedule(task, user, info),
      });
      this.ready = this.seat.load();
    }
    await this.ready;
    return this.seat;
  }

  async fetch(request) {
    let user;
    try {
      user = JSON.parse(request.headers.get('x-mtgc-user'));
    } catch {
      return json({ error: 'Not found' }, 404);
    }
    const seat = await this.seatFor(user);
    const res = await seat.handle(request, user);
    if (seat.deleted) {
      this.seat = null;
      await this.ctx.storage.deleteAll();
    }
    return res;
  }

  // Background work (an opponent's turn, a coach's answer) runs in the alarm,
  // which may take up to 15 minutes. What's running is noted in storage, so a
  // turn cut off by a restart can be reported instead of silently lost.
  async schedule(task, user, info) {
    const { storage } = this.ctx;
    await storage.put('running', { user, ...info, since: Date.now() });
    this.task = task;
    try {
      await storage.setAlarm(Date.now());
    } catch (e) {
      this.task = null;
      await storage.delete('running');
      throw e;
    }
  }

  async alarm() {
    const task = this.task;
    this.task = null;
    try {
      if (task) {
        await task();
      } else {
        const running = await this.ctx.storage.get('running');
        if (running?.user) {
          const seat = await this.seatFor(running.user);
          if (seat.game?.s.id === running.gameId) await seat.interrupted();
        }
      }
    } catch (e) {
      console.error('[seat] background work failed:', e.message);
    } finally {
      await this.ctx.storage.delete('running');
    }
  }
}
