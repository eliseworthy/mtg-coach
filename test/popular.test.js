import { test, expect } from 'vitest';
import { Game } from '../src/game.js';
import { CardDB } from '../src/cards.js';

function setup(commanders = []) {
  const cards = new CardDB('test/fixtures/cards.json');
  const game = Game.create({agentDeck:{cards:[{name:'Forest',count:50}],commanders}},cards);
  game.startTurn();
  function define(name, type_line, mana_cost='', oracle_text='', extra={}) {
    cards.put({name,type_line,mana_cost,oracle_text,...extra});
  }
  function put(name,side='human') {
    game.place(side,'battlefield',game.mk(name));
    const card=game.s[side].battlefield.at(-1);
    card.enteredTurn=0;
    return card;
  }
  define('Giada, Font of Hope','Legendary Creature — Angel','{1}{W}','{T}: Add {W}. Spend this mana only to cast an Angel spell.');
  define('Angel','Creature — Angel','{W}');
  define('Removal','Instant','{W}');
  return {g:game,h:game.s.human,a:game.s.agent,put,define};
}

test('Temple counts tapped lands too and Pool copies only available types',()=>{
  const {g,put,define}=setup();
  define('Temple of the False God','Land','','{T}: Add {C}{C}. Activate only if you control five or more lands.');
  define('Reflecting Pool','Land','','{T}: Add one mana of any type that a land you control could produce.');
  const pool=put('Reflecting Pool');
  expect(()=>g.playerPay('{U}')).toThrow();
  const temple=put('Temple of the False God');
  for(let i=0;i<2;i++)put('Forest').tapped=true;
  expect(()=>g.playerPay('{2}',{tap:[temple.id]})).toThrow();
  expect(()=>g.playerPay('{U}',{tap:[pool.id]})).toThrow();
  g.playerPay('{G}',{tap:[pool.id]});
  put('Forest').tapped=true;
  g.playerPay('{2}',{tap:[temple.id]});
});

test('Mox Amber uses permanent colors, not identity or command zone',()=>{
  const {g,put,define}=setup();
  define('Mox Amber','Legendary Artifact','{0}','{T}: Add one mana of any color among legendary creatures and planeswalkers you control.');
  put('Mox Amber');
  expect(()=>g.playerPay('{W}')).toThrow();
  put('Giada, Font of Hope').tapped=true;
  expect(()=>g.playerPay('{U}')).toThrow();
  g.playerPay('{W}');
});

test.each(['Giada, Font of Hope','Cavern of Souls'])('%s cannot fund a white instant',name=>{
  const {g,put,define}=setup();
  define('Cavern of Souls','Land','','{T}: Add {C}.\n{T}: Add one mana of any color. Spend this mana only to cast a creature spell of the chosen type.');
  const c=put(name);
  c.note='Angel';
  expect(()=>g.playerCast('Removal',{tap:[c.id]})).toThrow();
  expect(c.tapped).toBe(false);
  g.playerCast('Angel');
  expect(c.tapped).toBe(true);
});

test('Archdruid counts tapped Elves and itself, only on its own side',()=>{
  const {g,put,define}=setup();
  define('Elvish Archdruid','Creature — Elf Druid','{1}{G}{G}','{T}: Add {G} for each Elf you control.');
  const source=put('Elvish Archdruid');
  put('Llanowar Elves').tapped=true;
  put('Llanowar Elves','agent');
  expect(()=>g.playerPay('{G}{G}{G}',{tap:[source.id]})).toThrow();
  g.playerPay('{G}{G}',{tap:[source.id]});
});

test('tribal reductions preserve colored costs and explicit overrides',()=>{
  const {g,put,define}=setup();
  define('Goblin Warchief','Creature — Goblin Warrior','{1}{R}{R}','Goblin spells you cast cost {1} less to cast.');
  define('Goblin Matron','Creature — Goblin','{2}{R}');
  define('Mountain','Basic Land — Mountain');
  put('Goblin Warchief');
  put('Forest');
  put('Forest');
  expect(()=>g.playerCast('Goblin Matron')).toThrow();
  put('Mountain');
  expect(()=>g.playerCast('Goblin Matron',{cost:'{3}{R}'})).toThrow();
  g.playerCast('Goblin Matron');
  expect(g.s.human.battlefield.filter(c=>c.tapped)).toHaveLength(2);
});

test('Ur-Dragon discounts other Dragons only while in command or on the battlefield',()=>{
  const {g,a,put,define}=setup(['The Ur-Dragon']);
  define('The Ur-Dragon','Legendary Creature — Dragon Avatar','{4}{W}{U}{B}{R}{G}');
  define('Dragon','Creature — Dragon','{3}{G}');
  for(let i=0;i<3;i++)put('Forest','agent');
  a.hand.push(g.mk('Dragon'));
  const id=a.command[0].id;
  g.moveCard(id,'exile',{keepZone:true});
  expect(()=>g.castSpell('Dragon')).toThrow();
  g.moveCard(id,'command');
  g.castSpell('Dragon');
  expect(a.battlefield.at(-1).name).toBe('Dragon');
});

test('Giada counts existing Angels once per entry, with Scales, never on control changes',()=>{
  const {g,put}=setup();
  put('Giada, Font of Hope');
  put('Hardened Scales');
  const first=put('Angel');
  expect(first.counters?.['+1/+1']).toBe(2);
  const second=put('Angel');
  expect(second.counters?.['+1/+1']).toBe(3);
  g.changeControl(first.id,'agent');
  g.changeControl(first.id,'player');
  expect(g.byId(first.id).card.counters['+1/+1']).toBe(2);
});

test('Edgar triggers on a countered Vampire, never himself or a reanimation',async()=>{
  const {g,define,a}=setup(['Edgar Markov']);
  define('Edgar Markov','Legendary Creature — Vampire Knight');
  define('Blood Artist','Creature — Vampire');
  const {runTool}=await import('../src/tools.js');
  a.hand.push(g.mk('Blood Artist'));
  const msg=await runTool({game:g,cards:g.cards},'cast_spell',{card:'Blood Artist',free:true,resolves_to:'countered'});
  expect(msg).toMatch(/Edgar Markov.*Vampire/);
  g.moveCard('Blood Artist','battlefield');
  g.castSpell('Edgar Markov',{free:true});
  expect(a.battlefield.filter(c=>c.token)).toHaveLength(1);
});

test.each(['agent','human'])('Krenko counts Goblins before activation for %s',side=>{
  const {g,put,define}=setup();
  define('Krenko, Mob Boss','Legendary Creature — Goblin Warrior');
  const boss=put('Krenko, Mob Boss',side);
  g.playerPermanent({action:'add',name:'Goblin',token:true,note:'1/1 red Goblin creature'});
  if(side==='agent')g.activate(boss.id,{tapSelf:true});
  else g.playerPay('{0}',{tapSelf:true,card:boss.id});
  expect(g.s[side].battlefield.filter(c=>c.token)).toHaveLength(side==='agent'?1:3);
});

test('Lathril creates tokens for damage actually dealt exactly once on retry',()=>{
  const {g,a,put,define}=setup();
  define('Lathril, Blade of the Elves','Legendary Creature — Elf Noble');
  const c=put('Lathril, Blade of the Elves','agent');
  for(let i=0;i<2;i++)g.combatDamage('player',[{source:c.id,amount:3}]);
  expect(a.battlefield.filter(c=>c.token&&g.hasSubtype(c,'Elf'))).toHaveLength(3);
});

function clampMatch() {
  const ctx=setup();
  ctx.define('Skullclamp','Artifact — Equipment','{1}','Equipped creature gets +1/-1.\nWhenever equipped creature dies, draw two cards.\nEquip {1}');
  return ctx;
}

test('Skullclamp resolves a lethal equip and only reports the number drawn',async()=>{
  const {g,a,put}=clampMatch();
  const {runTool}=await import('../src/tools.js');
  const clamp=put('Skullclamp','agent');
  const creature=put('Llanowar Elves','agent');
  const n=a.hand.length;
  const msg=await runTool({game:g,cards:g.cards},'attach',{card:clamp.id,to:creature.id,free:true});
  expect(a.hand.length).toBe(n+2);
  expect(msg).toMatch(/Skullclamp.*drew 2/);
  expect(msg).not.toContain('Forest');
  expect(clamp.attachedTo).toBeUndefined();
  expect(a.graveyard[0].id).toBe(creature.id);
  g.settleAttachments();
  expect(a.hand.length).toBe(n+2);
});

test.each(['graveyard','exile','hand'])('Skullclamp on a stolen creature going to %s draws for equipment controller only on death',dest=>{
  const {g,a,h,put,define}=clampMatch();
  define('Bear','Creature — Bear','{1}{G}','',{power:'2',toughness:'2'});
  const clamp=put('Skullclamp');
  const c=put('Bear');
  g.attach(clamp.id,c.id,{side:'player',free:true});
  g.changeControl(c.id,'agent');
  const n=a.hand.length;
  g.moveCard(c.id,dest);
  expect(a.hand.length).toBe(n);
  expect(h.handCount).toBe(dest==='graveyard'?9:dest==='hand'?8:7);
});

test('a dying token also triggers Skullclamp',()=>{
  const {g,h,put}=clampMatch();
  const clamp=put('Skullclamp');
  g.playerPermanent({action:'add',name:'Elf',token:true,note:'1/1 Elf creature'});
  g.attach(clamp.id,'Elf',{side:'player',free:true});
  g.playerPermanent({action:'remove',name:'Elf'});
  expect(h.handCount).toBe(9);
  expect(h.graveyard).toHaveLength(0);
});
