import { beforeAll, expect, test, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Exercise the Node request handler without opening a port or touching local data.
let handle;
beforeAll(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'betta-http-'));
  vi.stubEnv('SKIP_DOTENV', '1');
  vi.stubEnv('DATA_DIR', dir);
  vi.stubEnv('MOCK_LLM', '1');
  const { handleRequest, server } = await import('../server.js');
  handle = handleRequest;
  expect(server.listening).toBe(false);
  return () => fs.rmSync(dir, { recursive: true, force: true });
});

test.each([
  ['GET', '/privacy', 200],
  ['GET', '/_headers', 404],
  ['POST', '/admin', 405],
  ['GET', '/missing', 404],
])('%s %s responds with %i', async (method, url, status) => {
  const res = { writeHead: vi.fn(), end: vi.fn() };
  await handle({ method, url }, res);
  expect(res.writeHead).toHaveBeenCalledWith(status, expect.objectContaining({ 'x-content-type-options': 'nosniff' }));
});
