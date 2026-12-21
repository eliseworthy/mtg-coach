// Bug reports: what a player wrote, plus enough of that moment to see what
// went wrong. `meta` is the short version the admin list shows; `details`
// (the last messages, the game log, the board as the Opponent saw it, and
// errors the page hit) is read one report at a time.
import { randomUUID } from 'node:crypto';
import { roundOf } from './game.js';

export const BUG_STATUSES = ['new', 'done'];
export const DAILY_BUG_REPORTS = 20;
export const MAX_BUG_TEXT = 4000;

const str = (v, max) => String(v ?? '').slice(0, max);
const cut = (s, max) => {
  s = String(s ?? '');
  return s.length > max ? `${s.slice(0, max)}…` : s;
};

export function buildBugReport({ user, text, game = null, client = {}, busy = false, now = new Date() }) {
  const c = client && typeof client === 'object' ? client : {};
  const errors = Array.isArray(c.errors) ? c.errors.slice(-10).map((e) => str(e, 400)) : [];
  const meta = {
    page: str(c.page, 20),
    browser: str(c.browser, 300),
    viewport: str(c.viewport, 20),
    settings: { voice: !!c.voice, handsFree: !!c.handsFree, learning: !!c.learning },
    errors: errors.length,
    ...(c.about ? { about: str(c.about, 500) } : {}),
  };
  const details = { errors };
  if (game) {
    const s = game.s;
    const who = (w) => (w === 'agent' ? 'Opponent' : w === 'player' ? s.playerName || 'Player' : w);
    Object.assign(meta, {
      gameId: s.id,
      round: roundOf(s.turn),
      playerName: str(s.playerName, 80),
      playerDeck: str(s.human?.deckName, 120),
      opponentDeck: str(s.agent?.deckName, 120),
      persona: s.persona || null,
      coaching: s.coaching || null,
      over: !!s.over,
      busy: !!busy,
    });
    details.transcript = (s.transcript || []).slice(-30).map((t) => ({ role: t.role, private: !!t.private, text: cut(t.text, 2000), ts: t.ts || null }));
    details.log = (s.log || []).slice(-60).map((l) => cut(`R${roundOf(l.turn)} ${who(l.who)}: ${l.text}`, 400));
    details.hand = (s.human?.privateHand || []).slice(0, 30).map((n) => str(n, 120));
    try {
      details.board = cut(game.agentSnapshot(), 20000);
    } catch (e) {
      details.board = `(couldn't draw the board: ${e.message})`;
    }
  }
  return { id: randomUUID(), userId: user.id, createdAt: now.toISOString(), text: cut(String(text || '').trim(), MAX_BUG_TEXT), meta, details };
}
