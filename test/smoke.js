// Offline smoke test: deck parsing, engine rules, mana, the opponent agent
// (with a scripted mock model), rules search, memory, voice, the MCP server
// over stdio, sign-in, players and spending, and the web server end to end.
//   npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const FIX = (f) => path.join(HERE, 'fixtures', f);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mtg-coach-'));
process.env.DATA_DIR = tmp;
process.env.CARDS_OFFLINE = '1';
fs.copyFileSync(FIX('cards.json'), path.join(tmp, 'cards.json'));
fs.copyFileSync(FIX('rules.txt'), path.join(tmp, 'rules.txt'));

const { parseDecklist, cleanName } = await import('../src/deck.js');
const { CardDB } = await import('../src/cards.js');
const { Game, roundOf } = await import('../src/game.js');
const { Rules } = await import('../src/rules.js');
const { Profile } = await import('../src/profile.js');
const { buildBugReport } = await import('../src/bugs.js');
const { buildDashboard } = await import('../src/dashboard.js');

// Keep the dependency-free Node entry point alongside Vitest's coverage run.
const runner = process.env.VITEST ? await import('vitest') : await import('node:test');
const { test } = runner;
const cleanup = () => fs.rmSync(tmp, { recursive: true, force: true });
if (process.env.VITEST) runner.afterAll(cleanup);
else process.once('exit', cleanup);

console.log('deck parsing');

await test('cleans Moxfield/Archidekt line noise', () => {
  assert.equal(cleanName('Sol Ring (C21) 263 *F*'), 'Sol Ring');
  assert.equal(cleanName('Cultivate [Ramp]'), 'Cultivate');
  assert.equal(cleanName("Atraxa, Praetors' Voice (2X2) 190"), "Atraxa, Praetors' Voice");
  assert.equal(cleanName('Fire // Ice (MH2) 290'), 'Fire // Ice');
});

await test('finds commander from a section header', () => {
  const d = parseDecklist(fs.readFileSync(FIX('agent-deck.txt'), 'utf8'));
  assert.deepEqual(d.commanders, ['Omnath, Locus of Mana']);
  assert.equal(d.cards.find((c) => c.name === 'Forest').count, 30);
  assert.equal(d.total, 41);
});

await test('finds commander from *CMDR* and from an MTGO sideboard', () => {
  assert.deepEqual(parseDecklist(fs.readFileSync(FIX('human-deck.txt'), 'utf8')).commanders, ['Talrand, Sky Summoner']);
  const mtgo = parseDecklist('99 Island\n\nSIDEBOARD:\n1 Talrand, Sky Summoner');
  assert.deepEqual(mtgo.commanders, ['Talrand, Sky Summoner']);
  assert.equal(mtgo.total, 100);
  assert.equal(mtgo.warnings.length, 0);
});

await test("Moxfield plain-text export + '1 Name' typed in the commander box", () => {
  // Moxfield's plain-text export: alphabetical, commander listed like any card.
  const list = ['1 All Is Dust', '1 Sol Ring', '1 Ulalek, Fused Atrocity', '97 Wastes'].join('\n');
  for (const typed of ['1 Ulalek, Fused Atrocity', 'ulalek, fused atrocity', 'Ulalek', '1x Ulalek, Fused Atrocity (MH3) 2']) {
    const d = parseDecklist(list, typed);
    assert.deepEqual(d.commanders, ['Ulalek, Fused Atrocity'], typed);
    assert.ok(!d.cards.some((c) => c.name.includes('Ulalek')), `commander left in library for "${typed}"`);
    assert.equal(d.total, 100, typed);
    assert.equal(d.warnings.length, 0, `${typed}: ${d.warnings}`);
  }
});

await test('commander override wins', () => {
  const d = parseDecklist('1 Talrand, Sky Summoner\n98 Island', 'Talrand, Sky Summoner');
  assert.deepEqual(d.commanders, ['Talrand, Sky Summoner']);
  assert.equal(d.cards.length, 1); // Talrand removed from the main deck
});

console.log('engine');
const cards = new CardDB(path.join(tmp, 'cards.json'));
const agentDeck = parseDecklist(fs.readFileSync(FIX('agent-deck.txt'), 'utf8'));
const humanDeck = parseDecklist(fs.readFileSync(FIX('human-deck.txt'), 'utf8'));

await test('opening hand, mulligan, bottom', () => {
  const g = Game.create({ agentDeck, humanDeck, playerName: 'Cooper', firstPlayer: 'agent' }, cards);
  assert.equal(g.s.agent.hand.length, 7);
  assert.equal(g.s.agent.library.length, 33);
  g.mulligan();
  assert.equal(g.s.bottomOwed, 0, 'first mulligan free');
  g.mulligan();
  assert.equal(g.s.bottomOwed, 1);
  g.putOnBottom([g.s.agent.hand[0].id]);
  assert.equal(g.s.agent.hand.length, 6);
  assert.equal(g.s.agent.library.length + g.s.agent.hand.length, 40);
});

await test('turn structure, land drops, summoning sickness, commander tax', () => {
  const g = Game.create({ agentDeck, humanDeck, playerName: 'Cooper', firstPlayer: 'agent' }, cards);
  // Stack the hand so the test is deterministic.
  const a = g.s.agent;
  a.library.push(...a.hand.splice(0));
  const pull = (name) => a.hand.push(a.library.splice(a.library.findIndex((c) => c.name === name), 1)[0]);
  pull('Forest');
  pull('Forest');
  pull('Llanowar Elves');
  pull('Cultivate');

  assert.match(g.startTurn(), /No draw on the first turn/);
  assert.equal(a.hand.length, 4);
  const f1 = a.hand.find((c) => c.name === 'Forest').id;
  g.playLand(f1);
  assert.throws(() => g.playLand('Forest'), /already played a land/);
  assert.throws(() => g.playLand('Cultivate', { extra: true }), /isn't a land/);
  const elf = a.hand.find((c) => c.name === 'Llanowar Elves').id;
  g.castSpell(elf, { tap: [f1] });
  assert.ok(a.battlefield.find((c) => c.id === elf));
  assert.throws(() => g.attack([elf]), /doesn't have haste/);
  assert.throws(() => g.activate(elf, { tapSelf: true }), /summoning sick/);
  g.endTurn();
  assert.equal(g.s.active, 'human');
  assert.throws(() => g.endTurn(), /isn't your turn/);

  // Player's turn: they cast their commander, then it comes back and gets taxed.
  assert.match(g.playerCast('Talrand, Sky Summoner', {free:true}), /cast Talrand/);
  assert.match(g.playerPermanent({ action: 'remove', name: 'Talrand' }), /command zone/);
  assert.match(g.playerPermanent({ action: 'add', name: 'Talrand, Sky Summoner', from:'command' }), /without casting/);
  assert.equal(g.commanderTax('human', 'Talrand, Sky Summoner'), 2);

  // Agent turn 3: untap + draw, elf is no longer sick.
  const before = a.hand.length;
  g.startTurn();
  assert.equal(a.hand.length, before + 1);
  assert.equal(a.battlefield.find((c) => c.id === f1).tapped, false);
  g.activate(elf, { tapSelf: true, description: 'add G' });
  assert.equal(a.battlefield.find((c) => c.id === elf).tapped, true);

  // Sorcery goes to the graveyard; commander tax tracked for the agent too.
  for (let i = 0; i < 5; i++) g.place('agent', 'battlefield', g.mk('Forest'));
  g.castSpell('Cultivate');
  assert.ok(a.graveyard.find((c) => c.name === 'Cultivate'));
  g.castSpell('Omnath, Locus of Mana');
  g.moveCard('Omnath', 'graveyard');
  assert.equal(a.command.length, 1, 'commander returns to command zone');
  assert.equal(g.commanderTax('agent', 'Omnath, Locus of Mana'), 2);
});

await test('library manipulation and tokens', () => {
  const g = Game.create({ agentDeck, humanDeck, playerName: 'Cooper', firstPlayer: 'agent' }, cards);
  const a = g.s.agent;
  const topIds = a.library.slice(0, 3).map((c) => c.id);
  g.lookAtTop(3);
  g.arrangeTop({ top: [topIds[2]], bottom: [topIds[0]], graveyard: [topIds[1]] });
  assert.equal(a.library[0].id, topIds[2]);
  assert.equal(a.library[a.library.length - 1].id, topIds[0]);
  assert.equal(a.graveyard.length, 1);
  const r = g.searchLibrary('Craterhoof Behemoth', 'hand');
  assert.ok(a.hand.some((c) => c.name === 'Craterhoof Behemoth') || /No "Craterhoof/.test(r));
  g.startTurn();
  g.createTokens({ name: 'Saproling', power: 1, toughness: 1, count: 2 });
  const tok = a.battlefield.find((c) => c.token);
  assert.ok(g.isSick(tok), 'new creature tokens are sick');
  g.moveCard(tok.id, 'graveyard');
  assert.ok(!a.graveyard.some((c) => c.token), 'tokens cease to exist');
});

await test('card viewer: spotlight follows the agent\'s public plays', () => {
  const g = Game.create({ agentDeck, humanDeck, playerName: 'Cooper', firstPlayer: 'agent' }, cards);
  const a = g.s.agent;
  a.library.push(...a.hand.splice(0));
  const pull = (name) => a.hand.push(a.library.splice(a.library.findIndex((c) => c.name === name), 1)[0]);
  pull('Forest');
  pull('Sol Ring');
  assert.equal(g.publicView().spotlight, null);
  g.startTurn();
  g.playLand('Forest');
  assert.equal(g.publicView().spotlight.verb, 'played');
  g.castSpell('Sol Ring', { tap: ['Forest'] });
  const spot = g.publicView().spotlight;
  assert.equal(spot.name, 'Sol Ring');
  assert.equal(spot.verb, 'cast');
  assert.match(spot.text, /Add \{C\}\{C\}/);
  const seq = spot.seq;
  g.createTokens({ name: 'Treasure' });
  g.drawCards(1);
  assert.equal(g.publicView().spotlight.seq, seq, 'tokens and draws do not take the spotlight');
  assert.ok('image' in g.publicView().agent.battlefield[0]);
  // Games saved before the viewer existed: infer the last play from the log.
  delete g.s.spotlight;
  assert.equal(g.publicView().spotlight.name, 'Sol Ring');
  assert.equal(g.publicView().spotlight.verb, 'cast');
  assert.ok(g.allNames().includes('Talrand, Sky Summoner'));
  assert.ok(g.allNames().includes('Island'), 'decklist names without counts');
});

await test('card cache refreshes old entries to pick up images', async () => {
  const file = path.join(tmp, 'cards-stale.json');
  fs.writeFileSync(file, JSON.stringify({ 'sol ring': { name: 'Sol Ring', type_line: 'Artifact', oracle_text: '{T}: Add {C}{C}.' } }));
  const db = new CardDB(file);
  db.offline = false;
  const realFetch = globalThis.fetch;
  let asked = [];
  globalThis.fetch = async (url, opts) => {
    asked = JSON.parse(opts.body).identifiers.map((i) => i.name);
    const data = asked.filter((n) => n !== 'Nope Card').map((name) => ({ name, type_line: 'Artifact', oracle_text: 'x', image_uris: { normal: `https://cards.scryfall.io/normal/${encodeURIComponent(name)}.jpg` } }));
    return new Response(JSON.stringify({ data, not_found: asked.includes('Nope Card') ? [{ name: 'Nope Card' }] : [] }), { status: 200 });
  };
  try {
    const { notFound } = await db.ensure(['Sol Ring', 'Nope Card']);
    assert.deepEqual(asked.sort(), ['Nope Card', 'Sol Ring']);
    assert.deepEqual(notFound, ['Nope Card']);
    assert.match(db.image('Sol Ring'), /scryfall/);
    asked = [];
    await db.ensure(['Sol Ring']);
    assert.deepEqual(asked, [], 'no refetch once the image is cached');
    // lookup() also refreshes an old entry (a card the player mentions mid-game).
    db.cards['island'] = { name: 'Island', type_line: 'Basic Land — Island', oracle_text: '' };
    const isl = await db.lookup('Island');
    assert.deepEqual(asked, ['Island']);
    assert.match(isl.image, /scryfall/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

await test('snapshot hides nothing from the Opponent, public view hides its hand', () => {
  const g = Game.create({ agentDeck, humanDeck, playerName: 'Cooper', firstPlayer: 'human' }, cards);
  const snap = g.agentSnapshot();
  assert.match(snap, /Hand \(hidden from the player\)/);
  assert.match(snap, /Cooper's turn/);
  const pub = g.publicView();
  assert.equal(pub.agent.hand, undefined);
  assert.equal(pub.agent.handCount, 7);
  assert.equal(g.publicView({ reveal: true }).agent.hand.length, 7);
});

await test('private hand: the coach sees it, the opponent never does', () => {
  const g = Game.create({ agentDeck, humanDeck, playerName: 'Elise', firstPlayer: 'human' }, cards);
  g.setPrivateHand(['Counterspell', 'Island']);
  assert.equal(g.s.human.handCount, 7, 'listing a few cards for the coach leaves the count alone');
  const opp = g.agentSnapshot();
  assert.ok(!opp.includes('Counterspell'), 'opponent snapshot must not include the hand');
  const coach = g.coachSnapshot();
  assert.match(coach, /Hand \(private, shown only to you\):\n\s+Counterspell — \{U\}\{U\} Instant — Counter target spell\./);
  for (const c of g.s.agent.hand) assert.ok(!coach.includes(`${c.id} ${c.name}`), 'coach must not see the opponent hand');
  assert.match(coach, /hand 7 cards \(hidden\)/);
  assert.deepEqual(g.publicView().human.privateHand.map((c) => c.name), ['Counterspell', 'Island']);
});

console.log('tools');

await test('tool schemas are well-formed', async () => {
  const { TOOLS } = await import('../src/tools.js');
  assert.ok(!JSON.stringify(TOOLS).includes('known_hand'), 'opponent has no way to record the hand');
  const names = new Set();
  for (const t of TOOLS) {
    assert.match(t.name, /^[a-zA-Z0-9_-]{1,64}$/);
    assert.ok(!names.has(t.name), `duplicate ${t.name}`);
    names.add(t.name);
    assert.equal(t.input_schema.type, 'object');
    for (const r of t.input_schema.required) assert.ok(r in t.input_schema.properties, `${t.name}.${r}`);
    assert.ok(t.description.length > 10);
  }
});

await test("reveal_until and change_control handle The Borg Queen's trigger", () => {
  const g = Game.create({ agentDeck, humanDeck, playerName: 'Elise', firstPlayer: 'human' }, cards);
  const lib = g.s.agent.library;
  lib.push(...g.s.agent.hand.splice(0)); // the opening hand may hold the cards we need
  const take = (name) => {
    const i = lib.findIndex((c) => c.name === name);
    assert.ok(i >= 0, `${name} not in library`);
    return lib.splice(i, 1)[0];
  };
  lib.unshift(take('Forest'), take('Sol Ring'), take('Llanowar Elves'));
  const out = g.revealUntil('creature');
  assert.match(out, /The creature is c\d+ Llanowar Elves/);
  assert.deepEqual(g.s.agent.exile.map((c) => c.name), ['Forest', 'Sol Ring', 'Llanowar Elves']);
  // Assimilate it: Elise controls the elf now.
  g.changeControl('Llanowar Elves', 'player', { note: '+1/+1 counter, Borg artifact creature' });
  const elf = g.s.human.battlefield.find((c) => c.name === 'Llanowar Elves');
  assert.equal(elf.owner, 'agent');
  assert.equal(elf.note, '+1/+1 counter, Borg artifact creature');
  assert.ok(!g.s.agent.exile.some((c) => c.name === 'Llanowar Elves'));
  // When it dies it goes to its owner's graveyard.
  g.playerPermanent({ action: 'remove', id: elf.id, to: 'graveyard' });
  assert.ok(g.s.agent.graveyard.some((c) => c.name === 'Llanowar Elves'));
  assert.ok(!g.s.human.graveyard.some((c) => c.name === 'Llanowar Elves'));
});

await test('counters: +1/+1 and -1/-1 cancel, sizes update, both sides, cleared on leaving play', async () => {
  const { runTool } = await import('../src/tools.js');
  const g = Game.create({ agentDeck, humanDeck, playerName: 'Cooper', firstPlayer: 'agent' }, cards);
  const elf = g.mk('Llanowar Elves');
  g.place('agent', 'battlefield', elf);
  g.playerPermanent({ action: 'add', name: 'Craterhoof Behemoth' });
  const hoof = g.s.human.battlefield.find((c) => c.name === 'Craterhoof Behemoth');

  assert.match(g.addCounters([elf.id], '+1/+1 counters', 2), /Llanowar Elves \(c\d+\): \+1\/\+1 ×2, now 3\/3/);
  assert.match(g.addCounters(elf.id, '-1/-1'), /\+1\/\+1, now 2\/2/, '-1/-1 cancels one +1/+1');
  // The player's creature is found by id without naming a side.
  assert.match(g.addCounters([hoof.id], 'p1p1'), /Craterhoof Behemoth.*\+1\/\+1, now 6\/6/);
  assert.match(g.addCounters([elf.id], 'shield', 1), /shield/);
  assert.match(g.addCounters([elf.id], 'shield', -5), /Llanowar Elves \(c\d+\): \+1\/\+1$/, 'removing more than there are just clears them');
  assert.throws(() => g.addCounters([elf.id], '+1/+1', 0), /other than 0/);
  assert.throws(() => g.addCounters(['c999'], '+1/+1'), /isn't on either battlefield/);

  // The Opponent sees counters and the current size; the public view has them too.
  assert.match(g.agentSnapshot(), /Llanowar Elves \([^)]*counters: \+1\/\+1; now 2\/2 \(printed 1\/1; counters \+1\/\+1\)\)/);
  const pub = g.publicView().agent.battlefield.find((c) => c.id === elf.id);
  assert.deepEqual(pub.counters, { '+1/+1': 1 });
  assert.equal(pub.pt, '2/2');

  // Through the tool, several cards at once.
  const out = await runTool({ game: g, cards }, 'add_counters', { cards: [elf.id, hoof.id], kind: '+1/+1', amount: 1 });
  assert.match(String(out), /now 3\/3.*now 7\/7/);

  // Leaving the battlefield wipes them.
  g.moveCard(elf.id, 'graveyard');
  g.moveCard(g.s.agent.graveyard.find((c) => c.name === 'Llanowar Elves').id, 'battlefield');
  assert.equal(g.s.agent.battlefield.find((c) => c.name === 'Llanowar Elves').counters, undefined);
});

console.log('mana');
const { parseCost, manaOptions, planPayment } = await import('../src/mana.js');
// A few more real cards for the mana tests (Scryfall's fields, trimmed).
for (const c of [
  { name: 'Plains', type_line: 'Basic Land — Plains', oracle_text: '({T}: Add {W}.)', mana_cost: '' },
  { name: 'Prairie Stream', type_line: 'Land — Plains Island', oracle_text: '({T}: Add {W} or {U}.)\nThis land enters tapped unless you control two or more basic lands.', mana_cost: '' },
  { name: 'Adarkar Wastes', type_line: 'Land', oracle_text: '{T}: Add {C}.\n{T}: Add {W} or {U}. This land deals 1 damage to you.', mana_cost: '' },
  { name: 'Command Tower', type_line: 'Land', oracle_text: "{T}: Add one mana of any color in your commander's color identity.", mana_cost: '' },
  { name: 'Evolving Wilds', type_line: 'Land', oracle_text: '{T}, Sacrifice this land: Search your library for a basic land card, put it onto the battlefield tapped, then shuffle.', mana_cost: '' },
  { name: 'Arcane Signet', type_line: 'Artifact', oracle_text: "{T}: Add one mana of any color in your commander's color identity.", mana_cost: '{2}' },
  { name: 'Eldrazi Temple', type_line: 'Land', oracle_text: '{T}: Add {C}.\n{T}: Add {C}{C}. Spend this mana only to cast colorless Eldrazi spells or activate abilities of colorless Eldrazi.', mana_cost: '' },
  { name: 'Talrand, Sky Summoner', type_line: 'Legendary Creature — Merfolk Wizard', oracle_text: 'Whenever you cast an instant or sorcery spell, create a 2/2 blue Drake creature token with flying.', mana_cost: '{2}{U}{U}', color_identity: ['U'], power: '2', toughness: '2' },
  { name: 'Swords to Plowshares', type_line: 'Instant', oracle_text: 'Exile target creature. Its controller gains life equal to its power.', mana_cost: '{W}' },
  { name: 'Hydroid Krasis', type_line: 'Creature — Jellyfish Hydra Beast', oracle_text: 'When you cast this spell, you gain half X life and draw half X cards, rounded down.', mana_cost: '{X}{G}{U}', power: '0', toughness: '0' },
]) cards.put(c);

await test('reads mana costs: generic, colored, hybrid, X, Phyrexian', () => {
  const c = parseCost('{X}{2}{W}{W/U}{G/P}');
  assert.equal(c.generic, 2);
  assert.equal(c.x, 1);
  assert.deepEqual(c.pips.map((p) => p.colors), [['W'], ['W', 'U'], ['G']]);
  assert.ok(c.pips[2].phyrexian);
});

await test('reads what lands and rocks tap for', () => {
  const opts = (name) => manaOptions({ name }, { cards, identity: ['U'] });
  assert.deepEqual(opts('Plains')[0].units, [['W']]);
  assert.deepEqual(opts('Prairie Stream')[0].units, [['W', 'U']]);
  assert.deepEqual(opts('Sol Ring')[0].units, [['C'], ['C']]);
  const wastes = opts('Adarkar Wastes');
  assert.equal(wastes.length, 2);
  assert.ok(wastes[1].pain && !wastes[0].pain);
  assert.deepEqual(opts('Command Tower')[0].units, [['U']], "commander's colors");
  assert.deepEqual(opts('Evolving Wilds'), [], 'fetchlands make no mana');
  assert.ok(opts('Eldrazi Temple')[1].caveat, 'restricted mana is flagged');
  assert.equal(manaOptions({ name: 'Mystery Land' }, { cards }), null, 'unknown card');
  assert.ok(manaOptions({ name: 'Treasure', token: true }, { cards })[0].sacrifice);
});

await test('picks the obvious sources: basics for colors, colorless for generic', () => {
  const src = (id, name) => ({ id, name, options: manaOptions({ name }, { cards, identity: ['W', 'U'] }) });
  const board = [src('p1', 'Plains'), src('p2', 'Island'), src('p3', 'Prairie Stream'), src('p4', 'Sol Ring'), src('p5', 'Command Tower')];
  const names = (r) => r.taps.map((t) => t.name).sort();
  assert.deepEqual(names(planPayment(parseCost('{W}'), board)), ['Plains']);
  assert.deepEqual(names(planPayment(parseCost('{2}{U}'), board)), ['Island', 'Sol Ring']);
  assert.deepEqual(names(planPayment(parseCost('{W}{W}'), board)), ['Plains', 'Prairie Stream']);
  const big = planPayment(parseCost('{3}{W}{U}'), board);
  assert.deepEqual(names(big), ['Island', 'Plains', 'Prairie Stream', 'Sol Ring']);
  assert.equal(big.taps.find((t) => t.name === 'Sol Ring').mana, '{C}{C}');
  const short = planPayment(parseCost('{B}'), board);
  assert.equal(short.ok, false);
  assert.match(short.reason, /\{B\}/);
  assert.match(planPayment(parseCost('{9}'), board).reason, /9 mana and they have 6/);
});

await test('combat damage: one call per combat, commander damage counted on its own, 21 is lethal', async () => {
  const { runTool } = await import('../src/tools.js');
  const run = (name, input) => runTool({ game: g, cards }, name, input);
  const g = Game.create({ agentDeck, humanDeck, playerName: 'Cooper' }, cards);
  const omnath = g.s.agent.command[0];
  g.s.agent.battlefield.push(g.s.agent.command.shift()); // Omnath is out
  const bear = g.mk('Grizzly Bears');
  g.s.agent.battlefield.push(bear);

  // The Opponent's commander and a bear get through.
  let out = await run('combat_damage', { to: 'player', hits: [{ source: omnath.id, amount: 5 }, { source: 'Grizzly Bears', amount: 2 }] });
  assert.match(out, /Cooper lost 7 life \(combat damage: Omnath, Locus of Mana 5 \(commander\), Grizzly Bears 2\) → 33/);
  assert.match(out, /Commander damage from Omnath, Locus of Mana: 5\/21\./);
  assert.deepEqual(g.s.human.commanderDamageTaken, { 'Omnath, Locus of Mana': 5 });
  assert.match(g.agentSnapshot(), /commander damage taken: Omnath, Locus of Mana 5\/21/);
  await assert.rejects(run('combat_damage', { to: 'player', hits: [{ source: 'Llanowar Elves', amount: 1 }] }), /isn't on your battlefield/);
  await assert.rejects(run('combat_damage', { to: 'player', hits: [] }), /List each attacker/);

  // change_life won't take combat damage (so commanders can't slip past)...
  await assert.rejects(run('change_life', { player: 'player', amount: -3, reason: 'Omnath attack' }), /combat_damage/);
  assert.match(await run('change_life', { player: 'you', amount: 2, reason: 'lifelink attack' }), /gained 2 life/);

  // ...and a slip can be fixed without touching life twice.
  await run('change_life', { player: 'player', amount: -4, reason: 'Omnath hit' });
  out = await run('commander_damage', { to: 'player', commander: 'Omnath', amount: 4, life_already_changed: true });
  assert.match(out, /took 4 commander damage from Omnath, Locus of Mana \(life unchanged\)\. Commander damage from Omnath, Locus of Mana: 9\/21/);
  assert.equal(g.s.human.life, 29);
  // A correction takes damage back, and the life with it; never below 0.
  out = await run('commander_damage', { to: 'player', commander: 'omnath locus of mana', amount: -2 });
  assert.match(out, /Cooper gained 2 life \(correcting commander damage from Omnath, Locus of Mana\) → 31/);
  assert.deepEqual([g.s.human.life, g.s.human.commanderDamageTaken['Omnath, Locus of Mana']], [31, 7]);
  await assert.rejects(run('commander_damage', { to: 'player', commander: 'Atraxa', amount: 3 }), /isn't one of your commanders\. Commanders: Omnath, Locus of Mana/);

  // The player's commander hits the Opponent: found on their battlefield, or
  // by name even if it was never recorded there.
  out = await run('combat_damage', { to: 'you', hits: [{ source: 'Talrand', amount: 3 }] });
  assert.match(out, /Opponent lost 3 life.*Commander damage from Talrand, Sky Summoner: 3\/21/);
  g.s.human.battlefield.push(g.s.human.command.shift());
  out = await run('combat_damage', { to: 'you', combat: 2, hits: [{ source: 'Talrand, Sky Summoner', amount: 4 }] });
  assert.match(out, /Talrand, Sky Summoner: 7\/21/);

  // Old spellings from earlier games are added together under the real name.
  g.s.human.commanderDamageTaken = { Omnath: 6, 'Omnath, Locus of Mana': 8 };
  assert.deepEqual(g.publicView().human.commanderDamageTaken, { 'Omnath, Locus of Mana': 14 });
  assert.deepEqual([g.publicView().human.commanders, g.publicView().agent.commanders], [['Talrand, Sky Summoner'], ['Omnath, Locus of Mana']]);

  // 21 from one commander ends it.
  out = await run('combat_damage', { to: 'player', combat: 2, hits: [{ source: omnath.id, amount: 7 }] });
  assert.match(out, /Omnath, Locus of Mana has dealt Cooper 21 commander damage: that's lethal, Cooper loses\. Call end_game\./);
  assert.deepEqual(g.s.human.commanderDamageTaken, { 'Omnath, Locus of Mana': 21 });
});

// Equipment, Auras and a plain creature to hang them on.
const putAttachmentCards = () => {
  for (const c of [
    { name: 'Bonesplitter', mana_cost: '{1}', type_line: 'Artifact — Equipment', oracle_text: 'Equipped creature gets +2/+0.\nEquip {1}', cmc: 1, color_identity: [], keywords: ['Equip'] },
    { name: 'Swiftfoot Boots', mana_cost: '{2}', type_line: 'Artifact — Equipment', oracle_text: 'Equipped creature has hexproof and haste.\nEquip {1}', cmc: 2, color_identity: [], keywords: ['Equip'] },
    { name: 'Rancor', mana_cost: '{G}', type_line: 'Enchantment — Aura', oracle_text: "Enchant creature\nEnchanted creature gets +2/+0 and has trample.\nWhen Rancor is put into a graveyard from the battlefield, return Rancor to its owner's hand.", cmc: 1, color_identity: ['G'], keywords: ['Enchant'] },
    { name: 'Pacifism', mana_cost: '{1}{W}', type_line: 'Enchantment — Aura', oracle_text: "Enchant creature\nEnchanted creature can't attack or block.", cmc: 2, color_identity: ['W'], keywords: ['Enchant'] },
    { name: 'Grizzly Bears', mana_cost: '{1}{G}', type_line: 'Creature — Bear', oracle_text: '', power: '2', toughness: '2', cmc: 2, color_identity: ['G'], keywords: [] },
  ]) cards.put(c);
};

await test('equipment: attach remembers it, pays to equip, moves it, adds bonuses and haste, and falls off', async () => {
  const { runTool } = await import('../src/tools.js');
  putAttachmentCards();
  const g = Game.create({ agentDeck, humanDeck, playerName: 'Cooper' }, cards);
  const run = (n, i) => runTool({ game: g, cards }, n, i);
  Object.assign(g.s, { turn: 2, active: 'agent' });
  const put = (name, side = 'agent', fresh = false) => {
    g.place(side, 'battlefield', g.mk(name, side === 'agent' ? 'c' : 'p'));
    const c = g.s[side].battlefield.at(-1);
    if (!fresh) c.enteredTurn = 1;
    return c;
  };
  const bone = put('Bonesplitter');
  const boots = put('Swiftfoot Boots');
  const old = put('Grizzly Bears');
  const fresh = put('Grizzly Bears', 'agent', true); // came in this turn
  const [f1, f2, f3] = [put('Forest'), put('Forest'), put('Forest')];

  // Equip costs mana, and the bonus shows in its size.
  await assert.rejects(run('attach', { card: bone.id, to: old.id }), /Equip Bonesplitter costs \{1\}: list the sources you tap/);
  let out = await run('attach', { card: bone.id, to: old.id, tap: [f1.id] });
  assert.match(out, new RegExp(`attached Bonesplitter \\(${bone.id}\\) to Grizzly Bears \\(${old.id}\\) for \\{1\\}\\. Grizzly Bears is now 4/2\\.`));
  assert.equal(f1.tapped, true);
  assert.match(g.agentSnapshot(), new RegExp(`${old.id} Grizzly Bears \\(equipped with ${bone.id} Bonesplitter; now 4/2 \\(printed 2/2; Bonesplitter \\+2/\\+0\\)\\)`));
  assert.match(g.agentSnapshot(), new RegExp(`${bone.id} Bonesplitter \\(attached to ${old.id} Grizzly Bears\\)`));

  // Swiftfoot Boots give haste, so the new bear can attack.
  await assert.rejects(run('attack', { attackers: [fresh.id] }), /doesn't have haste/);
  out = await run('attach', { card: 'Swiftfoot Boots', to: fresh.id, tap: [f2.id] });
  assert.match(out, /Grizzly Bears is now 2\/2 with hexproof, haste\./);
  assert.match(await run('attack', { attackers: [fresh.id] }), /attacked player/);

  // Moving Bonesplitter takes it off the first bear.
  out = await run('attach', { card: bone.id, to: fresh.id, tap: [f3.id] });
  assert.match(out, /moving it off Grizzly Bears for \{1\}\. Grizzly Bears is now 4\/2 with hexproof, haste/);
  assert.equal(g.currentPT(old), '2/2');
  assert.deepEqual(g.publicView().agent.battlefield.find((c) => c.id === fresh.id).attachments.map((a) => a.name).sort(), ['Bonesplitter', 'Swiftfoot Boots']);
  assert.deepEqual(g.publicView().agent.battlefield.find((c) => c.id === bone.id).attachedTo, { id: fresh.id, name: 'Grizzly Bears' });

  // Rules: own turn only (unless an effect did it), own creatures only, Equipment and Auras only.
  g.s.active = 'human';
  await assert.rejects(run('attach', { card: bone.id, to: old.id, tap: [f1.id] }), /Equip only as a sorcery, on your own turn/);
  assert.match(await run('attach', { card: bone.id, to: old.id, free: true }), /moving it off Grizzly Bears\. Grizzly Bears is now 4\/2/);
  const theirs = put('Llanowar Elves', 'human');
  await assert.rejects(run('attach', { card: boots.id, to: theirs.id, free: true }), /can only equip a creature you control/);
  await assert.rejects(run('attach', { card: old.id, to: fresh.id, free: true }), /isn't an Equipment or an Aura/);
  assert.match(await run('set_card_note', { card: old.id, note: 'goaded' }), /Grizzly Bears: goaded/, 'notes still work for everything else');

  // The creature dies: the Equipment stays, unattached.
  out = await run('move_card', { card: old.id, to: 'graveyard' });
  assert.match(out, /Bonesplitter stays on the battlefield, unattached/);
  assert.equal(bone.attachedTo, undefined);
  // The Equipment leaves: the creature goes back to normal.
  await run('move_card', { card: boots.id, to: 'graveyard' });
  assert.deepEqual(g.publicView().agent.battlefield.find((c) => c.id === fresh.id).attachments, []);
  assert.equal(g.isSick(fresh), true, 'no boots, no haste');

  // The player equips their own creature, paying from their lands.
  g.s.active = 'human';
  const pBone = put('Bonesplitter', 'human');
  put('Island', 'human');
  out = await run('attach', { card: pBone.id, to: theirs.id, side: 'player' });
  assert.match(out, /attached Bonesplitter \(p\d+\) to Llanowar Elves \(p\d+\) for \{1\} \(tapped Island \{U\}\)\. Llanowar Elves is now 3\/1\./);
});

await test('hone counters: +1/+0 each to the equipped creature, and they stay when the Equipment moves', async () => {
  const { runTool } = await import('../src/tools.js');
  putAttachmentCards();
  const g = Game.create({ agentDeck, humanDeck, playerName: 'Cooper' }, cards);
  const run = (n, i) => runTool({ game: g, cards }, n, i);
  Object.assign(g.s, { turn: 2, active: 'agent' });
  const put = (name) => {
    g.place('agent', 'battlefield', g.mk(name));
    const c = g.s.agent.battlefield.at(-1);
    c.enteredTurn = 1;
    return c;
  };
  const [bone, a, b] = [put('Bonesplitter'), put('Grizzly Bears'), put('Grizzly Bears')];
  assert.match(await run('add_counters', { cards: [bone.id], kind: 'hone counters', amount: 2 }), /Bonesplitter \(c\d+\): hone ×2/);
  assert.match(await run('attach', { card: bone.id, to: a.id, free: true }), /Grizzly Bears is now 6\/2/); // 2 + 2 (Bonesplitter) + 2 (hone)
  await run('attach', { card: bone.id, to: b.id, free: true });
  assert.deepEqual([g.currentPT(a), g.currentPT(b), bone.counters], ['2/2', '6/2', { hone: 2 }]);
  assert.match(g.agentSnapshot(), new RegExp(`${bone.id} Bonesplitter \\(counters: hone ×2; attached to ${b.id} Grizzly Bears\\)`));
  // The creature dies: the Equipment keeps its counters.
  await run('move_card', { card: b.id, to: 'graveyard' });
  assert.deepEqual([bone.attachedTo, bone.counters], [undefined, { hone: 2 }]);
});

await test("the player's hand count: draws, land drops, casts, bounces and discards keep it right", async () => {
  const { runTool } = await import('../src/tools.js');
  const g = Game.create({ agentDeck, humanDeck, playerName: 'Cooper' }, cards);
  const run = (n, i) => runTool({ game: g, cards }, n, i);
  const h = g.s.human;
  assert.equal(h.handCount, 7);
  Object.assign(g.s, { turn: 1, active: 'agent' });
  assert.match(await run('end_my_turn', {}), /drew for the turn \(8 cards in hand\)/);

  // Listing some of their cards for the coach doesn't lower the count.
  g.setPrivateHand(['Island', 'Island', 'Sol Ring']);
  assert.equal(h.handCount, 8);
  // A land drop: one fewer, and one Island off the list (not both).
  assert.match(await run('player_permanent', { action: 'add', name: 'Island' }), /from their hand\. 7 cards left in their hand/);
  assert.deepEqual(h.privateHand, ['Island', 'Sol Ring']);
  // A land a ramp spell fetched doesn't touch the hand.
  await run('player_permanent', { action: 'add', name: 'Forest', from: 'library' });
  assert.equal(h.handCount, 7);
  // Casting from hand: one fewer, and off the list.
  await run('player_cast', { card: 'Sol Ring' });
  assert.deepEqual([h.handCount, h.privateHand], [6, ['Island']]);
  // Bounced: one more, and back on the list.
  const ring = h.battlefield.find((c) => c.name === 'Sol Ring');
  assert.match(await run('move_card', { card: ring.id, to: 'hand', side: 'player' }), /Sol Ring went back to Cooper's hand \(7 cards now\)/);
  assert.deepEqual(h.privateHand, ['Island', 'Sol Ring']);
  // Extra draws and discards.
  assert.match(await run('player_info', { drew: 2, discarded: ['Sol Ring'] }), /drew 2; discarded Sol Ring; 8 cards in hand now/);
  assert.deepEqual([h.privateHand, h.graveyard.at(-1).name], [['Island'], 'Sol Ring']);
  assert.equal(g.publicView().human.handCount, 8);
  // A correction still wins.
  await run('player_info', { hand_count: 5 });
  assert.equal(h.handCount, 5);
});

await test("static effects: The Borg Queen's +2/+2 counts on herself and her artifact creatures, lords and haste too", async () => {
  putAttachmentCards();
  for (const c of [
    { name: 'The Borg Queen', mana_cost: '{4}{W}{U}{B}', type_line: 'Legendary Artifact Creature — Borg Noble', oracle_text: 'Artifact creatures you control get +2/+2.\nWhenever The Borg Queen enters or attacks, target opponent exiles cards from the top of their library until they exile a creature card. Assimilate that card. They put the rest on the bottom in a random order. (To assimilate a card, put it onto the battlefield under your control with a +1/+1 counter. It\'s a Borg artifact creature and loses all other creature types.)', power: '4', toughness: '4', cmc: 7, color_identity: ['W', 'U', 'B'], keywords: [] },
    { name: 'Steel Overseer', mana_cost: '{2}', type_line: 'Artifact Creature — Construct', oracle_text: '{T}: Put a +1/+1 counter on each artifact creature you control.', power: '1', toughness: '1', cmc: 2, color_identity: [], keywords: [] },
    { name: 'Lord of Atlantis', mana_cost: '{U}{U}', type_line: 'Creature — Merfolk', oracle_text: 'Other Merfolk get +1/+1 and have islandwalk.', power: '2', toughness: '2', cmc: 2, color_identity: ['U'], keywords: [] },
    { name: 'Merfolk Looter', mana_cost: '{1}{U}', type_line: 'Creature — Merfolk Rogue', oracle_text: '{T}: Draw a card, then discard a card.', power: '1', toughness: '1', cmc: 2, color_identity: ['U'], keywords: [] },
    { name: 'Fervor', mana_cost: '{2}{R}', type_line: 'Enchantment', oracle_text: 'Creatures you control have haste.', cmc: 3, color_identity: ['R'], keywords: [] },
    { name: 'Iffy Banner', mana_cost: '{3}', type_line: 'Artifact', oracle_text: 'As long as you control a Banner, creatures you control get +1/+1.\n{T}: Creatures you control get +1/+1 until end of turn.', cmc: 3, color_identity: [], keywords: [] },
  ]) cards.put(c);
  const g = Game.create({ agentDeck, humanDeck, playerName: 'Cooper' }, cards);
  Object.assign(g.s, { turn: 3, active: 'agent' });
  const put = (name, side = 'agent', extra = {}) => {
    g.place(side, 'battlefield', g.mk(name, side === 'agent' ? 'c' : 'p'));
    return Object.assign(g.s[side].battlefield.at(-1), { enteredTurn: 1 }, extra);
  };
  const queen = put('The Borg Queen');
  const overseer = put('Steel Overseer');
  const bears = put('Grizzly Bears');
  const theirOverseer = put('Steel Overseer', 'human');
  assert.deepEqual([g.currentPT(queen), g.currentPT(overseer), g.currentPT(bears), g.currentPT(theirOverseer)], ['6/6', '3/3', '2/2', '1/1']);
  const pub = g.publicView().agent.battlefield.find((c) => c.id === queen.id);
  assert.deepEqual([pub.pt, pub.size, pub.printed, pub.sizeFrom], ['6/6', '6/6', '4/4', ['The Borg Queen +2/+2']]);
  assert.match(g.agentSnapshot(), new RegExp(`${queen.id} The Borg Queen \\(now 6/6 \\(printed 4/4; The Borg Queen \\+2/\\+2\\)\\)`));

  // An assimilated card is a Borg artifact creature, so it gets the bonus too.
  const elf = put('Llanowar Elves', 'human');
  g.changeControl(elf.id, 'you', { note: 'Borg artifact creature' });
  g.addCounters(elf.id, '+1/+1');
  assert.equal(g.currentPT(g.s.agent.battlefield.find((c) => c.name === 'Llanowar Elves')), '4/4'); // 1/1 + counter + Queen

  // A lord: other Merfolk on both sides, not itself.
  const lord = put('Lord of Atlantis', 'human');
  const looter = put('Merfolk Looter', 'human');
  const ourLooter = put('Merfolk Looter');
  assert.deepEqual([g.currentPT(lord), g.currentPT(looter), g.currentPT(ourLooter)], ['2/2', '2/2', '2/2']);
  assert.ok(g.hasKeyword(looter, 'islandwalk'));

  // Granted haste: a creature that just arrived can attack.
  const fresh = put('Grizzly Bears', 'agent', { enteredTurn: 3 });
  assert.equal(g.isSick(fresh), true);
  put('Fervor');
  assert.equal(g.isSick(fresh), false);

  // Conditional and temporary effects aren't counted.
  put('Iffy Banner');
  assert.equal(g.currentPT(bears), '2/2');
});

const putRockAndPoisonCards = () => {
  for (const c of [
    { name: 'Mana Vault', mana_cost: '{1}', type_line: 'Artifact', oracle_text: "Mana Vault doesn't untap during your untap step.\nAt the beginning of your upkeep, you may pay {4}. If you do, untap Mana Vault.\nAt the beginning of your draw step, if Mana Vault is tapped, it deals 1 damage to you.\n{T}: Add {C}{C}{C}.", cmc: 1, color_identity: [], keywords: [] },
    { name: 'Grim Monolith', mana_cost: '{2}', type_line: 'Artifact', oracle_text: "Grim Monolith doesn't untap during your untap step.\n{T}: Add {C}{C}{C}.\n{4}: Untap Grim Monolith.", cmc: 2, color_identity: [], keywords: [] },
    { name: 'Claustrophobia', mana_cost: '{1}{U}{U}', type_line: 'Enchantment — Aura', oracle_text: "Enchant creature\nWhen Claustrophobia enters, tap enchanted creature.\nEnchanted creature doesn't untap during its controller's untap step.", cmc: 3, color_identity: ['U'], keywords: ['Enchant'] },
    { name: 'Blighted Agent', mana_cost: '{1}{U}', type_line: 'Creature — Phyrexian Human Rogue', oracle_text: "Infect (This creature deals damage to creatures in the form of -1/-1 counters and to players in the form of poison counters.)\nBlighted Agent can't be blocked.", power: '1', toughness: '1', cmc: 2, color_identity: ['U'], keywords: ['Infect'] },
    { name: 'Venomous Rat', mana_cost: '{1}{B}', type_line: 'Creature — Phyrexian Rat', oracle_text: 'Toxic 1 (Players dealt combat damage by this creature also get a poison counter.)', power: '2', toughness: '1', cmc: 2, color_identity: ['B'], keywords: ['Toxic'] },
  ]) cards.put(c);
};

await test("the untap step: Mana Vault, Grim Monolith and frozen permanents stay tapped", async () => {
  const { runTool } = await import('../src/tools.js');
  putRockAndPoisonCards();
  putAttachmentCards();
  const g = Game.create({ agentDeck, humanDeck, playerName: 'Cooper' }, cards);
  const run = (n, i) => runTool({ game: g, cards }, n, i);
  Object.assign(g.s, { turn: 2, active: 'agent' });
  const put = (name, side) => {
    g.place(side, 'battlefield', g.mk(name, side === 'agent' ? 'c' : 'p'), { tapped: true });
    return Object.assign(g.s[side].battlefield.at(-1), { enteredTurn: 1 });
  };
  const [vault, monolith, ring] = [put('Mana Vault', 'human'), put('Grim Monolith', 'human'), put('Sol Ring', 'human')];
  const out = await run('end_my_turn', {});
  assert.match(out, /untapped, except Mana Vault, Grim Monolith, which don't untap during their untap step/);
  assert.deepEqual([vault.tapped, monolith.tapped, ring.tapped], [true, true, false]);

  // The Opponent's side too, including an Aura and a one-time freeze.
  const ourVault = put('Mana Vault', 'agent');
  const bear = put('Grizzly Bears', 'agent');
  const frozen = put('Llanowar Elves', 'agent');
  frozen.note = "doesn't untap during its controller's next untap step";
  g.place('human', 'battlefield', g.mk('Claustrophobia', 'p'));
  await run('attach', { card: 'Claustrophobia', to: bear.id, side: 'player', free: true });
  assert.match(await run('start_my_turn', {}), /Mana Vault, Grizzly Bears, Llanowar Elves stayed tapped: they don't untap during your untap step/);
  assert.deepEqual([ourVault.tapped, bear.tapped, frozen.tapped, frozen.note], [true, true, true, undefined]);
  g.untapStep('agent'); // the Opponent's next untap step
  assert.equal(frozen.tapped, false, 'the freeze was for one untap step');
  assert.equal(bear.tapped, true, 'Claustrophobia keeps holding it');
});

await test('paying for the player taps Mana Vault last, not on a one-drop', async () => {
  const { runTool } = await import('../src/tools.js');
  putRockAndPoisonCards();
  const g = Game.create({ agentDeck, humanDeck, playerName: 'Cooper', firstPlayer: 'human' }, cards);
  const run = (n, i) => runTool({ game: g, cards }, n, i);
  for (const n of ['Mana Vault', 'Island']) g.playerPermanent({ action: 'add', name: n, from: 'elsewhere' });
  const out = await run('player_cast', { card: 'Sol Ring' });
  assert.match(out, /tapped Island/);
  assert.equal(g.s.human.battlefield.find((c) => c.name === 'Mana Vault').tapped, false);
});

await test('poison: infect damage is poison counters instead of life, toxic adds poison, 10 is lethal', async () => {
  const { runTool } = await import('../src/tools.js');
  putRockAndPoisonCards();
  const g = Game.create({ agentDeck, humanDeck, playerName: 'Cooper' }, cards);
  const run = (n, i) => runTool({ game: g, cards }, n, i);
  for (const n of ['Blighted Agent', 'Venomous Rat']) g.place('agent', 'battlefield', g.mk(n));
  let out = await run('combat_damage', { to: 'player', hits: [{ source: 'Blighted Agent', amount: 3 }, { source: 'Venomous Rat', amount: 2 }] });
  assert.match(out, /Cooper lost 2 life \(combat damage: Venomous Rat 2\) → 38\. Cooper got 4 poison counters \(Blighted Agent 3 \(infect\), Venomous Rat 1 \(toxic\)\) → 4\/10/);
  assert.deepEqual([g.s.human.life, g.s.human.poison, g.publicView().human.poison], [38, 4, 4]);
  assert.match(g.agentSnapshot(), /life 38 \| poison 4\/10/);
  // The player's infect attacker hits the Opponent: poison, not life.
  out = await run('combat_damage', { to: 'you', hits: [{ source: 'Blighted Agent', amount: 8 }] });
  assert.match(out, /Opponent got 8 poison counters \(Blighted Agent 8 \(infect\)\) → 8\/10/);
  assert.equal(g.s.agent.life, 40);
  // Proliferate, then lethal.
  out = await run('poison_counters', { player: 'you', amount: 2, reason: 'proliferate' });
  assert.match(out, /→ 10\/10\. That's 10 poison counters: you lose\. Call end_game\./);
});

await test('auras: cast onto a target, stop attacks, and go to the graveyard when it leaves', async () => {
  const { runTool } = await import('../src/tools.js');
  putAttachmentCards();
  const g = Game.create({ agentDeck, humanDeck, playerName: 'Cooper' }, cards);
  const run = (n, i) => runTool({ game: g, cards }, n, i);
  Object.assign(g.s, { turn: 3, active: 'human' });
  g.place('agent', 'battlefield', g.mk('Grizzly Bears'));
  const bear = g.s.agent.battlefield.at(-1);
  bear.enteredTurn = 1;
  for (const n of ['Plains', 'Island']) g.playerPermanent({ action: 'add', name: n });

  // The player's Pacifism on the Opponent's bear.
  let out = await run('player_cast', { card: 'Pacifism', attach_to: bear.id });
  assert.match(out, new RegExp(`attached Pacifism \\(p\\d+\\) to Grizzly Bears \\(${bear.id}\\)`));
  g.s.active = 'agent';
  await assert.rejects(run('attack', { attackers: [bear.id] }), /Grizzly Bears can't attack: Pacifism is attached to it/);

  // The Opponent's Rancor on its own bear, attached as it resolves.
  g.s.agent.hand.push(g.mk('Rancor'));
  g.place('agent', 'battlefield', g.mk('Forest'));
  out = await run('cast_spell', { card: 'Rancor', tap: [g.s.agent.battlefield.at(-1).id], attach_to: bear.id });
  assert.match(out, /Grizzly Bears is now 4\/2 with trample/);

  // The bear leaves: both Auras go to their owners' graveyards.
  out = await run('move_card', { card: bear.id, to: 'exile' });
  assert.match(out, /Pacifism went to the graveyard: what it enchanted left the battlefield/);
  assert.match(out, /Rancor went to the graveyard/);
  assert.deepEqual([g.s.human.graveyard.map((c) => c.name), g.s.agent.graveyard.map((c) => c.name)], [['Pacifism'], ['Rancor']]);
});

await test("player_cast taps the player's lands, and refuses when they're short", async () => {
  const { runTool } = await import('../src/tools.js');
  const g = Game.create({ agentDeck, humanDeck, playerName: 'Cooper', firstPlayer: 'human' }, cards);
  const h = g.s.human;
  for (const name of ['Island', 'Island', 'Plains', 'Sol Ring']) g.playerPermanent({ action: 'add', name });
  h.handCount = 6;
  const target = g.mk('Craterhoof Behemoth');
  g.place('agent','battlefield',target);
  const out = await runTool({ game: g, cards }, 'player_cast', { card: 'Swords to Plowshares', targets: target.id });
  assert.match(out, /tapped Plains \{W\}/);
  assert.equal(h.battlefield.find((c) => c.name === 'Plains').tapped, true);
  assert.equal(h.graveyard.at(-1).name, 'Swords to Plowshares', 'instant → graveyard');
  assert.equal(h.handCount, 5);
  assert.match(g.agentSnapshot(), /Untapped mana: 4 — Island \{U\}, Island \{U\}, Sol Ring \{C\}\{C\}/);

  // Their commander from the command zone: Sol Ring + both Islands.
  const cmd = await runTool({ game: g, cards }, 'player_cast', { card: 'Talrand, Sky Summoner' });
  assert.match(cmd, /→ battlefield/);
  assert.ok(h.battlefield.some((c) => c.name === 'Talrand, Sky Summoner' && c.commander));
  assert.deepEqual(h.battlefield.filter((c) => c.tapped).map((c) => c.name).sort(), ['Island', 'Island', 'Plains', 'Sol Ring']);
  assert.equal(h.commanderCasts['Talrand, Sky Summoner'], 1);

  // Everything is tapped: Counterspell can't be paid, and nothing is recorded.
  const before = h.graveyard.length;
  await assert.rejects(() => runTool({ game: g, cards }, 'player_cast', { card: 'Counterspell' }), /Cooper can't pay for Counterspell: it costs \{U\}\{U\}.*don't have enough mana/s);
  assert.equal(h.graveyard.length, before);

  // Their untap step is when the Opponent ends their turn.
  g.s.active = 'agent';
  g.endTurn();
  assert.ok(h.battlefield.every((c) => !c.tapped));
  // A cost reduction, X spells, and free spells.
  g.s.stack = [{side:'agent', card:g.mk('Llanowar Elves'), zone:'battlefield'}];
  assert.match(await runTool({ game: g, cards }, 'player_cast', { card: 'Counterspell', cost: '{U}' }), /paid \{U\}: tapped Island \{U\}/);
  await runTool({game:g,cards}, 'resolve_top', {});
  await assert.rejects(() => runTool({ game: g, cards }, 'player_cast', { card: 'Hydroid Krasis' }), /X in its cost.*pass x/);
  g.playerPermanent({ action: 'add', name: 'Forest' });
  assert.match(await runTool({ game: g, cards }, 'player_cast', { card: 'Hydroid Krasis', x: 1 }), /paid \{X\}\{G\}\{U\} with X=1/);
  assert.match(await runTool({ game: g, cards }, 'player_cast', { card: 'Craterhoof Behemoth', free: true }), /without paying its mana cost/);
  await assert.rejects(() => runTool({ game: g, cards }, 'player_cast', { card: 'Forest' }), /lands are played, not cast/);
});

await test('player_cast uses the sources they name, and player_pay pays for abilities', async () => {
  const { runTool } = await import('../src/tools.js');
  const g = Game.create({ agentDeck, humanDeck, playerName: 'Cooper', firstPlayer: 'human' }, cards);
  const h = g.s.human;
  for (const name of ['Island', 'Island', 'Sol Ring']) g.playerPermanent({ action: 'add', name });
  const [i1, i2, ring] = h.battlefield.map((c) => c.id);
  g.s.stack = [{side:'agent', card:g.mk('Llanowar Elves'), zone:'battlefield'}];
  await assert.rejects(() => runTool({ game: g, cards }, 'player_cast', { card: 'Counterspell', tap: [ring] }), /sources they named make: Sol Ring/);
  assert.match(await runTool({ game: g, cards }, 'player_cast', { card: 'Counterspell', tap: [i1, i2] }), /tapped Island \{U\}, Island \{U\}/);
  await assert.rejects(() => runTool({ game: g, cards }, 'player_cast', { card: 'Counterspell', tap: [i1, i2] }), /already tapped in your record/);
  assert.match(await runTool({ game: g, cards }, 'player_pay', { cost: '{2}', for: 'equip' }), /paid \{2\} for equip: tapped Sol Ring \{C\}\{C\}/);
  // Llanowar Elves can't tap for mana the turn it arrives.
  g.playerPermanent({ action: 'add', name: 'Llanowar Elves' });
  assert.throws(() => g.playerPay('{G}', { forWhat: 'test' }), /can't pay/);
  g.s.turn += 2;
  assert.match(g.playerPay('{G}', { forWhat: 'test' }), /Llanowar Elves \{G\}/);
});

await test("the Opponent's instants are kept for the player to see", () => {
  const g = Game.create({ agentDeck, humanDeck, playerName: 'Cooper', firstPlayer: 'human' }, cards);
  const a = g.s.agent;
  a.hand.push(a.library.splice(a.library.findIndex((c) => c.name === 'Cultivate'), 1)[0]);
  const out = g.castSpell('Cultivate', { free: true, note: 'cast by an effect' });
  assert.match(out, /Tell Cooper you cast Cultivate/, "on the player's turn, say it out loud");
  const v = g.publicView();
  assert.equal(v.agent.recentSpells.length, 1);
  assert.equal(v.agent.recentSpells[0].name, 'Cultivate');
  assert.equal(v.agent.recentSpells[0].theirTurn, true);
  assert.equal(v.spotlight.spell, true);
  assert.equal(v.spotlight.theirTurn, true);
  assert.equal(typeof v.human.openMana, 'number');
});

console.log('opponent agent (web app)');
const { runAgent, splitVoices, prepareMessages } = await import('../src/agent.js');
const { systemBlocks } = await import('../src/prompts.js');
const { createMockLLM } = await import('../src/mock-llm.js');
const T = (text, snap) => ({ role: 'user', content: [{ type: 'text', text }, ...(snap ? [{ type: 'text', text: `<game_state>\n${snap}\n</game_state>` }] : [])] });
// The same request with the cache marks taken off, to compare content.
const unmarked = (msgs) => JSON.parse(JSON.stringify(msgs), (k, v) => (k === 'cache_control' ? undefined : v));
const marks = (msgs) => msgs.flatMap((m, i) => m.content.map((b, j) => (b.cache_control ? `${i}.${j}` : null)).filter(Boolean));

await test('splits coach notes from table talk', () => {
  const v = splitVoices('Forest, go. <coach>Hold up mana next turn.</coach> Your turn.');
  assert.deepEqual(v.map((x) => x.role), ['opponent', 'coach', 'opponent']);
});

await test('prepareMessages keeps only the newest snapshot, without touching the words before it', () => {
  const msgs = [T('hi', 'old'), { role: 'assistant', content: [{ type: 'text', text: 'hello' }] }, T('go', 'new')];
  const out = prepareMessages(msgs);
  assert.deepEqual(out[0].content.map((b) => b.text), ['hi'], 'old snapshot block dropped');
  assert.equal(out[2].content[0].text, 'go');
  assert.match(out[2].content[1].text, /new/);
  assert.equal(msgs[0].content.length, 2, 'original untouched');
  // Games saved before snapshots had their own block still work.
  const legacy = prepareMessages([{ role: 'user', content: [{ type: 'text', text: 'a\n\n<game_state>\nX\n</game_state>' }] }, { role: 'assistant', content: [{ type: 'text', text: 'ok' }] }, T('b', 'Y')]);
  assert.equal(legacy[0].content[0].text, 'a');
});

await test('prepareMessages merges back-to-back user turns after an error', () => {
  const msgs = [
    T('a'),
    { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'end_my_turn', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] },
    T('b'),
  ];
  const out = prepareMessages(msgs);
  assert.equal(out.length, 3);
  assert.deepEqual(out[2].content.map((b) => b.type), ['tool_result', 'text']);
});

await test('cache points: last turn, this turn, and the end; at most 3 (the system prompt has the 4th)', () => {
  const history = [
    T('turn 1', 'S1'),
    { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
    T('turn 2', 'S2'),
    { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'start_my_turn', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] },
  ];
  const out = prepareMessages(history);
  assert.deepEqual(marks(out), ['0.0', '2.0', '4.0'], 'the words of the last two turns, and the last block');
  // First step of a turn: the player's words and the end of the request.
  const first = prepareMessages(history.slice(0, 3));
  assert.deepEqual(marks(first), ['0.0', '2.0', '2.1']);
  for (const req of [out, first]) assert.ok(marks(req).length <= 3);
  // The system prompt uses one cache point.
  const g = Game.create({ agentDeck, humanDeck, playerName: 'Cooper' }, cards);
  assert.equal(JSON.stringify(systemBlocks(g.s, new Profile(path.join(tmp, 'p-cache.json')))).split('cache_control').length - 1, 1);
});

await test('the game counts rounds: one turn each', () => {
  const g = Game.create({ agentDeck, humanDeck, playerName: 'Cooper', firstPlayer: 'agent' }, cards);
  assert.equal(roundOf(0), 0);
  assert.deepEqual([1, 2, 3, 4, 5].map(roundOf), [1, 1, 2, 2, 3]);
  assert.match(g.startTurn(), /^Round 1 \(your turn\)/);
  assert.match(g.endTurn(), /Cooper's turn \(round 1\)/, "the player's first turn is still round 1");
  assert.equal(g.publicView().round, 1);
  assert.match(g.agentSnapshot(), /^Round 1 — Cooper's turn/);
  assert.match(g.startTurn(), /^Round 2 \(your turn\)/);
  assert.match(g.agentSnapshot(), /R2 you: began their turn/);
});

await test('the cached part of the history is the same next turn', () => {
  const history = [];
  for (let i = 0; i < 30; i++) history.push(T(`msg ${i}`, `S${i}`), { role: 'assistant', content: [{ type: 'text', text: `r ${i}` }] });
  history.push(T('now', 'NOW'));
  const thisTurn = prepareMessages(history);
  const nextTurn = prepareMessages([...history, { role: 'assistant', content: [{ type: 'text', text: 'done' }] }, T('later', 'LATER')]);
  // Everything up to and including this turn's words is unchanged next turn.
  const upTo = thisTurn.length - 1;
  assert.deepEqual(unmarked(nextTurn.slice(0, upTo)), unmarked(thisTurn.slice(0, upTo)));
  assert.equal(nextTurn[upTo].content[0].text, 'now');
  assert.ok(nextTurn[upTo].content[0].cache_control, "next turn reads this turn's words from the cache");
  assert.equal(nextTurn[upTo].content.length, 1, "this turn's snapshot is gone next turn");
});

await test('the window of history moves in steps, not every turn', () => {
  const build = (n) => {
    const h = [];
    for (let i = 0; i < n; i++) h.push(T(`msg ${i}`), { role: 'assistant', content: [{ type: 'text', text: `r ${i}` }] });
    h.push(T('now'));
    return h;
  };
  const firstText = (n) => prepareMessages(build(n))[0].content[0].text;
  const starts = [40, 41, 42, 43, 44, 45, 46, 47].map(firstText);
  assert.ok(new Set(starts).size <= 2, `start moved ${new Set(starts).size} times over 8 turns: ${starts.join(', ')}`);
  assert.equal(prepareMessages(build(60))[0].role, 'user');
});

await test('mock model takes a turn through the tools', async () => {
  const game = Game.create({ agentDeck, humanDeck, playerName: 'Cooper', firstPlayer: 'human' }, cards);
  const llm = createMockLLM(() => game);
  const ctx = { game, cards, rules: new Rules(), profile: new Profile(path.join(tmp, 'profile-test.json')), llm };
  await runAgent(ctx, 'New game against Cooper.');
  const landsBefore = game.s.agent.battlefield.length;
  const { actions } = await runAgent(ctx, 'Cooper: I play Island. Passing the turn to you.');
  assert.deepEqual(actions.map((x) => x.tool), ['start_my_turn', 'play_land', 'end_my_turn'], JSON.stringify(actions, null, 2));
  assert.ok(actions.every((x) => !x.error), JSON.stringify(actions, null, 2));
  assert.equal(game.s.agent.battlefield.length, landsBefore + 1);
  assert.equal(game.s.active, 'human');
  assert.ok(game.s.transcript.some((t) => t.role === 'coach'));
});

await test('thinking blocks are kept in the tool loop, with room to think', async () => {
  const game = Game.create({ agentDeck, humanDeck, playerName: 'Elise', firstPlayer: 'human' }, cards);
  const bodies = [];
  let step = 0;
  const llm = {
    async create(body) {
      bodies.push(JSON.parse(JSON.stringify(body)));
      step++;
      if (step === 1) return { stop_reason: 'tool_use', content: [{ type: 'thinking', thinking: '', signature: 'sig1' }, { type: 'tool_use', id: 'tu1', name: 'start_my_turn', input: {} }] };
      return { stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: '', signature: 'sig2' }, { type: 'text', text: 'Untap, draw. Your move.' }] };
    },
  };
  await runAgent({ game, cards, rules: new Rules(), profile: new Profile(path.join(tmp, 'p-think.json')), llm }, 'Elise: your turn');
  assert.ok(bodies[0].max_tokens >= 8000, 'room for thinking');
  assert.equal(bodies[0].output_config.effort, 'medium');
  assert.equal(bodies[0].model, 'claude-sonnet-5-5');
  const second = bodies[1].messages.find((m) => m.role === 'assistant');
  assert.deepEqual(second.content.map((b) => b.type), ['thinking', 'tool_use'], 'thinking block passed back unchanged');
  assert.equal(second.content[0].signature, 'sig1');
  assert.deepEqual(unmarked(bodies[1].messages[0].content[0]), unmarked(bodies[0].messages[0].content[0]), "the player's words are sent the same way each step");
  assert.equal(game.s.transcript.at(-1).text, 'Untap, draw. Your move.');
});

await test('old thinking is dropped; the current turn stays the same across steps', () => {
  const history = [
    T('turn 1', 'OLD'),
    { role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: 'old' }, { type: 'text', text: 'ok' }] },
    T('turn 2', 'NEW'),
    { role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: 'cur' }, { type: 'tool_use', id: 't1', name: 'start_my_turn', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] },
  ];
  const step1 = prepareMessages(history);
  assert.deepEqual(step1[1].content.map((b) => b.type), ['text'], 'previous-turn thinking removed');
  assert.deepEqual(step1[3].content.map((b) => b.type), ['thinking', 'tool_use'], 'current-turn thinking kept');
  assert.deepEqual(step1[0].content.map((b) => b.text), ['turn 1'], 'old snapshot stripped');
  const longer = [...history, { role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: 'cur2' }, { type: 'tool_use', id: 't2', name: 'end_my_turn', input: {} }] }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't2', content: 'ok' }] }];
  const step2 = prepareMessages(longer);
  assert.deepEqual(unmarked(step2.slice(0, step1.length)), unmarked(step1), 'prefix unchanged within a turn');
  // A long game: the window is fixed by the turn start, not the growing tail.
  const big = [];
  for (let i = 0; i < 60; i++) big.push(T(`msg ${i}`), { role: 'assistant', content: [{ type: 'text', text: `r ${i}` }] });
  big.push(T('now'));
  const a = prepareMessages(big);
  const b = prepareMessages([...big, { role: 'assistant', content: [{ type: 'tool_use', id: 'x', name: 'end_my_turn', input: {} }] }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: 'ok' }] }]);
  assert.deepEqual(unmarked(b.slice(0, a.length)), unmarked(a), 'trimming does not move mid-turn');
  assert.equal(a[0].role, 'user');
});

await test('no personality is Riker; the opponent is simply the Opponent', () => {
  const g = Game.create({ agentDeck, humanDeck, playerName: 'Deanna', persona: 'riker_imzadi' }, cards);
  const sys = JSON.stringify(systemBlocks(g.s, new Profile(path.join(tmp, 'p-imzadi.json'))));
  assert.doesNotMatch(sys, /Riker|Imzadi/);
  for (const f of ['src/prompts.js', 'src/voice.js', 'public/app.js', 'public/index.html']) assert.doesNotMatch(fs.readFileSync(path.join(ROOT, f), 'utf8'), /Riker|Imzadi/i, f);
});

await test('instructions stay fixed for the whole turn, even when memory changes mid-turn', async () => {
  const game = Game.create({ agentDeck, humanDeck, playerName: 'Elise', firstPlayer: 'human' }, cards);
  const profile = new Profile(path.join(tmp, 'p-frozen.json'));
  const systems = [];
  let step = 0;
  const llm = {
    async create(body) {
      systems.push(JSON.stringify(body.system));
      step++;
      if (step === 1) return { stop_reason: 'tool_use', content: [{ type: 'thinking', thinking: '', signature: 'a' }, { type: 'tool_use', id: 'e1', name: 'end_game', input: { winner: 'player', summary: 'Elise won.', lessons: ['Holds up mana well.'] } }] };
      return { stop_reason: 'end_turn', content: [{ type: 'text', text: '<coach>Great game.</coach>' }] };
    },
  };
  await runAgent({ game, cards, rules: new Rules(), profile, llm }, 'Elise: I attack for lethal');
  assert.equal(systems.length, 2);
  assert.equal(systems[0], systems[1], 'same instructions on both steps');
  assert.equal(profile.d.lessons.length, 1, 'the memory was still saved');
  assert.match(JSON.stringify(systemBlocks(game.s, profile)), /Holds up mana well/, 'and shows up from the next turn');
});

await test('a rejected thinking signature retries without thinking instead of failing', async () => {
  const game = Game.create({ agentDeck, humanDeck, playerName: 'Elise', firstPlayer: 'human' }, cards);
  const bodies = [];
  let calls = 0;
  const llm = {
    async create(body) {
      calls++;
      bodies.push(JSON.parse(JSON.stringify(body)));
      if (calls === 1) return { stop_reason: 'tool_use', content: [{ type: 'thinking', thinking: '', signature: 'x' }, { type: 'tool_use', id: 's1', name: 'start_my_turn', input: {} }] };
      if (calls === 2) throw new Error('Claude request failed (400): messages.3.content.0: Invalid `signature` in `thinking` block.');
      return { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Your turn.' }] };
    },
  };
  const log = console.log;
  console.log = () => {};
  await runAgent({ game, cards, rules: new Rules(), profile: new Profile(path.join(tmp, 'p-retry.json')), llm }, 'Elise: go').finally(() => (console.log = log));
  assert.equal(calls, 3);
  const retried = bodies[2].messages.filter((m) => m.role === 'assistant').flatMap((m) => m.content.map((b) => b.type));
  assert.ok(!retried.includes('thinking'), 'retry has no thinking blocks');
  assert.equal(game.s.transcript.at(-1).text, 'Your turn.');
});

await test('coach: a thinking-only answer is reported, not shown as advice', async () => {
  const { askCoach } = await import('../src/coach.js');
  const game = Game.create({ agentDeck, humanDeck, playerName: 'Elise', firstPlayer: 'human' }, cards);
  game.setPrivateHand(['Counterspell']);
  let body;
  const llm = { async create(b) { body = b; return { stop_reason: 'max_tokens', content: [{ type: 'thinking', thinking: '', signature: 's' }], usage: { output_tokens: 12000 } }; } };
  const log = console.log;
  console.log = () => {};
  await askCoach({ game, profile: new Profile(path.join(tmp, 'p-coach.json')), llm }, 'what now?').finally(() => (console.log = log));
  assert.ok(body.max_tokens >= 12000);
  assert.equal(body.output_config.effort, 'high');
  assert.equal(game.s.transcript.at(-1).role, 'system');
  assert.match(game.s.transcript.at(-1).text, /ran out of room while thinking/);
  assert.equal(game.s.coachMessages.length, 0, 'unanswered question removed from coach history');
  const ok = { async create() { return { stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: '', signature: 's' }, { type: 'text', text: 'Hold up Counterspell.' }] }; } };
  console.log = () => {};
  await askCoach({ game, profile: new Profile(path.join(tmp, 'p-coach.json')), llm: ok }, 'what now?').finally(() => (console.log = log));
  assert.equal(game.s.transcript.at(-1).text, 'Hold up Counterspell.');
  assert.equal(game.s.coachMessages.length, 2);
});

await test('the coach gets the rules for what you asked, and only the latest keeps them', async () => {
  const { askCoach } = await import('../src/coach.js');
  const game = Game.create({ agentDeck, humanDeck, playerName: 'Cooper', firstPlayer: 'human' }, cards);
  const seen = [];
  const llm = { mode: 'test', create: async (req) => (seen.push(JSON.stringify(req.messages)), { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Ward counters it (rule 702.21a).' }] }) };
  const pinecone = { search: async () => [{ rule: '702.21a', text: '702.21a (Ward) Ward is a triggered ability…' }] };
  const rules = new Rules(path.join(tmp, 'rules.txt'), { pinecone });
  const ctx = { game, profile: new Profile(path.join(tmp, 'p-coach-rules.json')), llm, rules };
  const log = console.log;
  console.log = () => {};
  await askCoach(ctx, 'Can I enchant their warded creature?', { rulesQuery: 'Can I enchant their warded creature?' });
  await askCoach(ctx, 'What are my best options right now?').finally(() => (console.log = log));
  assert.match(seen[0], /<rules_reference>\\n702\.21a \(Ward\)/);
  assert.doesNotMatch(seen[1], /rules_reference/, 'no lookup without a question, and the old one is dropped');
});

await test('the agent hears when the player is short on mana', async () => {
  const game = Game.create({ agentDeck, humanDeck, playerName: 'Cooper', firstPlayer: 'human' }, cards);
  const ctx = { game, cards, rules: new Rules(), profile: new Profile(path.join(tmp, 'profile-mana.json')), llm: createMockLLM(() => game) };
  game.playerPermanent({ action: 'add', name: 'Island' });
  const log = console.log;
  console.log = () => {};
  const { actions } = await runAgent(ctx, 'Cooper: I cast Counterspell.').finally(() => (console.log = log));
  assert.equal(actions[0].tool, 'player_cast');
  assert.ok(actions[0].error, JSON.stringify(actions));
  assert.match(game.s.transcript.at(-1).text, /can't pay for Counterspell/);
  assert.equal(game.s.human.graveyard.length, 0);
});


await test('learning mode: keywords in plain English, always-on vs triggered vs activated, combat tags', async () => {
  const { explain, combatTags } = await import('../public/learning.js');
  const angel = { name: 'Serra Angel', type: 'creature — angel', size: '4/4', keywords: ['Flying', 'Vigilance'], oracle: 'Flying, vigilance (This creature can\'t be blocked except by creatures with flying or reach.)' };
  const a = explain(angel);
  assert.deepEqual(a.keywords.map((k) => k.label), ['Flying', 'Vigilance']);
  assert.match(a.keywords[0].meaning, /flying or reach/);
  assert.deepEqual(a.always, []);
  assert.deepEqual(combatTags(angel), ['Flying', 'Vigilance']);

  const brute = {
    name: 'Grumpy Brute', type: 'creature — ogre', size: '5/3', zone: 'battlefield', tapped: true, sick: true,
    counters: { '+1/+1': 2 }, keywords: ['Ward', 'Scry'],
    oracle: 'Ward {2}\nGrumpy Brute can\'t block.\nCreatures your opponents control can\'t block.\nWhenever Grumpy Brute attacks, scry 1.\nWhen Grumpy Brute enters, scry 2.\n{T}: Add {R}.',
  };
  const b = explain(brute);
  assert.deepEqual(b.keywords.map((k) => k.label), ['Ward {2}'], 'Scry is a keyword action, not an ability');
  assert.deepEqual(b.always.map((x) => x.text), ["Grumpy Brute can't block.", "Creatures your opponents control can't block."]);
  assert.ok(b.always.every((x) => x.combat));
  assert.deepEqual(b.inCombat, ['Whenever Grumpy Brute attacks, scry 1.']);
  assert.match(b.now.join(' '), /right now: 5\/3 \(with 2 \+1\/\+1 counters\).*Tapped.*Arrived this turn/);
  assert.deepEqual(combatTags(brute), ['Ward {2}', "Can't block"], 'the team-wide line does not tag the Brute itself');

  const walker = { name: 'Sea Sprite', type: 'creature', keywords: ['Islandwalk'], oracle: 'Islandwalk' };
  assert.match(explain(walker).keywords[0].meaning, /controls an Island/);
  const token = { name: 'Spirit', type: '', size: '1/1', keywords: [], oracle: '1/1 Flying' };
  assert.deepEqual(combatTags(token), ['Flying']);
  const bolt = { name: 'Lightning Bolt', type: 'instant', keywords: [], oracle: 'Lightning Bolt deals 3 damage to any target.' };
  assert.deepEqual(explain(bolt).effect, ['Lightning Bolt deals 3 damage to any target.']);
  assert.deepEqual(combatTags(bolt), []);
});


console.log('rules + memory');

await test('rules search finds commander damage', async () => {
  const r = new Rules(path.join(tmp, 'rules.txt'));
  assert.ok(r.entries.length >= 4, `entries: ${r.entries.length}`);
  assert.match(await r.search('commander damage'), /^903\.10a/);
  assert.match(await r.search('commander tax'), /Glossary: Commander Tax/);
});

await test('rules become Pinecone documents; subrules carry their topic', () => {
  const docs = new Rules(path.join(tmp, 'rules.txt')).documents();
  const ward = docs.find((d) => d.id === '702.21a');
  assert.match(ward.text, /^702\.21a \(Ward\) Ward is a triggered ability/);
  assert.equal(ward.rule, '702.21a');
  assert.ok(!docs.some((d) => d.id === '702.21'), 'a bare title is not a document');
  const tax = docs.find((d) => d.rule === 'Glossary: Commander Tax');
  assert.equal(tax.id, 'glossary-commander-tax');
  assert.ok(docs.every((d) => d.id && d.text && /^[\w.-]+$/.test(d.id)));
});

await test('fetch-rules picks the newest rules file on Wizards\' page', () =>
  withFetch(
    () => new Response('<a href="https://media.wizards.com/2026/downloads/MagicCompRules 20260227.txt">TXT</a> <a href="https://media.wizards.com/2026/downloads/MagicCompRules%2020261113.txt">TXT</a> <a href="https://media.wizards.com/2026/downloads/MagicCompRules 20261113.pdf">PDF</a>'),
    async () => {
      const { latestRulesUrl } = await import('../src/rules-download.js');
      assert.equal(await latestRulesUrl(), 'https://media.wizards.com/2026/downloads/MagicCompRules%2020261113.txt');
    },
  ),
);

await test('rules search asks Pinecone first, falls back to keywords', async () => {
  const asked = [];
  const pinecone = { search: async (q) => (asked.push(q), [{ rule: '702.21a', text: '702.21a (Ward) Ward is a triggered ability…', score: 0.8 }]) };
  const r = new Rules(path.join(tmp, 'rules.txt'), { pinecone });
  assert.match(await r.search('does my aura get countered if the creature has protection-ish stuff'), /^702\.21a \(Ward\)/);
  assert.equal(r.lastSource, 'pinecone');
  // A bare rule number is an exact lookup: keywords.
  assert.match(await r.search('903.10a'), /^903\.10a/);
  assert.equal(asked.length, 1);
  // Pinecone down: keyword search still answers.
  const log = console.error;
  console.error = () => {};
  const down = new Rules(path.join(tmp, 'rules.txt'), { pinecone: { search: async () => { throw new Error('pinecone returned 403: nope'); } } });
  const out = await down.search('commander damage').finally(() => (console.error = log));
  assert.match(out, /^903\.10a/);
  assert.equal(down.lastSource, 'keywords');
});

await test('Pinecone through the connector: records API, batches of 96, no key', () =>
  withEnv({ PINECONE_API_KEY: undefined, PINECONE_BASE_URL: 'https://api.sprites.dev/v1/gateway/pinecone/c9/', PINECONE_INDEX: undefined }, () =>
    withFetch(
      (url) => {
        if (url.endsWith('/indexes')) return new Response(JSON.stringify({ indexes: [{ name: 'mtg-rules' }] }));
        if (url.endsWith('/indexes/create-for-model')) return new Response(JSON.stringify({ name: 'mtg-rules' }), { status: 201 });
        if (url.includes('/records/namespaces/rules/upsert')) return new Response('', { status: 201 });
        if (url.includes('/records/namespaces/rules/search')) return new Response(JSON.stringify({ result: { hits: [{ _id: '702.21a', _score: 0.81, fields: { text: '702.21a (Ward) …', rule: '702.21a' } }] } }));
        return new Response('nope', { status: 404 });
      },
      async (calls) => {
        const { makePinecone } = await import('../src/pinecone.js');
        const pc = makePinecone();
        assert.deepEqual(await pc.listIndexes(), ['mtg-rules']);
        const docs = Array.from({ length: 200 }, (_, i) => ({ id: `r${i}`, rule: `r${i}`, text: `rule ${i}` }));
        const progress = [];
        await pc.upsert(docs, (done) => progress.push(done));
        assert.deepEqual(progress, [96, 192, 200]);
        const up = calls.filter((c) => c.url.includes('/records/namespaces/rules/upsert'));
        assert.equal(up[0].url, 'https://api.sprites.dev/v1/gateway/pinecone/c9/indexes/mtg-rules/records/namespaces/rules/upsert');
        assert.equal(up[0].opts.headers['Content-Type'], 'application/x-ndjson');
        const lines = up[0].opts.body.split('\n');
        assert.equal(lines.length, 96);
        assert.deepEqual(JSON.parse(lines[0]), { _id: 'r0', text: 'rule 0', rule: 'r0' });
        assert.deepEqual(await pc.search('ward aura', 3), [{ rule: '702.21a', text: '702.21a (Ward) …', score: 0.81 }]);
        const search = JSON.parse(calls.find((c) => c.url.includes('/records/namespaces/rules/search')).opts.body);
        assert.deepEqual(search, { query: { inputs: { text: 'ward aura' }, top_k: 3 }, fields: ['text', 'rule'] });
        await pc.createIndex();
        const create = calls.find((c) => c.url.endsWith('/indexes/create-for-model'));
        assert.equal(create.url, 'https://api.sprites.dev/v1/gateway/pinecone/c9/indexes/create-for-model');
        assert.deepEqual(JSON.parse(create.opts.body).embed, { model: 'llama-text-embed-v2', field_map: { text: 'text' } });
        assert.ok(calls.every((c) => c.opts.headers['X-Pinecone-Api-Version'] && !c.opts.headers['Api-Key']), 'version header, no key');
      },
    ),
  ),
);

await test('Pinecone with a local key looks up the index host first', () =>
  withEnv({ PINECONE_API_KEY: 'pc-test', PINECONE_BASE_URL: undefined, PINECONE_INDEX: undefined }, () =>
    withFetch(
      (url) => {
        if (url === 'https://api.pinecone.io/indexes/mtg-rules') return new Response(JSON.stringify({ name: 'mtg-rules', host: 'mtg-rules-abc.svc.pinecone.io' }));
        if (url === 'https://mtg-rules-abc.svc.pinecone.io/records/namespaces/rules/search') return new Response(JSON.stringify({ result: { hits: [{ _id: '903.10a', _score: 0.7, fields: { text: '903.10a A player…', rule: '903.10a' } }] } }));
        return new Response('nope', { status: 404 });
      },
      async (calls) => {
        const { makePinecone } = await import('../src/pinecone.js');
        const hits = await makePinecone().search('commander damage');
        assert.deepEqual(hits, [{ rule: '903.10a', text: '903.10a A player…', score: 0.7 }]);
        assert.ok(calls.every((c) => c.opts.headers['Api-Key'] === 'pc-test'));
      },
    ),
  ),
);

await test('profile remembers lessons and results', () => {
  const p = new Profile(path.join(tmp, 'profile-mem.json'));
  p.addLesson('Taps out on their own turn with instants in hand.', 'habit');
  p.addLesson('Taps out on their own turn with instants in hand.', 'habit');
  const g = Game.create({ agentDeck, humanDeck, playerName: 'Cooper' }, cards);
  p.recordGame(g.s, 'player', 'Cooper raced with fliers.', ['Good threat assessment on Craterhoof.']);
  const again = new Profile(path.join(tmp, 'profile-mem.json'));
  assert.equal(again.d.lessons.length, 2);
  assert.equal(again.d.record.player, 1);
  assert.match(again.block('Cooper'), /Cooper: 1, you: 0/);
});

console.log('env');

await test('.env: an empty placeholder followed by the real key works', async () => {
  const { loadEnv } = await import('../src/store.js');
  const file = path.join(tmp, 'test.env');
  fs.writeFileSync(file, ['ANTHROPIC_TESTKEY=sk-1', 'EL_TESTKEY=', 'DG_TESTKEY=dg-1', 'EL_TESTKEY=sk_real', 'export QUOTED_TESTKEY="q 1"', "SINGLE_TESTKEY='s1'", 'EMPTY_LATER_TESTKEY=keep', 'EMPTY_LATER_TESTKEY=', '# comment', ''].join('\n'));
  for (const k of ['ANTHROPIC_TESTKEY', 'EL_TESTKEY', 'DG_TESTKEY', 'QUOTED_TESTKEY', 'SINGLE_TESTKEY', 'EMPTY_LATER_TESTKEY']) delete process.env[k];
  process.env.DG_TESTKEY = 'from-shell';
  loadEnv(file);
  assert.equal(process.env.EL_TESTKEY, 'sk_real');
  assert.equal(process.env.ANTHROPIC_TESTKEY, 'sk-1');
  assert.equal(process.env.QUOTED_TESTKEY, 'q 1');
  assert.equal(process.env.SINGLE_TESTKEY, 's1');
  assert.equal(process.env.EMPTY_LATER_TESTKEY, 'keep');
  assert.equal(process.env.DG_TESTKEY, 'from-shell', 'real environment wins');
});

async function withFetch(handler, fn) {
  const real = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, opts = {}) => {
    calls.push({ url: String(url), opts });
    return handler(String(url), opts);
  };
  try {
    await fn(calls);
  } finally {
    globalThis.fetch = real;
  }
}

function withEnv(vars, fn) {
  const saved = {};
  for (const k of Object.keys(vars)) {
    saved[k] = process.env[k];
    if (vars[k] === undefined) delete process.env[k];
    else process.env[k] = vars[k];
  }
  return Promise.resolve(fn()).finally(() => {
    for (const k of Object.keys(saved)) saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k]);
  });
}

console.log('voice');
const voiceMod = await import('../src/voice.js');
const { speechText, keytermsFor, pickDefaultVoice, makeVoice } = voiceMod;

await test('speech text reads mana and drops card ids', () => {
  assert.equal(speechText('Cultivate (c33) for {2}{G}, then {T}: add {C}{C}.'), 'Cultivate for two green, then tap: add colorless colorless.');
  assert.equal(speechText('<coach>Attack with c12 Llanowar Elves</coach>'), 'Attack with Llanowar Elves');
  assert.equal(speechText('**Bold** move'), 'Bold move');
});

await test('spoken coaching expands stats, counters, card names and mana without IDs', () => {
  assert.equal(speechText('**Dwalin** (p12) is a 3/1. Fíli gives 1/1 tokens +1/+1.'),
    'Dwalin is a three one. Fee-lee gives one one tokens plus one, plus one.');
  assert.equal(speechText('Dáin and Võx: {2/W}{R/W}. A -1/-1 counter.'),
    'Dane and Vox: two or white red or white. A minus one, minus one counter.');
  assert.equal(speechText('1. Hold up {1}{W}.\n2. Check P/T.'), 'Hold up one white. Check power and toughness.');
});

await test('keyterms prioritise commanders and the player\'s cards', () => {
  const g = Game.create({ agentDeck, humanDeck, playerName: 'Elise' }, cards);
  const k = keytermsFor(g);
  assert.equal(k[0], 'Talrand, Sky Summoner');
  assert.ok(k.includes('Omnath, Locus of Mana'));
  assert.ok(k.includes('Counterspell'));
  assert.ok(!k.includes('Island'), 'basic lands skipped');
  assert.ok(k.length <= 70);
});

await test('default voice prefers a confident American male', () => {
  const v = pickDefaultVoice([
    { id: 'a', labels: { gender: 'female', accent: 'american' } },
    { id: 'b', labels: { gender: 'male', accent: 'british' } },
    { id: 'c', labels: { gender: 'male', accent: 'american', description: 'deep' } },
  ]);
  assert.equal(v.id, 'c');
});

await test('voice casting: each character gets a fitting, distinct voice', () => {
  const { castVoice } = voiceMod;
  const v = (id, name, labels) => ({ id, name, labels, description: Object.values(labels).join(', ') });
  const voices = [
    v('sa', 'Sarah', { gender: 'female', accent: 'american', age: 'young', description: 'soft' }),
    v('br', 'Brian', { gender: 'male', accent: 'american', age: 'middle aged', description: 'deep' }),
    v('bi', 'Bill', { gender: 'male', accent: 'american', age: 'old', description: 'trustworthy' }),
    v('da', 'Daniel', { gender: 'male', accent: 'british', age: 'middle aged', description: 'authoritative' }),
    v('li', 'Liam', { gender: 'male', accent: 'american', age: 'young', description: 'articulate' }),
    v('gi', 'Gigi', { gender: 'female', accent: 'american', age: 'young', description: 'childish' }),
  ];
  assert.equal(castVoice(voices, 'weird_uncle').id, 'bi');
  assert.equal(castVoice(voices, 'friendly').id, 'li');
  assert.equal(castVoice(voices, 'focused').id, 'da');
  assert.equal(castVoice(voices, 'friendly', 'coach').id, 'sa');
  assert.equal(castVoice(voices, 'riker').id, 'li', 'an old game\'s personality gets the friendly voice');
  // No preferred names in the account: it still casts by labels.
  const unnamed = voices.map((x, i) => ({ ...x, name: `Voice ${i}` }));
  assert.equal(castVoice(unnamed, 'friendly').id, 'li');
  assert.equal(castVoice(unnamed, 'friendly', 'coach').id, 'sa');
  // The coach never shares a voice with the opponent.
  assert.notEqual(castVoice([voices[1]], 'friendly', 'coach', { exclude: 'br' })?.id, undefined);
});

await test('ElevenLabs speaks with the chosen voice, and caches the audio', () =>
  withEnv({ ELEVENLABS_API_KEY: 'el-test', DEEPGRAM_API_KEY: 'dg-test', ELEVENLABS_BASE_URL: undefined, DEEPGRAM_BASE_URL: undefined }, () =>
    withFetch(
      (url) => {
        if (url.endsWith('/v1/voices')) return new Response(JSON.stringify({ voices: [{ voice_id: 'v1', name: 'Will', labels: { gender: 'male', accent: 'american' }, preview_url: 'https://x/p.mp3' }] }));
        if (url.includes('/v1/text-to-speech/')) return new Response(Buffer.from('MP3DATA'));
        return new Response('nope', { status: 404 });
      },
      async (calls) => {
        const voice = makeVoice({ cacheDir: path.join(tmp, 'tts') });
        const st = await voice.status();
        assert.equal(st.speak, 'elevenlabs (API key)');
        assert.equal(st.listen, 'deepgram (API key)');
        assert.equal(st.defaultVoice, 'v1');
        const metered = [];
        const meter = (e) => metered.push(e);
        const audio = await voice.speak('Your move. {2}{G}', { voiceId: 'v1', meter });
        assert.equal(audio.toString(), 'MP3DATA');
        const tts = calls.find((c) => c.url.includes('/text-to-speech/'));
        assert.match(tts.url, /api\.elevenlabs\.io\/v1\/text-to-speech\/v1\?/);
        assert.equal(tts.opts.headers['xi-api-key'], 'el-test');
        assert.equal(JSON.parse(tts.opts.body).text, 'Your move. two green');
        const before = calls.length;
        await voice.speak('Your move. {2}{G}', { voiceId: 'v1', meter });
        assert.equal(calls.length, before, 'second time comes from the cache');
        assert.deepEqual(metered, [{ kind: 'speak', provider: 'elevenlabs', chars: 'Your move. two green'.length }], 'only the generated line is counted');
        await voice.speak('Your move. {2}{G}', {voiceId:'v1',role:'coach'});
        const coach = JSON.parse(calls.at(-1).opts.body);
        assert.equal(coach.language_code, 'en');
        assert.equal(coach.voice_settings.speed, 0.95);
        assert.equal(coach.text, 'Your move. two green');
        assert.equal(JSON.parse(tts.opts.body).voice_settings, undefined);
        // No voice ID: the server casts by character (what the app does now).
        await voice.speak('You are bluffing.', { persona: 'friendly', role: 'opponent' });
        assert.match(calls.at(-1).url, /\/v1\/text-to-speech\/v1\?/, 'the opponent gets the cast voice');
      },
    ),
  ),
);

await test('Deepgram transcribes with card names as keyterms', () =>
  withEnv({ DEEPGRAM_API_KEY: 'dg-test', ELEVENLABS_API_KEY: undefined, DEEPGRAM_BASE_URL: undefined, ELEVENLABS_BASE_URL: undefined }, () =>
    withFetch(
      (url) => {
        if (url.includes('/v1/listen')) return new Response(JSON.stringify({ metadata: { duration: 4.5 }, results: { channels: [{ alternatives: [{ transcript: 'I cast Talrand, Sky Summoner.' }] }] } }));
        if (url.includes('/v1/speak')) return new Response(Buffer.from('DGMP3'));
        if (url.includes('sprites.dev')) return new Response('unauthorized', { status: 401 });
        return new Response('nope', { status: 404 });
      },
      async (calls) => {
        const voice = makeVoice({ cacheDir: path.join(tmp, 'tts2') });
        const heard = [];
        const text = await voice.listen(Buffer.from('audio'), 'audio/webm', ['Talrand, Sky Summoner', 'mana'], { meter: (e) => heard.push(e) });
        assert.equal(text, 'I cast Talrand, Sky Summoner.');
        assert.deepEqual(heard, [{ kind: 'listen', provider: 'deepgram', seconds: 4.5 }], 'the seconds of audio are counted');
        const call = calls.find((c) => c.url.includes('/v1/listen'));
        const u = new URL(call.url);
        assert.equal(u.searchParams.get('model'), 'nova-3');
        assert.deepEqual(u.searchParams.getAll('keyterm'), ['Talrand, Sky Summoner', 'mana']);
        assert.equal(call.opts.headers.Authorization, 'Token dg-test');
        assert.equal(call.opts.headers['Content-Type'], 'audio/webm');
        // No ElevenLabs: Deepgram speaks instead.
        const st = await voice.status();
        assert.equal(st.speak, 'deepgram (API key)');
        assert.equal((await voice.speak('Hello')).toString(), 'DGMP3');
        assert.match(calls.find((c) => c.url.includes('/v1/speak')).url, /model=aura-2/);
        await voice.speak('A 2/2 with {T}.', {role:'coach'});
        assert.equal(JSON.parse(calls.at(-1).opts.body).text, 'A two two with tap.');
      },
    ),
  ),
);

await test("on a Sprite: ElevenLabs' connector refuses speech, so Deepgram voices the cast", () =>
  withEnv({
    DEEPGRAM_API_KEY: undefined, ELEVENLABS_API_KEY: undefined,
    ELEVENLABS_BASE_URL: 'https://api.sprites.dev/v1/gateway/elevenlabs/c1', DEEPGRAM_BASE_URL: 'https://api.sprites.dev/v1/gateway/deepgram/c2',
    DEEPGRAM_VOICE_OPPONENT: undefined, DEEPGRAM_VOICE_COACH: undefined, DEEPGRAM_TTS_MODEL: undefined,
  }, () =>
    withFetch(
      (url) => {
        if (url.endsWith('/elevenlabs/c1/v1/voices')) return new Response(JSON.stringify({ voices: [{ voice_id: 'br', name: 'Brian', labels: { gender: 'male', accent: 'american' } }] }));
        if (url.includes('/elevenlabs/c1/v1/text-to-speech/')) return new Response(JSON.stringify({ error: 'endpoint is not supported by the ElevenLabs connector' }), { status: 403 });
        if (url.includes('/deepgram/c2/v1/speak')) return new Response(Buffer.from(`DG:${new URL(url).searchParams.get('model')}`));
        return new Response('nope', { status: 404 });
      },
      async (calls) => {
        const voice = makeVoice({ cacheDir: path.join(tmp, 'tts4') });
        const log = console.log;
        console.log = () => {};
        const opp = await voice.speak('You are bluffing.', { persona: 'friendly', role: 'opponent' }).finally(() => (console.log = log));
        assert.equal(opp.toString(), 'DG:aura-2-aries-en', 'the opponent falls back to a Deepgram voice');
        assert.equal((await voice.speak('Count your mana first.', { persona: 'friendly', role: 'coach' })).toString(), 'DG:aura-2-harmonia-en');
        assert.equal(calls.filter((c) => c.url.includes('/text-to-speech/')).length, 1, 'stops asking ElevenLabs after the refusal');
        const st = await voice.status();
        assert.equal(st.speak, 'deepgram (connector)');
        const cast = await voice.cast('weird_uncle');
        assert.equal(cast.provider, 'deepgram');
        assert.equal(cast.opponent.id, 'aura-2-atlas-en');
        assert.ok(calls.every((c) => !c.opts.headers?.Authorization && !c.opts.headers?.['xi-api-key']), 'no keys sent through connectors');
      },
    ),
  ),
);

await test('ElevenLabs through a custom connector URL (even one ending in /v1) speaks with no key', () =>
  withEnv({ ELEVENLABS_API_KEY: undefined, DEEPGRAM_API_KEY: undefined, DEEPGRAM_BASE_URL: undefined, ELEVENLABS_BASE_URL: 'https://api.sprites.dev/v1/gateway/custom_api/conn_x/v1/' }, () =>
    withFetch(
      (url) => {
        if (url.endsWith('/v1/voices')) return new Response(JSON.stringify({ voices: [{ voice_id: 'br', name: 'Brian', labels: { gender: 'male', accent: 'american' } }] }));
        if (url.includes('/v1/text-to-speech/')) return new Response(Buffer.from('ELMP3'));
        return new Response('nope', { status: 404 });
      },
      async (calls) => {
        const voice = makeVoice({ cacheDir: path.join(tmp, 'tts5') });
        assert.equal((await voice.speak('Your turn.', { persona: 'friendly', role: 'opponent' })).toString(), 'ELMP3');
        const tts = calls.find((c) => c.url.includes('/text-to-speech/'));
        assert.match(tts.url, /^https:\/\/api\.sprites\.dev\/v1\/gateway\/custom_api\/conn_x\/v1\/text-to-speech\/br\?/);
        assert.equal(tts.opts.headers['xi-api-key'], undefined, 'the gateway adds the key');
      },
    ),
  ),
);

await test('ElevenLabs key missing (401): Deepgram speaks, and the cast says so', () =>
  withEnv({ ELEVENLABS_API_KEY: undefined, DEEPGRAM_API_KEY: undefined, ELEVENLABS_BASE_URL: 'https://gw/custom_api/c1', DEEPGRAM_BASE_URL: 'https://gw/deepgram/c2', DEEPGRAM_VOICE_OPPONENT: undefined, DEEPGRAM_TTS_MODEL: undefined }, () =>
    withFetch(
      (url) => {
        if (url.endsWith('/custom_api/c1/v1/voices')) return new Response(JSON.stringify({ voices: [{ voice_id: 'br', name: 'Brian', labels: { gender: 'male' } }] }));
        if (url.includes('/text-to-speech/')) return new Response('{"detail":{"message":"Neither authorization header nor xi-api-key received"}}', { status: 401 });
        if (url.includes('/deepgram/c2/v1/speak')) return new Response(Buffer.from('DG'));
        return new Response('nope', { status: 404 });
      },
      async (calls) => {
        const voice = makeVoice({ cacheDir: path.join(tmp, 'tts6') });
        const log = console.log;
        console.log = () => {};
        await voice.speak('One.', { persona: 'friendly' }).finally(() => (console.log = log));
        await voice.speak('Two.', { persona: 'friendly' });
        assert.equal(calls.filter((c) => c.url.includes('/text-to-speech/')).length, 1, 'no retry on every line');
        assert.equal((await voice.cast('friendly')).provider, 'deepgram');
      },
    ),
  ),
);

await test('no voice services: status says so and speak refuses', () =>
  withEnv({ DEEPGRAM_API_KEY: undefined, ELEVENLABS_API_KEY: undefined, DEEPGRAM_BASE_URL: undefined, ELEVENLABS_BASE_URL: undefined }, () =>
    withFetch(
      () => new Response('unauthorized', { status: 401 }),
      async () => {
        const voice = makeVoice({ cacheDir: path.join(tmp, 'tts3') });
        const st = await voice.status();
        assert.equal(st.speak, null);
        assert.equal(st.listen, null);
        await assert.rejects(voice.speak('hi'), /No voice service/);
      },
    ),
  ),
);

await test('connector mode: no keys, base URL from the Sprites gateway list', async () => {
  const { findBase } = await import('../src/gateway.js');
  const list = { connections: [{ provider: 'anthropic', gateway_base_url: 'https://api.sprites.dev/v1/gateway/anthropic/conn_a' }, { provider: 'deepgram', gateway_base_url: 'https://api.sprites.dev/v1/gateway/deepgram/conn_d' }] };
  assert.equal(findBase(list, 'deepgram'), 'https://api.sprites.dev/v1/gateway/deepgram/conn_d');
  assert.equal(findBase(list, 'elevenlabs'), null);
  // Naming differences between our names and Fly.io's still match.
  const odd = { items: [{ provider: 'Eleven-Labs', gateway_base_url: 'https://api.sprites.dev/v1/gateway/eleven_labs/c1' }, { name: 'Deepgram STT', gateway_base_url: 'https://api.sprites.dev/v1/gateway/deepgram/c2' }] };
  assert.equal(findBase(odd, 'elevenlabs'), 'https://api.sprites.dev/v1/gateway/eleven_labs/c1');
  assert.equal(findBase(odd, 'deepgram'), 'https://api.sprites.dev/v1/gateway/deepgram/c2');
  assert.equal(findBase(odd, 'anthropic'), null);
});


console.log('mcp server');
process.env.RULES_OFFLINE = '1';
const { createServer, MODERN, INSTRUCTIONS } = await import('../src/mcp.js');
const { Table } = await import('../src/table.js');
const { PLAYBOOK, PERSONALITIES, gameBrief } = await import('../src/playbook.js');
const MODERN_META = { 'io.modelcontextprotocol/protocolVersion': MODERN, 'io.modelcontextprotocol/clientCapabilities': {} };
const freshTable = (name) => {
  const dir = path.join(tmp, `table-${name}`);
  fs.mkdirSync(path.join(dir, 'decks'), { recursive: true });
  fs.copyFileSync(FIX('agent-deck.txt'), path.join(dir, 'decks', 'omnath.txt'));
  fs.copyFileSync(FIX('human-deck.txt'), path.join(dir, 'decks', 'talrand.txt'));
  process.env.DATA_DIR = dir; // dataPath() reads it each call
  return new Table({ cards, rules: new Rules(path.join(tmp, 'rules.txt')), profile: new Profile(path.join(dir, 'profile.json')) });
};
const rpc = (server, id, method, params) => server.handle({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) });
const toolText = async (server, name, args = {}) => {
  const r = await rpc(server, Math.random(), 'tools/call', { name, arguments: args });
  return { text: r.result.content[0].text, isError: r.result.isError };
};

await test('older clients: initialize, then tools and prompts', async () => {
  const server = createServer(freshTable('legacy'));
  const init = await rpc(server, 1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  assert.equal(init.result.protocolVersion, '2025-06-18');
  assert.deepEqual(Object.keys(init.result.capabilities).sort(), ['prompts', 'tools']);
  assert.equal(init.result.serverInfo.name, 'mtg-coach');
  assert.match(init.result.instructions, /call game_state first/);
  assert.equal((await rpc(server, 1, 'initialize', { protocolVersion: '1999-01-01' })).result.protocolVersion, '2025-11-25', 'unknown version: offer our newest');
  assert.equal(await server.handle({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  const { tools } = (await rpc(server, 2, 'tools/list')).result;
  assert.equal(tools[0].name, 'new_game');
  assert.ok(tools.some((t) => t.name === 'player_cast'));
  assert.ok(tools.every((t) => t.inputSchema?.type === 'object' && !t.input_schema));
  assert.equal(new Set(tools.map((t) => t.name)).size, tools.length);
  assert.equal((await rpc(server, 3, 'prompts/list')).result.prompts[0].name, 'play_commander');
  const prompt = (await rpc(server, 4, 'prompts/get', { name: 'play_commander', arguments: { my_deck: 'talrand' } })).result;
  assert.match(prompt.messages[0].content.text, /I'm playing talrand/);
  assert.equal((await rpc(server, 5, 'ping')).result.resultType, undefined, 'older clients get plain results');
  assert.equal((await rpc(server, 6, 'resources/list')).error.code, -32601);
});

await test('2026-07-28 clients: server/discover and per-request _meta', async () => {
  const server = createServer(freshTable('modern'));
  const d = await rpc(server, 'd1', 'server/discover', { _meta: MODERN_META });
  assert.equal(d.result.resultType, 'complete');
  assert.deepEqual(d.result.supportedVersions, [MODERN]);
  assert.equal(d.result._meta['io.modelcontextprotocol/serverInfo'].name, 'mtg-coach');
  assert.equal(d.result.instructions, INSTRUCTIONS);
  const list = await rpc(server, 2, 'tools/list', { _meta: MODERN_META });
  assert.equal(list.result.resultType, 'complete');
  assert.ok(list.result.tools.length > 30);
  const old = await rpc(server, 3, 'tools/list', { _meta: { ...MODERN_META, 'io.modelcontextprotocol/protocolVersion': '2031-01-01' } });
  assert.equal(old.error.code, -32022);
  assert.deepEqual(old.error.data.requested, '2031-01-01');
  assert.ok(old.error.data.supported.includes(MODERN));
  const noCaps = await rpc(server, 4, 'tools/list', { _meta: { 'io.modelcontextprotocol/protocolVersion': MODERN } });
  assert.equal(noCaps.error.code, -32602);
  const call = await rpc(server, 5, 'tools/call', { name: 'list_decks', arguments: {}, _meta: MODERN_META });
  assert.equal(call.result.resultType, 'complete');
  assert.match(call.result.content[0].text, /omnath: commander Omnath, Locus of Mana/);
});

await test('a game through the tools: decks, new_game, play, mana errors, end_game memory', async () => {
  const table = freshTable('game');
  const server = createServer(table);
  assert.match((await toolText(server, 'game_state')).text, /No game in progress/);
  assert.match((await toolText(server, 'start_my_turn')).text, /No game in progress/);
  assert.equal((await toolText(server, 'start_my_turn')).isError, true);
  assert.match((await toolText(server, 'new_game', { opponent_deck: 'nope', player_name: 'Cooper' })).text, /No saved deck called "nope".*omnath, talrand/);
  assert.match((await toolText(server, 'save_deck', { name: 'Mono U Test', decklist: '1 Counterspell\n98 Island', commander: 'Talrand, Sky Summoner' })).text, /Saved as "mono-u-test": commander Talrand, Sky Summoner, 100 cards/);

  const started = await toolText(server, 'new_game', { opponent_deck: 'Omnath', player_deck: 'talrand', player_name: 'Cooper', first_player: 'you', coaching: 'heavy', personality: 'weird_uncle' });
  assert.equal(started.isError, false, started.text);
  assert.match(started.text, /New game .*: your Omnath, Locus of Mana vs Cooper's Talrand, Sky Summoner\. You go first\./);
  assert.ok(started.text.includes(PLAYBOOK), 'the rules of the table come with the game');
  assert.match(started.text, /weird uncle/);
  assert.match(started.text, /HEAVY/);
  assert.match(started.text, /You go first: after keeping, call start_my_turn/);
  assert.match(started.text, /Hand \(hidden from the player\)/);
  assert.ok(fs.existsSync(path.join(process.env.DATA_DIR, 'current.json')), 'saved to disk');

  assert.match((await toolText(server, 'start_my_turn')).text, /Round 1 \(your turn\)/);
  const forest = table.game.s.agent.hand.find((c) => c.name === 'Forest') || table.game.s.agent.library.find((c) => c.name === 'Forest');
  if (!table.game.s.agent.hand.includes(forest)) table.game.s.agent.hand.push(table.game.s.agent.library.splice(table.game.s.agent.library.indexOf(forest), 1)[0]);
  assert.match((await toolText(server, 'play_land', { card: forest.id })).text, /played Forest/);
  assert.match((await toolText(server, 'end_my_turn')).text, /Cooper's turn/);
  const state = (await toolText(server, 'game_state')).text;
  assert.match(state, /R1 you: played Forest/, 'the log calls the Opponent "you"');
  assert.match(state, /Coaching: heavy\. Personality: weird_uncle/);

  // The player is short: an error result Claude can read and pass on.
  const short = await toolText(server, 'player_cast', { card: 'Counterspell' });
  assert.equal(short.isError, true);
  assert.match(short.text, /^Error: Cooper can't pay for Counterspell/);
  await toolText(server, 'player_permanent', { action: 'add', name: 'Island' });
  await toolText(server, 'player_permanent', { action: 'add', name: 'Island' });
  table.game.s.stack = [{side:'agent',card:table.game.mk('Llanowar Elves'),zone:'battlefield'}];
  assert.match((await toolText(server, 'player_cast', { card: 'Counterspell', targets: 'Llanowar Elves' })).text, /tapped Island \{U\}, Island \{U\}/);
  assert.match((await toolText(server, 'change_life', { who: 'you', amount: -3 })).text, /Opponent lost 3 life → 37/);

  assert.match((await toolText(server, 'set_coaching', { coaching: 'off' })).text, /Coaching: off/);
  assert.match((await toolText(server, 'how_to_play')).text, /## Coaching level\nOFF/);
  assert.match((await toolText(server, 'end_game', { winner: 'you', summary: 'Ramp won.', lessons: ['Holds up Counterspell too long.'] })).text, /winner: agent|Result and 1 lesson/);
  assert.equal(table.profile.d.record.agent, 1, "'you' is recorded as the Opponent's win");
  assert.match((await toolText(server, 'player_notes')).text, /Holds up Counterspell too long/);
  assert.match((await toolText(server, 'game_state')).text, /The game is over\. Winner: you/);

  // A new server on the same folder picks the game back up.
  const again = createServer(new Table({ cards, rules: table.rules, profile: table.profile }));
  assert.match((await toolText(again, 'game_state')).text, /GAME OVER/);
  const unknown = await rpc(again, 9, 'tools/call', { name: 'cast_fireball', arguments: {} });
  assert.equal(unknown.error.code, -32602);
});

await test('tool calls run one at a time, in order', async () => {
  const table = freshTable('queue');
  const server = createServer(table);
  await toolText(server, 'new_game', { opponent_deck: 'omnath', player_name: 'Cooper', first_player: 'you' });
  const calls = ['start_my_turn', 'end_my_turn', 'game_state'].map((name, i) => rpc(server, i, 'tools/call', { name, arguments: {} }));
  const [, , st] = await Promise.all(calls);
  assert.match(st.result.content[0].text, /Cooper's turn/);
});

await test('nothing names Riker any more; old games fall back to the friendly personality', async () => {
  assert.deepEqual(Object.keys(PERSONALITIES).sort(), ['focused', 'friendly', 'weird_uncle']);
  const files = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (['node_modules', 'data', '.git', 'coverage', 'dist', '.wrangler'].includes(e.name) ? [] : files(path.join(dir, e.name))) : [path.join(dir, e.name)]));
  for (const f of files(ROOT).filter((f) => /\.(js|md|json)$/.test(f) && !f.endsWith('smoke.js'))) {
    assert.ok(!/riker|imzadi|deanna|troi/i.test(fs.readFileSync(f, 'utf8')), path.relative(ROOT, f));
  }
  const g = Game.create({ agentDeck, humanDeck, playerName: 'Cooper' }, cards);
  g.s.persona = 'riker';
  assert.ok(gameBrief(g.s, new Profile(path.join(tmp, 'p-old.json'))).includes(PERSONALITIES.friendly));
});

await test('over stdio: one JSON message per line, logs only on stderr', async () => {
  const dir = path.join(tmp, 'stdio');
  fs.mkdirSync(path.join(dir, 'decks'), { recursive: true });
  fs.copyFileSync(FIX('agent-deck.txt'), path.join(dir, 'decks', 'omnath.txt'));
  fs.copyFileSync(FIX('cards.json'), path.join(dir, 'cards.json'));
  fs.copyFileSync(FIX('rules.txt'), path.join(dir, 'rules.txt'));
  const child = spawn(process.execPath, ['src/mcp.js'], { cwd: ROOT, env: { ...process.env, DATA_DIR: dir }, stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (err += d));
  const send = (m) => child.stdin.write(`${typeof m === 'string' ? m : JSON.stringify(m)}\n`);
  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'smoke', version: '1' } } });
  send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'new_game', arguments: { opponent_deck: 'omnath', player_name: 'Cooper' } } });
  send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'lookup_rule', arguments: { query: 'commander damage' } } });
  send('{ not json');
  child.stdin.end();
  const code = await new Promise((r) => child.on('exit', r));
  assert.equal(code, 0, err);
  const lines = out.trim().split('\n');
  const msgs = lines.map((l) => JSON.parse(l)); // every stdout line is JSON
  assert.equal(msgs.length, 4);
  const byId = Object.fromEntries(msgs.map((m) => [m.id, m]));
  assert.equal(byId[1].result.serverInfo.name, 'mtg-coach');
  assert.match(byId[2].result.content[0].text, /New game/);
  assert.match(byId[3].result.content[0].text, /903\.10a/);
  assert.equal(byId.null.error.code, -32700);
  assert.match(err, /MCP server .* ready/);
});


console.log('players and spending');
const { makeAuth, parseCookies } = await import('../src/auth.js');
const { Users, playerStats, deckSlug } = await import('../src/users.js');
const { Usage, claudeCost, voiceCost, LimitError } = await import('../src/usage.js');
const crypto = await import('node:crypto');
const playersDir = (name) => {
  const dir = path.join(tmp, `players-${name}`);
  fs.mkdirSync(dir, { recursive: true });
  process.env.DATA_DIR = dir;
  return dir;
};
const cookieValue = (setCookie) => setCookie.split(';')[0];
const fakeIdToken = (claims) => `${Buffer.from('{"alg":"RS256"}').toString('base64url')}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig`;

await test('sessions: signed, tamper-proof, and they expire', () => {
  playersDir('sessions');
  const auth = makeAuth({ clientId: 'cid', clientSecret: 'shh', publicUrl: 'https://table.example', secret: 'test-secret' });
  const set = auth.sessionCookie('g0123456789abcdef0123', 2);
  assert.match(set, /^mtgc_session=.+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=2592000; Secure$/);
  const req = (c) => ({ headers: { cookie: `other=1; ${c}` } });
  const sess = auth.session(req(cookieValue(set)));
  assert.deepEqual({ u: sess.u, v: sess.v }, { u: 'g0123456789abcdef0123', v: 2 });
  const [name, value] = cookieValue(set).split('=');
  const [body, sig] = decodeURIComponent(value).split('.');
  const forged = Buffer.from(JSON.stringify({ u: 'gffffffffffffffffffff', v: 0, exp: Date.now() + 1e9 })).toString('base64url');
  assert.equal(auth.session(req(`${name}=${forged}.${sig}`)), null, 'a changed session is refused');
  assert.equal(makeAuth({ clientId: 'cid', clientSecret: 'shh', publicUrl: 'https://table.example', secret: 'other' }).session(req(cookieValue(set))), null, 'another key is refused');
  const old = makeAuth({ secret: 'test-secret', clientId: 'cid', clientSecret: 'shh', publicUrl: 'https://table.example' });
  const expired = `${Buffer.from(JSON.stringify({ u: 'x', v: 0, exp: Date.now() - 1 })).toString('base64url')}`;
  const expiredSig = crypto.createHmac('sha256', 'test-secret').update(expired).digest('base64url');
  assert.equal(old.session(req(`${name}=${expired}.${expiredSig}`)), null, 'an expired session is refused');
  assert.ok(body);
  assert.match(auth.clearCookie(), /Max-Age=0/);
  assert.doesNotMatch(makeAuth({ clientId: 'c', clientSecret: 's', publicUrl: 'http://localhost:8080', secret: 'k' }).sessionCookie('x'), /Secure/, 'no Secure flag on plain http (localhost)');
  assert.equal(makeAuth({ secret: 'k', clientId: '', clientSecret: '', publicUrl: '' }).enabled, false);
});

await test('Google sign-in: PKCE, state and nonce checked, then the person', async () => {
  playersDir('google');
  const auth = makeAuth({ clientId: 'cid.apps.googleusercontent.com', clientSecret: 'shh', publicUrl: 'https://table.example/', secret: 'k' });
  const { location, cookie } = auth.start('/after');
  const u = new URL(location);
  assert.equal(u.origin + u.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
  const q = u.searchParams;
  assert.equal(q.get('client_id'), 'cid.apps.googleusercontent.com');
  assert.equal(q.get('redirect_uri'), 'https://table.example/auth/google/callback');
  assert.equal(q.get('scope'), 'openid email profile');
  assert.equal(q.get('code_challenge_method'), 'S256');
  assert.match(cookie, /^mtgc_signin=.+Max-Age=600; Secure$/);
  const req = { headers: { cookie: cookieValue(cookie) } };
  const claims = { iss: 'https://accounts.google.com', aud: 'cid.apps.googleusercontent.com', exp: Math.floor(Date.now() / 1000) + 600, nonce: q.get('nonce'), sub: '1234567890', email: 'player@example.com', email_verified: true, name: 'Pat Player', picture: 'https://lh3.googleusercontent.com/a/p' };
  await withFetch(
    (url, opts) => {
      assert.equal(url, 'https://oauth2.googleapis.com/token');
      const form = new URLSearchParams(opts.body);
      const challenge = crypto.createHash('sha256').update(form.get('code_verifier')).digest('base64url');
      assert.equal(challenge, q.get('code_challenge'), 'the verifier matches the challenge');
      assert.equal(form.get('code'), 'the-code');
      assert.equal(form.get('client_secret'), 'shh');
      return new Response(JSON.stringify({ id_token: fakeIdToken(claims), access_token: 'unused' }));
    },
    async () => {
      const done = await auth.finish(new URLSearchParams({ code: 'the-code', state: q.get('state') }), req);
      assert.deepEqual(done.person, { sub: '1234567890', email: 'player@example.com', emailVerified: true, name: 'Pat Player', picture: 'https://lh3.googleusercontent.com/a/p' });
      assert.equal(done.back, '/after');
      await assert.rejects(auth.finish(new URLSearchParams({ code: 'the-code', state: 'wrong' }), req), /state/);
      await assert.rejects(auth.finish(new URLSearchParams({ code: 'the-code', state: q.get('state') }), { headers: {} }), /took too long/);
      await assert.rejects(auth.finish(new URLSearchParams({ error: 'access_denied' }), req), /access_denied/);
    },
  );
  for (const [bad, why] of [[{ aud: 'someone-else' }, /audience/], [{ nonce: 'replayed' }, /nonce/], [{ iss: 'https://evil.example' }, /issuer/], [{ exp: 1 }, /expired/]]) {
    await withFetch(
      () => new Response(JSON.stringify({ id_token: fakeIdToken({ ...claims, ...bad }) })),
      () => assert.rejects(auth.finish(new URLSearchParams({ code: 'c', state: q.get('state') }), req), why),
    );
  }
  assert.equal(new URL(auth.start('https://evil.example').location).searchParams.get('state').length > 0, true);
  const evil = auth.start('//evil.example');
  const flow = JSON.parse(Buffer.from(decodeURIComponent(cookieValue(evil.cookie).split('=')[1]).split('.')[0], 'base64url'));
  assert.equal(flow.back, '/', 'only same-site places to return to');
  assert.deepEqual(parseCookies('a=1; b=x%3Dy'), { a: '1', b: 'x=y' });
});

await test('stats: record, win rate, streaks and decks from the games played', () => {
  const g = (id, winner, turn, deck = 'Talrand', opp = 'Omnath', minutes = 30) => ({ id, createdAt: `2026-12-${id}T10:00:00Z`, over: winner !== null, winner, turn, playerDeck: deck, opponentDeck: opp, minutes, cost: 0.4 });
  const s = playerStats([g('05', null, 3), g('04', 'player', 9), g('03', 'player', 11, 'Borg Queen'), g('02', 'agent', 10), g('01', 'player', 7)].sort((a, b) => b.id.localeCompare(a.id)));
  assert.equal(s.played, 4);
  assert.equal(s.unfinished, 1);
  assert.deepEqual([s.wins, s.losses, s.draws, s.winRate], [3, 1, 0, 75]);
  assert.deepEqual(s.streak, { result: 'W', count: 2 });
  assert.equal(s.fastestWin, 4, 'turn 7 is round 4');
  assert.equal(s.avgRounds, 5, 'turns 7, 10, 11, 9 are rounds 4, 5, 6, 5');
  assert.deepEqual(s.byDeck[0], { deck: 'Talrand', games: 3, wins: 2 });
  assert.equal(s.cost, 2);
  assert.equal(playerStats([]).winRate, null);
});

await test('prices: Claude tokens by model, speech by character, listening by minute', () => {
  // Sonnet 5.5: $2 in, $2.50 cache write, $0.10 cache read, $10 out, per million tokens.
  assert.equal(claudeCost({ input_tokens: 1000, cache_creation_input_tokens: 2000, cache_read_input_tokens: 10000, output_tokens: 500 }).toFixed(6), '0.013000');
  assert.equal(claudeCost({ input_tokens: 0, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 1e6 } }), 4, '1-hour cache writes at their own rate');
  assert.equal(claudeCost({ input_tokens: 1e6 }, 'claude-haiku-5-5').toFixed(4), '0.1000');
  assert.equal(voiceCost({ kind: 'speak', provider: 'elevenlabs', chars: 1000 }), 0.04);
  assert.equal(voiceCost({ kind: 'speak', provider: 'deepgram', chars: 1000 }), 0.03);
  assert.equal(voiceCost({ kind: 'listen', seconds: 60 }).toFixed(4), '0.0077');
});

await test('the admin dashboard: totals, days and one row per player', () => {
  const now = Date.parse('2026-12-20T20:00:00Z');
  const users = [
    { id: 'g1', name: 'Pat', email: 'pat@example.com', createdAt: '2026-12-18T10:00:00Z', lastSeenAt: '2026-12-20T09:00:00Z' },
    { id: 'g2', name: 'Sam', email: 'sam@example.com', createdAt: '2026-11-01T10:00:00Z', lastSeenAt: '2026-12-01T09:00:00Z', admin: true },
  ];
  const g = (over, winner, deck, minutes, turn = 8) => ({ userId: 'g1', id: `x${Math.random()}`, createdAt: '2026-12-19T10:00:00Z', updatedAt: '2026-12-19T11:00:00Z', over, winner, playerDeck: deck, minutes, turn });
  const games = [g(true, 'player', 'Talrand', 30), g(true, 'agent', 'Talrand', 25, 12), g(true, 'player', 'Omnath', 40), g(false, null, 'Talrand', 5)];
  const usage = { month: '2026-12', games: 5, spent: 2.456, budget: 50, today: { games: 2 }, players: { g1: { cost: 2.1, games: 4 } }, todayByPlayer: { g1: { cost: 0.9, games: 2 } } };
  const d = buildDashboard({ users, games, counts: { decks: { g1: 2 }, bugs: { g1: 1 } }, usage, days: [{ day: '2026-12-20', games: 2, cost: 0.904, players: 1 }], newBugReports: 1, now });
  assert.deepEqual(d.totals, { players: 2, newThisWeek: 1, activeThisWeek: 1, gamesThisMonth: 5, gamesToday: 2, spentThisMonth: 2.46, budget: 50, newBugReports: 1 });
  assert.deepEqual(d.days, [{ day: '2026-12-20', games: 2, cost: 0.9, players: 1 }]);
  const [pat, sam] = d.players;
  assert.deepEqual([pat.name, sam.name], ['Pat', 'Sam'], 'most recently seen first');
  assert.deepEqual([pat.games, pat.finished, pat.inProgress, pat.wins, pat.losses, pat.winRate], [4, 3, 1, 2, 1, 67]);
  assert.deepEqual([pat.minutes, pat.topDeck, pat.decks, pat.bugReports, pat.spent, pat.today], [100, 'Talrand', 2, 1, 2.1, { games: 2, spent: 0.9 }]);
  assert.deepEqual([sam.games, sam.winRate, sam.spent, sam.admin, sam.today], [0, null, 0, true, { games: 0, spent: 0 }]);
});

// The same behavior from both stores: files under Node, D1 on Cloudflare.
const { FileStore } = await import('../src/storage/files.js');
const { D1Store, LEGACY_ID, pack, unpack } = await import('../src/storage/d1.js');
const { makeD1, makeR2 } = await import('./d1-shim.js');
const STORES = {
  files: async (name) => ({ store: new FileStore(), dir: playersDir(`files-${name}`) }),
  d1: async (name) => ({ store: new D1Store(await makeD1(path.join(ROOT, 'migrations')), makeR2()), dir: playersDir(`d1-${name}`) }),
};
const person = (sub, email, extra = {}) => ({ sub, email, emailVerified: true, name: email.split('@')[0], picture: '', ...extra });

for (const [kind, make] of Object.entries(STORES)) {
  await test(`players (${kind}): one account per Google login, admins by email, earlier data goes to the owner`, async () => {
    const { store, dir } = await make('players');
    // Data from before accounts existed.
    const legacyProfile = { lessons: [{ text: 'Attacks into open mana.', category: 'habit', date: '2026-12-01' }], games: [], record: { agent: 3, player: 2, draw: 0 } };
    if (kind === 'files') {
      fs.writeFileSync(path.join(dir, 'profile.json'), JSON.stringify(legacyProfile));
      fs.mkdirSync(path.join(dir, 'decks'));
      fs.writeFileSync(path.join(dir, 'decks', 'locutus-of-borg.txt'), '1 Locutus of Borg');
    } else {
      await store.putProfile(LEGACY_ID, legacyProfile);
      await store.putDeck(LEGACY_ID, 'locutus-of-borg', '1 Locutus of Borg');
    }
    const users = new Users(store, { admins: 'Owner@Example.com' });
    const pat = await users.signIn(person('p1', 'pat@example.com', { name: 'Pat' }));
    assert.equal(pat.admin, false);
    assert.equal(pat.isNew, true);
    assert.equal((await users.signIn(person('p1', 'pat@example.com', { name: 'Pat P' }))).id, pat.id, 'same Google account, same player');
    assert.equal((await users.get(pat.id)).name, 'Pat P');
    assert.deepEqual(await store.listDecks(pat.id), [], "a new player doesn't get the owner's decks");
    const log = console.log;
    console.log = () => {};
    const owner = await users.signIn(person('o1', 'owner@example.com')).finally(() => (console.log = log));
    assert.equal(owner.admin, true);
    assert.deepEqual((await store.listDecks(owner.id)).map((d) => d.id), ['locutus-of-borg'], 'the owner gets the earlier decks');
    assert.equal((await store.getProfile(owner.id)).record.agent, 3);
    const again = await users.signIn(person('o2', 'owner@example.com'));
    assert.deepEqual(await store.listDecks(again.id), [], 'moved once only');
    assert.equal((await users.signIn(person('x', 'owner@example.com', { emailVerified: false }))).admin, false, 'an unverified email is never an admin');
    // Decks are each player's own.
    await store.putDeck(pat.id, deckSlug('Talrand Sky Summoner!'), '1 Talrand');
    assert.deepEqual((await store.listDecks(pat.id)).map((d) => d.id), ['talrand-sky-summoner']);
    assert.deepEqual((await store.listDecks(owner.id)).map((d) => d.id), ['locutus-of-borg'], "players don't see each other's decks");
    assert.equal(await store.deleteDeck(pat.id, '../../locutus-of-borg'), false, 'no deleting outside your own decks');
    assert.equal(await store.deleteDeck(pat.id, 'talrand-sky-summoner'), true);
    await assert.rejects(store.getProfile('../escape'), /Bad user id/);
    assert.equal(await users.get('../../etc'), null);
    assert.equal((await users.list()).length, 4);
    // Games: saved whole, listed by summary, one current.
    const g = Game.create({ agentDeck, humanDeck, playerName: 'Pat' }, cards);
    g.s.transcript.push({ role: 'user', text: 'hi', ts: Date.now() });
    await store.putGame(pat.id, g.s);
    await store.setCurrentGame(pat.id, g.s.id);
    assert.equal(await store.getCurrentGame(pat.id), g.s.id);
    assert.deepEqual(await store.getGame(pat.id, g.s.id), JSON.parse(JSON.stringify(g.s)), 'the whole game comes back');
    assert.equal(await store.getGame(owner.id, g.s.id), null, "no reading someone else's game");
    assert.equal(await store.getGame(pat.id, '../x'), null);
    const [sum] = await store.listGames(pat.id);
    assert.deepEqual([sum.id, sum.opponentDeck, sum.playerDeck, sum.over, sum.messages], [g.s.id, 'Omnath, Locus of Mana', 'Talrand, Sky Summoner', false, 1]);
    // Deleting the account erases it all.
    await store.putProfile(pat.id, legacyProfile);
    await store.deleteUser(pat.id);
    assert.equal(await users.get(pat.id), null);
    assert.equal(await store.getProfile(pat.id), null);
    assert.deepEqual(await store.listGames(pat.id), []);
    assert.equal(await store.getCurrentGame(pat.id), null);
  });

  await test(`bug reports (${kind}): saved with the moment, listed newest first, gone with the account`, async () => {
    const { store } = await make('bugs');
    const users = new Users(store, { admins: 'owner@example.com' });
    const pat = await users.signIn(person('b1', 'pat@example.com', { name: 'Pat' }));
    const sam = await users.signIn(person('b2', 'sam@example.com', { name: 'Sam' }));
    const g = Game.create({ agentDeck, humanDeck, playerName: 'Pat' }, cards);
    g.s.turn = 7;
    g.s.transcript.push({ role: 'user', text: 'I cast Talrand', ts: 1 }, { role: 'system', text: 'Agent error: boom', ts: 2 });
    g.log('player', 'cast Talrand');
    g.setPrivateHand(['Island', 'Counterspell']);
    const client = { page: 'table', browser: 'Mozilla/5.0 (iPhone)', viewport: '390×844', voice: true, errors: ['500 /api/message: boom'] };
    const first = buildBugReport({ user: pat, text: '  It attacked with a creature it just cast.  ', game: g, client, now: new Date('2026-12-20T10:00:00Z') });
    await store.addBugReport(first);
    await store.addBugReport(buildBugReport({ user: sam, text: 'The mic stopped hearing me.', now: new Date('2026-12-20T11:00:00Z') }));

    const list = await store.listBugReports();
    assert.deepEqual(list.map((r) => [r.name, r.email, r.status]), [['Sam', 'sam@example.com', 'new'], ['Pat', 'pat@example.com', 'new']]);
    assert.equal(list[1].text, 'It attacked with a creature it just cast.');
    assert.equal(list[1].details, undefined, 'the list leaves the details out');
    const m = list[1].meta;
    assert.deepEqual([m.round, m.opponentDeck, m.playerDeck, m.page, m.viewport, m.settings.voice, m.errors], [4, 'Omnath, Locus of Mana', 'Talrand, Sky Summoner', 'table', '390×844', true, 1]);
    assert.equal(list[0].meta.gameId, undefined, 'no game, no game details');

    const one = await store.getBugReport(first.id);
    assert.deepEqual(one.details.transcript.slice(-2).map((t) => t.text), ['I cast Talrand', 'Agent error: boom']);
    assert.equal(one.details.log.at(-1), 'R4 Pat: cast Talrand');
    assert.deepEqual(one.details.hand, ['Island', 'Counterspell']);
    assert.match(one.details.board, /^Round 4/);
    assert.deepEqual(one.details.errors, ['500 /api/message: boom']);
    assert.equal(await store.getBugReport('nope'), null);

    assert.equal(await store.countBugReports({ userId: pat.id, since: '2026-12-20T00:00:00.000Z' }), 1);
    assert.equal(await store.countBugReports({ userId: pat.id, since: '2026-12-21T00:00:00.000Z' }), 0);
    assert.equal(await store.setBugReportStatus(first.id, 'done'), true);
    assert.equal(await store.setBugReportStatus('nope', 'done'), false);
    assert.equal(await store.countBugReports({ status: 'new' }), 1);
    assert.equal((await store.getBugReport(first.id)).status, 'done');

    // The dashboard's queries across players.
    await store.putGame(pat.id, g.s);
    await store.putDeck(pat.id, 'talrand', '1 Talrand');
    await store.putDeck(sam.id, 'omnath', '1 Omnath');
    await store.putDeck(sam.id, 'atraxa', '1 Atraxa');
    assert.deepEqual((await store.listAllGames()).map((x) => [x.userId, x.id]), [[pat.id, g.s.id]]);
    assert.deepEqual(await store.countsByPlayer(), { decks: { [pat.id]: 1, [sam.id]: 2 }, bugs: { [pat.id]: 1, [sam.id]: 1 } });
    await store.usageGameStarted({ userId: pat.id, day: '2026-12-19', month: '2026-12' });
    await store.usageGameStarted({ userId: sam.id, day: '2026-12-19', month: '2026-12' });
    await store.usageAdd({ userId: pat.id, day: '2026-12-20', month: '2026-12', kind: 'claude', usd: 0.25 });
    await store.usageAdd({ userId: sam.id, day: '2026-11-30', month: '2026-11', kind: 'claude', usd: 1 });
    assert.deepEqual(await store.usageDays('2026-12-01'), { '2026-12-19': { games: 2, cost: 0, players: 2 }, '2026-12-20': { games: 0, cost: 0.25, players: 1 } });

    await store.deleteUser(pat.id);
    assert.deepEqual((await store.listBugReports()).map((r) => r.name), ['Sam'], "a deleted player's reports go too");
  });

  await test(`spending (${kind}): priced per call, totals per game, player, day and month`, async () => {
    const { store } = await make('usage');
    const usage = new Usage(store);
    const game = Game.create({ agentDeck, humanDeck, playerName: 'Pat' }, cards);
    const gp = 'g0000000000000000000a';
    await usage.gameStarted(gp);
    await usage.claude(gp, { input_tokens: 1000, cache_creation_input_tokens: 2000, cache_read_input_tokens: 10000, output_tokens: 500 }, { game });
    await usage.voice(gp, { kind: 'speak', provider: 'elevenlabs', chars: 500 }, { game });
    await usage.voice(gp, { kind: 'listen', seconds: 30 }, { game });
    store.saveUsage?.();
    const total = (0.013 + 0.02 + 0.00385).toFixed(5);
    assert.deepEqual(Object.keys(game.s.spend).sort(), ['claude', 'listen', 'total', 'voice']);
    assert.equal(game.s.spend.total.toFixed(5), total);
    const sum = await new Usage(kind === 'files' ? new FileStore() : store).summary();
    assert.equal(sum.games, 1);
    assert.equal(sum.spent.toFixed(5), total);
    assert.equal(sum.breakdown.voice.toFixed(5), '0.02000');
    assert.equal(sum.tokens.cacheRead, 10000);
    assert.equal(sum.calls, 1);
    assert.equal(sum.budget, 50);
    assert.equal(sum.players[gp].games, 1);
    assert.equal(sum.today.players, 1);
  });

  await test(`limits (${kind}): games a day, play a day, the monthly budget; admins have none`, () =>
    withEnv({ DAILY_GAMES: '2', DAILY_USER_USD: '1', MONTHLY_BUDGET_USD: '5', MONTHLY_HARD_CAP_USD: undefined }, async () => {
      const { store } = await make('limits');
      const usage = new Usage(store);
      const pat = { id: 'g0000000000000000000b', admin: false };
      const boss = { id: 'g0000000000000000000c', admin: true };
      const sam = { id: 'g0000000000000000000d', admin: false };
      const { day, month } = usage.keys();
      await usage.checkNewGame(pat);
      await usage.gameStarted(pat.id);
      await usage.checkNewGame(pat);
      await usage.gameStarted(pat.id);
      await assert.rejects(usage.checkNewGame(pat), (e) => e instanceof LimitError && e.code === 'daily-games' && e.status === 429 && /2 games for today/.test(e.message));
      assert.deepEqual(await usage.standing(pat), { unlimited: false, gamesToday: 2, dailyGames: 2, gamesLeft: 0, spentToday: 0, monthOpen: true });
      await usage.checkPlay(pat); // a game already going carries on
      await store.usageAdd({ userId: pat.id, day, month, kind: 'claude', usd: 1.0 });
      await assert.rejects(usage.checkPlay(pat), (e) => e.code === 'daily-spend');
      for (let i = 0; i < 5; i++) await usage.gameStarted(boss.id);
      await usage.checkNewGame(boss);
      // New games stop at the budget; play stops at the hard cap (budget + 20%).
      await store.usageAdd({ userId: 'g0000000000000000000e', day, month, kind: 'claude', usd: 4.2 });
      await assert.rejects(usage.checkNewGame(sam), (e) => e.code === 'monthly');
      await usage.checkPlay(sam);
      await store.usageAdd({ userId: 'g0000000000000000000e', day, month, kind: 'claude', usd: 0.9 });
      await assert.rejects(usage.checkPlay(sam), (e) => e.code === 'monthly');
      await usage.checkPlay(boss);
      assert.equal((await usage.standing(sam)).monthOpen, false);
      assert.equal((await usage.standing(boss)).gamesLeft, null);
      store.saveUsage?.();
    }),
  );
}

await test('D1: games are stored compressed, cards and voice lines cached', async () => {
  const g = Game.create({ agentDeck, humanDeck, playerName: 'Pat' }, cards);
  const big = { ...g.s, messages: Array.from({ length: 400 }, (_, i) => ({ role: 'user', content: [{ type: 'text', text: `move ${i} `.repeat(200) }] })) };
  const packed = await pack(big);
  assert.ok(packed.length < JSON.stringify(big).length / 5, `${packed.length} vs ${JSON.stringify(big).length}`);
  assert.deepEqual(await unpack(packed), JSON.parse(JSON.stringify(big)));
  const store = new D1Store(await makeD1(path.join(ROOT, 'migrations')), makeR2());
  // The card cache: CardDB loads what it needs from the database.
  const db1 = new CardDB(store.cardStore());
  db1.put({ name: 'Sol Ring', mana_cost: '{1}', type_line: 'Artifact', oracle_text: '{T}: Add {C}{C}.', image_uris: { normal: 'x' } });
  db1.put({ name: 'Fire // Ice', type_line: 'Instant // Instant', card_faces: [{ name: 'Fire', mana_cost: '{1}{R}', type_line: 'Instant' }, { name: 'Ice', mana_cost: '{1}{U}', type_line: 'Instant' }], image_uris: { normal: 'y' } });
  await db1.save();
  const db2 = new CardDB(store.cardStore());
  assert.equal(db2.get('Sol Ring'), null, 'nothing in memory yet');
  await db2.ensure(['Sol Ring', 'Ice', 'Fire // Ice']);
  assert.equal(db2.text('Sol Ring'), '{1} Artifact — {T}: Add {C}{C}.');
  assert.equal(db2.get('Ice').name, 'Fire // Ice');
  // The rules text and voice lines live in R2.
  const rules = new Rules(store.rulesSource());
  await store.rulesSource().write(fs.readFileSync(FIX('rules.txt'), 'utf8'));
  assert.match(await rules.search('commander damage'), /^903\.10a/);
  const cache = store.voiceCache();
  assert.equal(await cache.get('abc'), null);
  await cache.put('abc', Buffer.from('MP3'));
  assert.equal(Buffer.from(await cache.get('abc')).toString(), 'MP3');
  // A session key, when there's no SESSION_SECRET.
  assert.equal(await store.getMeta('session_secret'), null);
  await store.setMeta('session_secret', 'k');
  assert.equal(await store.getMeta('session_secret'), 'k');
});

console.log('http server');
const http = await import('node:http');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// A request with any Host header (fetch won't let you set it).
const raw = (port, { method = 'GET', path: p = '/', headers = {}, body } = {}) =>
  new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers }, (res) => {
      let data = '';
      res.on('data', (d) => (data += d));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data, json: () => JSON.parse(data) }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
const SERVER_ENV_CLEAR = Object.fromEntries(['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'PUBLIC_URL', 'ADMIN_EMAILS', 'ADMIN_EMAIL', 'SESSION_SECRET', 'DAILY_GAMES', 'DAILY_USER_USD', 'MONTHLY_BUDGET_USD', 'ALLOW_LOCAL_MODE', 'APP_PASSCODE', 'ANTHROPIC_API_KEY', 'ELEVENLABS_API_KEY', 'DEEPGRAM_API_KEY', 'PINECONE_API_KEY'].map((k) => [k, '']));
async function startServer(dir, env = {}) {
  const port = 18000 + Math.floor(Math.random() * 2000);
  for (const f of ['cards.json', 'rules.txt']) fs.copyFileSync(FIX(f), path.join(dir, f));
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { ...process.env, ...SERVER_ENV_CLEAR, SKIP_DOTENV: '1', PORT: String(port), MOCK_LLM: '1', CARDS_OFFLINE: '1', RULES_OFFLINE: '1', DATA_DIR: dir, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (d) => (log += d));
  child.stderr.on('data', (d) => (log += d));
  for (let i = 0; i < 150 && !log.includes('listening'); i++) await sleep(100);
  assert.match(log, /listening/, log);
  return { port, base: `http://127.0.0.1:${port}`, child, log: () => log };
}
const DECKS = { agentDeck: fs.readFileSync(FIX('agent-deck.txt'), 'utf8'), humanDeck: fs.readFileSync(FIX('human-deck.txt'), 'utf8') };

await test('local play: no sign-in, from this computer only, and it plays through the API', async () => {
  const dir = playersDir('server-local');
  const srv = await startServer(dir);
  try {
    const { base, port } = srv;
    const html = await (await fetch(base)).text();
    assert.match(html, /<h1>Betta<\/h1>/);
    assert.equal((await fetch(`${base}/betta.svg`)).headers.get('content-type'), 'image/svg+xml');
    assert.match(html, /Wizards of the Coast/, 'the Fan Content notice is on the page');
    assert.equal((await fetch(`${base}/app.js`)).headers.get('content-type'), 'text/javascript; charset=utf-8');
    assert.equal((await fetch(`${base}/privacy`)).status, 200);
    assert.match(await (await fetch(`${base}/admin`)).text(), /<title>Dashboard · Betta<\/title>/);
    assert.equal((await fetch(`${base}/../server.js`)).status, 404);
    const me = await (await fetch(`${base}/api/me`)).json();
    assert.deepEqual([me.authEnabled, me.signedIn, me.user.id, me.user.admin], [false, true, 'local', true]);
    // From anywhere but this machine, local play refuses.
    const away = await raw(port, { path: '/api/me', headers: { host: 'mtg-coach.sprites.app' } });
    assert.equal(away.json().localBlocked, true);
    assert.equal((await raw(port, { path: '/api/game', headers: { host: 'mtg-coach.sprites.app' } })).status, 401);
    // Other sites can't post for you.
    const csrf = await raw(port, { method: 'POST', path: '/api/message', headers: { host: `127.0.0.1:${port}`, origin: 'https://evil.example', 'content-type': 'application/json' }, body: '{"text":"concede"}' });
    assert.equal(csrf.status, 403);

    const post = (p, b, headers = {}) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', origin: base, ...headers }, body: JSON.stringify(b) }).then(async (r) => ({ status: r.status, data: await r.json() }));
    assert.equal((await post('/api/game', { agentDeck: '30 Forest' })).status, 400);
    const start = await post('/api/game', { ...DECKS, playerName: 'Cooper', firstPlayer: 'human' });
    assert.equal(start.status, 202, JSON.stringify(start.data));
    assert.equal(start.data.view.agent.handCount, 7);
    const idle = async () => {
      for (let i = 0; i < 150; i++) {
        const v = await (await fetch(`${base}/api/game`)).json();
        if (!v.busy) return v;
        await sleep(100);
      }
      throw new Error('agent never finished');
    };
    let v = await idle();
    assert.ok(v.transcript.some((t) => t.role === 'opponent'), 'the opponent greeted');
    const turn = await post('/api/message', { text: "I'm done — passing the turn to you." });
    assert.equal(turn.status, 202, JSON.stringify(turn.data));
    assert.equal(turn.data.view.busy, true);
    const saved0 = JSON.parse(fs.readFileSync(path.join(dir, 'games', `${turn.data.view.id}.json`), 'utf8'));
    assert.ok(saved0.transcript.some((t) => t.role === 'user' && /passing the turn/.test(t.text)), 'player message saved immediately');
    v = await idle();
    assert.equal(v.agent.battlefield.length, 1);
    assert.equal(v.active, 'human');
    assert.deepEqual(v.progress, []);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'current.json'), 'utf8')).id, v.id, 'same layout as before, so the MCP server shares it');
    // Playing by voice: the agent is told to keep it short and speakable.
    assert.equal((await post('/api/message', { text: 'Coach me', voice: true })).status, 202);
    await idle();
    assert.match(JSON.stringify(JSON.parse(fs.readFileSync(path.join(dir, 'games', `${v.id}.json`), 'utf8')).messages), /playing by voice/);
    // Private coach: hand goes in, advice comes out, the opponent never sees it.
    const hand = await post('/api/hand', { hand: ['counterspell', 'Island'] });
    assert.deepEqual(hand.data.view.human.privateHand.map((c) => c.name), ['Counterspell', 'Island']);
    assert.equal((await post('/api/coach', { question: 'Should I hold up mana?' })).status, 202);
    v = await idle();
    assert.equal(v.transcript.at(-1).role, 'coach');
    assert.equal(v.transcript.at(-1).private, true);
    assert.match(v.transcript.at(-1).text, /cast Counterspell/);
    const savedGame = JSON.parse(fs.readFileSync(path.join(dir, 'games', `${v.id}.json`), 'utf8'));
    assert.ok(!JSON.stringify(savedGame.messages).includes('Hand (private'), "the opponent's history has no hand");
    assert.ok(savedGame.spend.total > 0, 'what the game cost is kept on it');

    // The profile: stats, games, decks, coach's notes.
    await post('/api/decks', { name: 'Omnath Locus of Mana', text: DECKS.agentDeck });
    const prof = await (await fetch(`${base}/api/profile`)).json();
    assert.equal(prof.games.length, 1);
    assert.equal(prof.games[0].opponentDeck, 'Omnath, Locus of Mana');
    assert.equal(prof.games[0].over, false);
    assert.equal(prof.stats.unfinished, 1);
    assert.deepEqual(prof.decks.map((d) => d.id), ['omnath-locus-of-mana']);
    assert.equal(prof.standing.unlimited, true);
    const one = await (await fetch(`${base}/api/games/one?id=${v.id}`)).json();
    assert.equal(one.current, true);
    assert.ok(one.transcript.some((t) => t.role === 'coach' && t.private));
    assert.equal((await fetch(`${base}/api/games/one?id=../../usage`)).status, 404);
    assert.equal((await post('/api/decks/delete', { id: 'omnath-locus-of-mana' })).data.deleted, true);
    // Start another game, then pick the first one back up.
    const second = await post('/api/game', { ...DECKS, playerName: 'Cooper', firstPlayer: 'agent' });
    await idle();
    assert.notEqual(second.data.view.id, v.id);
    const oldId = v.id;
    const newerId = second.data.view.id;
    const back = await post('/api/games/resume', { id: v.id });
    assert.equal(back.status, 200, JSON.stringify(back.data));
    assert.equal(back.data.view.id, v.id);
    const abandoned = await post('/api/games/abandon', { id: newerId });
    assert.equal(abandoned.data.current, false);
    assert.equal((await post('/api/games/resume', { id: newerId })).status, 400);
    assert.equal((await post('/api/games/abandon', { id: newerId })).status, 409);
    const profileAfter = await (await fetch(`${base}/api/profile`)).json();
    assert.equal(profileAfter.stats.unfinished, 1);
    assert.equal(profileAfter.stats.played, 0);
    assert.equal(profileAfter.games.find(g => g.id === oldId).over, false);
    assert.equal((await (await fetch(`${base}/api/game`)).json()).id, v.id);
    const admin = await (await fetch(`${base}/api/admin`)).json();
    assert.equal(admin.usage.games, 2);
    assert.ok(admin.usage.spent > 0);
    const status = await (await fetch(`${base}/api/status`)).json();
    assert.equal(status.llm, 'mock');
    assert.equal(status.model, 'claude-sonnet-5-5');
  } finally {
    srv.child.kill();
  }
});

await test('Google sign-in: players are separate, limits apply, admins see spending', async () => {
  const dir = playersDir('server-google');
  const SECRET = 'server-test-secret';
  const srv = await startServer(dir, { GOOGLE_CLIENT_ID: 'cid.apps.googleusercontent.com', GOOGLE_CLIENT_SECRET: 'shh', PUBLIC_URL: 'http://127.0.0.1:1', SESSION_SECRET: SECRET, ADMIN_EMAILS: 'owner@example.com', DAILY_GAMES: '1' });
  try {
    const { base } = srv;
    // Signed out: the page loads; the API asks you to sign in.
    const me = await (await fetch(`${base}/api/me`)).json();
    assert.deepEqual([me.authEnabled, me.signedIn, 'donateUrl' in me], [true, false, false]);
    const anon = await fetch(`${base}/api/game`);
    assert.equal(anon.status, 401);
    assert.equal((await anon.json()).signIn, true);
    const go = await fetch(`${base}/auth/google?return=/`, { redirect: 'manual' });
    assert.equal(go.status, 302);
    assert.match(go.headers.get('location'), /^https:\/\/accounts\.google\.com\/o\/oauth2\/v2\/auth\?client_id=cid/);
    assert.match(go.headers.get('set-cookie'), /mtgc_signin=/);
    const failed = await fetch(`${base}/auth/google/callback?code=x&state=y`, { redirect: 'manual' });
    assert.match(failed.headers.get('location'), /^\/\?signin_error=/, 'a failed sign-in goes back to the page with the reason');

    // Two players, signed in the way the callback does it.
    process.env.DATA_DIR = dir;
    const users = new Users(new FileStore(), { admins: 'owner@example.com' });
    const auth = makeAuth({ clientId: 'cid', clientSecret: 'shh', publicUrl: 'http://127.0.0.1:1', secret: SECRET });
    const pat = await users.signIn({ sub: 'pat', email: 'pat@example.com', emailVerified: true, name: 'Pat Player', picture: '' });
    const owner = await users.signIn({ sub: 'own', email: 'owner@example.com', emailVerified: true, name: 'Owner', picture: '' });
    const as = (u) => ({ cookie: cookieValue(auth.sessionCookie(u.id, 0)) });
    const get = (p, u) => fetch(base + p, { headers: as(u) }).then(async (r) => ({ status: r.status, data: await r.json() }));
    const post = (p, b, u) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', ...as(u) }, body: JSON.stringify(b) }).then(async (r) => ({ status: r.status, data: await r.json(), headers: r.headers }));
    const idle = async (u) => {
      for (let i = 0; i < 150; i++) {
        const v = (await get('/api/game', u)).data;
        if (!v?.busy) return v;
        await sleep(100);
      }
      throw new Error('agent never finished');
    };

    const mePat = (await get('/api/me', pat)).data;
    assert.equal(mePat.signedIn, true);
    assert.equal(mePat.user.name, 'Pat Player');
    assert.equal(mePat.user.admin, false);
    assert.deepEqual(mePat.standing, { unlimited: false, gamesToday: 0, dailyGames: 1, gamesLeft: 1, spentToday: 0, monthOpen: true });

    // Pat plays a game; no name typed, so the opponent uses her first name.
    const start = await post('/api/game', { ...DECKS, firstPlayer: 'human' }, pat);
    assert.equal(start.status, 202, JSON.stringify(start.data));
    assert.equal(start.data.view.playerName, 'Pat');
    assert.equal(start.data.standing.gamesLeft, 0);
    await idle(pat);
    assert.ok(fs.existsSync(path.join(dir, 'users', pat.id, 'games', `${start.data.view.id}.json`)), "saved in Pat's folder");
    await post('/api/decks', { name: 'Talrand', text: DECKS.humanDeck }, pat);

    // The owner sees none of it.
    assert.equal((await get('/api/game', owner)).data, null);
    assert.deepEqual((await get('/api/decks', owner)).data, []);
    assert.equal((await get('/api/profile', owner)).data.games.length, 0);
    assert.equal((await get(`/api/games/one?id=${start.data.view.id}`, owner)).status, 404, "no reading someone else's game");

    // Pat's second game today is over the limit; the owner has none.
    const over = await post('/api/game', { ...DECKS }, pat);
    assert.equal(over.status, 429);
    assert.equal(over.data.limit, 'daily-games');
    assert.deepEqual(Object.keys(over.data).sort(), ['error', 'limit'], 'no link to pay or donate');
    assert.match(over.data.error, /1 game for today/);

    // Pat reports a bug: it works over the limit, and only admins read reports.
    assert.equal((await post('/api/bug-reports', { text: '  ' }, pat)).status, 400);
    const bug = await post('/api/bug-reports', { text: 'It never untapped its lands.', includeGame: true, client: { page: 'table', viewport: '1440×900', errors: ['409 /api/message: busy'] } }, pat);
    assert.equal(bug.status, 201, JSON.stringify(bug.data));
    assert.equal((await get('/api/admin/bug-reports', pat)).status, 403);
    assert.equal((await post('/api/admin/bug-reports/status', { id: bug.data.id, status: 'done' }, pat)).status, 403);
    const bugs = (await get('/api/admin/bug-reports', owner)).data;
    assert.equal(bugs.newCount, 1);
    assert.deepEqual([bugs.reports[0].name, bugs.reports[0].text, bugs.reports[0].meta.round, bugs.reports[0].meta.gameId], ['Pat Player', 'It never untapped its lands.', 1, start.data.view.id]);
    const full = (await get(`/api/admin/bug-reports/one?id=${bug.data.id}`, owner)).data;
    assert.ok(full.details.transcript.some((m) => m.role === 'opponent'), 'the report carries the game');
    assert.match(full.details.board, /Round 1/);
    assert.equal((await post('/api/admin/bug-reports/status', { id: bug.data.id, status: 'maybe' }, owner)).status, 400);
    assert.equal((await post('/api/admin/bug-reports/status', { id: bug.data.id, status: 'done' }, owner)).status, 200);
    assert.equal((await get('/api/admin/bug-reports', owner)).data.newCount, 0);
    assert.equal((await post('/api/message', { text: 'pass the turn' }, pat)).status, 202, 'the game already going carries on');
    await idle(pat);
    for (let i = 0; i < 2; i++) {
      assert.equal((await post('/api/game', { ...DECKS, firstPlayer: 'human' }, owner)).status, 202);
      await idle(owner);
    }

    // Spending: admins only.
    assert.equal((await get('/api/admin', pat)).status, 403);
    const adm = (await get('/api/admin', owner)).data;
    assert.equal(adm.usage.games, 3);
    assert.ok(adm.usage.spent > 0);
    const patRow = adm.players.find((p) => p.email === 'pat@example.com');
    assert.equal(patRow.games, 1);
    assert.ok(patRow.cost >= 0);
    const prof = (await get('/api/profile', pat)).data;
    assert.equal(prof.games.length, 1);
    assert.deepEqual(prof.decks.map((d) => d.id), ['talrand']);
    assert.equal('donateUrl' in prof, false);

    // The dashboard: admins only, one row per player.
    assert.equal((await get('/api/admin/dashboard', pat)).status, 403);
    const dash = (await get('/api/admin/dashboard', owner)).data;
    assert.deepEqual([dash.totals.players, dash.totals.gamesThisMonth, dash.days.length, dash.days.at(-1).games], [2, 3, 30, 3]);
    const patDash = dash.players.find((p) => p.email === 'pat@example.com');
    assert.deepEqual([patDash.games, patDash.decks, patDash.bugReports, patDash.today.games], [1, 1, 1, 1]);
    assert.equal(patDash.spent > 0, true);

    // Signing out everywhere ends old sessions; deleting the account erases it.
    const everywhere = await fetch(`${base}/auth/logout-everywhere`, { method: 'POST', headers: as(pat) });
    assert.match(everywhere.headers.get('set-cookie'), /Max-Age=0/);
    assert.equal((await get('/api/game', pat)).status, 401, 'the old cookie no longer works');
    const fresh = { cookie: cookieValue(auth.sessionCookie(pat.id, 1)) };
    assert.equal((await fetch(`${base}/api/me`, { headers: fresh }).then((r) => r.json())).signedIn, true);
    const del = await fetch(`${base}/api/account/delete`, { method: 'POST', headers: { 'content-type': 'application/json', ...fresh }, body: '{"confirm":"delete"}' });
    assert.equal(del.status, 200);
    assert.ok(!fs.existsSync(path.join(dir, 'users', pat.id)), "Pat's folder is gone");
    assert.deepEqual((await get('/api/admin/bug-reports', owner)).data.reports, [], 'and her bug report');
    assert.equal((await fetch(`${base}/api/me`, { headers: fresh }).then((r) => r.json())).signedIn, false);
  } finally {
    srv.child.kill();
  }
});
