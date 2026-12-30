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
