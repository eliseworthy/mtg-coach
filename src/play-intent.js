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
