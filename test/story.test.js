import { expect, test } from 'vitest';
import { Game } from '../src/game.js';
import { CardDB } from '../src/cards.js';
import { runTool } from '../src/tools.js';

const fili = 'Fíli the Pathfinder';
function setup() {
  const cards = new CardDB('test/fixtures/cards.json');
  cards.put({ name: fili, type_line: 'Legendary Creature — Dwarf Scout', power: '2', toughness: '2',
    oracle_text: 'Storied\nAs long as you have an enduring story, creatures you control get +1/+1.', keywords: ['Storied'] });
  cards.put({ name: 'Relic', type_line: 'Legendary Artifact — Equipment', oracle_text: 'Equipped creature gets +2/+0.' });
  cards.put({ name: 'Chapter', type_line: 'Enchantment — Saga' });
  const game = Game.create({ agentDeck: { commanders: [], cards: [{ count: 20, name: 'Island' }] } }, cards);
  function put(name, side = 'human') {
    game.place(side, 'battlefield', game.mk(name));
    return game.s[side].battlefield.at(-1);
  }
  return { game, put, cards };
}

test('Fíli and one legendary artifact are only two permanents; a third earns a permanent story', () => {
  const { game, put, cards } = setup();
  const dwarf = put(fili);
  put('Relic');
  put('Chapter', 'agent');
  expect(game.currentPT(dwarf)).toBe('2/2');
  put('Chapter');
  game.playerPermanent({ action: 'remove', name: 'Chapter' });
  const resumed = new Game(JSON.parse(JSON.stringify(game.s)), cards);
  expect(resumed.publicView().human.enduringStory).toBe(true);
  expect(resumed.publicView().agent.enduringStory).toBe(false);
  expect(resumed.currentPT(resumed.byId(dwarf.id).card)).toBe('3/3');
  expect(resumed.agentSnapshot()).toMatch(/enduring story/i);
  expect(resumed.coachSnapshot()).toMatch(/enduring story/i);
});

test('the designation survives losing Fíli but his bonus only applies while he is in play', () => {
  const { game, put } = setup();
  put('Relic');
  put('Chapter');
  put('Sol Ring');
  expect(game.publicView().human.enduringStory).toBe(false);
  put(fili);
  game.playerPermanent({ action: 'add', name: 'Dwarf', token: true, note: '2/2 red Dwarf creature' });
  const dwarf = game.s.human.battlefield.at(-1);
  expect(game.currentPT(dwarf)).toBe('3/3');
  game.playerPermanent({ action: 'remove', name: fili });
  expect(game.currentPT(dwarf)).toBe('2/2');
  expect(game.publicView().human.enduringStory).toBe(true);
});

test('give the opponent the calculated equipped size immediately on adding and removing hone counters', async () => {
  const { game, put, cards } = setup();
  const dwarf = put(fili), equipment = put('Relic');
  put('Chapter');
  game.attach(equipment.id, dwarf.id, { side: 'player', free: true });
  const hone = amount => runTool({ game, cards }, 'add_counters', { cards: [equipment.id], kind: 'hone', amount });
  expect(await hone(3)).toContain('8/3');
  expect(await hone(-1)).toContain('7/3');
  expect(game.publicView().human.battlefield[0].size).toBe('7/3');
  expect(game.coachSnapshot()).toContain('7/3');
});

test('a confirmed story from earlier in a resumed game applies to the correct player only', async () => {
  const { game, put, cards } = setup();
  const player = put(fili), opponent = put(fili, 'agent');
  expect(game.currentPT(player)).toBe('2/2');
  await runTool({ game, cards }, 'player_info', { enduring_story: true });
  expect(game.currentPT(player)).toBe('3/3');
  expect(game.currentPT(opponent)).toBe('2/2');
});

test('a Treasure can complete the story, and the tool reports the bonus before the next action', async () => {
  const { game, put, cards } = setup();
  put(fili);
  put('Relic');
  const result = await runTool({ game, cards }, 'player_permanent', { action: 'add', name: 'Treasure', token: true });
  expect(result).toMatch(/enduring story/i);
  expect(result).toContain('3/3');
});

test('an unaccented announcement uses the exact printed name returned by card lookup', async () => {
  const { game, cards, put } = setup();
  put('Chapter');
  put('Relic');
  cards.lookup = async () => cards.get(fili);
  await runTool({ game, cards }, 'player_cast', { card: 'Fili the Pathfinder', free: true });
  expect(game.s.human.battlefield.at(-1).name).toBe(fili);
  expect(game.currentPT(game.s.human.battlefield.at(-1))).toBe('3/3');
});
