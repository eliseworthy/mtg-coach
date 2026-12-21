// The admin dashboard: a few totals, games per day, and one row per player
// with who they are and how they play. Built from data the stores already
// keep: players, game summaries, saved decks, bug reports and the spending
// ledger.
import { playerStats } from './users.js';

const DAY = 86400_000;
const cents = (x) => Math.round((x || 0) * 100) / 100;

export function buildDashboard({ users, games, counts = {}, usage, days = [], newBugReports = 0, now = Date.now() }) {
  const byPlayer = {};
  for (const g of games) (byPlayer[g.userId] ||= []).push(g);
  const weekAgo = now - 7 * DAY;
  const recent = (iso) => !!iso && Date.parse(iso) >= weekAgo;

  const players = users.map((u) => {
    const mine = byPlayer[u.id] || [];
    const s = playerStats(mine);
    const spent = usage.players?.[u.id];
    const today = usage.todayByPlayer?.[u.id];
    return {
      id: u.id,
      name: u.name || '',
      email: u.email || '',
      picture: u.picture || '',
      admin: !!u.admin,
      joined: u.createdAt || null,
      lastSeen: u.lastSeenAt || null,
      lastPlayed: s.lastPlayed,
      games: mine.length,
      finished: s.played,
      inProgress: s.unfinished,
      wins: s.wins,
      losses: s.losses,
      draws: s.draws,
      winRate: s.winRate,
      avgRounds: s.avgRounds,
      minutes: mine.reduce((n, g) => n + (g.minutes || 0), 0),
      topDeck: s.byDeck[0]?.deck || null,
      decks: counts.decks?.[u.id] || 0,
      bugReports: counts.bugs?.[u.id] || 0,
      spent: cents(spent?.cost),
      today: { games: today?.games || 0, spent: cents(today?.cost) },
    };
  });
  players.sort((a, b) => String(b.lastSeen || '').localeCompare(String(a.lastSeen || '')) || a.name.localeCompare(b.name));

  return {
    generatedAt: new Date(now).toISOString(),
    month: usage.month,
    totals: {
      players: players.length,
      newThisWeek: players.filter((p) => recent(p.joined)).length,
      activeThisWeek: players.filter((p) => recent(p.lastSeen)).length,
      gamesThisMonth: usage.games || 0,
      gamesToday: usage.today?.games || 0,
      spentThisMonth: cents(usage.spent),
      budget: usage.budget,
      newBugReports,
    },
    days: days.map((d) => ({ ...d, cost: cents(d.cost) })),
    players,
  };
}
