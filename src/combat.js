function participants(g, combat) {
  return Object.fromEntries(['agent','human'].flatMap(side =>
    g.s[side].battlefield.filter(c => !combat.removed.includes(c.id) && g.isCreature(c))
      .map(c => [c.id, c])));
}

export function declareBlocks(g, pairs) {
  const c = g.s.combat;
  if (!c || c.blocks || c.started) throw new Error('No open attack for blockers.');
  const cards = participants(g, c);
  const defendingNonbasic = g.s[c.to].battlefield.some(card => g.isLand(card) &&
    !/^(?:plains|island|swamp|mountain|forest|wastes)$/i.test(card.name) &&
    !/\bbasic\b/i.test(g.cards?.typeLine(card.name) || ''));
  const used = new Set();
  const blocks = {};
  for (const {attacker, blocker} of pairs) {
    const a = cards[attacker], b = cards[blocker];
    if (!a || !c.attackers.includes(attacker) || !b || !g.s[c.to].battlefield.includes(b)
        || b.tapped || used.has(blocker)) throw new Error('Invalid combat blocker.');
    const oracle = card => card.tokenText || g.cards?.oracle(card.name) || '';
    if ((defendingNonbasic && g.hasKeyword(a,'nonbasic landwalk'))
        || (g.hasKeyword(a,'flying') && !g.hasKeyword(b,'flying') && !g.hasKeyword(b,'reach'))
        || /can.t be blocked\./i.test(oracle(a)) || /can.t (?:attack or )?block\./i.test(oracle(b))
        || g.attachmentBonus(b).cantBlock || protectedFrom(g,a,b))
      throw new Error('Illegal combat block.');
    used.add(blocker);
    (blocks[attacker] ||= []).push(blocker);
  }
  for (const id of Object.keys(blocks))
    if (blocks[id].length === 1 && g.hasKeyword(cards[id],'menace'))
      throw new Error('Menace requires two blockers in combat.');
  c.blocks = blocks;
  return 'Blocks recorded. Resolve combat after responses.';
}

export function protectedFrom(g, target, source) {
  const printed = g.cards?.get?.(source.name);
  return ['white','blue','black','red','green'].some((color,i) =>
    printed?.colors?.includes('WUBRG'[i]) && (g.hasKeyword(target,'protection from '+color)
      || g.hasKeyword(target,'protection from all colors')));
}

function strikes(g, card, step, first) {
  return g.hasKeyword(card,'double strike') || (step === 'first'
    ? g.hasKeyword(card,'first strike') : !(first ? first.includes(card.id) : g.hasKeyword(card,'first strike')));
}

export function checkHit(g, card, side, n, step, number, automatic) {
  const c = g.s.combat;
  if (card && !g.isCreature(card) && g.cards?.isType(card.name,'creature') === false)
    throw new Error('Combat damage requires a creature.');
  if (!c) return;
  if (!card || !c.attackers.includes(card.id) || c.removed.includes(card.id)
      || c.to !== side || number !== c.number || !['human','player','agent','you'].includes(c.target)
      || !strikes(g,card,step,c.first) || c.waiting)
    throw new Error('Invalid attacker, target or damage step.');
  if (!automatic && (c.blocks?.[card.id] || c.resolved || /blocked by /i.test(card.note || '')))
    throw new Error('Use resolve_combat for blocked attackers.');
  const power = parseInt(g.currentPT(card),10);
  if (n > power) throw new Error('Combat damage exceeds power.');
  c.started = true;
}

export function resolveCombat(g) {
  const c = g.s.combat;
  if (!c?.blocks || c.resolved || c.waiting || (c.started && !c.first))
    throw new Error('Declare blocks before combat damage or check for an already completed step.');
  if (!['player','human','agent','you'].includes(c.target)) throw new Error('Resolve nonplayer combat targets manually.');
  const cards = participants(g,c);
  const ids = [...c.attackers,...Object.values(c.blocks).flat()].filter(id => cards[id]);
  const kw = (id,k) => g.hasKeyword(cards[id],k);
  const first = ids.filter(id => kw(id,'first strike') || kw(id,'double strike'));
  const step = !c.first && first.length ? 'first' : 'regular';
  const pt = {};
  for (const id of ids) {
    const size = g.currentPT(cards[id]);
    if (!size) throw new Error('Combat needs a known size for '+cards[id].name);
    pt[id] = size.split('/').map(Number);
  }
  const power = id => strikes(g,cards[id],step,c.first) ? Math.max(0,pt[id][0]) : 0;
  const hits = [], lethal = new Set();
  const deal = (src,dst,n,side) => {
    if (!n || protectedFrom(g,cards[dst],cards[src])) return;
    if (kw(src,'lifelink')) g.changeLife(side,n,'lifelink');
    const card = cards[dst];
    card.markedDamage = (card.markedDamage || 0)+n;
    if (kw(src,'deathtouch') || card.markedDamage >= pt[dst][1]) lethal.add(dst);
  };
  for (const id of c.attackers) {
    if (!cards[id]) continue;
    let left = power(id);
    const blockers = (c.blocks[id] || []).filter(b => cards[b]);
    const trample = kw(id,'trample');
    for (const b of blockers) {
      const need = Math.max(0,pt[b][1]-(cards[b].markedDamage || 0));
      const amount = !trample && b === blockers.at(-1) ? left : Math.min(left,kw(id,'deathtouch') && need ? 1 : need);
      deal(id,b,amount,c.from);
      deal(b,id,power(b),c.to);
      left -= amount;
    }
    if (left && (!c.blocks[id] || trample)) hits.push({source:id,amount:left});
  }
  const msg = hits.length ? g.combatDamage(c.to,hits,{step,combat:c.number,automatic:true}) : 'No player damage.';
  const deaths = [...lethal].filter(id => !kw(id,'indestructible'));
  for (const id of deaths) g.moveCard(id,'graveyard',{side:c.attackers.includes(id)?c.from:c.to,from:'battlefield'});
  if (step === 'first') c.first = first;
  else c.resolved = true;
  return step+' damage. '+msg+' Died: '+(deaths.join(', ') || 'none')+(c.resolved?'':' Resolve regular damage after responses.');
}
