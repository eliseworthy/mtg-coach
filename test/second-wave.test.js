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
