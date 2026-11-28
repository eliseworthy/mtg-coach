// Sprites connectors: a Sprite calls
//   https://api.sprites.dev/v1/gateway/<provider>/<connection_id>/<path>
// with no auth header, and the gateway adds the stored credential.
// This finds the base URL for a provider from the gateway's own list.
// (Only works from inside a Sprite; locally the app uses API keys from .env.)

const GATEWAY_LIST = 'https://api.sprites.dev/v1/gateway/list';
let listPromise = null;

async function fetchList() {
  const res = await fetch(GATEWAY_LIST, { signal: AbortSignal.timeout(10_000) });
  const body = await res.text();
  if (!res.ok) throw new Error(`Gateway list returned ${res.status}: ${body.slice(0, 300)}`);
  try {
    return { json: JSON.parse(body), raw: body };
  } catch {
    throw new Error(`Gateway list wasn't JSON: ${body.slice(0, 300)}`);
  }
}

const norm = (x) => String(x).toLowerCase().replace(/[^a-z0-9]/g, '');
const NAME_FIELDS = ['provider', 'provider_id', 'provider_name', 'name', 'slug', 'id', 'type', 'service'];

function nodeName(node) {
  for (const k of NAME_FIELDS) if (typeof node[k] === 'string') return node[k];
  return '';
}

// Find the gateway URL for a provider, tolerating naming differences
// ("elevenlabs", "eleven-labs", "ElevenLabs"...).
export function findBase(json, provider) {
  const want = norm(provider);
  let found = null;
  const walk = (node) => {
    if (found || !node || typeof node !== 'object') return;
    if (Array.isArray(node)) return node.forEach(walk);
    const url = node.gateway_base_url || node.gatewayBaseUrl;
    if (typeof url === 'string') {
      let segs = [];
      try {
        segs = new URL(url).pathname.split('/').map(norm);
      } catch {
        segs = url.split('/').map(norm);
      }
      const names = NAME_FIELDS.map((k) => node[k]).filter((v) => typeof v === 'string').map(norm);
      if (segs.includes(want) || names.some((n) => n === want || n.startsWith(want))) {
        found = url;
        return;
      }
    }
    Object.values(node).forEach(walk);
  };
  walk(json);
  return found;
}

// What this Sprite can see in the gateway: connected providers and ones
// that exist but aren't set up. For diagnostics (no secrets in the list).
export function summarize(json) {
  const out = [];
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) return node.forEach(walk);
    const url = node.gateway_base_url || node.gatewayBaseUrl;
    if (typeof url === 'string' || typeof node.setup_url === 'string') {
      out.push({ name: nodeName(node) || '?', connected: typeof url === 'string', url: url || node.setup_url });
      return;
    }
    Object.values(node).forEach(walk);
  };
  walk(json);
  return out;
}

export async function gatewayList() {
  listPromise ||= fetchList().catch((e) => {
    listPromise = null;
    throw e;
  });
  return (await listPromise).json;
}

export async function discover(provider) {
  listPromise ||= fetchList().catch((e) => {
    listPromise = null;
    throw e;
  });
  const { json, raw } = await listPromise;
  const base = findBase(json, provider);
  if (!base) {
    throw new Error(
      `No ${provider} connector found for this Sprite. Add one in the Fly.io dashboard (Connectors → Add connection) and give this Sprite access (Access Configuration → Name Prefix "mtg-"). Gateway list: ${raw.slice(0, 400)}`,
    );
  }
  return base.replace(/\/$/, '');
}
