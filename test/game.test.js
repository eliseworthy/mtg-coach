import { expect, test, vi } from 'vitest';
import { parseDecklist } from '../src/deck.js';
import { Game, roundOf } from '../src/game.js';
import { manaValue, parseCost } from '../src/mana.js';
import { CardDB } from '../src/cards.js';
import { combatTags, explain } from '../public/learning.js';
import { askCoach } from '../src/coach.js';
import { splitVoices } from '../src/agent.js';
import { systemBlocks } from '../src/prompts.js';
import { gameBrief } from '../src/playbook.js';
import { Profile } from '../src/profile.js';
import { speechText } from '../src/voice.js';
import { makeLLM } from '../src/llm.js';

function match() {
  const agentDeck = parseDecklist('Commander\n1 Talrand, Sky Summoner\nDeck\n99 Island');
  return Game.create({ agentDeck, playerName: 'Sam' }, new CardDB('test/fixtures/cards.json'));
}

test('a numbered Commander section is a heading, even with a colon', () => {
  const deck = parseDecklist('Commander: (1)\n1 Talrand, Sky Summoner\nDeck (99)\n99 Island');
  expect(deck.commanders).toEqual(['Talrand, Sky Summoner']);
  expect(deck.total).toBe(100);
});

test('exclude tokens and maybeboard cards from a pasted library', () => {
  const deck = parseDecklist('99 Island\nTokens\n5 Bird\nMaybeboard\n1 Forest', 'Talrand');
  expect(deck.cards).toEqual([{ name: 'Island', count: 99 }]);
});

test('opening seven never includes the commander or duplicates a physical card', () => {
  const { agent } = match().s;
  expect(agent.command.map(c => c.name)).toEqual(['Talrand, Sky Summoner']);
  expect(agent.hand).toHaveLength(7);
  expect(agent.library).toHaveLength(92);
  expect(new Set([...agent.hand, ...agent.library].map(c => c.id)).size).toBe(99);
});

test.each([[1, 1], [2, 1], [3, 2], [12, 6]])('turn %i belongs to round %i', (turn, round) => {
  expect(roundOf(turn)).toBe(round);
});

test.each([['{X}{U}{U}', 2], ['{2/W}{2/U}', 4], ['{W/U}{G/P}', 2], ['{0}', 0]])(
  'mana value off the stack for %s is %i', (cost, expected) => {
    expect(manaValue(parseCost(cost))).toBe(expected);
  });

test('cached cards can be found without matching capitalization', async () => {
  const db = new CardDB('test/fixtures/cards.json');
  expect((await db.lookup('sOl RiNg')).name).toBe('Sol Ring');
});

test('combat reminders distinguish attacking from granting a restriction to others', () => {
  const card = { name: 'Scout', type: 'Creature', oracle: "Scout can't be blocked.\nCreatures your opponents control can't block." };
  expect(combatTags(card)).toEqual(["Can't be blocked"]);
  expect(explain({ ...card, zone: 'hand', tapped: true }).now).toEqual([]);
});

test('a card name prefix alone does not make a restriction self-referential', () => {
  expect(combatTags({ type: 'Creature', name: 'Rat', oracle: "Rats can't block." })).toEqual([]);
});

test('coach asides keep their own voice and reading order', () => {
  expect(splitVoices('Draw. <coach>Count\nlands.</coach> Pass.')).toEqual([
    { role: 'opponent', text: 'Draw.' }, { role: 'coach', text: 'Count\nlands.' }, { role: 'opponent', text: 'Pass.' },
  ]);
  expect(speechText('{T}: Add {U}.')).toMatch(/tap.*blue/i);
});

test('offline coaching uses private hand information without sharing it with either opponent interface', async () => {
  vi.stubEnv('MOCK_LLM', '1');
  const game = match();
  const profile = new Profile({});
  game.coachSnapshot = () => 'Hand (private, shown only to you):\nSecret Card — instant\n  Battlefield';
  const answer = await askCoach({ game, profile, llm: makeLLM({ getGame: () => game }) }, 'Which play?');
  expect(answer).toContain('Secret Card');
  expect(game.s.transcript.at(-1)).toMatchObject({ private: true, role: 'coach' });
  expect(game.s.messages).toEqual([]);
  for (const prompt of [systemBlocks(game.s, profile), gameBrief(game.s, profile)]) {
    expect(JSON.stringify(prompt)).toContain('Sam');
    expect(JSON.stringify(prompt)).not.toContain('Secret Card');
  }
});

test('a failed coach request leaves no unanswered turn in the next conversation', async () => {
  const game = match();
  game.coachSnapshot = () => 'Empty board';
  const llm = { create: vi.fn().mockRejectedValue(new Error('offline')) };
  await expect(askCoach({ game, profile: new Profile({}), llm }, 'Attack?')).rejects.toThrow('offline');
  expect(game.s.coachMessages).toEqual([]);
});

test('first mulligan is free, second keeps six, and no cards leave the deck', () => {
  const game = match();
  game.mulligan();
  expect(game.s.bottomOwed).toBe(0);
  game.mulligan();
  expect(game.s.bottomOwed).toBe(1);
  game.putOnBottom([game.s.agent.hand[0].id]);
  expect(game.s.agent.hand).toHaveLength(6);
  expect(game.s.agent.library).toHaveLength(93);
  expect(game.s.bottomOwed).toBe(0);
});

test('invalid mulligan selection cannot lose cards before a retry', () => {
  const game = match();
  for (let i = 0; i < 3; i++) game.mulligan();
  const before = structuredClone(game.s.agent);
  expect(() => game.putOnBottom([before.hand[0].id, 'absent'])).toThrow();
  expect(game.s.agent).toEqual(before);
  expect(game.s.bottomOwed).toBe(2);
});

test('blank card references cannot silently select the first card', () => {
  const game = match();
  expect(() => game.take('agent', 'hand', '   ')).toThrow();
  expect(game.s.agent.hand).toHaveLength(7);
});
