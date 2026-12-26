// The private coach: one model call per question, with the player's hand and
// the public table. It has its own short history (s.coachMessages), separate
// from the opponent's (s.messages), so the opponent never sees the hand.
import { coachSystem } from './prompts.js';
import { prepareMessages } from './agent.js';

const MODEL = () => process.env.COACH_MODEL || process.env.MODEL || 'claude-sonnet-5-5';
// Comparing lines takes real thought, and thinking tokens count toward
// max_tokens, so give the coach a big budget.
const MAX_TOKENS = Number(process.env.COACH_MAX_TOKENS || 12000);
const EFFORT = () => process.env.COACH_EFFORT || 'high';
const HISTORY = 12;

// Last few exchanges, always starting with a player turn.
function recent(msgs) {
  const out = msgs.slice(-HISTORY);
  while (out.length && out[0].role !== 'user') out.shift();
  return out;
}

const REF = /\n*<rules_reference>[\s\S]*?<\/rules_reference>/g;

// The rules most relevant to a question the player asked (Pinecone, or keyword
// search). Empty for "what should I do?" or when no rules are available.
async function rulesFor(rules, question) {
  if (!rules || !question) return '';
  try {
    const found = await rules.search(question, 4);
    return rules.lastSource ? `\n\n<rules_reference>\n${found}\n</rules_reference>` : '';
  } catch {
    return '';
  }
}

// rulesQuery: what the player actually typed or said, to look up rules for.
export async function askCoach({ game, profile, llm, rules }, question, { rulesQuery } = {}) {
  const s = game.s;
  s.coachMessages ||= [];
  const asked = question?.trim();
  const q = asked || 'What are my best options right now? Compare the alternatives and recommend one.';
  // Only the latest question keeps its rules reference, to keep the history short.
  for (const m of s.coachMessages) {
    if (m.role === 'user') for (const b of m.content) if (b.type === 'text') b.text = b.text.replace(REF, '');
  }
  const ref = await rulesFor(rules, rulesQuery?.trim());
  // Only commit a complete question/answer pair after the provider succeeds.
  const questionMessage = {
    role: 'user',
    content: [{ type: 'text', text: `${q}${ref}\n\n<game_state>\n${game.coachSnapshot()}\n</game_state>` }],
  };
  const t0 = Date.now();
  const resp = await llm.create({
    model: MODEL(),
    max_tokens: MAX_TOKENS,
    output_config: { effort: EFFORT() },
    system: coachSystem(s, profile),
    messages: prepareMessages(recent([...s.coachMessages, questionMessage])),
  });
  const text = (resp.content || [])
    .filter((b) => b.type === 'text')
    .map((b) => b.text.trim())
    .join('\n\n')
    .replace(/<\/?coach>/gi, '')
    .trim();
  const u = resp.usage || {};
  console.log(`[coach] ${((Date.now() - t0) / 1000).toFixed(1)}s · stop: ${resp.stop_reason} · out ${u.output_tokens ?? '?'} tokens · blocks: ${(resp.content || []).map((b) => b.type).join(',')}`);
  if (!text) {
    const why = resp.stop_reason === 'max_tokens' ? `it ran out of room while thinking (max_tokens ${MAX_TOKENS}; set COACH_MAX_TOKENS higher in .env)` : `the model stopped with "${resp.stop_reason}"`;
    s.transcript.push({ role: 'system', text: `The coach came back empty: ${why}. Try again.`, ts: Date.now() });
    return '';
  }
  s.coachMessages.push(questionMessage, { role: 'assistant', content: [{ type: 'text', text }] });
  if (s.coachMessages.length > 40) s.coachMessages.splice(0, s.coachMessages.length - 40);
  s.transcript.push({ role: 'coach', private: true, text, ts: Date.now() });
  return text;
}
