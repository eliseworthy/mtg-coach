import { expect, test, vi } from 'vitest';
import { runAgent } from '../src/agent.js';
import { CardDB } from '../src/cards.js';
import { Game } from '../src/game.js';
import { Profile } from '../src/profile.js';

function setup() {
  const cards = new CardDB('test/fixtures/cards.json');
  for (const [name, oracle_text] of [
    ['Shore Leave Planet', 'This land enters tapped.'],
    ['Choked Estuary', "As this land enters, you may reveal an Island or Swamp card from your hand. If you don't, this land enters tapped."],
    ['Glacial Fortress', 'This land enters tapped unless you control a Plains or an Island.'],
  ]) cards.put({ name, type_line: 'Land', oracle_text });
  const game = Game.create({ playerName: 'Sam', agentDeck: { commanders: [], cards: [{ name: 'Island', count: 20 }] } }, cards);
  const llm = { create: vi.fn().mockResolvedValue({ content: [{ type: 'text', text: 'Go ahead.' }] }) };
  const play = text => runAgent({ game, cards, llm, profile: new Profile({}) }, 'Sam: ' + text);
  return { game, llm, play, cards };
}

test.each([
  ['I play Shore Leave Planet. And I’m moving to combat.', 'Shore Leave Planet'],
  ['Okay. I play Choked Estuary. And, again, I am swinging at you.', 'Choked Estuary'],
  ['Alright. I play Glacial Fortress and move to combat.', 'Glacial Fortress'],
  ['I play a basic Island and pass to you.', 'Island'],
])('record the land even if the opponent only answers combat or passing: %s', async (text, name) => {
  const { game, play } = setup();
  await play(text);
  expect(game.s.human.battlefield.map(c => c.name)).toEqual([name]);
  expect(game.s.human.handCount).toBe(6);
  if (name === 'Shore Leave Planet' || name === 'Choked Estuary') expect(game.s.human.battlefield[0].tapped).toBe(true);
});

test('a matching tool call does not double count a land or reduce the hand twice', async () => {
  const { game, play, llm } = setup();
  llm.create.mockResolvedValueOnce({ content: [{
    type: 'tool_use', name: 'player_permanent', id: 'land',
    input: { action: 'add', name: 'Island' },
  }] });
  await play('I play Island.');
  expect(game.s.human.battlefield).toHaveLength(1);
  expect(game.s.human.handCount).toBe(6);
  expect(llm.create.mock.calls[0][0].messages[0].content.at(-1).text).toContain('Island');
});

test('different turns can each add a copy of a basic, including tapped copies', async () => {
  const { game, play } = setup();
  await play('I play an Island.');
  game.startTurn();
  game.endTurn();
  await play('I play Island tapped.');
  expect(game.s.human.battlefield.map(c => c.tapped)).toEqual([false, true]);
});

test.each(['Can I play Island?', 'If I play Island and attack, can you block?', 'I play Island?', 'I play Island from my graveyard.', 'I play Sol Ring.', 'I play Island Sanctuary.', 'I play Island or Forest.'])('do not infer a land drop from %s', async text => {
  const { game, play } = setup();
  await play(text);
  expect(game.s.human.battlefield).toEqual([]);
});

test('a check land uses existing basic land types before the next spell', async () => {
  const { game, play } = setup();
  await play('I play Glacial Fortress.');
  expect(game.s.human.battlefield.at(-1).tapped).toBe(true);
  game.playerPermanent({ action: 'add', name: 'Island', from: 'library' });
  game.startTurn();
  game.endTurn();
  await play('I play Glacial Fortress.');
  expect(game.s.human.battlefield.at(-1).tapped).toBe(false);
});

test('an explicit land followed by a separate question still counts', async () => {
  const { game, play } = setup();
  await play('I play Island. Any responses?');
  expect(game.s.human.battlefield).toHaveLength(1);
});
