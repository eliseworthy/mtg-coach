// Run from the repo root with node audit/keywords.mjs. Diagnostic only.
// No live model, provider, saved game or network access.
import { Game } from '../src/game.js';
import { CardDB } from '../src/cards.js';
import { combatTags, explain } from '../public/learning.js';

const results = [];
function probe(name, expected, scenario) {
  const db = new CardDB('test/fixtures/cards.json');
  const g = Game.create({ agentDeck: { cards: [{ name: 'Island', count: 30 }], commanders: [] } }, db);
  g.startTurn();
  function put(oracle_text = '', options = {}) {
    const { side = 'agent', fresh = false, ...card } = options;
    const name = card.name || 'Unit ' + g.s.nextId;
    db.put({ name, oracle_text, type_line: 'Creature', power: '2', toughness: '2', ...card });
    g.place(side, 'battlefield', g.mk(name));
    const c = g.s[side].battlefield.at(-1);
    if (!fresh) c.enteredTurn = g.s.turn - 1;
    return c;
  }
  const actual = scenario(g, put);
  results.push([actual === expected ? 'OK' : 'Gap', name, expected, actual]);
}

function attempt(fn) {
  try { fn(); return 'allowed'; } catch (error) {
    if (!/attack|tapped|haste|sick|defender|duplicate|already|shroud|protection|target|mana|pay/i.test(error.message)) throw error;
    return 'rejected';
  }
}

probe('Lifelink, 3 damage to a player: source controller life', 43, (g, put) => {
  const c = put('Lifelink', { keywords: ['Lifelink'] });
  g.combatDamage('player', [{ source: c.id, amount: 3 }]);
  return g.s.agent.life;
});
probe('Infect, 3 damage: poison / remaining life', '3 / 40', (g, put) => {
  const c = put('Infect', { keywords: ['Infect'] });
  g.combatDamage('player', [{ source: c.id, amount: 3 }]);
  return g.s.human.poison + ' / ' + g.s.human.life;
});
for (const [label, text, expected] of [
  ['Toxic 2', 'Toxic 2', 2],
  ['Two instances of toxic', 'Toxic 2\nToxic 1', 3],
  ['Creates tokens with toxic, no toxic itself', 'When this creature enters, create a 1/1 creature token with toxic 1.', 0],
]) probe(label + ': poison after one hit', expected, (g, put) => {
  const c = put(text);
  g.combatDamage('player', [{ source: c.id, amount: 2 }]);
  return g.s.human.poison || 0;
});

for (const [label, oracle, fresh, expected] of [
  ['Defender', 'Defender', false, 'rejected'],
  ['Unconditional attack restriction', "This creature can't attack.", false, 'rejected'],
  ['Fresh creature', '', true, 'rejected'],
  ['Printed haste', 'Haste', true, 'allowed'],
  ['Grants haste only to others', 'Other creatures you control have haste.', true, 'rejected'],
  ['Unpaid activated haste', '{R}: This creature gains haste until end of turn.', true, 'rejected'],
]) probe(label + ': attack', expected, (g, put) => {
  const c = put(oracle, { fresh });
  return attempt(() => g.attack([c.id]));
});

probe('Invalid second attacker: first attacker remains untapped', true, (g, put) => {
  const a = put(), b = put();
  b.tapped = true;
  attempt(() => g.attack([a.id, b.id]));
  return !a.tapped;
});
probe('Same vigilant attacker listed twice', 'rejected', (g, put) => {
  const a = put('Vigilance');
  return attempt(() => g.attack([a.id, a.id]));
});
probe('Own creature entered last turn, still before next own turn: tap ability', 'rejected', (g, put) => {
  const c = put('{T}: Draw a card.', { fresh: true });
  g.endTurn();
  return attempt(() => g.activate(c.id, { tapSelf: true }));
});
probe('Treasure token without animation: attack', 'rejected', g => {
  g.createTokens({ name: 'Treasure', text: 'Artifact' });
  return attempt(() => g.attack([g.s.agent.battlefield[0].id]));
});

for (const [kind, expected] of [['printed', true], ['counter', true], ['effect on others', false]]) {
  probe('Vigilance via ' + kind + ': stays untapped', expected, (g, put) => {
    const c = put(kind === 'printed' ? 'Vigilance' : kind === 'counter' ? '' : 'Other creatures you control have vigilance.');
    if (kind === 'counter') g.addCounters([c.id], 'vigilance', 1);
    g.attack([c.id]);
    return !c.tapped;
  });
}
probe('Stun counter on untap: tapped / counters left', 'true / 0', (g, put) => {
  const c = put();
  c.tapped = true;
  g.addCounters([c.id], 'stun', 1);
  g.untapStep('agent');
  return c.tapped + ' / ' + (c.counters?.stun || 0);
});
probe('Opposing stat counters cancel: remaining size', '3/3', (g, put) => {
  const c = put();
  g.addCounters([c.id], '+1/+1', 2);
  g.addCounters([c.id], '-1/-1', 1);
  return g.currentPT(c);
});

const artifact = { type_line: 'Artifact Creature — Borg' };
const grant = 'Artifact creatures you control have flying, double strike, vigilance, menace, lifelink, and ward {2}.';
probe('One, Borg Evolved: abilities granted to another artifact creature', 6, (g, put) => {
  put(grant, { ...artifact, name: 'One, Borg Evolved' });
  return g.staticBonus(put('', artifact)).keywords.length;
});
probe('Command Subadjunct: another artifact creature gains vigilance', true, (g, put) => {
  put('Artifact creatures you control have vigilance.', artifact);
  return g.hasKeyword(put('', artifact), 'vigilance');
});
probe('Learning mode: granted vigilance shown on recipient', true, (g, put) => {
  put('Artifact creatures you control have vigilance.', artifact);
  put('', artifact);
  return combatTags(g.publicView().agent.battlefield[1]).includes('Vigilance');
});
probe('Learning mode: no flying tag for an activated ability before activation', false, (g, put) => {
  put('{U}: This creature gains flying until end of turn.');
  return combatTags(g.publicView().agent.battlefield[0]).includes('Flying');
});
probe('Learning mode: storied has a dedicated explanation', true, () =>
  explain({ type: 'creature', oracle: 'Storied', keywords: ['Storied'] }).keywords.some(k => /enduring story/i.test(k.meaning)));
probe('Changeling receives a Dwarf bonus', '3/3', (g, put) => {
  put('Dwarves you control get +1/+1.');
  return g.currentPT(put('Changeling', { keywords: ['Changeling'] }));
});
probe('Devoid creature with a red pip receives a colorless bonus', '3/3', (g, put) => {
  put('Colorless creatures you control get +1/+1.');
  return g.currentPT(put('Devoid', { keywords: ['Devoid'], mana_cost: '{R}' }));
});
probe('Equipment with two hone counters on a 2/2', '4/2', (g, put) => {
  const c = put(), e = put('Equip {1}', { type_line: 'Artifact — Equipment' });
  g.attach(e.id, c.id, { free: true });
  g.addCounters([e.id], 'hone', 2);
  return g.currentPT(c);
});
probe('Variable Equipment bonus with three artifacts', '5/2', (g, put) => {
  const c = put('', artifact), e = put('Equipped creature gets +1/+0 for each artifact you control.', { type_line: 'Artifact — Equipment' });
  put('', artifact);
  g.attach(e.id, c.id, { free: true });
  return g.currentPT(c);
});
for (const [ability, expected] of [['Shroud', 'rejected'], ['Hexproof', 'allowed'], ['Protection from artifacts', 'rejected']]) {
  probe('Own equip ability targeting a creature with ' + ability, expected, (g, put) => {
    const c = put(ability, { keywords: [ability] });
    const e = put('Equip {0}', { type_line: 'Artifact — Equipment' });
    return attempt(() => g.attach(e.id, c.id));
  });
}
probe('Temporary vigilance note after end of turn', false, (g, put) => {
  const c = put();
  g.setNote(c.id, 'vigilance until end of turn');
  g.endTurn();
  return g.hasKeyword(c, 'vigilance');
});
probe('Temporary control after end of turn: back with original controller', true, (g, put) => {
  const c = put('', { side: 'human' });
  g.changeControl(c.id, 'agent', { note: 'until end of turn' });
  g.endTurn();
  return g.byId(c.id).side === 'human';
});
probe('Snow mana paid with an ordinary Island', 'rejected', g => {
  g.playerPermanent({ action: 'add', name: 'Island' });
  return attempt(() => g.playerPay('{S}'));
});
probe('Paying for a spell with a newly entered mana creature (opponent)', 'rejected', (g, put) => {
  const c = put('{T}: Add {G}.', { fresh: true });
  g.cards.put({ name: 'Test spell', type_line: 'Sorcery', mana_cost: '{G}' });
  g.s.agent.hand.push(g.mk('Test spell'));
  return attempt(() => g.castSpell('Test spell', { tap: [c.id] }));
});
probe('Paying with a newly entered mana creature (paper player)', 'rejected', (g, put) => {
  const c = put('{T}: Add {G}.', { fresh: true, side: 'human' });
  return attempt(() => g.playerPay('{G}', { tap: [c.id] }));
});
probe('Proliferate-style extra loyalty counter adds to old total', 4, (g, put) => {
  const c = put('', { type_line: 'Planeswalker' });
  g.addCounters([c.id], 'loyalty', 3);
  g.addCounters([c.id], 'loyalty', 1);
  return c.counters.loyalty;
});
probe('Two simultaneous ward grants preserved separately', 2, (g, put) => {
  const c = put();
  put('Other creatures you control have ward {1}.');
  put('Other creatures you control have ward {2}.');
  return g.staticBonus(c).keywords.filter(k => k.startsWith('ward')).length;
});
probe('Granted flying removed after its source leaves', false, (g, put) => {
  const c = put();
  const lord = put('Other creatures you control have flying.');
  if (!g.hasKeyword(c, 'flying')) throw new Error('Missing initial flying grant');
  g.moveCard(lord.id, 'graveyard');
  return g.hasKeyword(c, 'flying');
});
console.log('| Result | Scenario | Expected | Observed |\n|---|---|---|---|');
for (const row of results) console.log('| ' + row.join(' | ') + ' |');
console.log('\n' + results.filter(([r]) => r === 'Gap').length + ' gaps across ' + results.length + ' targeted checks.');
if (results.some(([status]) => status === 'Gap')) process.exitCode = 1;
