// The store under Node: plain files in data/ (or DATA_DIR).
//   data/users/<id>/user.json      a signed-in player
//                   profile.json   the coach's memory
//                   games/*.json   every game, saved after each move
//                   games.json     a summary of each game, for the profile page
//                   current.json   the game they're in
//                   decks/*.txt    their saved decklists
//   data/usage.json                the spending ledger
//   data/bug-reports.json          players' bug reports (the newest 500)
// The local player (no Google sign-in) uses data/ itself: the layout the app
// always had, which the MCP server shares.
//
// Every method is async so this and the D1 store (src/storage/d1.js) are
// interchangeable.
import fs from 'node:fs';
import path from 'node:path';
import { dataPath, readJSON, writeJSON } from '../store.js';
import { LOCAL_ID, ID_RE, gameSummary, validGameId, deckSlug } from '../users.js';

const round = (x) => Math.round(x * 1e6) / 1e6;
const KEEP_DAYS = 45;

export class FileStore {
  constructor() {
    this.ledger = null;
    this.saveTimer = null;
  }

  // A path inside a player's folder.
  path(userId, ...parts) {
    if (userId === LOCAL_ID) return dataPath(...parts);
    if (!ID_RE.test(String(userId))) throw new Error('Bad user id');
    return dataPath('users', userId, ...parts);
  }

  // ---------- players ----------
  async getUser(id) {
    if (!ID_RE.test(String(id))) return null;
    return readJSON(dataPath('users', id, 'user.json'), null);
  }

  async putUser(user) {
    writeJSON(dataPath('users', user.id, 'user.json'), user);
  }

  async listUsers() {
    const dir = dataPath('users');
    if (!fs.existsSync(dir)) return [];
    return fs
      .readdirSync(dir)
      .filter((id) => ID_RE.test(id))
      .map((id) => readJSON(dataPath('users', id, 'user.json'), null))
      .filter(Boolean);
  }

  async deleteUser(id) {
    if (!ID_RE.test(String(id))) throw new Error('Bad user id');
    fs.rmSync(dataPath('users', id), { recursive: true, force: true });
    const bugs = this.readBugs();
    if (bugs.some((b) => b.userId === id)) writeJSON(dataPath('bug-reports.json'), bugs.filter((b) => b.userId !== id));
  }

  // Copy the pre-accounts data (data/ itself) into this player's folder, once.
  async migrateLegacy(user) {
    const marker = dataPath('users', '.legacy-copied');
    if (fs.existsSync(marker)) return false;
    const copied = [];
    for (const name of ['profile.json', 'games', 'decks', 'current.json']) {
      const from = dataPath(name);
      const to = this.path(user.id, name);
      if (!fs.existsSync(from) || fs.existsSync(to)) continue;
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.cpSync(from, to, { recursive: true });
      copied.push(name);
    }
    fs.mkdirSync(path.dirname(marker), { recursive: true });
    fs.writeFileSync(marker, JSON.stringify({ to: user.id, at: new Date().toISOString(), copied }));
    return copied.length > 0;
  }

  // ---------- the coach's memory ----------
  async getProfile(userId) {
    return readJSON(this.path(userId, 'profile.json'), null);
  }

  async putProfile(userId, data) {
    writeJSON(this.path(userId, 'profile.json'), data);
  }

  // ---------- games ----------
  async getGame(userId, id) {
    if (!validGameId(id)) return null;
    return readJSON(this.path(userId, 'games', `${id}.json`), null);
  }

  async putGame(userId, s) {
    writeJSON(this.path(userId, 'games', `${s.id}.json`), s);
    const file = this.path(userId, 'games.json');
    const index = readJSON(file, null) || this.rebuildIndex(userId);
    index[s.id] = gameSummary(s);
    writeJSON(file, index);
  }

  rebuildIndex(userId) {
    const dir = this.path(userId, 'games');
    const index = {};
    if (fs.existsSync(dir)) {
      for (const f of fs.readdirSync(dir).filter((f) => f.endsWith('.json'))) {
        const s = readJSON(path.join(dir, f), null);
        if (s?.id) index[s.id] = { ...gameSummary(s), updatedAt: fs.statSync(path.join(dir, f)).mtime.toISOString() };
      }
    }
    writeJSON(this.path(userId, 'games.json'), index);
    return index;
  }

  async listGames(userId) {
    let index = readJSON(this.path(userId, 'games.json'), null);
    // Games saved by something else (the MCP server shares local play's folder).
    const dir = this.path(userId, 'games');
    const onDisk = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.json')).length : 0;
    if (!index || Object.keys(index).length !== onDisk) index = this.rebuildIndex(userId);
    return Object.values(index).sort((a, b) => String(b.createdAt || b.updatedAt).localeCompare(String(a.createdAt || a.updatedAt)));
  }

  async getCurrentGame(userId) {
    return readJSON(this.path(userId, 'current.json'), null)?.id || null;
  }

  async setCurrentGame(userId, id) {
    writeJSON(this.path(userId, 'current.json'), { id });
  }

  // ---------- decks ----------
  async listDecks(userId) {
    const dir = this.path(userId, 'decks');
    if (!fs.existsSync(dir)) return [];
    return fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.txt'))
      .sort()
      .map((f) => ({ id: f.replace(/\.txt$/, ''), text: fs.readFileSync(path.join(dir, f), 'utf8') }));
  }

  async putDeck(userId, id, text) {
    const file = this.path(userId, 'decks', `${deckSlug(id)}.txt`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }

  async deleteDeck(userId, id) {
    const file = this.path(userId, 'decks', `${deckSlug(id)}.txt`);
    if (!fs.existsSync(file)) return false;
    fs.unlinkSync(file);
    return true;
  }

  // ---------- the admin dashboard ----------
  async playerIds() {
    return [LOCAL_ID, ...(await this.listUsers()).map((u) => u.id)].filter((id) => fs.existsSync(this.path(id)));
  }

  async listAllGames() {
    const all = [];
    for (const id of await this.playerIds()) {
      if (!fs.existsSync(this.path(id, 'games'))) continue;
      for (const g of await this.listGames(id)) all.push({ userId: id, ...g });
    }
    return all.sort((a, b) => String(b.createdAt || b.updatedAt).localeCompare(String(a.createdAt || a.updatedAt)));
  }

  async countsByPlayer() {
    const decks = {};
    for (const id of await this.playerIds()) {
      const n = (await this.listDecks(id)).length;
      if (n) decks[id] = n;
    }
    const bugs = {};
    for (const b of this.readBugs()) bugs[b.userId] = (bugs[b.userId] || 0) + 1;
    return { decks, bugs };
  }

  async usageDays(from) {
    const out = {};
    for (const [day, players] of Object.entries(this.usage.days)) {
      if (day < from) continue;
      const rows = Object.values(players);
      out[day] = { games: rows.reduce((n, r) => n + (r.games || 0), 0), cost: round(rows.reduce((n, r) => n + (r.cost || 0), 0)), players: rows.length };
    }
    return out;
  }

  // ---------- bug reports ----------
  readBugs() {
    return readJSON(dataPath('bug-reports.json'), null) || [];
  }

  async addBugReport(r) {
    const bugs = this.readBugs();
    bugs.push({ ...r, status: 'new' });
    writeJSON(dataPath('bug-reports.json'), bugs.slice(-500));
  }

  async withNames(b) {
    const u = b.userId === LOCAL_ID ? { name: 'Local play', email: '' } : await this.getUser(b.userId);
    return { ...b, name: u?.name || '', email: u?.email || '' };
  }

  // Newest first, without the details.
  async listBugReports(limit = 200) {
    const list = this.readBugs().slice(-limit).reverse();
    return Promise.all(list.map(({ details, ...b }) => this.withNames(b)));
  }

  async getBugReport(id) {
    const b = this.readBugs().find((x) => x.id === String(id));
    return b ? this.withNames(b) : null;
  }

  async setBugReportStatus(id, status) {
    const bugs = this.readBugs();
    const b = bugs.find((x) => x.id === String(id));
    if (!b) return false;
    b.status = status;
    writeJSON(dataPath('bug-reports.json'), bugs);
    return true;
  }

  async countBugReports({ userId, since, status } = {}) {
    return this.readBugs().filter((b) => (!userId || b.userId === userId) && (!since || b.createdAt >= since) && (!status || b.status === status)).length;
  }

  // ---------- spending ----------
  get usage() {
    if (!this.ledger) {
      this.ledger = readJSON(dataPath('usage.json'), null) || {};
      this.ledger.months ||= {};
      this.ledger.days ||= {};
      this.ledger.users ||= {};
    }
    return this.ledger;
  }

  saveUsage() {
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    if (this.ledger) writeJSON(dataPath('usage.json'), this.ledger);
  }

  // Many small writes during a turn: batch them.
  saveUsageSoon() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => this.saveUsage(), 1000);
    this.saveTimer.unref?.();
  }

  monthRow(month) {
    return (this.usage.months[month] ||= { cost: 0, claude: 0, voice: 0, listen: 0, games: 0, calls: 0, tokens: { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 } });
  }

  dayRow(day, userId) {
    const d = (this.usage.days[day] ||= {});
    return (d[userId] ||= { cost: 0, games: 0 });
  }

  userRow(userId) {
    return (this.usage.users[userId] ||= { cost: 0, games: 0 });
  }

  async usageAdd({ userId, day, month, kind, usd, tokens }) {
    const m = this.monthRow(month);
    m.cost = round(m.cost + usd);
    m[kind] = round((m[kind] || 0) + usd);
    if (tokens) {
      m.calls++;
      for (const k of ['input', 'cacheWrite', 'cacheRead', 'output']) m.tokens[k] += tokens[k] || 0;
    }
    const d = this.dayRow(day, userId);
    d.cost = round(d.cost + usd);
    const u = this.userRow(userId);
    u.cost = round(u.cost + usd);
    this.saveUsageSoon();
  }

  async usageGameStarted({ userId, day, month }) {
    this.monthRow(month).games++;
    this.dayRow(day, userId).games++;
    this.userRow(userId).games++;
    const keys = Object.keys(this.usage.days).sort();
    for (const k of keys.slice(0, Math.max(0, keys.length - KEEP_DAYS))) delete this.usage.days[k];
    this.saveUsage();
  }

  async usageDay(userId, day) {
    return { ...(this.usage.days[day]?.[userId] || { cost: 0, games: 0 }) };
  }

  async usageMonth(month) {
    const m = this.usage.months[month];
    return m ? JSON.parse(JSON.stringify(m)) : null;
  }

  async usageToday(day) {
    return JSON.parse(JSON.stringify(this.usage.days[day] || {}));
  }

  async usageUsers() {
    return JSON.parse(JSON.stringify(this.usage.users));
  }

  async usageMonths(limit = 6) {
    return Object.entries(this.usage.months)
      .sort(([a], [b]) => b.localeCompare(a))
      .slice(0, limit)
      .map(([month, v]) => ({ month, spent: round(v.cost), games: v.games }));
  }
}
