// Download the Magic Comprehensive Rules into data/rules.txt.
//   npm run fetch-rules              (finds the newest version on magic.wizards.com/en/rules)
//   npm run fetch-rules -- "<link>"  (a specific .txt link)
import { loadEnv } from '../src/store.js';
loadEnv();
const { downloadRules } = await import('../src/rules-download.js');
const { Rules } = await import('../src/rules.js');

try {
  const { url, kb } = await downloadRules(process.argv[2]);
  const r = new Rules();
  console.log(`✓ Saved ${kb} KB from ${url}`);
  console.log(`  ${r.entries.length} rules and glossary entries.`);
  console.log(`  Optional: npm run load-rules puts them in Pinecone for search by meaning.`);
} catch (e) {
  console.log(`✗ ${e.message}`);
  process.exit(1);
}
