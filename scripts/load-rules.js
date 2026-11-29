// Put the Comprehensive Rules in Pinecone, so Riker and the coach can search
// them by meaning.
//   npm run load-rules    create the index if needed, upload every rule, test it
//   npm run check-rules   just test: a few rules questions and what comes back
import { loadEnv } from '../src/store.js';
loadEnv();
const { makePinecone, INDEX } = await import('../src/pinecone.js');
const { Rules } = await import('../src/rules.js');
const { downloadRules } = await import('../src/rules-download.js');

const checkOnly = process.argv.includes('--check');
const pc = makePinecone();
const fail = async (msg) => {
  console.log(`✗ ${msg}`);
  if (!process.env.PINECONE_API_KEY) {
    const { gatewayList, summarize } = await import('../src/gateway.js');
    try {
      const items = summarize(await gatewayList());
      console.log('\nConnectors this Sprite can see:');
      for (const i of items) console.log(`   ${i.connected ? '✓ connected  ' : '· not set up '} ${i.name}  ${i.url}`);
    } catch {}
  }
  process.exit(1);
};

if (!(await pc.resolve())) await fail('Pinecone is not set up (add a Pinecone connector with Name Prefix "mtg-", or PINECONE_API_KEY in .env for local use).');
console.log(`✓ Pinecone found (${pc.via})`);

let names;
try {
  names = await pc.listIndexes();
} catch (e) {
  await fail(`Couldn't list indexes: ${e.message}`);
}
console.log(`  indexes: ${names.join(', ') || '(none yet)'}`);

const SAMPLES = [
  'does ward trigger when my opponent puts an aura on my creature',
  'how much damage from one commander makes a player lose',
  'deathtouch and trample: how much damage must go to the blocker',
];
async function sample() {
  for (const q of SAMPLES) {
    const hits = await pc.search(q, 2);
    console.log(`\n  "${q}"`);
    if (!hits.length) console.log('     (nothing yet: indexing takes a minute after loading)');
    for (const h of hits) console.log(`     ${h.score != null ? h.score.toFixed(2) : '    '}  ${h.text.slice(0, 110)}${h.text.length > 110 ? '…' : ''}`);
  }
}

if (checkOnly) {
  if (!names.includes(INDEX())) await fail(`No "${INDEX()}" index yet. Run: npm run load-rules`);
  try {
    await sample();
    console.log('\n✓ Rules search works.');
  } catch (e) {
    await fail(`Search failed: ${e.message}`);
  }
  process.exit(0);
}

// 1. The rules text.
let rules = new Rules();
if (!rules.loaded) {
  console.log('  Downloading the Comprehensive Rules…');
  try {
    const { url } = await downloadRules();
    console.log(`  ✓ ${url}`);
  } catch (e) {
    await fail(e.message);
  }
  rules = new Rules();
}
const docs = rules.documents();
console.log(`✓ ${docs.length} rules and glossary entries to upload`);

// 2. The index: Pinecone embeds the text itself.
if (!names.includes(INDEX())) {
  console.log(`  Creating the "${INDEX()}" index…`);
  try {
    await pc.createIndex();
  } catch (e) {
    await fail(`Couldn't create the index: ${e.message}

  You can create it on the Pinecone website instead, then run npm run load-rules again:
    app.pinecone.io → Indexes → Create index
    Name: ${INDEX()}
    Configuration: pick the llama-text-embed-v2 model (Pinecone embeds the text for you)
    Field map / text field: text
    Cloud: AWS, region us-east-1 (the free plan's region)`);
  }
}
for (let i = 0; ; i++) {
  const d = await pc.describe().catch(() => null);
  if (d?.status?.ready || /ready/i.test(d?.status?.state || '')) break;
  if (i >= 60) await fail(`The index isn't ready after 3 minutes (status: ${JSON.stringify(d?.status)}).`);
  if (i === 0) console.log('  Waiting for the index to be ready…');
  await new Promise((r) => setTimeout(r, 3000));
}
console.log(`✓ Index "${INDEX()}" is ready`);

// 3. Upload, about 96 rules per request.
const t0 = Date.now();
try {
  await pc.upsert(docs, (done, total) => process.stdout.write(`\r  uploading… ${done}/${total}`));
} catch (e) {
  console.log('');
  await fail(`Upload failed: ${e.message}`);
}
console.log(`\n✓ Uploaded in ${Math.round((Date.now() - t0) / 1000)}s. Pinecone indexes in the background; testing in 20 seconds…`);
await new Promise((r) => setTimeout(r, Number(process.env.RULES_SETTLE_MS ?? 20_000)));
try {
  await sample();
} catch (e) {
  await fail(`Search failed: ${e.message}`);
}
console.log('\n✓ Done. Restart the app: sprite-env services restart mtg-coach');
