// The agent loop: send the player's message + a fresh game-state snapshot to
// Claude, run whatever tools it calls against the engine, repeat until it
// replies in plain text.
import { publicPermanents, reference } from './rule-topics.js';
import { TOOLS, runTool } from './tools.js';
import { expectedPlays, missingPlays, typedSequence, passesPriority, splitLandPass, declaredPart } from './play-intent.js';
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
    if ((lastSnapshot >= 0 && i >= lastSnapshot) || m.role !== 'user' || !Array.isArray(m.content)) return;
    m.content = m.content.filter((b) => !isSnapshot(b) && !(b.type === 'text' && b.text.trimStart().startsWith('<rules_reference>')));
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

// Resolve only explicit, present-tense land plays. Other sources, corrections,
// questions and uncertain names still go through the normal tool conversation.
function recordLandPlay(game, text) {
  const { s, cards } = game;
  const prefix = s.playerName + ': ';
  if (s.over || s.active !== 'human' || !text.startsWith(prefix)) return null;
  // Strip opening announcements only, never arbitrary preceding sentences.
  const message = text.slice(prefix.length).trim()
    .replace(/^(?:(?:ok(?:ay)?|alright|all right|so|(?:i )?keep(?: my hand)?|turn (?:one|1))\b[.,!:]?\s+)*/i, '');
  const [sentence] = message.split(/[.!\n]/);
  if (sentence.includes('?')) return null;
  // Preserve commas in card names and reject lists of opening-hand cards.
  // A land followed by a named attacker, or a cast-and-equip sequence.
  const sequence = sentence.match(/^([^,]+?)(?:\s+and\s+[^,]+?\s+(?:attacks|swings)\b|,\s*[^,]+,\s*equip(?:ped)?\b)/i);
  const [clause] = sequence ? [sequence[1]] : sentence.split(/(?:,\s*|\s+)(?:(?:and |then )?(?:your turn|(?:i )?(?:pass|cast|tap|equip|attack|move|swing))|(?:and )?then)\b/i);
  const restated = /^i played\s+/i.test(clause);
  const announcement = clause.trim().replace(/^i played\s+/i, 'I play ').replace(/\s+out$/i, '').replace(/^(?:(?:i(?:['’]ll| will)? )?(?:play|drop)|i['’]m playing)\s+/i, '');
  const play = announcement.match(/^(?:(?:an?|my)\s+)?(?:basic\s+)?(.+?)(?:\s+(untapped|tapped))?$/i);
  if (!play) return null;
  const raw = play[1].trim();
  const card = cards?.get(raw);
  const name = card?.name || raw;
  if (name.toLowerCase() !== raw.toLowerCase() || !game.isLand({ name })) return null;

  // A restatement after a missed pass must not take another card from hand.
  const previous = s.lastLandPlay;
  if (previous?.turn === s.turn && previous.name.toLowerCase() === name.toLowerCase() &&
      s.human.battlefield.some(c => c.id === previous.id)) return previous;
  // Past tense alone never creates a new land.
  if (restated) return null;
  const explicit = Boolean(play[2]);
  const tapped = explicit ? play[2].toLowerCase() === 'tapped' : undefined;
  game.playerPermanent({ action: 'add', name, from: 'hand', tapped });
  const land = s.human.battlefield.at(-1);
  s.lastLandPlay = { turn:s.turn, id:land.id, name, explicit };
  return s.lastLandPlay;
}

// Authorization comes from the player's own words, never the model's proposed actions.
function declaresAttack(message) {
  return message.split(/[.!\n]/).some(part =>
    /\b(?:attack|attacks|attacking|swing|swings|swinging|send in)\b/i.test(part) &&
    !/\?|\b(?:if|would|could|should|can|before|after|why|when|without|no|not|never|don['’]t|didn['’]t)\b/i.test(part));
}

// A rules question is not a pass, even without punctuation in dictation.
// Keep explicit requests ("can you add ...") and multi-action plays actionable.
function askingAboutPlay(message) {
  if (/\bcan you (?:add|record|fix|move|update|put|equip|remove)\b/i.test(message)) return false;
  if (/^(?:i (?:play|cast|equip|attack|swing)\b|i['’]ll (?:play|cast|attack|swing)\b)[^?]*[.!]\s+/i.test(message)) return false;
  return /\?|^(?:wait\b|why |what |when |where |how |is |does |did |would |should |could |can |if )|\bbut (?:can|is|does|would|could) /i.test(message);
}

// onStep is called after every model call + tool round, so the server can
// save progress and the UI can show plays as they happen.
export async function runAgent({ game, cards, rules, profile, llm, onStep }, userText) {
  const s = game.s;
  const prefix = s.playerName + ': ';
  const message = userText.startsWith(prefix) ? userText.slice(prefix.length).split('\n\n')[0].trim() : '';
  const question = declaredPart(message);
  const readOnly = askingAboutPlay(question);
  const pending = s.stack?.at(-1);
  const responseTo = pending?.waiting ? pending.card.id : null;
  let resolvingResponse = false;
  const lastOpponent = s.transcript.findLast(t => t.role === 'opponent')?.text;
  const passes = pending && passesPriority(message, lastOpponent);
  if (!s.over && question && !readOnly) {
    if (s.combat) s.combat.waiting = false;
    if (pending && passes) pending.waiting = false;
  }
  const sequence = !readOnly && s.active === 'human' ? typedSequence(question,game) : [];
  const sequenceLand = sequence.length && game.isLand({name:sequence[0]});
  const handoff = splitLandPass(message);
  const landText = sequenceLand ? sequence[0] : handoff || question;
  const land = readOnly || s.stack?.length || s.combat?.waiting || !landText ? null : recordLandPlay(game, prefix+landText);
  // Only advance automatically for an unambiguous basic-land-and-pass.
  // A land with triggers or additional plays still needs the normal turn loop.
  const simpleBoard = land && !s.human.battlefield.concat(s.agent.battlefield).some(c =>
    /\blandfall\b|whenever .*land .*enters|at the beginning of .*end step/i.test(c.tokenText || game.cards?.oracle(c.name) || ''));
  const landPass = simpleBoard && !s.combat && handoff;
  const started = landPass ? game.startTurn() : null;
  const attackDeclared = declaresAttack(question);
  const namedAttack = attackDeclared && question.match(/(?:attack|swing)\s+(?:at you\s+)?with\s+([^,.!]+)[.!]*$/i);
  const attacker = namedAttack && s.human.battlefield.filter(c =>
    game.isCreature(c) && c.name.toLowerCase().startsWith(namedAttack[1].trim().toLowerCase()));
  const sick = attacker?.length === 1 && game.isSick(attacker[0]) ? attacker[0] : null;
  const against = question.match(/\b(?:against|targeting)\s+([^,.!?]+?)(?:[.!]|$)/i)?.[1]?.trim();
  const candidates = against ? s.agent.battlefield.filter(c =>
    c.name.toLowerCase().startsWith(against.toLowerCase())) : [];
  const announcedTarget = candidates.length === 1 ? candidates[0].id : undefined;
  const wantsEquip = /\bequip(?:ped|ping)?\b/i.test(question) && !/\balready equipped\b/i.test(question);
  const paymentWords = question.toLowerCase().match(/\b(?:tap|tapping|using|use|spend|spending|with|from|leave open|save|sacrifice)\s+(.+)/i)?.[1];
  const choseMana = /\bp\d+\b/i.test(question) || (paymentWords && (
    /\b(?:lands?|treasures?|plains|islands?|swamps?|mountains?|forests?)\b/i.test(paymentWords) ||
    s.human.battlefield.some(c => paymentWords.includes(c.name.toLowerCase()))
  ));
  const plays = expectedPlays(question, {attackDeclared, wantsEquip, readOnly, active:s.active});
  let equipPending = plays.some(play => play.label === 'equip');
  let rechecked = false;
  let invalidBlocks = false;
  const ref = await reference(rules, game, message);
  let checkedEntry = false;
  const respondingToPass = responseTo && passes && !readOnly;
  const passingTurn = s.active === 'human' && !pending && !s.combat?.waiting &&
    /^(?:(?:ok(?:ay)?|nice|thanks|nope)[,!. ]+)?(?:pass(?: to you)?|your turn|i['’]m done|go)[.!]*$/i.test(message);
  const guidance = started ? '\nThe player passed and your turn ALREADY started. '+started+' Play your turn now. Do not start again.'
    : responseTo && !passes && /^(yes|yep|yeah)[.!]*$/i.test(message) ? '\nThe player may have a response. Ask what they want to do and keep the spell pending.'
    : respondingToPass ? '\nThe player passed on your pending spell. Resolve it now with resolve_top. Do not ask again.'
    : readOnly && pending && /\brespond after\b|\bafter (?:it|that|the spell) resolves\b/i.test(message)
      ? '\nAnswer briefly. The spell is still pending. After resolution the active player gets priority first and the other player may act when priority passes. Distinguish responding to a spell from acting on a permanent. Do not advance.'
    : readOnly ? '\nPause the game. Answer just the question in one or two sentences unless they ask for detail. No follow-up question or extra coaching for a simple rules check.'
    : passingTurn ? '\nThe human is passing their turn. Start yours with start_my_turn, not end_my_turn.' : '';
  const shorthand = sequence.length ? '\nThe player named these cards in order: '+sequence.join(' → ')+'. Process each legal play once. Stop at any unpaid cost.' : '';
  const recorded = land
    ? `\nAlready recorded this play: ${land.name} (${land.id}) from hand. Do not add it again. Check entry conditions and use player_permanent update if needed.`
    : '';
  s.messages.push({
    role: 'user',
    content: [
      { type: 'text', text: userText },
      { type: 'text', text: `<game_state>\n${game.agentSnapshot()}${recorded}${shorthand}${guidance}${ref}\n</game_state>` },
    ],
  });

  const entries = [];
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
      tools: readOnly ? TOOLS.filter(t => ['lookup_card','lookup_rule'].includes(t.name)) : TOOLS,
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

    // Tool-round narration is provisional. Only show the finished reply,
    // grouping the opponent's lines around any separate coaching asides.
    const said = content.filter(b => b.type === 'text').map(b => b.text.trim()).join('\n\n');
    const voices = splitVoices(said);
    const opponent = voices.filter(v => v.role === 'opponent').map(v => v.text).join(' ');
    const routine = s.active === 'human' && !s.stack?.length && (!s.combat || s.combat.resolved)
      && !s.over && !readOnly && !actions.some(a => a.error);
    // Only trim a standalone closing prompt after a substantive sentence.
    // Never drop a target choice, a block request, or a pending response.
    const closing = /([.!])\s+(?:anything else(?: this turn)?(?:,? or (?:are you )?passing)?\?|go ahead(?: with your second main phase or pass)?[.!]|your move[.!]|are you attacking,? or (?:is that it|passing)\?|your turn['’]s done\?)$/i;
    const reply = routine ? opponent.replace(closing, '$1') : opponent;
    const publish = () => {
      for (const role of ['opponent', 'coach']) {
        if (role === 'coach' && sick && s.coaching === 'light' && /summoning sick/i.test(opponent) && !readOnly) continue;
        const text = role === 'opponent' ? reply : voices.filter(v => v.role === role).map(v => v.text).join('\n\n');
        if (text) entries.push({role, text, ts: Date.now()});
      }
      s.transcript.push(...entries);
    };

    // Normalize only a declared attack with exact player-owned IDs. Leave
    // signed model content intact and use the normal legality checks below.
    const uses = content.filter(b => b.type === 'tool_use').map(call => {
      const ids = call.input?.attackers;
      if (call.name === 'attack' && attackDeclared && s.active === 'human' &&
          (!call.input?.target || ['you','agent'].includes(call.input.target)) &&
          Array.isArray(ids) && ids.length && ids.every(id => game.byId(id)?.side === 'human'))
        return {...call, name:'player_attack'};
      return call;
    });
    console.log(`[agent] step ${step + 1}: ${secs}s${uses.length ? ` → ${uses.map((u) => u.name).join(', ')}` : ' → reply'}${resp.usage ? ` (in ${resp.usage.input_tokens}, cached ${resp.usage.cache_read_input_tokens || 0}, out ${resp.usage.output_tokens})` : ''}`);
    if (!uses.length) {
      const missing = missingPlays(plays, actions, s);
      if (respondingToPass && s.stack?.at(-1)?.card.id === responseTo && !rechecked && step < MAX_STEPS - 2) {
        rechecked = true;
        s.messages.push({role:'user',content:[{type:'text',text:'The player already passed. Resolve the pending spell with resolve_top and continue. Do not request confirmation.'}]});
        continue;
      }
      const declined = /(?:can[’']t|cannot|unable to|isn[’']t able|summoning sick|just (?:came down|entered)|needs? to wait|has to wait|next turn before|too soon|doesn[’']t have haste|too little mana|short (?:on|of)|not enough mana)/i.test(opponent);
      if (sick && missing.some(p => p.label === 'attack') && !declined && game.isSick(sick)) {
        const text = sick.name.split(',')[0]+' just came down this turn. Without haste, that attack has to wait until your next turn.';
        s.messages[s.messages.length-1] = {role:'assistant',content:[{type:'text',text}]};
        entries.push({role:'opponent',text,ts:Date.now()});
        s.transcript.push(...entries);
        await onStep?.();
        break;
      }
      if (declined && missing.length) {
        publish();
        await onStep?.();
        break;
      }
      const clarification = opponent.includes('?') && !/anything else|your turn|passing|what.s next/i.test(opponent);
      if (missing.length && !clarification && !actions.some(a => a.error)) {
        const labels = missing.map(p => p.label).join(', ');
        if (!rechecked && step < MAX_STEPS - 2) {
          rechecked = true;
          s.messages.push({role:'user',content:[{type:'text',text:
            'Engine check: the draft was not shown. Missing player actions: '+labels+
            '. Complete only the missing legal actions in order. Never repeat a completed action. If blocked, ask one short question.'}]});
          continue;
        }
        const text = missing.some(p => p.label === 'attack')
          ? 'I missed the attack. The board hasn’t changed for combat. Who’s swinging?'
          : 'I haven’t recorded the '+labels+' yet. Can we check that play?';
        // Keep future conversation history aligned with the visible fallback.
        s.messages[s.messages.length-1] = {role:'assistant',content:[{type:'text',text}]};
        entries.push({role:'opponent',text,ts:Date.now()});
        s.transcript.push(...entries);
        await onStep?.();
        break;
      }
      publish();
      await onStep?.();
      break;
    }

    // A proposed attachment accompanied by a choice isn't consent. Close
    // the tool round without changing the board, then await a real reply.
    if (uses.some(u => u.name === 'attach' && u.input?.side === 'player') &&
        /(?:is that (?:ok(?:ay)?|right)|do you want|would you|should I|which|instead| or )[^?]*\?/i.test(opponent)) {
      s.messages.push({role:'user', content:uses.map(u => ({
        type:'tool_result', tool_use_id:u.id, is_error:true,
        content:'Paused for the player’s choice. No actions in this batch ran.',
      }))});
      publish();
      await onStep?.();
      break;
    }

    const before = new Set(publicPermanents(game).map(c => c.id));
    const results = [];
    for (const u of uses) {
      let out;
      let isError = false;
      try {
        const input = u.input || {};
        if (invalidBlocks && ['resolve_combat','combat_damage','change_life','commander_damage','end_game','end_my_turn'].includes(u.name))
          throw new Error('The declared block was illegal. Explain why and wait for a legal choice before damage.');
        if (invalidBlocks && u.name === 'declare_blocks' && !input.blocks?.length)
          throw new Error('Do not treat an illegal block as a decision to take damage.');
        if (rechecked && ['player_cast','player_attack','attach'].includes(u.name) &&
            actions.some(a => !a.error && a.tool === u.name &&
              (u.name === 'player_attack' || (a.input.card === input.card && a.input.to === input.to))))
          throw new Error('Already completed this action. Continue only the missing play.');
        if (readOnly && !['lookup_card','lookup_rule'].includes(u.name))
          throw new Error('Answer the question without changing the game. Wait for the player.');
        if (s.active === 'human') {
          if (u.name === 'start_my_turn' && missingPlays(plays, actions, s).length)
            throw new Error('Complete the declared player actions before changing turns.');
          const combat = ['player_attack','declare_blocks','resolve_combat','combat_damage'].includes(u.name);
          const ongoing = s.combat?.from === 'human' && !s.combat.resolved;
          if (sick && u.name === 'combat_damage' && input.hits?.some(h => game.indexOf([sick], h.source) >= 0) && game.isSick(sick))
            throw new Error(sick.name+' has summoning sickness and cannot attack this turn.');
          if (combat && !attackDeclared && (u.name === 'player_attack' || !ongoing))
            throw new Error('No attack declared. Stay in the current phase and wait for the player.');
          if (equipPending && (combat || ['start_my_turn','commander_damage','change_life'].includes(u.name)))
            throw new Error('Finish the requested equip first. Retry with legal mana or explain the issue and wait.');
        }
        // Match the particular announcement so older copies stay independent.
        if (started && u.name === 'start_my_turn') out = 'Already started. '+started;
        else if (u.name === 'player_permanent' && input.action === 'add' && /^treasure(?: token)?$/i.test(input.name)
            && s.combat?.beatstickTreasure && /^(?:treasure created|created (?:a )?treasure)\b/i.test(question))
          out = 'The Beatstick Treasure was already recorded. Continue with the rest of the message.';
        else if (land && u.name === 'player_permanent' && input.action === 'add' &&
            !input.token && (!input.from || input.from === 'hand') &&
            input.name?.trim().toLowerCase() === land.name.toLowerCase()) {
          const existing = s.human.battlefield.find(c => c.id === land.id);
          if (existing && !land.explicit && input.tapped === true) existing.tapped = true;
          out = `${land.name} (${land.id}) was already recorded from hand.`;
        } else {
          const playerEquip = u.name === 'attach' && input.side === 'player' && !input.free;
          if (playerEquip) equipPending = true;
          // Only the player can constrain payment. The model may have copied
          // the same IDs it just spent on the spell before it resolved.
          const playerPayment = playerEquip || u.name === 'player_cast' || u.name === 'player_pay' ||
            (u.name === 'turn_face_up' && input.side === 'player');
          const args = { ...input };
          if (playerPayment && !choseMana) delete args.tap;
          if (u.name === 'player_cast' && announcedTarget && !args.targets && !args.attach_to)
            args.announcedTarget = announcedTarget;
          const top = s.stack?.at(-1);
          const handlingResponse = responseTo && top?.card.id === responseTo &&
            (['player_cast','player_pay'].includes(u.name) || resolvingResponse);
          out = String(await runTool({ game, cards, rules, profile, interactive:true, handlingResponse }, u.name, args));
          if (u.name === 'resolve_top' && top?.side === 'human') resolvingResponse = true;
          if (u.name === 'declare_blocks') invalidBlocks = false;
          if (playerEquip) equipPending = false;
        }
      } catch (e) {
        if (u.name === 'declare_blocks' && s.combat?.from === 'agent' && !s.combat.blocks) invalidBlocks = true;
        out = `Error: ${e.message}`;
        isError = true;
      }
      if (isError) console.log(`[agent]   ✗ ${u.name} ${JSON.stringify(u.input)} → ${out.slice(0, 200)}`);
      actions.push({ tool: u.name, input: u.input, result: out, error: isError });
      results.push({ type: 'tool_result', tool_use_id: u.id, content: out, ...(isError ? { is_error: true } : {}) });
    }
    if (uses.some(u => ['resolve_top','attach','player_attack','resolve_combat','player_cast'].includes(u.name))) {
      const board = s.human.battlefield.filter(c => game.isCreature(c) || game.attachKind(c))
        .map(c => game.cardLine(c, {withText:false,sick:true}));
      results.push({type:'text', text:[
        'Updated after these actions. Continue only what the player requested.',
        game.pendingSummary(), game.manaLine('human'), ...board,
      ].join('\n')});
    }
    if (!checkedEntry && rules) {
      const entered = publicPermanents(game).filter(c => !before.has(c.id));
      if (entered.length) {
        const extra = await reference(rules, game, '', entered);
        if (extra && extra !== ref) results.push({ type: 'text', text: extra });
        checkedEntry = !!extra;
      }
    }
    s.messages.push({ role: 'user', content: results });
    await onStep?.();
  }

  return { entries, actions };
}
