// Pinecone: search the Comprehensive Rules by meaning.
//
// Each rule and glossary entry is a record in one index. Pinecone embeds the
// text itself (integrated embedding, llama-text-embed-v2), so there's no
// separate embedding service: we send text, and search with text. This uses
// the records API (create-for-model, records/upsert, records/search), which
// the Sprites gateway handles; the newer documents API wasn't accepted there.
//
// On a Sprite this goes through the Sprites Pinecone connector: no key on the
// machine, and the gateway finds the index's own host for /indexes/<name>/...
// paths. Locally it uses PINECONE_API_KEY from .env.
import { discover } from './gateway.js';

export const INDEX = () => process.env.PINECONE_INDEX || 'mtg-rules';
export const NAMESPACE = 'rules';
const API_VERSION = '2025-04';
const BATCH = 96; // most records per upsert when Pinecone embeds them

export function makePinecone() {
  let resolved = null;
  let failedAt = 0;
  let host = null; // only needed with a direct key

  async function resolve() {
    if (resolved) return resolved;
    if (process.env.PINECONE_BASE_URL) {
      resolved = { base: process.env.PINECONE_BASE_URL.trim().replace(/\/+$/, ''), headers: {}, via: 'connector' };
    } else if (process.env.PINECONE_API_KEY) {
      resolved = { base: 'https://api.pinecone.io', headers: { 'Api-Key': process.env.PINECONE_API_KEY }, via: 'API key', direct: true };
    } else {
      if (failedAt && Date.now() - failedAt < 60_000) return null;
      try {
        resolved = { base: await discover('pinecone'), headers: {}, via: 'connector' };
      } catch {
        failedAt = Date.now();
        return null;
      }
    }
    return resolved;
  }

  async function request(url, init = {}, timeout = 20_000) {
    const p = await resolve();
    const res = await fetch(url, {
      ...init,
      headers: { 'X-Pinecone-Api-Version': API_VERSION, 'Content-Type': 'application/json', ...p.headers, ...(init.headers || {}) },
      signal: AbortSignal.timeout(timeout),
    });
    const body = await res.text();
    if (!res.ok) {
      const where = `${init.method || 'GET'} ${new URL(url).pathname.replace(/^\/v1\/gateway\/[^/]+\/[^/]+/, '')}`;
      throw Object.assign(new Error(`pinecone returned ${res.status} for ${where}: ${body.slice(0, 300)}`), { status: res.status });
    }
    return body ? JSON.parse(body) : {};
  }

  // Index management (Pinecone's control plane).
  const control = async (path, init, timeout) => request(`${(await resolve()).base}${path}`, init, timeout);

  // Reads and writes inside the index. Through the connector that's
  // /indexes/<name>/<path>; with a direct key, the index's own host.
  async function data(path, init, timeout) {
    const p = await resolve();
    if (!p.direct) return request(`${p.base}/indexes/${encodeURIComponent(INDEX())}${path}`, init, timeout);
    host ||= (await control(`/indexes/${encodeURIComponent(INDEX())}`, {}, timeout)).host;
    return request(`https://${host}${path}`, init, timeout);
  }

  return {
    resolve,
    get via() {
      return resolved?.via || null;
    },

    async listIndexes() {
      const json = await control('/indexes');
      return (json.indexes || json.data || []).map((i) => i.name);
    },

    async describe() {
      return control(`/indexes/${encodeURIComponent(INDEX())}`);
    },

    // An index that embeds the "text" field itself. Free-plan indexes live in
    // AWS us-east-1.
    async createIndex() {
      return control('/indexes/create-for-model', {
        method: 'POST',
        body: JSON.stringify({
          name: INDEX(),
          cloud: 'aws',
          region: 'us-east-1',
          embed: { model: 'llama-text-embed-v2', field_map: { text: 'text' } },
        }),
      });
    },

    // docs: [{ id, rule, text }]. Calls onBatch(done, total) as it goes, and
    // backs off when Pinecone says it's embedding too fast.
    async upsert(docs, onBatch = () => {}) {
      for (let i = 0; i < docs.length; i += BATCH) {
        // One JSON record per line (NDJSON).
        const body = docs.slice(i, i + BATCH).map((d) => JSON.stringify({ _id: d.id, text: d.text, rule: d.rule })).join('\n');
        for (let attempt = 0; ; attempt++) {
          try {
            await data(`/records/namespaces/${NAMESPACE}/upsert`, { method: 'POST', body, headers: { 'Content-Type': 'application/x-ndjson' } }, 60_000);
            break;
          } catch (e) {
            if (e.status !== 429 || attempt >= 6) throw e;
            await new Promise((r) => setTimeout(r, 10_000 * (attempt + 1)));
          }
        }
        onBatch(Math.min(i + BATCH, docs.length), docs.length);
      }
    },

    // Returns [{ rule, text, score }], best first.
    async search(query, k = 5) {
      const json = await data(`/records/namespaces/${NAMESPACE}/search`, {
        method: 'POST',
        body: JSON.stringify({ query: { inputs: { text: String(query) }, top_k: k }, fields: ['text', 'rule'] }),
      }, 2500);
      return hitsOf(json);
    },
  };
}

// Records search answers { result: { hits: [{ _id, _score, fields }] } }; the
// other shapes are accepted too, in case of a different API version.
export function hitsOf(json) {
  const list = json.matches || json.documents || json.hits || json.result?.hits || json.data || [];
  return list
    .map((h) => {
      const f = { ...h, ...(h.fields || {}), ...(h.document || {}) };
      return { rule: f.rule || f._id || f.id || '', text: f.text || '', score: f._score ?? f.score ?? null };
    })
    .filter((h) => h.text);
}
