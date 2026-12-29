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
