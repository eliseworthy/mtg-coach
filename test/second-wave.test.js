import { test, expect } from 'vitest';
import { Game } from '../src/game.js';
import { CardDB } from '../src/cards.js';

function setup() {
  const cards = new CardDB('test/fixtures/cards.json');
  const game = Game.create({agentDeck:{cards:[{name:'Forest', count:40}],commanders:[]}},cards);
  game.startTurn();
  const put = (name, oracle_text, type_line='Artifact', side='human') => {
    if (oracle_text != null) cards.put({name,oracle_text,type_line});
    game.place(side,'battlefield',game.mk(name));
    const c=game.s[side].battlefield.at(-1);
    c.enteredTurn=0;
    return c;
  };
  return {g:game,put,h:game.s.human,a:game.s.agent};
}

test('life costs must be affordable and damage uses the chosen mode',()=>{
  const {g,put,h}=setup();
  const myr=put('Myr Convert','{T}, Pay 2 life: Add one mana of any color.','Artifact Creature');
  h.life=1;
  expect(()=>g.playerPay('{G}')).toThrow();
  expect(myr.tapped).toBe(false);
  h.life=40;
  g.playerPay('{G}');
  expect(h.life).toBe(38);
  const rock=put('Talisman','{T}: Add {C}.\n{T}: Add {W} or {B}. This artifact deals 1 damage to you.');
  g.playerPay('{C}');
  expect(h.life).toBe(38);
  rock.tapped=false;
  g.playerPay('{B}');
  expect(h.life).toBe(37);
});

test('filters require real startup mana and retain both outputs',()=>{
  const {g,put,h}=setup();
  put('Azorius Signet','{1}, {T}: Add {W}{U}.');
  put('Dimir Signet','{1}, {T}: Add {U}{B}.');
  expect(g.publicView().human.openMana).toBe(0);
  expect(()=>g.playerPay('{U}')).toThrow();
  put('Forest');
  expect(()=>g.playerPay('{G}{W}')).toThrow();
  g.playerPay('{W}{U}');
  expect(h.battlefield.map(c=>c.tapped)).toEqual([true,false,true]);
});

test('Orchard does not invent colors and complete Tron produces seven',()=>{
  const {g,put}=setup();
  put('Exotic Orchard','{T}: Add one mana of any color that a land an opponent controls could produce.','Land');
  expect(()=>g.playerPay('{U}')).toThrow();
  put('Island',null,null,'agent');
  g.playerPay('{U}');
  for(const part of ['Mine','Tower','Power Plant']) put("Urza's "+part,'{T}: Add {C}.',"Land — Urza's "+part.replace(' ','-'));
  g.playerPay('{7}');
});

test('Gemhide grants a tap ability to other slivers only while present',()=>{
  const {g,put}=setup();
  const source=put('Gemhide Sliver','All Slivers have "{T}: Add one mana of any color."','Creature — Sliver');
  source.tapped=true;
  const recipient=put('Galerider Sliver','Flying','Creature — Sliver');
  g.playerPay('{R}');
  expect(recipient.tapped).toBe(true);
  recipient.tapped=false;
  g.playerPermanent({action:'remove',id:source.id});
  expect(()=>g.playerPay('{R}')).toThrow();
});

test('commander colors stay with the owner after theft',()=>{
  const {g,put}=setup();
  const c=put('Captain','Flying','Legendary Creature','agent');
  g.cards.get(c.name).color_identity=['U'];
  c.commander=true;
  g.changeControl(c.id,'player');
  expect(g.commanderColors('agent')).toEqual(['U']);
  expect(g.commanderColors('human')).toEqual([]);
});

test('a concealed paper creature cannot leak stats, text, identity or mana',async()=>{
  const {g,h}=setup();
  const {runTool}=await import('../src/tools.js');
  g.cards.put({name:'Krosan Colossus',type_line:'Creature',power:'9',toughness:'9',oracle_text:'Morph {6}{G}{G}'});
  const reply=await runTool({game:g,cards:g.cards},'player_cast',{card:'Krosan Colossus',free:true,note:'face down'});
  expect(reply+g.agentSnapshot()+JSON.stringify(g.publicView())).not.toMatch(/Krosan|Morph \{6\}/);
  expect(g.publicView().human.battlefield[0].size).toBe('2/2');
  const id=h.battlefield[0].id;
  g.endTurn();
  expect(()=>g.playerPay('{1}',{tap:[id]})).toThrow();
  g.turnFaceUp(id,{side:'player',cost:'{0}'});
  expect(g.publicView().human.battlefield[0].size).toBe('9/9');
});

test('paper morph can be anonymous until its reveal',()=>{
  const {g,h}=setup();
  g.playerCast('Face-down creature',{note:'face down',free:true});
  const id=h.battlefield[0].id;
  expect(()=>g.turnFaceUp(id,{side:'player',cost:'{0}'})).toThrow();
  g.turnFaceUp(id,{side:'player',cost:'{0}',name:'Llanowar Elves'});
  expect(h.battlefield[0].name).toBe('Llanowar Elves');
});

test('repeating an exile cast requires a second real card',()=>{
  const {g,h}=setup();
  g.playerInfo({exile_add:['Sol Ring']});
  const cast=()=>g.playerCast('Sol Ring',{from:'exile',free:true});
  cast();
  expect(cast).toThrow(/exile/);
  expect(h.battlefield).toHaveLength(1);
  g.playerInfo({exile_add:['Sol Ring']});
  cast();
  expect(h.battlefield).toHaveLength(2);
});

test('printed tapped entry applies to lands, spells and returns, never simple control changes',()=>{
  const {g,a,h}=setup();
  g.cards.put({name:'Temple',type_line:'Land',oracle_text:'This land enters tapped.'});
  g.cards.put({name:'Sphere',type_line:'Artifact',oracle_text:'This artifact enters tapped.\n{T}: Add one mana of any color.'});
  a.hand.push(g.mk('Temple'));
  g.playLand('Temple');
  expect(a.battlefield[0].tapped).toBe(true);
  g.playerCast('Sphere',{free:true});
  const id=h.battlefield[0].id;
  expect(h.battlefield[0].tapped).toBe(true);
  expect(()=>g.playerPay('{U}')).toThrow();
  g.setTapped([id],false,'player');
  g.changeControl(id,'agent');
  expect(g.byId(id).card.tapped).toBe(false);
  g.moveCard(id,'exile');
  g.moveCard(id,'battlefield',{from:'exile',side:'player'});
  expect(g.byId(id).card.tapped).toBe(true);
});

test('Scales applies once per positive event to creatures its controller controls',()=>{
  const {g,put}=setup();
  put('Hardened Scales','','Enchantment');
  const own=put('Llanowar Elves');
  const other=put('Llanowar Elves',null,null,'agent');
  const rock=put('Sol Ring');
  g.addCounters([own.id,other.id,rock.id],'+1/+1',3);
  expect([own,other,rock].map(c=>c.counters['+1/+1'])).toEqual([4,3,3]);
  g.addCounters(own.id,'+1/+1',-2);
  g.addCounters(own.id,'charge',1);
  expect(own.counters).toEqual({'+1/+1':2,charge:1});
  put('Hardened Scales','','Enchantment');
  g.addCounters(own.id,'+1/+1',1);
  expect(own.counters['+1/+1']).toBe(5);
});
