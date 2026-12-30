// Check explicit instructions against tool receipts. Never execute inferred
// actions directly: they may still need a legal target, payment or response.
export function expectedPlays(message, {attackDeclared, wantsEquip, readOnly, active}) {
  if (readOnly || !message) return [];
  const plays = [];
  if (/(?:^|[,.!]\s*|\b(?:and|then)\s+)(?:i(?:['’]ll| will)?\s+)?(?:cast|casting)\s+\S/i.test(message))
    plays.push({label:'cast', tools:['player_cast']});
  if (active === 'human') {
    if (wantsEquip && /(?:^|[,.!]\s*|\b(?:and|then)\s+)(?:i(?:['’]ll)?\s+)?equip(?:ped)?\b/i.test(message))
      plays.push({label:'equip', tools:['attach']});
    if (attackDeclared) plays.push({label:'attack', tools:['player_attack','combat_damage']});
  }
  return plays;
}

export function missingPlays(plays, actions, state) {
  if (state.over || state.stack?.length || state.combat?.waiting) return [];
  return plays.filter(play => !actions.some(a => !a.error && play.tools.includes(a.tool) &&
    (a.tool !== 'attach' || a.input.side === 'player') &&
    (a.tool !== 'combat_damage' || ['you','agent'].includes(a.input.to))));
}

// Resolve abbreviated names against the shared deck only. Never use a
// private hand or guess between two cards sharing the same first name.
export function typedSequence(message, game) {
  const parts = message.split(/,\s*/);
  if (parts.length < 2 || parts.some(part => !part.trim())) return [];
  const key = name => name.normalize('NFD').replace(/\p{M}/gu,'').trim().toLowerCase();
  const deck = [...new Set((game.s.humanDeckList || []).map(line => line.replace(/^\d+\s+/,'')))];
  const names = [];
  for (const part of parts) {
    const word = key(part.replace(/^and then\s+/i,''));
    const matches = deck.filter(name => key(name) === word || key(name).startsWith(word+','));
    if (matches.length !== 1) return [];
    names.push(matches[0]);
  }
  if (names.slice(1).some(name => game.isLand({name}))) return [];
  return names;
}

// A question about a hypothetical play must never be treated as an announcement.
// Only separate the tag question when it explicitly invites responses.
export function declaredPart(message) {
  return message.replace(/[,!.]\s*(?:any responses?|responses?|does (?:it|that) resolve)\s*\?+$/i, '').trim();
}

export function splitLandPass(message) {
  const match = message.match(/^((?:i play(?:ed)? (?:an? )?)?(?:mountain|forest|plains|island|swamp|wastes))(?:\s*[,!.;]\s*|\s+and\s+)(?:(?:i )?pass(?: to you)?|your turn|go|done|i['’]m done|all yours)[.!]*$/i);
  return match?.[1];
}

// "Yes" to "Any responses?" and "Yes" to "Let it resolve?" are opposites.
// When the previous question is ambiguous preserve the player's priority.
export function passesPriority(message, previous = '') {
  const reply = message.toLowerCase().replace(/’/g, "'").replace(/[.! ,]+$/, '');
  const askedToResolve = /\b(?:let (?:that|it) resolve|(?:can|should) i resolve (?:that|it)|does (?:that|it) resolve)\s*\?$/i.test(previous)
    && !/\b(?:or|responses?)\b/i.test(previous.split(/[.!]/).at(-1));
  if (/^(?:yes|yep|yeah)$/.test(reply)) return askedToResolve;
  const words = reply.split(/[,!. ]+/);
  const filler = /^(?:oh|dear|wow|ugh+|ha+|wa+h+|well|ah+|sadly|unfortunately|alas|okay|ok|sure|yeah|oof|yikes)$/;
  let start = 0;
  while (start < words.length-1 && filler.test(words[start])) start++;
  const answer = words.slice(start).join(' ');
  if (/^(?:nah|nope|no)(?: thanks)?$/.test(answer)) return !askedToResolve;
  return /^(?:no(?:pe)? )?(?:go ahead|let (?:it|that) (?:resolve|through))$/.test(answer)
    || /^(?:no responses?|nothing)(?: from me| here)?$/.test(answer)
    || /^(?:not (?:to|on) (?:the )?(?:cast|casting|spell|that)|(?:i'm |i am |i'm all )?done responding|i (?:have no|don't have (?:a|any)) responses?)$/.test(answer)
    || /^(?:i )?pass(?: priority| to you)?$/.test(answer)
    || /^(?:resolve(?: it)?|(?:it |that )?resolves|continue|ok(?:ay)?|sure|all good|go|sounds good|that's fine|all yours)$/.test(answer);
}
