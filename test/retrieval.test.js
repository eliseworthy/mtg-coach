import { expect, test, vi } from 'vitest';
import { Rules } from '../src/rules.js';
import { runAgent } from '../src/agent.js';
import { askCoach } from '../src/coach.js';
import { Game } from '../src/game.js';
import { Profile } from '../src/profile.js';
import { CardDB } from '../src/cards.js';

function fixture() {
  const search = vi.fn(async () => [{ rule: '702.21a', text: '702.21a Ward is a triggered ability.' }]);
  const rules = new Rules('test/fixtures/rules.txt', { pinecone: { search } });
  const cards = new CardDB('test/fixtures/cards.json');
  const game = Game.create({ playerName: 'Sam', agentDeck: { cards: [{ name: 'Island', count: 20 }], commanders: [] } }, cards);
  const llm = { create: vi.fn().mockResolvedValue({ content: [{ type: 'text', text: 'OK' }] }) };
  return { rules, cards, game, llm, search, profile: new Profile({}) };
}

test('a model lookup sends only public vocabulary and skips unrecognized questions', async () => {
  const { search, rules } = fixture();
  await rules.search('Sam, sam@example.org, holds Secret Card 812. How does ward work?');
  expect(search.mock.calls[0][0]).toBe('ward');
  await rules.search('What should Sam do with Secret Card?');
  await rules.search('903.10a');
  expect(search).toHaveBeenCalledOnce();
});

test('private coaching receives a reference without exporting the hand or personal text', async () => {
  const ctx = fixture();
  ctx.game.setPrivateHand(['Secret Card']);
  const q = 'Sam has Secret Card. Can I target a warded creature?';
  await askCoach(ctx, q, { rulesQuery: q });
  expect(ctx.search.mock.calls[0][0]).toBe('ward');
  expect(JSON.stringify(ctx.llm.create.mock.calls[0][0].messages)).toContain('702.21a');
  expect(ctx.game.s.messages).toEqual([]);
});

test('opponent gets a current reference before answering, skips routine messages and strips old references', async () => {
  const ctx = fixture();
  await runAgent(ctx, 'Sam: What does ward do?');
  await runAgent(ctx, 'Sam: Okay.');
  expect(ctx.search).toHaveBeenCalledOnce();
  expect(JSON.stringify(ctx.llm.create.mock.calls[0][0].messages)).toContain('702.21a');
  expect(JSON.stringify(ctx.llm.create.mock.calls[1][0].messages)).not.toContain('rules_reference');
});

test('new battlefield mechanics inform the next tool round without private zones', async () => {
  const ctx = fixture();
  ctx.cards.put({ name: 'Guardian', type_line: 'Creature', oracle_text: 'Ward {2}', keywords: ['Ward'] });
  ctx.game.setPrivateHand(['Hone', 'Trample']);
  ctx.llm.create.mockResolvedValueOnce({ content: [{ type: 'tool_use', id: 'u1', name: 'player_permanent', input: { action: 'add', name: 'Guardian' } }] });
  await runAgent(ctx, 'Sam: I put Guardian onto the table.');
  expect(ctx.search.mock.calls.map(([q]) => q)).toEqual(['ward']);
  expect(JSON.stringify(ctx.llm.create.mock.calls[1][0].messages)).toContain('702.21a');
});

test('a failed search falls back to the local rules without sending raw text', async () => {
  const ctx = fixture();
  ctx.search.mockRejectedValue(new Error('unavailable'));
  await runAgent(ctx, 'Sam: Does ward apply to my Secret Card?');
  expect(ctx.search.mock.calls[0][0]).toBe('ward');
  expect(JSON.stringify(ctx.llm.create.mock.calls[0][0].messages)).toContain('702.21a');
});

test('the local fallback prioritizes ward itself over words containing ward', async () => {
  const rules = new Rules('test/fixtures/rules.txt');
  rules.parse('100.1 The active player moves forward forward forward forward.\n702.21. Ward\n702.21a Ward triggers on targeting.');
  expect(await rules.search('ward', 1)).toContain('702.21a');
});

test('one public rules query is reused even when player-specific wording changes', async () => {
  const { rules, search } = fixture();
  await rules.search('Sam asks about ward');
  await rules.search('Taylor asks about ward');
  expect(search.mock.calls).toEqual([['ward', 5]]);
});

test('empty semantic results fall back to local rules and exact numbers stay local', async () => {
  const { rules, search } = fixture();
  search.mockResolvedValue([]);
  expect(await rules.search('commander damage')).toContain('903.10a');
  expect(await rules.search('702.21a')).toContain('702.21a');
  expect(search).toHaveBeenCalledOnce();
});

test('combined mechanics keep both governing subrules even when semantic ranking misses them', async () => {
  const { rules, search } = fixture();
  rules.parse('702.2c Deathtouch counts for lethal assignment.\n702.19b Trample assigns excess damage.');
  search.mockResolvedValue([{ rule: '702.2a', text: '702.2a Deathtouch is static.' }]);
  const answer = await rules.search('deathtouch trample', 2);
  expect(answer).toContain('702.2c');
  expect(answer).toContain('702.19b');
});

test.each('megamorph madness dredge retrace populate blink foretell escape discover encore unearth landfall exploit surveil scry mill'.split(' '))('coach retrieves %s without private text',async topic=>{
  const ctx=fixture();
  const q='Secret Card 812 and '+topic;
  await askCoach(ctx,q,{rulesQuery:q});
  expect(ctx.search.mock.calls[0][0]).toBe(topic);
});

test('a single colloquial topic reserves its governing rule despite irrelevant semantic matches',async()=>{
  const {rules,search}=fixture();
  rules.parse('400.7. Zone changes create new objects.');
  expect(await rules.search('I flickered Secret Card',1)).toContain('400.7');
  expect(search.mock.calls[0][0]).toBe('blink');
});

test('a timing question searches priority without sending private prose', async () => {
  const ctx=fixture();
  await runAgent(ctx,'Sam: Can I respond after it resolves?');
  expect(ctx.search.mock.calls[0][0]).toBe('priority');
});
