// Run on the Sprite: `npm run check-llm`
// Confirms the Anthropic connector works and prints what to fix if not.
import { loadEnv } from '../src/store.js';
loadEnv();
const { makeLLM } = await import('../src/llm.js');

const llm = makeLLM();
try {
  const res = await llm.create({
    model: process.env.MODEL || 'claude-sonnet-5-5',
    max_tokens: 2000,
    output_config: { effort: 'low' },
    messages: [{ role: 'user', content: 'Reply with exactly: "Ready to shuffle up."' }],
  });
  console.log(`✓ ${llm.mode}`);
  console.log(`  Claude says: ${res.content?.find((b) => b.type === 'text')?.text ?? `(no text — stop_reason ${res.stop_reason})`}`);
} catch (e) {
  console.error(`✗ ${llm.mode}\n  ${e.message}\n`);
  if (/404/.test(e.message)) console.error('  Hint: if the connector base already ends in /v1, set ANTHROPIC_MESSAGES_PATH=/messages in .env');
  if (/401|403/.test(e.message)) console.error("  Hint: check the connector's Access Configuration lets this Sprite's name (or label) through.");
  if (/model/i.test(e.message)) console.error('  Hint: set MODEL in .env to a model your key can use.');
  console.error('  Debug: curl -s https://api.sprites.dev/v1/gateway/list');
  process.exit(1);
}
