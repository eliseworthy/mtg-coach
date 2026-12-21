// What the app spends, and the limits that keep the bill predictable.
//
// Every paid call is priced and recorded by the store (data/usage.json under
// Node, the usage_* tables in D1 on Cloudflare):
//   - Claude: from each response's `usage` (tokens), at the model's list price
//   - speech: characters actually generated (cached lines are free)
//   - listening: seconds of audio transcribed
// Totals are kept per month, per player per day, per player overall, and on
// the game itself (game.s.spend).
//
// Limits (all optional, set in .env):
//   DAILY_GAMES          new games per player per day (default 3)
//   DAILY_USER_USD       what one player's play may cost per day (default 4)
//   MONTHLY_BUDGET_USD   the whole app, per month (default 50). New games stop
//                        at the budget; games already going may finish, up to
//                        MONTHLY_HARD_CAP_USD (default budget + 20%).
//   LIMIT_TZ             when "today" starts (default America/Los_Angeles)
// Admins (ADMIN_EMAILS) and local play have no limits, but are still counted.

// US dollars per million tokens (platform.claude.com pricing).
const CLAUDE_PRICES = {
  'claude-sonnet-5-5': { input: 2, write5m: 2.5, write1h: 4, read: 0.1, output: 10 },
  'claude-haiku-5-5': { input: 0.1, write5m: 0.125, write1h: 0.2, read: 0.01, output: 0.5 },
  'claude-opus-5-5': { input: 4, write5m: 5, write1h: 8, read: 0.2, output: 20 },
  'claude-fable-5-2': { input: 8, write5m: 10, write1h: 16, read: 0.2, output: 40 },
};

const num = (name, fallback) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && process.env[name] !== '' && process.env[name] !== undefined ? v : fallback;
};

export function claudePrice(model = process.env.MODEL || 'claude-sonnet-5-5') {
  const key = Object.keys(CLAUDE_PRICES).find((k) => String(model).startsWith(k)) || 'claude-sonnet-5-5';
  const p = CLAUDE_PRICES[key];
  return {
    input: num('PRICE_INPUT_PER_MTOK', p.input),
    write5m: num('PRICE_CACHE_WRITE_PER_MTOK', p.write5m),
    write1h: num('PRICE_CACHE_WRITE_1H_PER_MTOK', p.write1h),
    read: num('PRICE_CACHE_READ_PER_MTOK', p.read),
    output: num('PRICE_OUTPUT_PER_MTOK', p.output),
  };
}

// Dollars for one Claude response's `usage`.
export function claudeCost(usage = {}, model) {
  const p = claudePrice(model);
  const cc = usage.cache_creation || {};
  const w1h = cc.ephemeral_1h_input_tokens || 0;
  const w5m = cc.ephemeral_5m_input_tokens ?? Math.max(0, (usage.cache_creation_input_tokens || 0) - w1h);
  return ((usage.input_tokens || 0) * p.input + w5m * p.write5m + w1h * p.write1h + (usage.cache_read_input_tokens || 0) * p.read + (usage.output_tokens || 0) * p.output) / 1e6;
}

// Speech and listening rates. ElevenLabs Flash is $0.04 per 1,000 characters
// past a plan's included characters; Deepgram Aura-2 $0.03; Deepgram Nova-3
// $0.0077 a minute (its standard streaming rate; recorded audio is cheaper).
export function voiceCost({ kind, provider, chars = 0, seconds = 0 }) {
  if (kind === 'listen') return (seconds / 60) * num('PRICE_LISTEN_PER_MIN', 0.0077);
  const per1k = provider === 'deepgram' ? num('PRICE_DEEPGRAM_TTS_PER_1K', 0.03) : num('PRICE_ELEVENLABS_PER_1K', 0.04);
  return (chars / 1000) * per1k;
}

export function limits() {
  const budget = num('MONTHLY_BUDGET_USD', 50);
  return {
    dailyGames: num('DAILY_GAMES', 3),
    dailyUserUsd: num('DAILY_USER_USD', 4),
    monthlyBudgetUsd: budget,
    monthlyHardCapUsd: num('MONTHLY_HARD_CAP_USD', Math.round(budget * 1.2 * 100) / 100),
    tz: process.env.LIMIT_TZ || 'America/Los_Angeles',
  };
}

// "2026-12-20" in the limits' time zone.
export function dayKey(date = new Date(), tz = limits().tz) {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

const round = (x) => Math.round(x * 1e6) / 1e6;

export class LimitError extends Error {
  constructor(message, code) {
    super(message);
    this.status = 429;
    this.code = code;
  }
}

const emptyMonth = () => ({ cost: 0, claude: 0, voice: 0, listen: 0, games: 0, calls: 0, tokens: { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 } });

export class Usage {
  constructor(store) {
    this.store = store;
  }

  keys() {
    const day = dayKey();
    return { day, month: day.slice(0, 7) };
  }

  // Keep the game's own tally (shown in the profile) in step.
  tallyGame(game, kind, usd) {
    if (!game) return;
    const s = (game.s.spend ||= { total: 0, claude: 0, voice: 0, listen: 0 });
    s[kind] = round((s[kind] || 0) + usd);
    s.total = round(s.total + usd);
  }

  async claude(userId, usage, { model, game } = {}) {
    if (!usage) return 0;
    const usd = claudeCost(usage, model);
    this.tallyGame(game, 'claude', usd);
    await this.store.usageAdd({
      userId,
      ...this.keys(),
      kind: 'claude',
      usd,
      tokens: { input: usage.input_tokens || 0, cacheWrite: usage.cache_creation_input_tokens || 0, cacheRead: usage.cache_read_input_tokens || 0, output: usage.output_tokens || 0 },
    });
    return usd;
  }

  async voice(userId, event, { game } = {}) {
    const usd = voiceCost(event);
    const kind = event.kind === 'listen' ? 'listen' : 'voice';
    this.tallyGame(game, kind, usd);
    await this.store.usageAdd({ userId, ...this.keys(), kind, usd });
    return usd;
  }

  async gameStarted(userId) {
    await this.store.usageGameStarted({ userId, ...this.keys() });
  }

  // Where a player stands today.
  async standing(user) {
    const l = limits();
    const { day, month } = this.keys();
    const [today, m] = await Promise.all([this.store.usageDay(user.id, day), this.store.usageMonth(month)]);
    const unlimited = !!user.admin;
    return {
      unlimited,
      gamesToday: today.games,
      dailyGames: unlimited ? null : l.dailyGames,
      gamesLeft: unlimited ? null : Math.max(0, l.dailyGames - today.games),
      spentToday: round(today.cost),
      monthOpen: unlimited || (m?.cost || 0) < l.monthlyBudgetUsd,
    };
  }

  // Throws a LimitError if this player can't start a new game right now.
  async checkNewGame(user) {
    if (user.admin) return;
    const l = limits();
    const { day, month } = this.keys();
    const [today, m] = await Promise.all([this.store.usageDay(user.id, day), this.store.usageMonth(month)]);
    if ((m?.cost || 0) >= l.monthlyBudgetUsd) throw new LimitError("The table's closed for the rest of the month. It opens again on the 1st, and your decks and game history are saved.", 'monthly');
    if (today.games >= l.dailyGames) throw new LimitError(`That's your ${l.dailyGames} game${l.dailyGames === 1 ? '' : 's'} for today. Your decks and game history are saved, and you can start a new game tomorrow.`, 'daily-games');
    if (today.cost >= l.dailyUserUsd) throw new LimitError("You've hit today's play limit. Your decks and history are saved, and the table opens again tomorrow.", 'daily-spend');
  }

  // Throws if this player can't send another move (or use voice) right now.
  async checkPlay(user) {
    if (user.admin) return;
    const l = limits();
    const { day, month } = this.keys();
    const [today, m] = await Promise.all([this.store.usageDay(user.id, day), this.store.usageMonth(month)]);
    if ((m?.cost || 0) >= l.monthlyHardCapUsd) throw new LimitError("The table's closed for the rest of the month. This game is saved, so you can finish it when the table opens again on the 1st.", 'monthly');
    if (today.cost >= l.dailyUserUsd) throw new LimitError("You've hit today's play limit. This game is saved, so you can pick it up tomorrow.", 'daily-spend');
  }

  // The last n days (today last), with days nobody played as zeros.
  async recentDays(n = 30) {
    const { day } = this.keys();
    const t = Date.parse(`${day}T12:00:00Z`);
    const keys = Array.from({ length: n }, (_, i) => new Date(t - (n - 1 - i) * 86400_000).toISOString().slice(0, 10));
    const got = await this.store.usageDays(keys[0]);
    return keys.map((d) => ({ day: d, games: got[d]?.games || 0, cost: got[d]?.cost || 0, players: got[d]?.players || 0 }));
  }

  // For the admin view.
  async summary() {
    const l = limits();
    const { day, month } = this.keys();
    const [m, today, months, users] = await Promise.all([this.store.usageMonth(month), this.store.usageToday(day), this.store.usageMonths(6), this.store.usageUsers()]);
    const mo = m || emptyMonth();
    const rows = Object.values(today);
    return {
      month,
      spent: round(mo.cost),
      budget: l.monthlyBudgetUsd,
      hardCap: l.monthlyHardCapUsd,
      breakdown: { claude: round(mo.claude || 0), voice: round(mo.voice || 0), listen: round(mo.listen || 0) },
      games: mo.games,
      calls: mo.calls,
      tokens: mo.tokens,
      today: { spent: round(rows.reduce((n, u) => n + u.cost, 0)), games: rows.reduce((n, u) => n + u.games, 0), players: rows.length },
      todayByPlayer: today,
      players: users,
      limits: l,
      months: months.length ? months : [{ month, spent: 0, games: 0 }],
    };
  }
}
