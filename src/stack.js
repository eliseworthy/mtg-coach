import { protectedFrom } from './combat.js';

function legal(g, spell) {
  if (!spell.target) return true;
  const hit = g.byId(spell.target);
  if (!hit || spell.lost) return false;
  const {card,side} = hit;
  return (!spell.creature || g.isCreature(card)) && !g.hasKeyword(card,'shroud')
    && !(side !== spell.side && g.hasKeyword(card,'hexproof'))
    && !protectedFrom(g,card,spell.card);
}

export function cast(g,side,ref,input,interactive) {
  const stack = g.s.stack || [];
  const pool = ['hand','command','exile','graveyard'].flatMap(z => g.s[side][z] || []);
  const name = pool.find(c => c.id === ref)?.name || ref;
  const text = g.cards?.oracle(name) || '';
  if (!input.permission && ((g.s.active && g.s.active !== side) || stack.length)
      && g.cards?.isType(name,'instant') === false && !/^flash\b/im.test(text))
    throw new Error('Spell needs your turn and an empty stack, flash or explicit casting permission.');
  const counter = /^Counterspell$/i.test(name);
  const victim = counter && [...stack].reverse().find(x => !input.targets || [x.card.id,x.card.name].includes(input.targets));
  // This choice is for the entry trigger. Losing it cannot counter the enchantment.
  const entryTarget = /^when [^\n]*? enters(?: the battlefield)?,[^\n]*?\btarget\b/im.test(text);
  const entryChoice = entryTarget ? input.targets || input.announcedTarget : undefined;
  const targetRef = input.attach_to || (!counter && !entryChoice && (input.targets || (/\btarget\b/i.test(text) && input.announcedTarget)));
  const board = [...g.s.agent.battlefield,...g.s.human.battlefield];
  const matches = targetRef ? board.filter(c => c.id === targetRef.split(' ')[0] || c.name.toLowerCase() === targetRef.toLowerCase()) : [];
  if (matches.length > 1) throw new Error('Ambiguous spell target. Use a permanent ID.');
  const [target] = matches;
  const creature = /^(?:Enchant creature|Exile target creature\.)/im.test(text);
  const spell = {side,entryChoice,card:{name},target:target?.id,creature,aura:!!input.attach_to,counter:victim?.card?.id};
  if ((interactive || stack.length || input.resolves_to !== 'countered') && ((!target && (creature || input.attach_to)) || !legal(g,spell)))
    throw new Error('Illegal or missing spell target.');
  const resolveNow = interactive && side === 'human' && input.pending === false &&
    !stack.length && !input.resolves_to;
  const pending = interactive || stack.length > 0 || (input.pending && input.resolves_to !== 'countered');
  const stage = (card,zone,flashback,paid) => {
    (g.s.stack ||= []).push({...spell,card,zone,flashback,waiting:interactive && side === 'agent'});
    return g.log(side === 'human'?'player':'agent','cast '+card.name+' ('+card.id+'), pending responses. '+paid);
  };
  const options = {...input,resolvesTo:pending && input.resolves_to === 'countered' ? undefined : input.resolves_to,stage:pending?stage:undefined};
  const msg = side === 'agent' ? g.castSpell(ref,options) : g.playerCast(ref,options);
  if (counter && !victim) throw new Error('Counterspell needs a pending spell target.');
  if (resolveNow) return msg+' '+resolveTop(g);
  if (!pending && input.attach_to && input.resolves_to !== 'countered') {
    const entered = g.s[side].battlefield.find(c => !board.includes(c) && c.name === name);
    if (entered) return msg+' '+g.attach(entered.id,target.id,{side,free:true});
  }
  return msg;
}

export function resolveTop(g) {
  const stack = g.s.stack;
  if (!stack?.length || stack.at(-1).waiting) throw new Error('No spell ready. Wait for player priority.');
  const spell = stack.pop();
  const {card,side,zone,target} = spell;
  if (!legal(g,spell)) {
    g.place(side,spell.flashback?'exile':'graveyard',card);
    return card.name+' lost its target. No effect.';
  }
  let result = '';
  if (spell.counter) {
    const i = stack.findIndex(s => s.card.id === spell.counter);
    if (i >= 0) {
      const [victim] = stack.splice(i,1);
      g.place(victim.side,victim.flashback?'exile':'graveyard',victim.card);
      const recent = g.s.agent.recentSpells?.findLast(c => c.id === victim.card.id);
      if (recent) recent.countered = true;
      result = ' Countered '+victim.card.name+'.';
    }
  }
  g.place(side,zone,card);
  if (spell.entryChoice && zone === 'battlefield') {
    const opponent = side === 'human' ? 'agent' : 'human';
    const permanent = g.s[opponent].battlefield.find(c => c.id === spell.entryChoice);
    result += permanent && legal(g,{...spell,target:permanent.id})
      ? ' Declared entry target: '+permanent.name+' ('+permanent.id+'). Use this choice for the entry trigger if legal. Do not ask again.'
      : ' Check the announced entry choice '+spell.entryChoice+' before resolving the trigger.';
  }
  if (spell.aura && zone === 'battlefield') result += g.attach(card.id,target,{side,free:true});
  return g.log(side === 'human'?'player':'agent',card.name+' resolved to '+zone+'.'+result);
}
