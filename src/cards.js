// Card data from Scryfall (https://scryfall.com/docs/api), cached so each card
// is fetched once, ever: in data/cards.json under Node, or in the database on
// Cloudflare (pass a backing store: { load(keys) → {key: card}, save(cards) }).
// Lookups are synchronous from memory; ensure()/lookup() fill memory first.
// Scryfall asks for a User-Agent + Accept header and <10 requests/second.
import { dataPath, readJSON, writeJSON } from './store.js';

const API = 'https://api.scryfall.com';
const HEADERS = {
  'User-Agent': 'mtg-coach/0.1 (Fly.io Hacksgiving project)',
  Accept: 'application/json',
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function summarize(c) {
  const faces = c.card_faces?.map((f) => ({
    name: f.name,
    mana_cost: f.mana_cost || '',
    type_line: f.type_line || '',
    oracle_text: f.oracle_text || '',
    power: f.power,
    toughness: f.toughness,
    loyalty: f.loyalty,
  }));
  return {
    name: c.name,
    mana_cost: c.mana_cost ?? faces?.[0]?.mana_cost ?? '',
    cmc: c.cmc ?? 0,
    type_line: c.type_line || faces?.map((f) => f.type_line).join(' // ') || '',
    oracle_text: c.oracle_text ?? '',
    power: c.power,
    toughness: c.toughness,
    loyalty: c.loyalty,
    colors: c.colors,
    color_identity: c.color_identity || [],
    keywords: c.keywords || [],
    faces: faces && faces.length > 1 ? faces : undefined,
    scryfall_uri: c.scryfall_uri,
    // Card image hosted by Scryfall (front face for double-faced cards).
    image: c.image_uris?.normal || c.card_faces?.[0]?.image_uris?.normal || null,
  };
}

function faceText(f) {
  const pt = f.power !== undefined ? ` (${f.power}/${f.toughness})` : f.loyalty !== undefined ? ` (loyalty ${f.loyalty})` : '';
  const cost = f.mana_cost ? `${f.mana_cost} ` : '';
  const text = (f.oracle_text || '').replace(/\n/g, ' ');
  return `${cost}${f.type_line}${pt}${text ? ` — ${text}` : ''}`;
}

export class CardDB {
  constructor(source = dataPath('cards.json')) {
    if (typeof source === 'string') {
      this.file = source;
      this.cards = readJSON(source, {});
    } else {
      this.backing = source;
      this.cards = {};
      this.dirty = new Set();
      this.checked = new Set(); // keys already looked for in the backing store
    }
    this.offline = !!process.env.CARDS_OFFLINE;
  }

  // Bring cards the backing store has into memory (no-op for the file cache).
  async preload(names) {
    if (!this.backing) return;
    const keys = [...new Set(names.filter(Boolean).flatMap((n) => [this.key(n), this.key(String(n).split(' // ')[0])]))].filter((k) => !this.cards[k] && !this.checked.has(k));
    if (!keys.length) return;
    for (const k of keys) this.checked.add(k);
    const found = await this.backing.load(keys);
    for (const [k, c] of Object.entries(found || {})) this.cards[k] ??= c;
  }

  key(name) {
    return String(name).toLowerCase().trim();
  }

  get(name) {
    if (!name) return null;
    return this.cards[this.key(name)] || this.cards[this.key(String(name).split(' // ')[0])] || null;
  }

  put(card) {
    const s = summarize(card);
    this.cards[this.key(s.name)] = s;
    this.dirty?.add(this.key(s.name));
    for (const f of s.faces || []) {
      if (this.cards[this.key(f.name)]) continue;
      this.cards[this.key(f.name)] = s;
      this.dirty?.add(this.key(f.name));
    }
    return s;
  }

  async save() {
    if (!this.backing) return writeJSON(this.file, this.cards);
    if (!this.dirty.size) return;
    const batch = {};
    for (const k of this.dirty) batch[k] = this.cards[k];
    this.dirty.clear();
    await this.backing.save(batch);
  }

  // Fetch every card we don't have yet, 75 per request (Scryfall's limit).
  async ensure(names) {
    const unique = [...new Set(names.filter(Boolean))];
    await this.preload(unique);
    const missing = unique.filter((n) => !this.get(n));
    // Entries cached before images were added get quietly refreshed.
    const stale = unique.filter((n) => this.get(n) && this.get(n).image === undefined);
    if (this.offline) return { notFound: missing };
    if (!missing.length && !stale.length) return { notFound: [] };
    const notFound = [];
    const want = [...missing, ...stale];
    for (let i = 0; i < want.length; i += 75) {
      const chunk = want.slice(i, i + 75);
      try {
        const res = await fetch(`${API}/cards/collection`, {
          method: 'POST',
          headers: { ...HEADERS, 'Content-Type': 'application/json' },
          body: JSON.stringify({ identifiers: chunk.map((name) => ({ name })) }),
        });
        if (!res.ok) throw new Error(`Scryfall returned ${res.status}`);
        const json = await res.json();
        for (const c of json.data || []) this.put(c);
        for (const nf of json.not_found || []) if (missing.includes(nf.name)) notFound.push(nf.name);
      } catch (e) {
        console.warn('[cards] batch lookup failed:', e.message);
        notFound.push(...chunk.filter((n) => !this.get(n)));
      }
      await sleep(120);
    }
    await this.save();
    return { notFound };
  }

  // Single lookup with fuzzy matching, for cards the player mentions mid-game.
  async lookup(name) {
    await this.preload([name]);
    const hit = this.get(name);
    if ((hit && hit.image !== undefined) || this.offline) return hit;
    if (hit) {
      await this.ensure([hit.name]);
      return this.get(name);
    }
    try {
      const res = await fetch(`${API}/cards/named?fuzzy=${encodeURIComponent(name)}`, { headers: HEADERS });
      if (!res.ok) return null;
      const s = this.put(await res.json());
      await this.save();
      return s;
    } catch {
      return null;
    }
  }

  // One-line rules text for prompts: "{1} Artifact — {T}: Add {C}{C}."
  text(name, max = 260) {
    const c = this.get(name);
    if (!c) return '';
    const t = c.faces ? c.faces.map(faceText).join(' // ') : faceText(c);
    return t.length > max ? `${t.slice(0, max - 1)}…` : t;
  }

  image(name) {
    return this.get(name)?.image || null;
  }

  // Full rules text, one ability per line ("//" between the faces of a
  // double-faced card), and Scryfall's keyword list ("Flying", "Ward"…).
  oracle(name) {
    const c = this.get(name);
    if (!c) return '';
    return c.faces ? c.faces.map((f) => f.oracle_text).filter(Boolean).join('\n//\n') : c.oracle_text || '';
  }

  keywords(name) {
    return this.get(name)?.keywords || [];
  }

  // Printed power/toughness/loyalty of the front face (strings, e.g. "3", "*").
  stats(name) {
    const c = this.get(name);
    const f = c?.faces?.[0] || c;
    return f ? { power: f.power, toughness: f.toughness, loyalty: f.loyalty } : {};
  }

  typeLine(name) {
    return this.get(name)?.type_line?.toLowerCase() ?? null;
  }

  // true / false when known, null when the card isn't in the cache.
  isType(name, type) {
    const t = this.typeLine(name);
    if (t === null) return null;
    return t.split('//')[0].includes(type);
  }
}
