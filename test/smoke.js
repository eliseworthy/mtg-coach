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

console.log('rules + memory');
await test('rules search finds commander damage', () => {
  const r = new Rules(path.join(tmp, 'rules.txt'));
  assert.ok(r.entries.length >= 4, `entries: ${r.entries.length}`);
  assert.match(r.search('commander damage'), /^903\.10a/);
  assert.match(r.search('commander tax'), /Glossary: Commander Tax/);
});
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

console.log('http server');
await test('serves the UI and plays through the API', async () => {
  const port = 18000 + Math.floor(Math.random() * 1000);
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), MOCK_LLM: '1', CARDS_OFFLINE: '1', DATA_DIR: tmp },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (d) => (log += d));
  child.stderr.on('data', (d) => (log += d));
  try {
    const base = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 50 && !log.includes('listening'); i++) await new Promise((r) => setTimeout(r, 100));
    assert.match(log, /listening/, log);
    const html = await (await fetch(base)).text();
    assert.match(html, /MTG Coach/);
    assert.equal((await fetch(`${base}/app.js`)).headers.get('content-type'), 'text/javascript; charset=utf-8');
    assert.equal((await fetch(`${base}/../server.js`)).status, 404);

    const post = (p, b) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) }).then(async (r) => ({ status: r.status, data: await r.json() }));
    const bad = await post('/api/game', { agentDeck: '30 Forest' });
    assert.equal(bad.status, 400);
    const start = await post('/api/game', {
      agentDeck: fs.readFileSync(FIX('agent-deck.txt'), 'utf8'),
      humanDeck: fs.readFileSync(FIX('human-deck.txt'), 'utf8'),
      playerName: 'Cooper',
      firstPlayer: 'human',
    });
    assert.equal(start.status, 200, JSON.stringify(start.data));
    assert.equal(start.data.view.agent.handCount, 7);
    const turn = await post('/api/message', { text: "I'm done — passing the turn to you." });
    assert.equal(turn.status, 200, JSON.stringify(turn.data));
    assert.equal(turn.data.view.agent.battlefield.length, 1);
    assert.equal(turn.data.view.active, 'human');
    const saved = JSON.parse(fs.readFileSync(path.join(tmp, 'current.json'), 'utf8'));
    assert.ok(fs.existsSync(path.join(tmp, 'games', `${saved.id}.json`)), 'game persisted to disk');
    const status = await (await fetch(`${base}/api/status`)).json();
    assert.equal(status.llm, 'mock');
    assert.equal(status.rulesLoaded, true);
  } finally {
    child.kill();
  }
});

console.log(`\n${passed} passed${process.exitCode ? ', some FAILED' : ''}`);
fs.rmSync(tmp, { recursive: true, force: true });
