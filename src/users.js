// Players: who they are, plus the summaries and stats for their profile page.
// Where their data lives is up to the store (src/storage/): a folder per
// player under Node, the D1 database on Cloudflare.
import crypto from 'node:crypto';
import { roundOf } from './game.js';

export const LOCAL_ID = 'local';
export const ID_RE = /^g[0-9a-f]{20}$/;

export const userIdFor = (sub) => `g${crypto.createHash('sha256').update(`google:${sub}`).digest('hex').slice(0, 20)}`;

export const deckSlug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'deck';

export const validGameId = (id) => /^[\w-]{1,40}$/.test(String(id));

export class Users {
  constructor(store, { admins = process.env.ADMIN_EMAILS || process.env.ADMIN_EMAIL || '' } = {}) {
    this.store = store;
    this.admins = new Set(String(admins).split(/[,\s]+/).map((e) => e.trim().toLowerCase()).filter(Boolean));
  }

  local() {
    return { id: LOCAL_ID, name: process.env.PLAYER_NAME || '', admin: true, local: true };
  }

  isAdmin(u) {
    return !!(u.email && u.emailVerified !== false && this.admins.has(u.email.toLowerCase()));
  }

  async get(id) {
    if (id === LOCAL_ID) return this.local();
    if (!ID_RE.test(String(id))) return null;
    const u = await this.store.getUser(id);
    return u ? { ...u, admin: this.isAdmin(u) } : null;
  }

  // After Google sign-in: create the player, or update their name and photo.
  async signIn(person) {
    const id = userIdFor(person.sub);
    const now = new Date().toISOString();
    const old = await this.store.getUser(id);
    const user = {
      id,
      googleSub: person.sub,
      email: person.email,
      emailVerified: person.emailVerified,
      name: person.name || old?.name || person.email.split('@')[0],
      picture: person.picture || '',
      createdAt: old?.createdAt || now,
      lastSeenAt: now,
      sessionVersion: old?.sessionVersion || 0,
    };
    await this.store.putUser(user);
    const admin = this.isAdmin(user);
    // The games, decks and coach's notes from before accounts existed belong
    // to the owner.
    if (admin) {
      const moved = await this.store.migrateLegacy(user);
      if (moved) console.log(`[users] moved your earlier games, decks and notes into ${user.email}'s account`);
    }
    return { ...user, admin, isNew: !old };
  }

  // Once a day is enough for "last seen".
  async touch(user) {
    if (user.local) return;
    const today = new Date().toISOString().slice(0, 10);
    if ((user.lastSeenAt || '').slice(0, 10) === today) return;
    await this.store.putUser({ ...user, lastSeenAt: new Date().toISOString() });
  }

  // Sign out everywhere: old session cookies stop working.
  async bumpSession(user) {
    const u = await this.store.getUser(user.id);
    if (u) await this.store.putUser({ ...u, sessionVersion: (u.sessionVersion || 0) + 1 });
  }

  async list() {
    return (await this.store.listUsers()).map((u) => ({ ...u, admin: this.isAdmin(u) }));
  }
}

// ---------- games ----------
// What the profile page shows for a game (the store keeps it next to the game).
export function gameSummary(s) {
  const ts = (s.transcript || []).map((t) => t.ts).filter(Boolean);
  return {
    id: s.id,
    createdAt: s.createdAt || (ts.length ? new Date(Math.min(...ts)).toISOString() : null),
    updatedAt: new Date().toISOString(),
    minutes: ts.length > 1 ? Math.round((Math.max(...ts) - Math.min(...ts)) / 60000) : 0,
    opponentDeck: s.agent?.deckName || '',
    playerDeck: s.human?.deckName || '',
    playerName: s.playerName || '',
    persona: s.persona || null,
    turn: s.turn || 0,
    rounds: roundOf(s.turn),
    over: !!s.over,
    winner: s.winner || null,
    summary: s.summary || '',
    messages: (s.transcript || []).filter((t) => t.role === 'user').length,
    cost: Math.round((s.spend?.total || 0) * 10000) / 10000,
  };
}

// Numbers for the profile page, from the summaries of every game.
export function playerStats(games) {
  const done = games.filter((g) => g.over && g.winner).sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  const wins = done.filter((g) => g.winner === 'player').length;
  const losses = done.filter((g) => g.winner === 'agent').length;
  const draws = done.filter((g) => g.winner === 'draw').length;
  const avg = (xs) => (xs.length ? Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 10) / 10 : null);
  let streak = null;
  for (let i = done.length - 1; i >= 0; i--) {
    const r = done[i].winner === 'player' ? 'W' : done[i].winner === 'agent' ? 'L' : 'D';
    if (!streak) streak = { result: r, count: 1 };
    else if (streak.result === r) streak.count++;
    else break;
  }
  const tally = (key) => {
    const out = {};
    for (const g of done) {
      const k = g[key] || 'Unnamed deck';
      out[k] ||= { deck: k, games: 0, wins: 0 };
      out[k].games++;
      if (g.winner === 'player') out[k].wins++;
    }
    return Object.values(out).sort((a, b) => b.games - a.games || b.wins - a.wins);
  };
  const rounds = (g) => g.rounds ?? roundOf(g.turn);
  const winRounds = done.filter((g) => g.winner === 'player').map(rounds);
  return {
    played: done.length,
    unfinished: games.filter((g) => !g.over).length,
    wins,
    losses,
    draws,
    winRate: done.length ? Math.round((wins / done.length) * 100) : null,
    avgRounds: avg(done.map(rounds)),
    avgMinutes: avg(done.map((g) => g.minutes).filter(Boolean)),
    fastestWin: winRounds.length ? Math.min(...winRounds) : null, // in rounds
    streak,
    byDeck: tally('playerDeck'),
    vsDeck: tally('opponentDeck'),
    lastPlayed: games[0]?.updatedAt || null,
    cost: Math.round(games.reduce((n, g) => n + (g.cost || 0), 0) * 100) / 100,
  };
}
