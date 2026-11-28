// Keyword search over the Magic Comprehensive Rules (plain-text file from
// https://magic.wizards.com/en/rules — download with `npm run fetch-rules <url>`).
// Stretch goal: swap this for the Pinecone connector (embeddings + vector search).
import fs from 'node:fs';
import { dataPath } from './store.js';

const STOP = new Set('a an and are as at be by can do does for from how i if in is it of on or the to what when with you your my me does do this that'.split(' '));

export class Rules {
  constructor(file = dataPath('rules.txt')) {
    this.file = file;
    this.entries = [];
    this.load();
  }

  get loaded() {
    return this.entries.length > 0;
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

  search(query, k = 5) {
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
    const top = scored.slice(0, k).map(({ e }) => `${e.id} ${e.text.length > 700 ? `${e.text.slice(0, 699)}…` : e.text}`);
    return top.length ? top.join('\n\n') : `No rules matched "${query}".`;
  }
}
