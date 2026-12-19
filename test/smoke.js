// Offline smoke test: deck parsing, engine rules, the agent tool loop (with a
// scripted mock model), rules search, and the HTTP server end to end.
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
const { Game } = await import('../src/game.js');
const { Rules } = await import('../src/rules.js');
const { Profile } = await import('../src/profile.js');
const { runAgent, splitVoices, prepareMessages } = await import('../src/agent.js');
const { systemBlocks } = await import('../src/prompts.js');
const { createMockLLM } = await import('../src/mock-llm.js');

let passed = 0;
const test = async (name, fn) => {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    console.error(`  ✗ ${name}\n    ${e.stack}`);
    process.exitCode = 1;
  }
};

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
  assert.match(g.playerPermanent({ action: 'add', name: 'Talrand, Sky Summoner' }), /cast commander/);
  assert.match(g.playerPermanent({ action: 'remove', name: 'Talrand' }), /command zone/);
  assert.match(g.playerPermanent({ action: 'add', name: 'Talrand, Sky Summoner' }), /paid 2 tax/);

  // Agent turn 3: untap + draw, elf is no longer sick.
  const before = a.hand.length;
  g.startTurn();
  assert.equal(a.hand.length, before + 1);
  assert.equal(a.battlefield.find((c) => c.id === f1).tapped, false);
  g.activate(elf, { tapSelf: true, description: 'add G' });
  assert.equal(a.battlefield.find((c) => c.id === elf).tapped, true);

  // Sorcery goes to the graveyard; commander tax tracked for the agent too.
  g.castSpell('Cultivate', { tap: [f1] });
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
await test('snapshot hides nothing from the agent, public view hides its hand', () => {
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
  assert.equal(g.s.human.handCount, 2);
  const opp = g.agentSnapshot();
  assert.ok(!opp.includes('Counterspell'), 'opponent snapshot must not include the hand');
  const coach = g.coachSnapshot();
  assert.match(coach, /Hand \(private, shown only to you\):\n\s+Counterspell — \{U\}\{U\} Instant — Counter target spell\./);
  for (const c of g.s.agent.hand) assert.ok(!coach.includes(`${c.id} ${c.name}`), 'coach must not see the opponent hand');
  assert.match(coach, /hand 7 cards \(hidden\)/);
  assert.deepEqual(g.publicView().human.privateHand.map((c) => c.name), ['Counterspell', 'Island']);
});

console.log('agent loop');
await test('splits coach notes from table talk', () => {
  const v = splitVoices('Forest, go. <coach>Hold up mana next turn.</coach> Your turn.');
  assert.deepEqual(v.map((x) => x.role), ['opponent', 'coach', 'opponent']);
});
await test('prepareMessages keeps only the newest snapshot', () => {
  const msgs = [
    { role: 'user', content: [{ type: 'text', text: 'hi\n\n<game_state>\nold\n</game_state>' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'hello' }] },
    { role: 'user', content: [{ type: 'text', text: 'go\n\n<game_state>\nnew\n</game_state>' }] },
  ];
  const out = prepareMessages(msgs);
  assert.equal(out[0].content[0].text, 'hi');
  assert.match(out[2].content[0].text, /new/);
  assert.ok(out[2].content[0].cache_control);
  assert.match(msgs[0].content[0].text, /old/, 'original untouched');
});
await test('prepareMessages merges back-to-back user turns after an error', () => {
  const msgs = [
    { role: 'user', content: [{ type: 'text', text: 'a' }] },
    { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'end_my_turn', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] },
    { role: 'user', content: [{ type: 'text', text: 'b' }] },
  ];
  const out = prepareMessages(msgs);
  assert.equal(out.length, 3);
  assert.deepEqual(out[2].content.map((b) => b.type), ['tool_result', 'text']);
});
await test('tool schemas are well-formed for the Messages API', async () => {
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
  const second = bodies[1].messages.find((m) => m.role === 'assistant');
  assert.deepEqual(second.content.map((b) => b.type), ['thinking', 'tool_use'], 'thinking block passed back unchanged');
  assert.equal(second.content[0].signature, 'sig1');
  assert.equal(game.s.transcript.at(-1).text, 'Untap, draw. Your move.');
});

await test('old thinking is dropped; the current turn stays byte-identical across steps', () => {
  const T = (text) => ({ role: 'user', content: [{ type: 'text', text }] });
  const history = [
    T('turn 1\n\n<game_state>\nOLD\n</game_state>'),
    { role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: 'old' }, { type: 'text', text: 'ok' }] },
    T('turn 2\n\n<game_state>\nNEW\n</game_state>'),
    { role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: 'cur' }, { type: 'tool_use', id: 't1', name: 'start_my_turn', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] },
  ];
  const step1 = prepareMessages(history);
  assert.deepEqual(step1[1].content.map((b) => b.type), ['text'], 'previous-turn thinking removed');
  assert.deepEqual(step1[3].content.map((b) => b.type), ['thinking', 'tool_use'], 'current-turn thinking kept');
  assert.equal(step1[0].content[0].text, 'turn 1', 'old snapshot stripped');
  const longer = [...history, { role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: 'cur2' }, { type: 'tool_use', id: 't2', name: 'end_my_turn', input: {} }] }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't2', content: 'ok' }] }];
  const step2 = prepareMessages(longer);
  assert.deepEqual(step2.slice(0, step1.length - 1), step1.slice(0, step1.length - 1), 'prefix unchanged within a turn');
  // A long game: the window is fixed by the turn start, not the growing tail.
  const big = [];
  for (let i = 0; i < 60; i++) big.push(T(`msg ${i}`), { role: 'assistant', content: [{ type: 'text', text: `r ${i}` }] });
  big.push(T('now'));
  const a = prepareMessages(big);
  const b = prepareMessages([...big, { role: 'assistant', content: [{ type: 'tool_use', id: 'x', name: 'end_my_turn', input: {} }] }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: 'ok' }] }]);
  assert.deepEqual(b.slice(0, a.length), a, 'trimming does not move mid-turn');
  assert.equal(a[0].role, 'user');
});

await test('Riker & his Imzadi: he plays Riker and calls the player Deanna', () => {
  const g = Game.create({ agentDeck, humanDeck, playerName: 'Deanna', persona: 'riker_imzadi' }, cards);
  const sys = JSON.stringify(systemBlocks(g.s, new Profile(path.join(tmp, 'p-imzadi.json'))));
  assert.match(sys, /Commander William T\. Riker/);
  assert.match(sys, /Counselor Deanna Troi, your Imzadi/);
  assert.match(sys, /PG/);
  assert.match(sys, /short signature phrase/);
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
  await runAgent({ game, cards, rules: new Rules(), profile: new Profile(path.join(tmp, 'p-retry.json')), llm }, 'Elise: go');
  assert.equal(calls, 3);
  const retried = bodies[2].messages.filter((m) => m.role === 'assistant').flatMap((m) => m.content.map((b) => b.type));
  assert.ok(!retried.includes('thinking'), 'retry has no thinking blocks');
  assert.equal(game.s.transcript.at(-1).text, 'Your turn.');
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

await test('coach: a thinking-only answer is reported, not shown as advice', async () => {
  const { askCoach } = await import('../src/coach.js');
  const game = Game.create({ agentDeck, humanDeck, playerName: 'Elise', firstPlayer: 'human' }, cards);
  game.setPrivateHand(['Counterspell']);
  let body;
  const llm = { async create(b) { body = b; return { stop_reason: 'max_tokens', content: [{ type: 'thinking', thinking: '', signature: 's' }], usage: { output_tokens: 12000 } }; } };
  await askCoach({ game, profile: new Profile(path.join(tmp, 'p-coach.json')), llm }, 'what now?');
  assert.ok(body.max_tokens >= 12000);
  assert.equal(body.output_config.effort, 'high');
  assert.equal(game.s.transcript.at(-1).role, 'system');
  assert.match(game.s.transcript.at(-1).text, /ran out of room while thinking/);
  assert.equal(game.s.coachMessages.length, 0, 'unanswered question removed from coach history');
  const ok = { async create() { return { stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: '', signature: 's' }, { type: 'text', text: 'Hold up Counterspell.' }] }; } };
  await askCoach({ game, profile: new Profile(path.join(tmp, 'p-coach.json')), llm: ok }, 'what now?');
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
  await askCoach(ctx, 'Can I enchant their warded creature?', { rulesQuery: 'Can I enchant their warded creature?' });
  assert.match(seen[0], /<rules_reference>\\n702\.21a \(Ward\)/);
  await askCoach(ctx, 'What are my best options right now?');
  assert.doesNotMatch(seen[1], /rules_reference/, 'no lookup without a question, and the old one is dropped');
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

  // Riker sees counters and the current size; the browser gets them too.
  assert.match(g.agentSnapshot(), /Llanowar Elves \([^)]*counters: \+1\/\+1, now 2\/2\)/);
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

await test("player_cast taps the player's lands, and refuses when they're short", async () => {
  const { runTool } = await import('../src/tools.js');
  const g = Game.create({ agentDeck, humanDeck, playerName: 'Cooper', firstPlayer: 'human' }, cards);
  const h = g.s.human;
  for (const name of ['Island', 'Island', 'Plains', 'Sol Ring']) g.playerPermanent({ action: 'add', name });
  h.handCount = 6;
  const out = await runTool({ game: g, cards }, 'player_cast', { card: 'Swords to Plowshares', targets: 'c5' });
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

  // Their untap step is when Riker ends his turn.
  g.s.active = 'agent';
  g.endTurn();
  assert.ok(h.battlefield.every((c) => !c.tapped));
  // A cost reduction, X spells, and free spells.
  assert.match(await runTool({ game: g, cards }, 'player_cast', { card: 'Counterspell', cost: '{U}' }), /paid \{U\}: tapped Island \{U\}/);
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

await test('the agent hears when the player is short on mana', async () => {
  const game = Game.create({ agentDeck, humanDeck, playerName: 'Cooper', firstPlayer: 'human' }, cards);
  const ctx = { game, cards, rules: new Rules(), profile: new Profile(path.join(tmp, 'profile-mana.json')), llm: createMockLLM(() => game) };
  game.playerPermanent({ action: 'add', name: 'Island' });
  const { actions } = await runAgent(ctx, 'Cooper: I cast Counterspell.');
  assert.equal(actions[0].tool, 'player_cast');
  assert.ok(actions[0].error, JSON.stringify(actions));
  assert.match(game.s.transcript.at(-1).text, /can't pay for Counterspell/);
  assert.equal(game.s.human.graveyard.length, 0);
});

await test("Riker's instants are kept for the player to see", () => {
  const g = Game.create({ agentDeck, humanDeck, playerName: 'Cooper', firstPlayer: 'human' }, cards);
  const a = g.s.agent;
  a.hand.push(a.library.splice(a.library.findIndex((c) => c.name === 'Cultivate'), 1)[0]);
  const out = g.castSpell('Cultivate');
  assert.match(out, /Tell Cooper you cast Cultivate/, "on the player's turn, say it out loud");
  const v = g.publicView();
  assert.equal(v.agent.recentSpells.length, 1);
  assert.equal(v.agent.recentSpells[0].name, 'Cultivate');
  assert.equal(v.agent.recentSpells[0].theirTurn, true);
  assert.equal(v.spotlight.spell, true);
  assert.equal(v.spotlight.theirTurn, true);
  assert.equal(typeof v.human.openMana, 'number');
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
  const log = console.log;
  console.log = () => {};
  const down = new Rules(path.join(tmp, 'rules.txt'), { pinecone: { search: async () => { throw new Error('pinecone returned 403: nope'); } } });
  const out = await down.search('commander damage').finally(() => (console.log = log));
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

console.log('voice');
const voiceMod = await import('../src/voice.js');
const { speechText, keytermsFor, pickDefaultVoice, makeVoice } = voiceMod;

await test('speech text reads mana and drops card ids', () => {
  assert.equal(speechText('Cultivate (c33) for {2}{G}, then {T}: add {C}{C}.'), 'Cultivate for two green, then tap: add colorless colorless.');
  assert.equal(speechText('<coach>Attack with c12 Llanowar Elves</coach>'), 'Attack with Llanowar Elves');
  assert.equal(speechText('**Bold** move'), 'Bold move');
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
  assert.equal(castVoice(voices, 'riker').id, 'br');
  assert.equal(castVoice(voices, 'riker_imzadi').id, 'br');
  assert.equal(castVoice(voices, 'weird_uncle').id, 'bi');
  assert.equal(castVoice(voices, 'friendly').id, 'li');
  assert.equal(castVoice(voices, 'focused').id, 'da');
  assert.equal(castVoice(voices, 'riker', 'coach').id, 'sa');
  // No preferred names in the account: it still casts by labels.
  const unnamed = voices.map((x, i) => ({ ...x, name: `Voice ${i}` }));
  assert.equal(castVoice(unnamed, 'riker').id, 'br');
  assert.equal(castVoice(unnamed, 'riker', 'coach').id, 'sa');
  // The coach never shares a voice with the opponent.
  assert.notEqual(castVoice([voices[1]], 'riker', 'coach', { exclude: 'br' })?.id, undefined);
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
        const audio = await voice.speak('Your move, Number One. {2}{G}', { voiceId: 'v1' });
        assert.equal(audio.toString(), 'MP3DATA');
        const tts = calls.find((c) => c.url.includes('/text-to-speech/'));
        assert.match(tts.url, /api\.elevenlabs\.io\/v1\/text-to-speech\/v1\?/);
        assert.equal(tts.opts.headers['xi-api-key'], 'el-test');
        assert.equal(JSON.parse(tts.opts.body).text, 'Your move, Number One. two green');
        const before = calls.length;
        await voice.speak('Your move, Number One. {2}{G}', { voiceId: 'v1' });
        assert.equal(calls.length, before, 'second time comes from the cache');
        // No voice ID: the server casts by character (what the app does now).
        await voice.speak('Deanna, you are bluffing.', { persona: 'riker_imzadi', role: 'opponent' });
        assert.match(calls.at(-1).url, /\/v1\/text-to-speech\/v1\?/, 'Riker gets the cast voice');
      },
    ),
  ),
);

await test('Deepgram transcribes with card names as keyterms', () =>
  withEnv({ DEEPGRAM_API_KEY: 'dg-test', ELEVENLABS_API_KEY: undefined, DEEPGRAM_BASE_URL: undefined, ELEVENLABS_BASE_URL: undefined }, () =>
    withFetch(
      (url) => {
        if (url.includes('/v1/listen')) return new Response(JSON.stringify({ results: { channels: [{ alternatives: [{ transcript: 'I cast Talrand, Sky Summoner.' }] }] } }));
        if (url.includes('/v1/speak')) return new Response(Buffer.from('DGMP3'));
        if (url.includes('sprites.dev')) return new Response('unauthorized', { status: 401 });
        return new Response('nope', { status: 404 });
      },
      async (calls) => {
        const voice = makeVoice({ cacheDir: path.join(tmp, 'tts2') });
        const text = await voice.listen(Buffer.from('audio'), 'audio/webm', ['Talrand, Sky Summoner', 'mana']);
        assert.equal(text, 'I cast Talrand, Sky Summoner.');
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
        const riker = await voice.speak('Deanna, you are bluffing.', { persona: 'riker_imzadi', role: 'opponent' }).finally(() => (console.log = log));
        assert.equal(riker.toString(), 'DG:aura-2-zeus-en', 'Riker falls back to a deep male Deepgram voice');
        assert.equal((await voice.speak('Count your mana first.', { persona: 'riker_imzadi', role: 'coach' })).toString(), 'DG:aura-2-harmonia-en');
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
        assert.equal((await voice.speak('Make it so.', { persona: 'riker', role: 'opponent' })).toString(), 'ELMP3');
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
        await voice.speak('One.', { persona: 'riker' }).finally(() => (console.log = log));
        await voice.speak('Two.', { persona: 'riker' });
        assert.equal(calls.filter((c) => c.url.includes('/text-to-speech/')).length, 1, 'no retry on every line');
        assert.equal((await voice.cast('riker')).provider, 'deepgram');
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

console.log('http server');
await test('serves the UI and plays through the API', async () => {
  const port = 18000 + Math.floor(Math.random() * 1000);
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), MOCK_LLM: '1', CARDS_OFFLINE: '1', DATA_DIR: tmp, APP_PASSCODE: 'test-passcode' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (d) => (log += d));
  child.stderr.on('data', (d) => (log += d));
  try {
    const base = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 150 && !log.includes('listening'); i++) await new Promise((r) => setTimeout(r, 100));
    assert.match(log, /listening/, log);
    const html = await (await fetch(base)).text();
    assert.match(html, /Commander Commander Commander/);
    assert.equal((await fetch(`${base}/app.js`)).headers.get('content-type'), 'text/javascript; charset=utf-8');
    assert.equal((await fetch(`${base}/../server.js`)).status, 404);

    // The server runs with a passcode, like a public Sprite does.
    const PASS = { 'x-passcode': 'test-passcode' };
    assert.equal((await fetch(`${base}/api/status`)).status, 401, 'API refuses requests without the passcode');
    assert.equal((await fetch(`${base}/style.css`)).status, 200, 'the page and its styles never need the passcode');
    const post = (p, b) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', ...PASS }, body: JSON.stringify(b) }).then(async (r) => ({ status: r.status, data: await r.json() }));
    const bad = await post('/api/game', { agentDeck: '30 Forest' });
    assert.equal(bad.status, 400);
    const start = await post('/api/game', {
      agentDeck: fs.readFileSync(FIX('agent-deck.txt'), 'utf8'),
      humanDeck: fs.readFileSync(FIX('human-deck.txt'), 'utf8'),
      playerName: 'Cooper',
      firstPlayer: 'human',
    });
    assert.equal(start.status, 202, JSON.stringify(start.data));
    assert.equal(start.data.view.agent.handCount, 7);
    const idle = async () => {
      for (let i = 0; i < 150; i++) {
        const v = await (await fetch(`${base}/api/game`, { headers: PASS })).json();
        if (!v.busy) return v;
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error('agent never finished');
    };
    let v = await idle();
    assert.ok(v.transcript.some((t) => t.role === 'opponent'), 'agent greeted');
    // The player's message is saved before the agent finishes.
    const turn = await post('/api/message', { text: "I'm done — passing the turn to you." });
    assert.equal(turn.status, 202, JSON.stringify(turn.data));
    assert.equal(turn.data.view.busy, true);
    assert.equal(turn.data.view.transcript.at(-1).role, 'user');
    const saved0 = JSON.parse(fs.readFileSync(path.join(tmp, 'games', `${turn.data.view.id}.json`), 'utf8'));
    assert.equal(saved0.transcript.at(-1).role, 'user', 'player message saved immediately');
    v = await idle();
    assert.equal(v.agent.battlefield.length, 1);
    assert.equal(v.active, 'human');
    assert.deepEqual(v.progress, []);
    const saved = JSON.parse(fs.readFileSync(path.join(tmp, 'current.json'), 'utf8'));
    assert.ok(fs.existsSync(path.join(tmp, 'games', `${saved.id}.json`)), 'game persisted to disk');
    // Playing by voice: the agent is told to keep it short and speakable.
    const vmsg = await post('/api/message', { text: 'Coach me', voice: true });
    assert.equal(vmsg.status, 202);
    await idle();
    const afterVoice = JSON.parse(fs.readFileSync(path.join(tmp, 'games', `${v.id}.json`), 'utf8'));
    assert.match(JSON.stringify(afterVoice.messages.at(-2) || afterVoice.messages), /playing by voice/);

    // Private coach: hand goes in, advice comes out, opponent never sees it.
    const hand = await post('/api/hand', { hand: ['counterspell', 'Island'] });
    assert.equal(hand.status, 200, JSON.stringify(hand.data));
    assert.deepEqual(hand.data.view.human.privateHand.map((c) => c.name), ['Counterspell', 'Island']);
    const ask = await post('/api/coach', { question: 'Should I hold up mana?' });
    assert.equal(ask.status, 202, JSON.stringify(ask.data));
    v = await idle();
    const last = v.transcript.at(-1);
    assert.equal(last.role, 'coach');
    assert.equal(last.private, true);
    assert.match(last.text, /cast Counterspell/);
    const savedGame = JSON.parse(fs.readFileSync(path.join(tmp, 'games', `${v.id}.json`), 'utf8'));
    assert.ok(!JSON.stringify(savedGame.messages).includes('Hand (private'), "the opponent's history has no hand");
    assert.ok(JSON.stringify(savedGame.coachMessages).includes('Counterspell'));

    const status = await (await fetch(`${base}/api/status`, { headers: PASS })).json();
    assert.equal(status.llm, 'mock');
    assert.equal(status.rulesLoaded, true);
  } finally {
    child.kill();
  }
});

console.log(`\n${passed} passed${process.exitCode ? ', some FAILED' : ''}`);
fs.rmSync(tmp, { recursive: true, force: true });
