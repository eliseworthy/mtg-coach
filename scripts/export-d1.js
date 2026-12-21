// Move games, decks, the coach's notes, spending and the card cache from a
// data/ folder into the Cloudflare database.
//
//   node scripts/export-d1.js [data-folder] > import.sql
//   npx wrangler d1 execute mtg-coach --remote --file import.sql
//
// Data from before accounts existed (data/profile.json, games/, decks/,
// current.json) is filed under a placeholder owner and moves into the first
// admin's account when they sign in (ADMIN_EMAILS). Players who signed in
// under Node (data/users/<id>/) keep their accounts.
//
// D1 caps a statement at 100 KB, so a big game goes in in pieces.
import fs from 'node:fs';
import path from 'node:path';
import { pack, LEGACY_ID } from '../src/storage/d1.js';
import { gameSummary, ID_RE } from '../src/users.js';

const dir = path.resolve(process.argv[2] || 'data');
if (!fs.existsSync(dir)) {
  console.error(`No folder at ${dir}`);
  process.exit(1);
}
const read = (...p) => {
  try {
    return JSON.parse(fs.readFileSync(path.join(...p), 'utf8'));
  } catch {
    return null;
  }
};
const q = (v) => (v === null || v === undefined ? 'NULL' : typeof v === 'number' ? String(v) : typeof v === 'boolean' ? (v ? '1' : '0') : `'${String(v).replace(/'/g, "''")}'`);
const out = [];
const counts = { players: 0, games: 0, decks: 0, profiles: 0, cards: 0 };
const PIECE = 90_000;

async function exportFolder(userId, folder) {
  const profile = read(folder, 'profile.json');
  if (profile) {
    out.push(`INSERT OR REPLACE INTO profiles (user_id, data, updated_at) VALUES (${q(userId)}, ${q(JSON.stringify(profile))}, ${q(new Date().toISOString())});`);
    counts.profiles++;
  }
  const gamesDir = path.join(folder, 'games');
  if (fs.existsSync(gamesDir)) {
    for (const f of fs.readdirSync(gamesDir).filter((f) => f.endsWith('.json')).sort()) {
      const s = read(gamesDir, f);
      if (!s?.id) continue;
      const g = gameSummary(s);
      g.updatedAt = fs.statSync(path.join(gamesDir, f)).mtime.toISOString();
      const state = await pack(s);
      const pieces = state.match(new RegExp(`[^]{1,${PIECE}}`, 'g'));
      out.push(
        `INSERT OR REPLACE INTO games (user_id, id, created_at, updated_at, over, winner, turn, minutes, player_deck, opponent_deck, player_name, persona, summary, messages, cost, state) VALUES (${[userId, g.id, g.createdAt, g.updatedAt, g.over, g.winner, g.turn, g.minutes, g.playerDeck, g.opponentDeck, g.playerName, g.persona, g.summary, g.messages, g.cost, pieces[0]].map(q).join(', ')});`,
      );
      for (const piece of pieces.slice(1)) out.push(`UPDATE games SET state = state || ${q(piece)} WHERE user_id = ${q(userId)} AND id = ${q(g.id)};`);
      counts.games++;
    }
  }
  const current = read(folder, 'current.json');
  if (current?.id) out.push(`INSERT OR REPLACE INTO current_games (user_id, game_id) VALUES (${q(userId)}, ${q(current.id)});`);
  const decksDir = path.join(folder, 'decks');
  if (fs.existsSync(decksDir)) {
    for (const f of fs.readdirSync(decksDir).filter((f) => f.endsWith('.txt')).sort()) {
      out.push(`INSERT OR REPLACE INTO decks (user_id, id, text, updated_at) VALUES (${q(userId)}, ${q(f.replace(/\.txt$/, ''))}, ${q(fs.readFileSync(path.join(decksDir, f), 'utf8'))}, ${q(new Date().toISOString())});`);
      counts.decks++;
    }
  }
}

// Before accounts: the owner's.
await exportFolder(LEGACY_ID, dir);

// Players who signed in under Node.
const usersDir = path.join(dir, 'users');
if (fs.existsSync(usersDir)) {
  for (const id of fs.readdirSync(usersDir).filter((id) => ID_RE.test(id))) {
    const u = read(usersDir, id, 'user.json');
    if (!u) continue;
    out.push(
      `INSERT OR REPLACE INTO users (id, google_sub, email, email_verified, name, picture, created_at, last_seen_at, session_version) VALUES (${[u.id, u.googleSub, u.email, u.emailVerified, u.name, u.picture, u.createdAt, u.lastSeenAt, u.sessionVersion || 0].map(q).join(', ')});`,
    );
    counts.players++;
    await exportFolder(id, path.join(usersDir, id));
  }
}

// Spending.
const usage = read(dir, 'usage.json');
if (usage) {
  for (const [month, m] of Object.entries(usage.months || {})) {
    const t = m.tokens || {};
    out.push(`INSERT OR REPLACE INTO usage_months (month, cost, claude, voice, listen, games, calls, input_tokens, cache_write_tokens, cache_read_tokens, output_tokens) VALUES (${[month, m.cost, m.claude, m.voice, m.listen, m.games, m.calls, t.input, t.cacheWrite, t.cacheRead, t.output].map((v) => q(v ?? 0)).join(', ')});`);
  }
  for (const [day, byUser] of Object.entries(usage.days || {})) {
    for (const [userId, d] of Object.entries(byUser)) out.push(`INSERT OR REPLACE INTO usage_days (day, user_id, cost, games) VALUES (${[day, userId === 'local' ? LEGACY_ID : userId, d.cost || 0, d.games || 0].map(q).join(', ')});`);
  }
  for (const [userId, u] of Object.entries(usage.users || {})) out.push(`INSERT OR REPLACE INTO usage_users (user_id, cost, games) VALUES (${[userId === 'local' ? LEGACY_ID : userId, u.cost || 0, u.games || 0].map(q).join(', ')});`);
}

// The card cache, so nothing needs fetching from Scryfall again.
const cards = read(dir, 'cards.json');
if (cards) {
  let batch = [];
  let size = 0;
  const flush = () => {
    if (batch.length) out.push(`INSERT OR REPLACE INTO cards (key, data) VALUES ${batch.join(', ')};`);
    batch = [];
    size = 0;
  };
  for (const [key, c] of Object.entries(cards)) {
    const row = `(${q(key)}, ${q(JSON.stringify(c))})`;
    if (size + row.length > PIECE) flush();
    batch.push(row);
    size += row.length;
    counts.cards++;
  }
  flush();
}

process.stdout.write(`${out.join('\n')}\n`);
console.error(`Exported ${counts.games} games, ${counts.decks} decks, ${counts.profiles} coach memories, ${counts.players} signed-in players and ${counts.cards} cached cards from ${dir}.`);
const big = out.filter((s) => Buffer.byteLength(s) > 100_000).length;
if (big) console.error(`Warning: ${big} statements are over D1's 100 KB limit.`);
