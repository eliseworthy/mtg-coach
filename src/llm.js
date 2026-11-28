// Calls Claude through the Sprites Anthropic connector. Inside a Sprite the
// gateway authenticates the request by the Sprite's identity, so there is no
// API key anywhere on the machine.
//
//   https://api.sprites.dev/v1/gateway/<provider>/<connection_id>/<path>
//
// Resolution order for where to send requests:
//   1. ANTHROPIC_BASE_URL (explicit)
//   2. ANTHROPIC_API_KEY → api.anthropic.com directly (local dev only)
//   3. auto-discover the Anthropic connector from the gateway list
import { createMockLLM } from './mock-llm.js';
import { discover } from './gateway.js';

const TIMEOUT_MS = Number(process.env.LLM_TIMEOUT_MS || 120_000);

export async function discoverGateway() {
  const base = await discover('anthropic');
  return base.replace(/\/v1\/messages\/?$/, '').replace(/\/$/, '');
}

export function makeLLM({ getGame } = {}) {
  if (process.env.MOCK_LLM) return createMockLLM(getGame);

  let base = process.env.ANTHROPIC_BASE_URL?.replace(/\/$/, '') || null;
  const key = process.env.ANTHROPIC_API_KEY || null;
  const path = process.env.ANTHROPIC_MESSAGES_PATH || '/v1/messages';
  let mode = base ? 'connector (ANTHROPIC_BASE_URL)' : key ? 'direct API key (local dev)' : 'connector (auto-discover)';

  async function resolveBase() {
    if (base) return base;
    if (key) return (base = 'https://api.anthropic.com');
    base = await discoverGateway();
    mode = `connector (${base})`;
    return base;
  }

  return {
    get mode() {
      return mode;
    },
    async create(body) {
      const url = `${await resolveBase()}${path}`;
      const headers = { 'content-type': 'application/json', 'anthropic-version': '2023-06-01' };
      if (key && url.startsWith('https://api.anthropic.com')) headers['x-api-key'] = key;
      let lastErr;
      for (let attempt = 0; attempt < 3; attempt++) {
        let res;
        let text;
        try {
          res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT_MS) });
          text = await res.text();
        } catch (e) {
          if (e.name === 'TimeoutError' || e.name === 'AbortError') throw new Error(`Claude didn't answer within ${TIMEOUT_MS / 1000}s (${url}). Try again, or check your connection.`);
          throw new Error(`Couldn't reach Claude at ${url}: ${e.cause?.message || e.message}`);
        }
        if (res.ok) return JSON.parse(text);
        lastErr = new Error(`Claude request failed (${res.status}) at ${url}: ${text.slice(0, 500)}`);
        if (![429, 500, 502, 503, 529].includes(res.status)) break;
        await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
      }
      throw lastErr;
    },
  };
}
