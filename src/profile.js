// The coach's long-term memory of the player, in data/profile.json. It grows
// game over game, so the coach can notice habits that no single chat would.
import { dataPath, readJSON, writeJSON } from './store.js';

const MAX_LESSONS = 80;

// Under Node it lives in a file. Elsewhere, pass { data, save(data) }: save is
// called after every change (in order), and flush() waits for the writes.
const EMPTY = () => ({ lessons: [], games: [], record: { agent: 0, player: 0, draw: 0 } });

export class Profile {
  constructor(source = dataPath('profile.json')) {
    if (typeof source === 'string') {
      this.file = source;
      this.d = readJSON(source, null) || EMPTY();
    } else {
      this.sink = source.save;
      this.d = source.data || EMPTY();
    }
    this.d.lessons ||= [];
    this.d.games ||= [];
    this.d.record ||= { agent: 0, player: 0, draw: 0 };
    this.pending = Promise.resolve();
  }

  save() {
    if (this.file) return writeJSON(this.file, this.d);
    const snapshot = JSON.parse(JSON.stringify(this.d));
    this.pending = this.pending.then(() => this.sink(snapshot)).catch((e) => console.error('[profile] save failed:', e.message));
    return this.pending;
  }

  flush() {
    return this.pending;
  }

  addLesson(text, category = 'habit', gameId = null) {
    const t = String(text).trim();
    if (!t) return;
    if (this.d.lessons.some((l) => l.text.toLowerCase() === t.toLowerCase())) return;
    this.d.lessons.push({ date: new Date().toISOString().slice(0, 10), text: t, category, gameId });
    if (this.d.lessons.length > MAX_LESSONS) this.d.lessons.splice(0, this.d.lessons.length - MAX_LESSONS);
    this.save();
  }

  recordGame(state, winner, summary, lessons = []) {
    if (this.d.games.some((g) => g.id === state.id)) return; // already recorded
    this.d.games.push({
      id: state.id,
      date: new Date().toISOString().slice(0, 10),
      agentDeck: state.agent.deckName,
      playerDeck: state.human.deckName,
      turns: state.turn,
      rounds: Math.ceil((state.turn || 0) / 2),
      winner,
      summary,
    });
    this.d.record[winner] = (this.d.record[winner] || 0) + 1;
    for (const l of lessons) this.addLesson(l, 'habit', state.id);
    this.save();
  }

  // Text block injected into the system prompt.
  block(playerName) {
    const { games, lessons, record } = this.d;
    if (!games.length && !lessons.length) {
      return `This is your first game with ${playerName}. You have no notes on them yet — pay attention, and save what you learn.`;
    }
    const recent = games.slice(-5).map((g) => `- ${g.date}: your ${g.agentDeck} vs their ${g.playerDeck || 'deck'} — winner: ${g.winner}. ${g.summary || ''}`);
    const notes = lessons.slice(-25).map((l) => `- [${l.category}] ${l.text} (${l.date})`);
    return [
      `You've played ${games.length} game(s) with ${playerName}. Record — ${playerName}: ${record.player || 0}, you: ${record.agent || 0}, draws: ${record.draw || 0}.`,
      recent.length ? `Recent games:\n${recent.join('\n')}` : '',
      notes.length ? `Your coaching notes on ${playerName} (oldest first). Check whether they're improving on these, and say so when they do:\n${notes.join('\n')}` : '',
    ]
      .filter(Boolean)
      .join('\n\n');
  }
}
