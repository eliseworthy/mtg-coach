// Download the Magic Comprehensive Rules (plain text) for the lookup_rule tool.
// Get the current .txt link from https://magic.wizards.com/en/rules, then:
//   npm run fetch-rules -- "https://media.wizards.com/.../MagicCompRules 2026xxxx.txt"
import fs from 'node:fs';
import { dataPath } from '../src/store.js';

const url = process.argv[2];
if (!url) {
  console.error('Usage: npm run fetch-rules -- <url of the Comprehensive Rules .txt from https://magic.wizards.com/en/rules>');
  process.exit(1);
}
const res = await fetch(url);
if (!res.ok) {
  console.error(`Download failed: ${res.status}`);
  process.exit(1);
}
const text = await res.text();
fs.mkdirSync(dataPath(), { recursive: true });
fs.writeFileSync(dataPath('rules.txt'), text);
const { Rules } = await import('../src/rules.js');
const r = new Rules();
console.log(`Saved ${(text.length / 1024).toFixed(0)} KB, ${r.entries.length} rules/glossary entries. Restart the app to load them.`);
console.log(r.search('commander damage', 1).slice(0, 300));
