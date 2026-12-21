// The agent loop: send the player's message + a fresh game-state snapshot to
// Claude, run whatever tools it calls against the engine, repeat until it
// replies in plain text.
import { TOOLS, runTool } from './tools.js';
import { systemBlocks } from './prompts.js';

const MAX_STEPS = 18;
const HISTORY = 48; // messages kept in the context window (at least)
const WINDOW_STEP = 24; // the window's start moves this many messages at a time
const MODEL = () => process.env.MODEL || 'claude-sonnet-5-5';
// Sonnet 5.x thinks by default, and thinking counts toward max_tokens, so
// leave plenty of room. Medium effort keeps table speed reasonable.
const MAX_TOKENS = Number(process.env.MAX_TOKENS || 8000);
const EFFORT = () => process.env.EFFORT || 'medium';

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

const isSnapshot = (b) => b.type === 'text' && b.text.trimStart().startsWith('<game_state>');

// Keep the request small, valid and cheap:
// - Only the newest snapshot matters, so older ones are dropped. A snapshot
//   is its own block after the player's words, so dropping it never changes
//   anything before it.
// - Thinking blocks carry a signature bound to everything before them. Ones
//   from earlier turns are dropped (the API doesn't need them); ones from the
//   current turn are kept unchanged, and nothing before them is edited while
//   the turn is in progress (the history window is fixed at the turn start).
// - The window of history moves in steps of WINDOW_STEP messages instead of
//   every turn, so the cached prefix survives for several turns at a time.
// - Cache points (the API allows 4; the system prompt uses one):
//   1. the player's words last turn: everything up to there is the same in
//      this request, so it's read from the cache instead of written again;
//   2. the player's words this turn, for the same reason next turn;
//   3. the end of the request, so each tool step reuses the one before.
export function prepareMessages(messages, { dropAllThinking = false } = {}) {
  let turnStart = -1;
  messages.forEach((m, i) => {
    if (isCleanStart(m)) turnStart = i;
  });
  let start = 0;
  if (turnStart > HISTORY) {
    const base = turnStart - HISTORY;
    start = base - (base % WINDOW_STEP);
    while (start < turnStart && !isCleanStart(messages[start])) start++;
  }
  let msgs = JSON.parse(JSON.stringify(messages.slice(start)));
  const turn = turnStart - start;

  let lastSnapshot = -1;
  msgs.forEach((m, i) => {
    if (isUserText(m) && m.content.some((b) => b.type === 'text' && b.text.includes('<game_state>'))) lastSnapshot = i;
  });
  msgs.forEach((m, i) => {
    if (m.role === 'assistant' && (i < turn || dropAllThinking) && Array.isArray(m.content)) {
      m.content = m.content.filter((b) => b.type !== 'thinking' && b.type !== 'redacted_thinking');
      if (!m.content.length) m.content = [{ type: 'text', text: '…' }];
    }
    if (i === lastSnapshot || m.role !== 'user' || !Array.isArray(m.content)) return;
    m.content = m.content.filter((b) => !isSnapshot(b));
    for (const b of m.content) {
      // Games saved before snapshots had their own block.
      if (b.type === 'text') b.text = b.text.replace(/\n*<game_state>[\s\S]*?<\/game_state>/g, '').trim() || '(earlier message)';
    }
    if (!m.content.length) m.content = [{ type: 'text', text: '(earlier message)' }];
  });
  msgs = mergeRoles(msgs);

  const mark = (m) => {
    if (!m || !Array.isArray(m.content) || !m.content.length) return;
    let k = m.content.findLastIndex((b) => b.type === 'text' && !isSnapshot(b));
    if (k < 0) k = m.content.length - 1;
    m.content[k].cache_control = { type: 'ephemeral' };
  };
  const starts = msgs.map((m, i) => (isCleanStart(m) ? i : -1)).filter((i) => i >= 0);
  if (starts.length > 1) mark(msgs[starts[starts.length - 2]]);
  if (starts.length) mark(msgs[starts[starts.length - 1]]);
  const last = msgs[msgs.length - 1];
  if (last && Array.isArray(last.content) && last.content.length) last.content[last.content.length - 1].cache_control = { type: 'ephemeral' };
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

// onStep is called after every model call + tool round, so the server can
// save progress and the UI can show plays as they happen.
export async function runAgent({ game, cards, rules, profile, llm, onStep }, userText) {
  const s = game.s;
  s.messages.push({
    role: 'user',
    content: [
      { type: 'text', text: userText },
      { type: 'text', text: `<game_state>\n${game.agentSnapshot()}\n</game_state>` },
    ],
  });

  const spoken = [];
  const actions = [];
  // The instructions stay fixed for the whole turn. (Saving a coaching note
  // or ending the game updates the memory section, and the model's thinking
  // is signed against the exact instructions it was written under; changes
  // take effect from the next turn.)
  const system = systemBlocks(s, profile);
  let dropAllThinking = false;
  for (let step = 0; step < MAX_STEPS; step++) {
    const body = {
      model: MODEL(),
      max_tokens: MAX_TOKENS,
      output_config: { effort: EFFORT() },
      system,
      tools: TOOLS,
      messages: prepareMessages(s.messages, { dropAllThinking }),
    };
    if (step === MAX_STEPS - 1) body.tool_choice = { type: 'none' };

    const t0 = Date.now();
    let resp;
    try {
      resp = await llm.create(body);
    } catch (e) {
      // Safety net: if saved thinking is ever rejected, carry on without it.
      if (!/signature/i.test(e.message) || !/thinking/i.test(e.message) || dropAllThinking) throw e;
      console.log('[agent] saved thinking was rejected; retrying this turn without it');
      dropAllThinking = true;
      body.messages = prepareMessages(s.messages, { dropAllThinking });
      resp = await llm.create(body);
    }
    const secs = ((Date.now() - t0) / 1000).toFixed(1);
    // Keep every block exactly as returned (including thinking blocks, which
    // must be passed back unchanged in tool-use loops).
    const content = resp.content || [];
    s.messages.push({ role: 'assistant', content: content.length ? content : [{ type: 'text', text: '…' }] });
    if (resp.stop_reason === 'max_tokens') console.log(`[agent] ⚠ hit max_tokens (${MAX_TOKENS}) — raise MAX_TOKENS in .env if this repeats`);

    // Show what it said right away rather than at the end of the whole turn.
    const said = content.filter((b) => b.type === 'text' && b.text.trim()).map((b) => b.text.trim()).join('\n\n');
    if (said) {
      spoken.push(said);
      s.transcript.push(...splitVoices(said).map((e) => ({ ...e, ts: Date.now() })));
    }

    const uses = content.filter((b) => b.type === 'tool_use');
    console.log(`[agent] step ${step + 1}: ${secs}s${uses.length ? ` → ${uses.map((u) => u.name).join(', ')}` : ' → reply'}${resp.usage ? ` (in ${resp.usage.input_tokens}, cached ${resp.usage.cache_read_input_tokens || 0}, out ${resp.usage.output_tokens})` : ''}`);
    if (!uses.length) {
      await onStep?.();
      break;
    }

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
      if (isError) console.log(`[agent]   ✗ ${u.name} ${JSON.stringify(u.input)} → ${out.slice(0, 200)}`);
      actions.push({ tool: u.name, input: u.input, result: out, error: isError });
      results.push({ type: 'tool_result', tool_use_id: u.id, content: out, ...(isError ? { is_error: true } : {}) });
    }
    s.messages.push({ role: 'user', content: results });
    await onStep?.();
  }

  const entries = splitVoices(spoken.join('\n\n')).map((e) => ({ ...e, ts: Date.now() }));
  return { entries, actions };
}
