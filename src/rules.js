// The Magic Comprehensive Rules, for the lookup_rule tool.
//   • A keyword search over data/rules.txt, which handles exact rule numbers.
//     The file downloads itself from magic.wizards.com the first time it's
//     needed (or run `npm run fetch-rules`).
//   • With PINECONE_API_KEY set, Pinecone searches them by meaning, so "if I
//     enchant your creature, do I pay extra?" finds 702.21 (ward). Load the
//     index once with `npm run load-rules`.
//   • On Cloudflare the text lives in R2: pass { read() → text|null,
//     write(text) } instead of a file path.
import fs from 'node:fs';
import { ruleTopics } from './rule-topics.js';
import { dataPath } from './store.js';
import { downloadRules, fetchRulesText } from './rules-download.js';

const clip = (t, n = 700) => (t.length > n ? `${t.slice(0, n - 1)}…` : t);
const RULE_NUMBER = /^\s*\d{3}(?:\.\d+[a-z]?)?\.?\s*$/i;

// Prefer the governing subrules over incidental mentions in examples.
// Only use IDs present in the installed edition.
const anchors = new Map([
  ['priority', '117.3b'], ['mana ability', '605.3b'], ['haste', '702.10b'],
  ['mill', '701.17a'], ['scry', '701.22a'], ['surveil', '701.25a'], ['populate', '701.36a'],
  ['discover', '701.57a'], ['flashback', '702.34a'], ['madness', '702.35a'],
  ['morph', '702.37a'], ['megamorph', '702.37b'], ['dredge', '702.52a'],
  ['retrace', '702.81a'], ['unearth', '702.84a'], ['exploit', '702.110a'],
  ['escape', '702.138a'], ['encore', '702.141a'], ['foretell', '702.143a'],
  ['blink', '400.7'], ['landfall', '603.6a'],
  ['ward', '702.21a'], ['storied', '702.195a'], ['enduring story', '702.195a'],
  ['hone', '122.1j'], ['commander damage', '903.10a'], ['trample', '702.19b'],
  ['deathtouch', '702.2c'], ['lifelink', '702.15b'], ['toxic', '702.164a'],
]);

const STOP = new Set('a an and are as at be by can do does for from how i if in is it of on or the to what when with you your my me does do this that'.split(' '));

export class Rules {
  constructor(source = dataPath('rules.txt'), { pinecone = null } = {}) {
    if (typeof source === 'string') this.file = source;
    else this.source = source;
    this.pinecone = pinecone;
    this.entries = [];
    this.lastSource = null;
    this.warned = false;
    this.results = new Map();
    if (this.file) this.load();
  }

  get loaded() {
    return this.entries.length > 0;
  }

  // One document per rule and glossary entry, for Pinecone. A subrule carries
  // its parent's title ("702.21a (Ward) …") so it's findable by topic.
  documents() {
    const byId = new Map(this.entries.map((e) => [e.id, e]));
    const hasSubrules = new Set(this.entries.map((e) => e.id.replace(/[a-z]$/, '')).filter((id, i) => id !== this.entries[i].id));
    // A bare title ("702.21 Ward") says nothing on its own; its subrules carry it.
    const titleOnly = (e) => hasSubrules.has(e.id) && e.text.length <= 80;
    return this.entries.filter((e) => !titleOnly(e)).map((e) => {
      if (e.id.startsWith('Glossary: ')) {
        const term = e.id.slice('Glossary: '.length);
        return { id: `glossary-${term.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}`, rule: `Glossary: ${term}`, text: `Glossary: ${term}. ${e.text}` };
      }
      const parent = byId.get(e.id.replace(/[a-z]$/, ''));
      const title = parent && parent !== e && parent.text.length <= 80 ? ` (${parent.text.replace(/\.$/, '')})` : '';
      return { id: e.id, rule: e.id, text: `${e.id}${title} ${e.text}` };
    });
  }

  load() {
    if (!fs.existsSync(this.file)) return;
    this.parse(fs.readFileSync(this.file, 'utf8'));
  }

  parse(raw) {
    this.entries = [];
    const text = String(raw).replace(/^﻿/, '').replace(/\r/g, '');
    const lines = text.split('\n');
    let current = null;
    let glossary = false;
    let seenTocGlossary = false;
    for (const line of lines) {
      const t = line.trim();
      if (t === 'Glossary') {
        // The table of contents lists "Glossary" once before the real one.
        if (seenTocGlossary) glossary = true;
        seenTocGlossary = true;
        current = null;
        continue;
      }
      if (t === 'Credits' && glossary) break;
      if (!glossary) {
        const m = t.match(/^(\d{3}\.\d+[a-z]?)\.?\s+(.*)$/);
        if (m) {
          current = { id: m[1], text: m[2] };
          this.entries.push(current);
        } else if (current && t && !/^\d{3}\.\s/.test(t)) {
          current.text += ` ${t}`;
        } else {
          current = null;
        }
      } else if (!t) {
        current = null;
      } else if (!current) {
        current = { id: `Glossary: ${t}`, text: '' };
        this.entries.push(current);
      } else {
        current.text += `${current.text ? ' ' : ''}${t}`;
      }
    }
  }

  // The first search loads the rules from storage, or downloads them if
  // they aren't stored yet.
  async ensure() {
    if (this.loaded || Date.now() < this.retryAfter) return;
    this.loading ??= this.loadSource().finally(() => { this.loading = null; });
    await this.loading;
  }

  async loadSource() {
    try {
      if (this.source) {
        const stored = await this.source.read();
        if (stored) return this.parse(stored);
        if (process.env.RULES_OFFLINE) return;
        const { text } = await fetchRulesText();
        this.parse(text);
        await this.source.write(text);
        return;
      }
      if (process.env.RULES_OFFLINE) return;
      await downloadRules();
      this.load();
    } catch (e) {
      this.retryAfter = Date.now() + 60000;
      console.error(`[rules] couldn't load the Comprehensive Rules: ${e.message}`);
    }
  }

  // By meaning through Pinecone when it's set up; otherwise by keyword.
  async search(query, k = 5) {
    const q = String(query || '').trim();
    if (!q) return 'Empty query.';
    const safe = ruleTopics(q).slice(0, 4).join(' ');
    if (this.pinecone && safe && !RULE_NUMBER.test(q)) {
      try {
        const key = k + ':' + safe;
        const cached = this.results.get(key);
        let hits = cached?.until > Date.now() ? cached.hits : null;
        if (!hits) {
          hits = await this.pinecone.search(safe, k);
          if (hits.length) {
            if (this.results.size >= 100) this.results.delete(this.results.keys().next().value);
            this.results.set(key, { hits, until: Date.now() + 300000 });
          }
        }
        if (hits.length) {
          // Similarity can rank all hits under just one of two interacting
          // mechanics. Reserve space for the governing subrules in that case.
          const ids = new Set(ruleTopics(safe).map(t => anchors.get(t)).filter(Boolean));
          const pinned = [];
          if (ids.size > 0) {
            if ([...ids].some(id => !hits.some(hit => hit.rule === id))) await this.ensure();
            for (const id of ids) {
              const match = hits.find(hit => hit.rule === id);
              if (match) {
                pinned.push(match);
                continue;
              }
              const local = this.entries.find(e => e.id === id);
              if (local) pinned.push({ rule: id, text: `${id} ${local.text}` });
            }
          }
          this.lastSource = 'pinecone';
          const other = hits.filter(hit => !pinned.some(p => p.rule === hit.rule));
          return [...pinned, ...other].slice(0, k).map(h => clip(h.text)).join('\n\n');
        }
      } catch (e) {
        if (!this.warned) console.error(`[rules] Pinecone search failed, using keyword search: ${e.message.slice(0, 200)}`);
        this.warned = true;
      }
    }
    await this.ensure();
    this.lastSource = this.loaded ? 'keywords' : null;
    return this.keywordSearch(q, k);
  }

  keywordSearch(query, k = 5) {
    if (!this.loaded) {
      return "The Comprehensive Rules couldn't be loaded (no data/rules.txt, and the download failed). Answer from your own rules knowledge, and tell the player you're not 100% sure.";
    }
    if (RULE_NUMBER.test(query)) {
      const id = query.trim().toLowerCase().replace(/\.$/, '');
      const exact = this.entries.find(e => e.id === id);
      if (exact && /[a-z]$/.test(id)) return clip(`${exact.id} ${exact.text}`);
    }
    const terms = String(query)
      .toLowerCase()
      .split(/[^a-z0-9+/'-]+/)
      .filter((w) => w.length > 1 && !STOP.has(w));
    if (!terms.length) return 'Empty query.';
    const preferred = new Set(ruleTopics(query).map(topic => anchors.get(topic)).filter(Boolean));
    const scored = [];
    for (const e of this.entries) {
      if (preferred.has(e.id)) {
        scored.push({ e, score: 1000 });
        continue;
      }
      const hay = `${e.id} ${e.text}`.toLowerCase();
      let score = 0;
      let hits = 0;
      for (const term of terms) {
        const n = hay.split(term).length - 1;
        if (n) {
          hits++;
          score += 1 + Math.log(n);
        }
        if (e.id.toLowerCase().includes(term)) score += 3;
      }
      if (hits) scored.push({ e, score: score * (hits / terms.length) ** 2 });
    }
    scored.sort((a, b) => b.score - a.score);
    const top = scored.slice(0, k).map(({ e }) => clip(`${e.id} ${e.text}`));
    return top.length ? top.join('\n\n') : `No rules matched "${query}".`;
  }
}
