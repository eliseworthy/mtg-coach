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

const GATEWAY_LIST = 'https://api.sprites.dev/v1/gateway/list';

function findAnthropicBase(json) {
  // The list format may evolve, so search the whole response for an
  // Anthropic-looking entry with a gateway_base_url.
  let found = null;
  const walk = (node) => {
    if (found || !node || typeof node !== 'object') return;
    if (Array.isArray(node)) return node.forEach(walk);
    const url = node.gateway_base_url || node.gatewayBaseUrl;
    const label = JSON.stringify(node).toLowerCase();
    if (typeof url === 'string' && (url.includes('/anthropic/') || /"(provider|name|id|slug)":"anthropic/.test(label))) {
      found = url;
      return;
    }
    Object.values(node).forEach(walk);
  };
  walk(json);
  return found;
}

export async function discoverGateway() {
  const res = await fetch(GATEWAY_LIST);
  const body = await res.text();
  if (!res.ok) throw new Error(`Gateway list returned ${res.status}: ${body.slice(0, 300)}`);
  let json;
  try {
    json = JSON.parse(body);
  } catch {
    throw new Error(`Gateway list wasn't JSON: ${body.slice(0, 300)}`);
  }
  const base = findAnthropicBase(json);
  if (!base) {
    throw new Error(
      'No Anthropic connector found for this Sprite. Add one in the Fly.io dashboard (Connectors → Add connection → Anthropic) and give this Sprite access (Access Configuration → name prefix or allow all). Raw list: ' +
        body.slice(0, 500),
    );
  }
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
        const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
        const text = await res.text();
        if (res.ok) return JSON.parse(text);
        lastErr = new Error(`Claude request failed (${res.status}) at ${url}: ${text.slice(0, 500)}`);
        if (![429, 500, 502, 503, 529].includes(res.status)) break;
        await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
      }
      throw lastErr;
    },
  };
}
