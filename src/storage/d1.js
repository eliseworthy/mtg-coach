// The store on Cloudflare: D1 (SQLite) for everything, R2 for files (the
// rules text and cached voice lines). Tables: migrations/0001_init.sql.
// Same methods as src/storage/files.js.
import { ID_RE, LOCAL_ID, gameSummary, validGameId, deckSlug } from '../users.js';

// Rows imported from data/ before accounts existed: they belong to the first
// admin who signs in (see scripts/export-d1.js).
export const LEGACY_ID = 'legacy';

const round = (x) => Math.round((x || 0) * 1e6) / 1e6;
const now = () => new Date().toISOString();

// Games are gzipped (a long game is a few hundred KB of JSON; D1 rows top out
// at 2 MB), then base64 so they're plain text.
export async function pack(value) {
  const stream = new Blob([JSON.stringify(value)]).stream().pipeThrough(new CompressionStream('gzip'));
  return Buffer.from(await new Response(stream).arrayBuffer()).toString('base64');
}

export async function unpack(text) {
  const stream = new Blob([Buffer.from(text, 'base64')]).stream().pipeThrough(new DecompressionStream('gzip'));
  return JSON.parse(await new Response(stream).text());
}

const rowToUser = (r) => ({
  id: r.id,
  googleSub: r.google_sub,
  email: r.email,
  emailVerified: !!r.email_verified,
  name: r.name,
  picture: r.picture,
  createdAt: r.created_at,
  lastSeenAt: r.last_seen_at,
  sessionVersion: r.session_version || 0,
});

const rowToGame = (r) => ({
  id: r.id,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  minutes: r.minutes,
  opponentDeck: r.opponent_deck,
  playerDeck: r.player_deck,
  playerName: r.player_name,
  persona: r.persona,
  turn: r.turn,
  rounds: Math.ceil((r.turn || 0) / 2),
  over: !!r.over,
  winner: r.winner,
  summary: r.summary,
  messages: r.messages,
  cost: r.cost,
});

// The local player never exists on Cloudflare, so its id is refused.
const owner = (userId) => {
  if (userId !== LEGACY_ID && (userId === LOCAL_ID || !ID_RE.test(String(userId)))) throw new Error('Bad user id');
  return userId;
};

const parseJSON = (s, fallback) => {
  try {
    return s ? JSON.parse(s) : fallback;
  } catch {
    return fallback;
  }
};

const rowToBug = (r) => ({
  id: r.id,
  userId: r.user_id,
  createdAt: r.created_at,
  status: r.status,
  text: r.text,
  name: r.name || '',
  email: r.email || '',
  meta: parseJSON(r.meta, {}),
  ...(r.details !== undefined ? { details: parseJSON(r.details, {}) } : {}),
});

export class D1Store {
  constructor(db, bucket = null) {
    this.db = db;
    this.bucket = bucket;
  }

  q(sql, ...args) {
    return this.db.prepare(sql).bind(...args);
  }

  // ---------- players ----------
  async getUser(id) {
    if (!ID_RE.test(String(id))) return null;
    const r = await this.q('SELECT * FROM users WHERE id = ?', id).first();
    return r ? rowToUser(r) : null;
  }

  async putUser(u) {
    await this.q(
      `INSERT INTO users (id, google_sub, email, email_verified, name, picture, created_at, last_seen_at, session_version)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET google_sub = excluded.google_sub, email = excluded.email, email_verified = excluded.email_verified,
         name = excluded.name, picture = excluded.picture, last_seen_at = excluded.last_seen_at, session_version = excluded.session_version`,
      owner(u.id), u.googleSub || '', u.email || '', u.emailVerified ? 1 : 0, u.name || '', u.picture || '', u.createdAt || now(), u.lastSeenAt || null, u.sessionVersion || 0,
    ).run();
  }

  async listUsers() {
    const { results } = await this.q('SELECT * FROM users ORDER BY created_at').all();
    return results.map(rowToUser);
  }

  async deleteUser(id) {
    owner(id);
    await this.db.batch(['users', 'profiles', 'games', 'current_games', 'decks', 'bug_reports'].map((t) => this.q(`DELETE FROM ${t} WHERE ${t === 'users' ? 'id' : 'user_id'} = ?`, id)));
  }

  // Give the imported pre-accounts data to this player (anything they don't
  // already have). Returns whether there was anything to move.
  async migrateLegacy(user) {
    const id = owner(user.id);
    const has = await this.q(`SELECT 1 AS x FROM games WHERE user_id = ? UNION ALL SELECT 1 FROM decks WHERE user_id = ? UNION ALL SELECT 1 FROM profiles WHERE user_id = ? LIMIT 1`, LEGACY_ID, LEGACY_ID, LEGACY_ID).first();
    if (!has) return false;
    await this.db.batch([
      this.q('UPDATE OR IGNORE games SET user_id = ? WHERE user_id = ?', id, LEGACY_ID),
      this.q('UPDATE OR IGNORE decks SET user_id = ? WHERE user_id = ?', id, LEGACY_ID),
      this.q('UPDATE OR IGNORE profiles SET user_id = ? WHERE user_id = ?', id, LEGACY_ID),
      this.q('UPDATE OR IGNORE current_games SET user_id = ? WHERE user_id = ?', id, LEGACY_ID),
      ...['games', 'decks', 'profiles', 'current_games'].map((t) => this.q(`DELETE FROM ${t} WHERE user_id = ?`, LEGACY_ID)),
    ]);
    return true;
  }

  // ---------- the coach's memory ----------
  async getProfile(userId) {
    const r = await this.q('SELECT data FROM profiles WHERE user_id = ?', owner(userId)).first();
    return r ? JSON.parse(r.data) : null;
  }

  async putProfile(userId, data) {
    await this.q('INSERT INTO profiles (user_id, data, updated_at) VALUES (?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at', owner(userId), JSON.stringify(data), now()).run();
  }

  // ---------- games ----------
  async getGame(userId, id) {
    if (!validGameId(id)) return null;
    const r = await this.q('SELECT state FROM games WHERE user_id = ? AND id = ?', owner(userId), id).first();
    return r ? unpack(r.state) : null;
  }

  async putGame(userId, s) {
    const g = gameSummary(s);
    await this.q(
      `INSERT INTO games (user_id, id, created_at, updated_at, over, winner, turn, minutes, player_deck, opponent_deck, player_name, persona, summary, messages, cost, state)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id, id) DO UPDATE SET updated_at = excluded.updated_at, over = excluded.over, winner = excluded.winner, turn = excluded.turn,
         minutes = excluded.minutes, player_deck = excluded.player_deck, opponent_deck = excluded.opponent_deck, player_name = excluded.player_name,
         persona = excluded.persona, summary = excluded.summary, messages = excluded.messages, cost = excluded.cost, state = excluded.state`,
      owner(userId), g.id, g.createdAt, g.updatedAt, g.over ? 1 : 0, g.winner, g.turn, g.minutes, g.playerDeck, g.opponentDeck, g.playerName, g.persona, g.summary, g.messages, g.cost, await pack(s),
    ).run();
  }

  async listGames(userId) {
    const { results } = await this.q(
      `SELECT id, created_at, updated_at, over, winner, turn, minutes, player_deck, opponent_deck, player_name, persona, summary, messages, cost
       FROM games WHERE user_id = ? ORDER BY COALESCE(created_at, updated_at) DESC`,
      owner(userId),
    ).all();
    return results.map(rowToGame);
  }

  async getCurrentGame(userId) {
    return (await this.q('SELECT game_id FROM current_games WHERE user_id = ?', owner(userId)).first())?.game_id || null;
  }

  async setCurrentGame(userId, id) {
    await this.q('INSERT INTO current_games (user_id, game_id) VALUES (?, ?) ON CONFLICT(user_id) DO UPDATE SET game_id = excluded.game_id', owner(userId), id).run();
  }

  // ---------- decks ----------
  async listDecks(userId) {
    const { results } = await this.q('SELECT id, text FROM decks WHERE user_id = ? ORDER BY id', owner(userId)).all();
    return results.map((r) => ({ id: r.id, text: r.text }));
  }

  async putDeck(userId, id, text) {
    await this.q('INSERT INTO decks (user_id, id, text, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(user_id, id) DO UPDATE SET text = excluded.text, updated_at = excluded.updated_at', owner(userId), deckSlug(id), text, now()).run();
  }

  async deleteDeck(userId, id) {
    const r = await this.q('DELETE FROM decks WHERE user_id = ? AND id = ?', owner(userId), deckSlug(id)).run();
    return (r.meta?.changes || 0) > 0;
  }

  // ---------- spending ----------
  async usageAdd({ userId, day, month, kind, usd, tokens }) {
    if (!['claude', 'voice', 'listen'].includes(kind)) throw new Error(`Unknown spending kind ${kind}`);
    const t = tokens || {};
    await this.db.batch([
      this.q(
        `INSERT INTO usage_months (month, cost, ${kind}, calls, input_tokens, cache_write_tokens, cache_read_tokens, output_tokens) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(month) DO UPDATE SET cost = cost + excluded.cost, ${kind} = ${kind} + excluded.${kind}, calls = calls + excluded.calls,
           input_tokens = input_tokens + excluded.input_tokens, cache_write_tokens = cache_write_tokens + excluded.cache_write_tokens,
           cache_read_tokens = cache_read_tokens + excluded.cache_read_tokens, output_tokens = output_tokens + excluded.output_tokens`,
        month, usd, usd, tokens ? 1 : 0, t.input || 0, t.cacheWrite || 0, t.cacheRead || 0, t.output || 0,
      ),
      this.q('INSERT INTO usage_days (day, user_id, cost) VALUES (?, ?, ?) ON CONFLICT(day, user_id) DO UPDATE SET cost = cost + excluded.cost', day, userId, usd),
      this.q('INSERT INTO usage_users (user_id, cost) VALUES (?, ?) ON CONFLICT(user_id) DO UPDATE SET cost = cost + excluded.cost', userId, usd),
    ]);
  }

  async usageGameStarted({ userId, day, month }) {
    await this.db.batch([
      this.q('INSERT INTO usage_months (month, games) VALUES (?, 1) ON CONFLICT(month) DO UPDATE SET games = games + 1', month),
      this.q('INSERT INTO usage_days (day, user_id, games) VALUES (?, ?, 1) ON CONFLICT(day, user_id) DO UPDATE SET games = games + 1', day, userId),
      this.q('INSERT INTO usage_users (user_id, games) VALUES (?, 1) ON CONFLICT(user_id) DO UPDATE SET games = games + 1', userId),
    ]);
  }

  async usageDay(userId, day) {
    const r = await this.q('SELECT cost, games FROM usage_days WHERE day = ? AND user_id = ?', day, userId).first();
    return { cost: round(r?.cost), games: r?.games || 0 };
  }

  async usageMonth(month) {
    const r = await this.q('SELECT * FROM usage_months WHERE month = ?', month).first();
    if (!r) return null;
    return {
      cost: round(r.cost),
      claude: round(r.claude),
      voice: round(r.voice),
      listen: round(r.listen),
      games: r.games,
      calls: r.calls,
      tokens: { input: r.input_tokens, cacheWrite: r.cache_write_tokens, cacheRead: r.cache_read_tokens, output: r.output_tokens },
    };
  }

  async usageToday(day) {
    const { results } = await this.q('SELECT user_id, cost, games FROM usage_days WHERE day = ?', day).all();
    return Object.fromEntries(results.map((r) => [r.user_id, { cost: round(r.cost), games: r.games }]));
  }

  async usageUsers() {
    const { results } = await this.q('SELECT user_id, cost, games FROM usage_users').all();
    return Object.fromEntries(results.map((r) => [r.user_id, { cost: round(r.cost), games: r.games }]));
  }

  async usageMonths(limit = 6) {
    const { results } = await this.q('SELECT month, cost, games FROM usage_months ORDER BY month DESC LIMIT ?', limit).all();
    return results.map((r) => ({ month: r.month, spent: round(r.cost), games: r.games }));
  }

  // ---------- card cache (for CardDB) ----------
  cardStore() {
    return {
      load: async (keys) => {
        const out = {};
        for (let i = 0; i < keys.length; i += 90) {
          const chunk = keys.slice(i, i + 90);
          const { results } = await this.q(`SELECT key, data FROM cards WHERE key IN (${chunk.map(() => '?').join(', ')})`, ...chunk).all();
          for (const r of results) out[r.key] = JSON.parse(r.data);
        }
        return out;
      },
      save: async (batch) => {
        const rows = Object.entries(batch);
        const stmts = [];
        for (let i = 0; i < rows.length; i += 45) {
          const chunk = rows.slice(i, i + 45);
          stmts.push(this.q(`INSERT INTO cards (key, data) VALUES ${chunk.map(() => '(?, ?)').join(', ')} ON CONFLICT(key) DO UPDATE SET data = excluded.data`, ...chunk.flatMap(([k, c]) => [k, JSON.stringify(c)])));
        }
        if (stmts.length) await this.db.batch(stmts);
      },
    };
  }

  // ---------- the admin dashboard ----------
  // Every player's game summaries, newest first, tagged with whose they are.
  async listAllGames() {
    const { results } = await this.q(
      `SELECT user_id, id, created_at, updated_at, over, winner, turn, minutes, player_deck, opponent_deck, player_name, persona, summary, messages, cost
       FROM games WHERE user_id != ? ORDER BY COALESCE(created_at, updated_at) DESC`,
      LEGACY_ID,
    ).all();
    return results.map((r) => ({ userId: r.user_id, ...rowToGame(r) }));
  }

  // Saved decks and bug reports, counted per player.
  async countsByPlayer() {
    const count = async (table) => {
      const { results } = await this.q(`SELECT user_id, COUNT(*) AS n FROM ${table} GROUP BY user_id`).all();
      return Object.fromEntries(results.map((r) => [r.user_id, r.n]));
    };
    const [decks, bugs] = await Promise.all([count('decks'), count('bug_reports')]);
    return { decks, bugs };
  }

  // Each day since `from` (a day key): games started, spend, and how many
  // players had any play that day.
  async usageDays(from) {
    const { results } = await this.q('SELECT day, SUM(games) AS games, SUM(cost) AS cost, COUNT(*) AS players FROM usage_days WHERE day >= ? GROUP BY day', from).all();
    return Object.fromEntries(results.map((r) => [r.day, { games: r.games || 0, cost: round(r.cost || 0), players: r.players }]));
  }

  // ---------- bug reports ----------
  async addBugReport(r) {
    await this.q(
      'INSERT INTO bug_reports (id, user_id, created_at, status, text, meta, details) VALUES (?, ?, ?, ?, ?, ?, ?)',
      r.id, r.userId, r.createdAt, 'new', r.text, JSON.stringify(r.meta || {}), JSON.stringify(r.details || {}),
    ).run();
  }

  // Newest first, without the details.
  async listBugReports(limit = 200) {
    const { results } = await this.q(
      `SELECT b.id, b.user_id, b.created_at, b.status, b.text, b.meta, u.name, u.email
       FROM bug_reports b LEFT JOIN users u ON u.id = b.user_id ORDER BY b.created_at DESC LIMIT ?`,
      limit,
    ).all();
    return results.map(rowToBug);
  }

  async getBugReport(id) {
    const r = await this.q('SELECT b.*, u.name, u.email FROM bug_reports b LEFT JOIN users u ON u.id = b.user_id WHERE b.id = ?', String(id)).first();
    return r ? rowToBug(r) : null;
  }

  async setBugReportStatus(id, status) {
    const r = await this.q('UPDATE bug_reports SET status = ? WHERE id = ?', status, String(id)).run();
    return (r.meta?.changes || 0) > 0;
  }

  // How many reports match: one player's since a time, or everyone's by status.
  async countBugReports({ userId, since, status } = {}) {
    const where = [];
    const args = [];
    for (const [test, value] of [['user_id = ?', userId], ['created_at >= ?', since], ['status = ?', status]]) {
      if (!value) continue;
      where.push(test);
      args.push(value);
    }
    const r = await this.q(`SELECT COUNT(*) AS n FROM bug_reports${where.length ? ` WHERE ${where.join(' AND ')}` : ''}`, ...args).first();
    return r?.n || 0;
  }

  // ---------- odds and ends ----------
  async getMeta(key) {
    return (await this.q('SELECT value FROM meta WHERE key = ?', key).first())?.value ?? null;
  }

  async setMeta(key, value) {
    await this.q('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, value).run();
  }

  // ---------- files, in R2 ----------
  async blobGet(key) {
    const o = await this.bucket?.get(key);
    return o ? new Uint8Array(await o.arrayBuffer()) : null;
  }

  async blobPut(key, bytes, contentType = 'application/octet-stream') {
    await this.bucket?.put(key, bytes, { httpMetadata: { contentType } });
  }

  rulesSource() {
    return {
      read: async () => {
        const b = await this.blobGet('rules/rules.txt');
        return b ? new TextDecoder().decode(b) : null;
      },
      write: (text) => this.blobPut('rules/rules.txt', new TextEncoder().encode(text), 'text/plain; charset=utf-8'),
    };
  }

  voiceCache() {
    return {
      get: (key) => this.blobGet(`tts/${key}.mp3`),
      put: (key, audio) => this.blobPut(`tts/${key}.mp3`, audio, 'audio/mpeg'),
    };
  }
}
