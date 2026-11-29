// Pinecone: search the Comprehensive Rules by meaning.
//
// Each rule and glossary entry is a document in one index. Pinecone embeds the
// text itself (integrated embedding, llama-text-embed-v2), so there's no
// separate embedding service: we send text, and search with text.
//
// On a Sprite this goes through the Sprites Pinecone connector: no key on the
// machine, and the gateway finds the index's own host for /indexes/<name>/...
// paths. Locally it uses PINECONE_API_KEY from .env.
import { discover } from './gateway.js';

export const INDEX = () => process.env.PINECONE_INDEX || 'mtg-rules';
export const NAMESPACE = 'rules';
const API_VERSION = '2026-07';
const BATCH = 96; // most documents per upsert when Pinecone embeds them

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
  const control = async (path, init) => request(`${(await resolve()).base}${path}`, init);

  // Reads and writes inside the index. Through the connector that's
  // /indexes/<name>/<path>; with a direct key, the index's own host.
  async function data(path, init, timeout) {
    const p = await resolve();
    if (!p.direct) return request(`${p.base}/indexes/${encodeURIComponent(INDEX())}${path}`, init, timeout);
    host ||= (await control(`/indexes/${encodeURIComponent(INDEX())}`)).host;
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

    // One text field, searchable by meaning (embed) and by exact words.
    async createIndex() {
      return control('/indexes', {
        method: 'POST',
        body: JSON.stringify({
          name: INDEX(),
          schema: { fields: { text: { type: 'string', full_text_search: { language: 'en' }, embed: {} } } },
        }),
      });
    },

    // docs: [{ id, rule, text }]. Calls onBatch(done, total) as it goes, and
    // backs off when Pinecone says it's embedding too fast.
    async upsert(docs, onBatch = () => {}) {
      for (let i = 0; i < docs.length; i += BATCH) {
        const documents = docs.slice(i, i + BATCH).map((d) => ({ _id: d.id, text: d.text, rule: d.rule }));
        for (let attempt = 0; ; attempt++) {
          try {
            await data(`/namespaces/${NAMESPACE}/documents/upsert`, { method: 'POST', body: JSON.stringify({ documents }) }, 60_000);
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
      const json = await data(`/namespaces/${NAMESPACE}/documents/search`, {
        method: 'POST',
        body: JSON.stringify({ top_k: k, score_by: [{ type: 'embed', fields: ['text'], query: String(query) }], include_fields: ['text', 'rule'] }),
      });
      return hitsOf(json);
    },
  };
}

// The search response's exact shape isn't pinned down in the docs, so accept
// the shapes Pinecone uses: { matches | documents | hits | result.hits }, with
// fields on the hit itself or under fields / document.
export function hitsOf(json) {
  const list = json.matches || json.documents || json.hits || json.result?.hits || json.data || [];
  return list
    .map((h) => {
      const f = { ...h, ...(h.fields || {}), ...(h.document || {}) };
      return { rule: f.rule || f._id || f.id || '', text: f.text || '', score: f._score ?? f.score ?? null };
    })
    .filter((h) => h.text);
}
