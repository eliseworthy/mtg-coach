// The coach's long-term memory of the player. Lives on the Sprite's disk,
// so it survives sleep and grows game over game. This is the "why Sprites"
// part of the project: a stateless chatbot can't notice your habits.
import { dataPath, readJSON, writeJSON } from './store.js';

const MAX_LESSONS = 80;

export class Profile {
  constructor(file = dataPath('profile.json')) {
    this.file = file;
    this.d = readJSON(file, null) || { lessons: [], games: [], record: { agent: 0, player: 0, draw: 0 } };
  }

  save() {
    writeJSON(this.file, this.d);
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
