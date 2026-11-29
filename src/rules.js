// The Magic Comprehensive Rules, for the lookup_rule tool and the coach.
//   • Pinecone (through the Sprites connector) searches them by meaning, so
//     "if I enchant your creature, do I pay extra?" finds 702.21 (ward).
//     Load the index once with `npm run load-rules`.
//   • A keyword search over data/rules.txt is the fallback, and handles exact
//     rule numbers. Download the file with `npm run fetch-rules`.
import fs from 'node:fs';
import { dataPath } from './store.js';

const clip = (t, n = 700) => (t.length > n ? `${t.slice(0, n - 1)}…` : t);
const RULE_NUMBER = /^\s*\d{3}(?:\.\d+[a-z]?)?\.?\s*$/i;

const STOP = new Set('a an and are as at be by can do does for from how i if in is it of on or the to what when with you your my me does do this that'.split(' '));

export class Rules {
  constructor(file = dataPath('rules.txt'), { pinecone = null } = {}) {
    this.file = file;
    this.pinecone = pinecone;
    this.entries = [];
    this.lastSource = null;
    this.warned = false;
    this.load();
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
    const text = fs.readFileSync(this.file, 'utf8').replace(/^﻿/, '').replace(/\r/g, '');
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

  // By meaning through Pinecone when it's set up; otherwise by keyword.
  async search(query, k = 5) {
    const q = String(query || '').trim();
    if (!q) return 'Empty query.';
    if (this.pinecone && !RULE_NUMBER.test(q)) {
      try {
        const hits = await this.pinecone.search(q, k);
        if (hits.length) {
          this.lastSource = 'pinecone';
          return hits.map((h) => clip(h.text)).join('\n\n');
        }
      } catch (e) {
        if (!this.warned) console.log(`[rules] Pinecone search failed, using keyword search: ${e.message.slice(0, 200)}`);
        this.warned = true;
      }
    }
    this.lastSource = this.loaded ? 'keywords' : null;
    return this.keywordSearch(q, k);
  }

  keywordSearch(query, k = 5) {
    if (!this.loaded) {
      return 'The Comprehensive Rules file is not loaded on this Sprite. Answer from your own rules knowledge, and tell the player you are not 100% sure.';
    }
    const terms = String(query)
      .toLowerCase()
      .split(/[^a-z0-9+/'-]+/)
      .filter((w) => w.length > 1 && !STOP.has(w));
    if (!terms.length) return 'Empty query.';
    const scored = [];
    for (const e of this.entries) {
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
