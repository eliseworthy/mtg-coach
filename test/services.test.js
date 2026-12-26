import { expect, test, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseCookies } from '../src/auth.js';
import { buildBugReport } from '../src/bugs.js';
import { buildDashboard } from '../src/dashboard.js';
import { findBase } from '../src/gateway.js';
import { createServer } from '../src/mcp.js';
import { hitsOf } from '../src/pinecone.js';
import { Profile } from '../src/profile.js';
import { Rules } from '../src/rules.js';
import { latestRulesUrl, fetchRulesText } from '../src/rules-download.js';
import { pack, unpack } from '../src/storage/d1.js';
import { FileStore } from '../src/storage/files.js';
import { dataPath, readJSON, writeJSON } from '../src/store.js';
import { Table } from '../src/table.js';
import { runTool } from '../src/tools.js';
import { dayKey, LimitError, voiceCost } from '../src/usage.js';
import { userIdFor } from '../src/users.js';
import { createApp } from '../src/web/app.js';
import { errorResponse } from '../src/web/seat.js';

function sandbox({ onTestFinished }) {
  const root = mkdtempSync(join(tmpdir(), 'betta-unit-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  vi.stubEnv('DATA_DIR', root);
}

test('an unrelated malformed cookie cannot break a valid session', () => {
  expect(parseCookies('tracking=%ZZ; session=a%3Db').session).toBe('a=b');
});

test('cross-site writes are rejected before a seat can be opened', async () => {
  const seatFor = vi.fn();
  const app = createApp({ seatFor, publicUrl: 'https://betta.example' });
  const response = await app.fetch(new Request('https://betta.example/api/game', {
    method: 'POST', headers: { origin: 'https://other.example' },
  }));
  expect(response.status).toBe(403);
  expect(seatFor).not.toHaveBeenCalled();
});

test('limit errors retain the reset reason and are never cached by shared browsers', async () => {
  const res = errorResponse(new LimitError('Try tomorrow', 'daily'));
  expect(res.status).toBe(429);
  expect(res.headers.get('cache-control')).toContain('no-store');
  expect(await res.json()).toMatchObject({ limit: 'daily' });
});

test('usage resets at local midnight, including on a daylight saving change', () => {
  const zone = 'America/Los_Angeles';
  expect(dayKey(new Date('2026-03-08T07:59Z'), zone)).toBe('2026-03-07');
  expect(dayKey(new Date('2026-03-08T08:00Z'), zone)).toBe('2026-03-08');
});

test('speech recognition bills partial minutes proportionally', () => {
  vi.stubEnv('PRICE_LISTEN_PER_MIN', '0.08');
  expect(voiceCost({ kind: 'listen', seconds: 15 })).toBeCloseTo(0.02);
});

test('dashboard distinguishes today, month, and unrounded ledger amounts', () => {
  const usage = { today: { games: 2 }, games: 8, spent: 1.236 };
  const view = buildDashboard({ users: [], games: [], usage });
  expect(view.totals).toMatchObject({ gamesToday: 2, gamesThisMonth: 8, spentThisMonth: 1.24 });
  expect(usage.spent).toBe(1.236);
});

test('reports without a game include only the ten most recent diagnostics', () => {
  const errors = Array.from({ length: 15 }, (_, i) => String(i));
  const report = buildBugReport({ user: { id: 'local' }, text: ' Slow ', client: { errors } });
  expect(report.details.errors).toEqual(errors.slice(-10));
  expect(report.details.board).toBeUndefined();
  expect(report.text).toBe('Slow');
});

test('each player can save a different deck with the same name', async ctx => {
  sandbox(ctx);
  const store = new FileStore();
  const a = userIdFor('a'), b = userIdFor('b');
  await store.putDeck(a, 'test', 'Island');
  await store.putDeck(b, 'test', 'Swamp');
  await store.deleteDeck(b, 'test');
  expect(await store.listDecks(a)).toEqual([{ id: 'test', text: 'Island' }]);
  expect(await store.listDecks(b)).toEqual([]);
});

test('nested JSON saves replace prior state and preserve Unicode', ctx => {
  sandbox(ctx);
  const path = dataPath('test', 'state.json');
  writeJSON(path, { old: true });
  writeJSON(path, { name: 'Éowyn' });
  expect(readJSON(path)).toEqual({ name: 'Éowyn' });
});

test('D1 round trip preserves player text and empty zones', async () => {
  const state = { hand: [], transcript: ['🃏 Éowyn\nPass.'] };
  expect(await unpack(await pack(state))).toEqual(state);
});

test('duplicate coaching lessons are remembered once across saves', async () => {
  const save = vi.fn();
  const p = new Profile({ save });
  p.addLesson('Count lands');
  p.addLesson(' count LANDS ');
  await p.flush();
  expect(save.mock.calls.at(-1)[0].lessons).toHaveLength(1);
});

test('the rule tool can retrieve numbered rules offline', async () => {
  const rules = new Rules('test/fixtures/rules.txt');
  expect(await runTool({ rules }, 'lookup_rule', { query: '903.10a' })).toContain('21 or more');
});

test('semantic results omit empty documents and preserve scores of zero', () => {
  const hits = hitsOf({ result: { hits: [{}, { _id: '1', _score: 0, fields: { text: 'Ward' } }] } });
  expect(hits).toEqual([{ rule: '1', score: 0, text: 'Ward' }]);
});

test('choose the latest rules by date even when older links appear first', async () => {
  const url = 'https://media.wizards.com/MagicCompRules%2020261001.txt';
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response([url.replace('2026', '2025'), url].join('" "'))));
  expect(await latestRulesUrl()).toBe(url);
});

test('older rules downloads preserve Windows smart apostrophes', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(Uint8Array.of(65, 146, 115))));
  expect((await fetchRulesText('https://example.org/rules.txt')).text).toBe('A’s');
});

test('gateway discovery selects the requested provider in a mixed list', () => {
  const url = 'https://example.org/v1/gateway/anthropic/one';
  expect(findBase([{ gateway_base_url: url.replace('anthropic', 'voice') }, { gateway_base_url: url }], 'anthropic')).toBe(url);
});

test('a fresh MCP table helps the player start a game', async ctx => {
  sandbox(ctx);
  const table = new Table();
  expect(await table.call('game_state')).toContain('new_game');
});

test('MCP reports unsupported methods with the original request ID, including zero', async () => {
  const server = createServer({});
  expect(await server.handle({ jsonrpc: '2.0', id: 0, method: 'missing' })).toMatchObject({ id: 0, error: { code: -32601 } });
});
