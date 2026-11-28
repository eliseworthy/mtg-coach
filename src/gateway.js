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

export function findBase(json, provider) {
  // The list format may evolve, so search the whole response for an entry
  // that looks like this provider and has a gateway_base_url.
  let found = null;
  const walk = (node) => {
    if (found || !node || typeof node !== 'object') return;
    if (Array.isArray(node)) return node.forEach(walk);
    const url = node.gateway_base_url || node.gatewayBaseUrl;
    if (typeof url === 'string') {
      const label = JSON.stringify(node).toLowerCase();
      if (url.toLowerCase().includes(`/${provider}/`) || new RegExp(`"(provider|name|id|slug|type)":"${provider}`).test(label)) {
        found = url;
        return;
      }
    }
    Object.values(node).forEach(walk);
  };
  walk(json);
  return found;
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
