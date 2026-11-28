// The agent loop: send the player's message + a fresh game-state snapshot to
// Claude, run whatever tools it calls against the engine, repeat until it
// replies in plain text.
import { TOOLS, runTool } from './tools.js';
import { systemBlocks } from './prompts.js';

const MAX_STEPS = 18;
const HISTORY = 48; // messages kept in the context window
const MODEL = () => process.env.MODEL || 'claude-sonnet-5-5';

function isUserText(m) {
  return m.role === 'user' && Array.isArray(m.content) && m.content.some((b) => b.type === 'text');
}

// A safe place to cut history: a player message with no tool results in it.
function isCleanStart(m) {
  return isUserText(m) && !m.content.some((b) => b.type === 'tool_result');
}

// After an API error the history can end up with two user turns in a row.
// Merge same-role neighbours so the request is always well-formed.
function mergeRoles(msgs) {
  const out = [];
  for (const m of msgs) {
    const prev = out[out.length - 1];
    if (prev && prev.role === m.role) prev.content = [...prev.content, ...m.content];
    else out.push(m);
  }
  return out;
}

// Keep the request small: drop old snapshots (only the newest matters),
// trim old turns at a clean boundary, and add a cache breakpoint at the end.
export function prepareMessages(messages) {
  let msgs = messages;
  if (msgs.length > HISTORY) {
    let start = msgs.length - HISTORY;
    while (start < msgs.length && !isCleanStart(msgs[start])) start++;
    msgs = msgs.slice(start);
  }
  msgs = mergeRoles(JSON.parse(JSON.stringify(msgs)));
  let lastSnapshot = -1;
  msgs.forEach((m, i) => {
    if (isUserText(m) && m.content.some((b) => b.type === 'text' && b.text.includes('<game_state>'))) lastSnapshot = i;
  });
  msgs.forEach((m, i) => {
    if (i === lastSnapshot || m.role !== 'user' || !Array.isArray(m.content)) return;
    for (const b of m.content) {
      if (b.type === 'text') b.text = b.text.replace(/\n*<game_state>[\s\S]*?<\/game_state>/g, '').trim() || '(earlier message)';
    }
  });
  const last = msgs[msgs.length - 1];
  if (last && Array.isArray(last.content) && last.content.length) {
    last.content[last.content.length - 1].cache_control = { type: 'ephemeral' };
  }
  return msgs;
}

// Split the model's words into opponent table talk and <coach> notes.
export function splitVoices(text) {
  const out = [];
  const re = /<coach>([\s\S]*?)<\/coach>/gi;
  let idx = 0;
  let m;
  while ((m = re.exec(text))) {
    const before = text.slice(idx, m.index).trim();
    if (before) out.push({ role: 'opponent', text: before });
    if (m[1].trim()) out.push({ role: 'coach', text: m[1].trim() });
    idx = re.lastIndex;
  }
  const rest = text.slice(idx).replace(/<\/?coach>/gi, '').trim();
  if (rest) out.push({ role: 'opponent', text: rest });
  return out;
}

export async function runAgent({ game, cards, rules, profile, llm }, userText) {
  const s = game.s;
  s.messages.push({
    role: 'user',
    content: [{ type: 'text', text: `${userText}\n\n<game_state>\n${game.agentSnapshot()}\n</game_state>` }],
  });

  const spoken = [];
  const actions = [];
  for (let step = 0; step < MAX_STEPS; step++) {
    const body = {
      model: MODEL(),
      max_tokens: 2000,
      system: systemBlocks(s, profile),
      tools: TOOLS,
      messages: prepareMessages(s.messages),
    };
    if (step === MAX_STEPS - 1) body.tool_choice = { type: 'none' };

    const resp = await llm.create(body);
    const content = (resp.content || []).filter((b) => b.type === 'text' || b.type === 'tool_use');
    s.messages.push({ role: 'assistant', content: content.length ? content : [{ type: 'text', text: '…' }] });
    for (const b of content) if (b.type === 'text' && b.text.trim()) spoken.push(b.text.trim());

    const uses = content.filter((b) => b.type === 'tool_use');
    if (!uses.length) break;

    const results = [];
    for (const u of uses) {
      let out;
      let isError = false;
      try {
        out = String(await runTool({ game, cards, rules, profile }, u.name, u.input || {}));
      } catch (e) {
        out = `Error: ${e.message}`;
        isError = true;
      }
      actions.push({ tool: u.name, input: u.input, result: out, error: isError });
      results.push({ type: 'tool_result', tool_use_id: u.id, content: out, ...(isError ? { is_error: true } : {}) });
    }
    s.messages.push({ role: 'user', content: results });
  }

  const entries = splitVoices(spoken.join('\n\n')).map((e) => ({ ...e, ts: Date.now() }));
  s.transcript.push(...entries);
  return { entries, actions };
}
