import {test,expect} from 'vitest';
import {Game} from '../src/game.js';
import {CardDB} from '../src/cards.js';
import {runTool} from '../src/tools.js';

function setup(){
  const cards = new CardDB('test/fixtures/cards.json');
  const game = Game.create({agentDeck:{commanders:[],cards:[{name:'Island',count:99}]}},cards);
  game.startTurn();
  return {game, call:(name,input)=>runTool({game,cards},name,input)};
}

test('a rejected tool leaves no partial actions or logs and retry applies once',async()=>{
  const {game:g,call}=setup();
  g.createTokens({name:'Bird',count:2,power:1,toughness:1});
  g.lookAtTop(2);
  const ids=g.s.agent.battlefield.map(c=>c.id);
  const first=g.s.agent.library[0].id;
  const before=structuredClone(g.s);
  for(const [name,args] of [
    ['arrange_top',{top:[first],hand:[first]}],
    ['arrange_top',{hand:[g.s.agent.library[3].id]}],
    ['set_tapped',{cards:[ids[0],'missing'],tapped:true}],
    ['add_counters',{cards:[ids[0],'missing'],kind:'charge'}],
    ['cast_spell',{from:'exile',card:'missing',tap:[ids[0]]}],
  ]){
    await expect(call(name,args)).rejects.toThrow();
    expect(g.s).toEqual(before);
  }
  await call('add_counters',{cards:ids,kind:'charge'});
  expect(g.s.agent.battlefield.map(c=>c.counters.charge)).toEqual([1,1]);
});

test.each(['graveyard','exile'])('returning a tracked land consumes one copy from %s',from=>{
  const {game:g}=setup();
  g.playerInfo({[from+'_add']:['Island','Island']});
  const id=g.s.human[from][1].id;
  g.playerPermanent({action:'add',name:'Island',from,id});
  expect(g.s.human[from]).toHaveLength(1);
  expect(g.s.human.battlefield[0].id).toBe(id);
  expect(g.s.human.handCount).toBe(7);
});

test('opponent pays for spells and cannot cast lands',()=>{
  const {game:g}=setup();
  g.s.agent.hand.push(g.mk('Sol Ring'));
  expect(()=>g.castSpell('Sol Ring')).toThrow(/pay/);
  expect(()=>g.castSpell('Island')).toThrow(/land/);
  g.playLand('Island');
  g.castSpell('Sol Ring');
  expect(g.s.agent.battlefield[0].tapped).toBe(true);
});

test('snow payment needs a snow source',()=>{
  const {game:g}=setup();
  g.playerPermanent({action:'add',name:'Island'});
  expect(()=>g.playerPay('{S}')).toThrow();
  g.playerPermanent({action:'add',name:'Snow-Covered Island'});
  g.playerPay('{S}');
  expect(g.s.human.battlefield.map(c=>c.tapped)).toEqual([false,true]);
});

test('face-down cards conceal identity through reload and reveal in place',async()=>{
  const {game:g,call}=setup();
  g.s.agent.hand.push(g.mk('Chromeshell Crab'));
  await call('cast_spell',{card:'Chromeshell Crab',free:true,note:'face down'});
  const saved=new Game(JSON.parse(JSON.stringify(g.s)),g.cards);
  const c=saved.s.agent.battlefield[0];
  expect(JSON.stringify(saved.publicView())).not.toContain('Chromeshell Crab');
  expect(saved.coachSnapshot()).not.toContain('Chromeshell Crab');
  expect(saved.agentSnapshot()).toContain('Chromeshell Crab');
  expect(saved.currentPT(c)).toBe('2/2');
  saved.turnFaceUp(c.id,{cost:'{0}'});
  expect(c.name).toBe('Chromeshell Crab');
});

test('lifelink stacks with toxic damage but multiple lifelinks only gain once',()=>{
  const {game:g}=setup();
  g.createTokens({name:'Bat',text:'Creature lifelink, lifelink, toxic 1, toxic 2'});
  g.combatDamage('player',[{source:g.s.agent.battlefield[0].id,amount:2}]);
  expect([g.s.agent.life,g.s.human.life,g.s.human.poison]).toEqual([42,38,3]);
});
