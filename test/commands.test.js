import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Never load real service keys or send a request from a command test.
vi.mock('../src/store.js', async importOriginal => ({
  ...await importOriginal(), loadEnv: () => ({}),
}));
vi.mock('../src/llm.js', () => ({ makeLLM: vi.fn() }));
vi.mock('../src/voice.js', () => ({ makeVoice: vi.fn() }));
vi.mock('../src/pinecone.js', () => ({ makePinecone: vi.fn(), INDEX: () => 'rules' }));
import { makeLLM } from '../src/llm.js';
import { makeVoice } from '../src/voice.js';
import { makePinecone } from '../src/pinecone.js';

beforeEach(({ onTestFinished }) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'betta-cli-'));
  onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
  vi.stubEnv('DATA_DIR', root);
  vi.stubGlobal('fetch', vi.fn());
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(process, 'exit').mockImplementation(code => { throw new Error('exit ' + code); });
});

afterEach(() => vi.restoreAllMocks());

test('LLM health check prints the reply rather than internal reasoning', async () => {
  makeLLM.mockReturnValue({ create: async () => ({ content: [
    { type: 'thinking', thinking: 'private' }, { type: 'text', text: 'Ready' },
  ] }) });
  await import('../scripts/check-llm.js');
  const output = console.log.mock.calls.flat().join(' ');
  expect(output).toContain('Ready');
  expect(output).not.toContain('private');
});

test('speech alone is insufficient for a successful voice check', async () => {
  vi.stubEnv('DEEPGRAM_API_KEY', 'fake');
  makeVoice.mockReturnValue({
    status: async () => ({ listen: 'Deepgram (fixture)' }),
    speak: async () => Buffer.from('audio'),
    listen: async () => { throw new Error('offline'); },
    cast: async () => null,
  });
  await expect(import('../scripts/check-voice.js')).rejects.toThrow('exit 1');
});

test('a rules download saves the supplied edition in the selected data folder', async () => {
  const text = fs.readFileSync('test/fixtures/rules.txt', 'utf8');
  fetch.mockResolvedValue(new Response(text));
  vi.spyOn(process, 'argv', 'get').mockReturnValue(['node', 'fetch-rules', 'https://example.org/rules.txt']);
  await import('../scripts/fetch-rules.js');
  expect(fs.readFileSync(path.join(process.env.DATA_DIR, 'rules.txt'), 'utf8')).toBe(text);
});

test('check-rules only queries an existing index', async () => {
  const search = vi.fn().mockResolvedValue([{ text: 'Ward' }]);
  makePinecone.mockReturnValue({ listIndexes: async () => ['rules'], search });
  vi.spyOn(process, 'argv', 'get').mockReturnValue(['node', 'load-rules', '--check']);
  await expect(import('../scripts/load-rules.js')).rejects.toThrow('exit 0');
  expect(search).toHaveBeenCalled();
});

test('legacy deck exports retain apostrophes in SQL literals', async () => {
  const root = process.env.DATA_DIR;
  fs.mkdirSync(path.join(root, 'decks'));
  fs.writeFileSync(path.join(root, 'decks', 'land.txt'), "1 Urza's Tower");
  vi.spyOn(process, 'argv', 'get').mockReturnValue(['node', 'export-d1', root]);
  const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await import('../scripts/export-d1.js');
  const sql = output.mock.calls.map(([chunk]) => chunk).join('');
  expect(sql).toContain("1 Urza''s Tower");
});
