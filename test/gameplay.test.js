import { expect, test } from 'vitest';
import { execFileSync } from 'node:child_process';
import { Game } from '../src/game.js';
import { CardDB } from '../src/cards.js';
import { Profile } from '../src/profile.js';
import { runAgent } from '../src/agent.js';
import { runTool } from '../src/tools.js';

function match() {
  const cards = new CardDB('test/fixtures/cards.json');
  const agentDeck = {commanders:['Practice Commander'], cards:[{name:'Forest', count:99}]};
  const game = Game.create({agentDeck},cards);
  return {game,cards,profile:new Profile({})};
}

function reload(ctx) {
  ctx.game = new Game(JSON.parse(JSON.stringify(ctx.game.s)),ctx.cards);
}

test('keyword and ability audit stays green',()=>{
  const report = execFileSync(process.execPath,['audit/keywords.mjs'],{encoding:'utf8'});
  expect(report).toContain('0 gaps across 40 targeted checks.');
});

test.each([false,true])('play through lethal via the agent loop with reloads, infect=%s',async infect=>{
  const ctx=match();
  ctx.cards.put({name:'Practice Commander',type_line:'Legendary Creature',mana_cost:'{G}',
    power:'5',toughness:'5',oracle_text:infect?'Infect':'Vigilance'});
  let seq=0;
  async function act(...steps) {
    const replies=steps.map(([name,input={}])=>({content:[{type:'tool_use',id:'step'+(++seq),name,input}]}));
    replies.push({content:[{type:'text',text:'Done.'}]});
    const llm={create:async()=>replies.shift()};
    const result=await runAgent({...ctx,llm},'Player: Continue.');
    expect(replies).toHaveLength(0);
    expect(result.actions.filter(a=>a.error)).toEqual([]);
    reload(ctx);
  }
  const card=ctx.game.s.agent.command[0].id;
  await act(['start_my_turn'],['play_land',{card:'Forest'}],['cast_spell',{card}]);
  await act(['resolve_top'],['end_my_turn']);
  const turns=infect?2:5;
  for(let turn=1;turn<=turns;turn++){
    await act(['start_my_turn'],['attack',{attackers:[card]}]);
    await act(['declare_blocks',{blocks:[]}],['resolve_combat'],
      turn===turns?['end_game',{winner:'you',summary:infect?'Ten poison.':'Commander damage.'}]:['end_my_turn']);
    const s=ctx.game.s;
    expect(s.human.life).toBe(infect?40:40-turn*5);
    expect(s.human.poison||0).toBe(infect?turn*5:0);
    expect(s.human.commanderDamageTaken['Practice Commander']).toBe(turn*5);
    expect(s.over).toBe(turn===turns);
  }
  expect(ctx.game.s.winner).toBe('agent');
  expect(ctx.profile.d.games).toHaveLength(1);
});

test('seeded zone moves and rejected actions preserve card identity across reloads',async()=>{
  const ctx=match();
  const zones=['hand','library','graveyard','exile','battlefield'];
  const ids=()=>zones.flatMap(z=>ctx.game.s.agent[z].map(c=>c.id)).sort();
  const initial=ids();
  let seed=20261229;
  const pick=arr=>arr[(seed=(Math.imul(1664525,seed)+1013904223)>>>0)%arr.length];
  for(let i=0;i<200;i++){
    const a=ctx.game.s.agent;
    const from=pick(zones.filter(z=>a[z].length));
    const to=pick(zones.filter(z=>z!==from));
    await runTool(ctx,'move_card',{card:pick(a[from]).id,from,to});
    if(a.battlefield.length && i%3===0){
      const before=structuredClone(ctx.game.s);
      await expect(runTool(ctx,'set_tapped',{cards:[pick(a.battlefield).id,'missing'],tapped:true})).rejects.toThrow();
      expect(ctx.game.s).toEqual(before);
    }
    reload(ctx);
    expect(ids()).toEqual(initial);
  }
});

test('agent retries a rejected batch without replaying earlier successful actions',async()=>{
  const ctx=match();
  ctx.game.createTokens({name:'Elf',count:2,power:1,toughness:1});
  const cards=ctx.game.s.agent.battlefield.map(c=>c.id);
  const counter=(id,targets)=>({type:'tool_use',name:'add_counters',id,input:{kind:'charge',cards:targets}});
  const replies=[
    {content:[counter('one',[cards[0]]),counter('two',[cards[0],'bad-id'])]},
    {content:[counter('three',cards)]},
    {content:[{type:'text',text:'Resolved.'}]},
  ];
  const llm={create:async()=>replies.shift()};
  const result=await runAgent({...ctx,llm},'Player: Resolve.');
  expect(result.actions.map(a=>a.error)).toEqual([false,true,false]);
  reload(ctx);
  expect(ctx.game.s.agent.battlefield.map(c=>c.counters.charge)).toEqual([2,1]);
});

function creature(ctx,side,name,power,toughness,oracle_text='') {
  ctx.cards.put({name,type_line:'Creature',power:String(power),toughness:String(toughness),oracle_text});
  const c = ctx.game.mk(name,side==='human'?'p':'c');
  ctx.game.place(side,'battlefield',c);
  ctx.game.byId(c.id).card.enteredTurn = 0;
  return c.id;
}

test('priority survives saving, a counter spends mana and a resolved spell cannot be countered',async()=>{
  const ctx=match();
  ctx.game.startTurn();
  ctx.interactive=true;
  const elf=ctx.game.mk('Llanowar Elves');
  ctx.game.s.agent.hand.push(elf);
  for(let i=0;i<2;i++) ctx.game.playerPermanent({action:'add',name:'Island'});
  await runTool(ctx,'cast_spell',{card:elf.id,free:true});
  reload(ctx);
  await expect(runTool(ctx,'resolve_top',{})).rejects.toThrow(/priority/);
  ctx.game.s.stack.at(-1).waiting=false;
  await runTool(ctx,'player_cast',{card:'Counterspell',targets:elf.id});
  reload(ctx);
  await runTool(ctx,'resolve_top',{});
  expect(ctx.game.s.agent.graveyard.map(c=>c.id)).toContain(elf.id);
  expect(ctx.game.s.human.battlefield.every(c=>c.tapped)).toBe(true);
  expect(ctx.game.s.stack).toHaveLength(0);
  await expect(runTool(ctx,'player_cast',{card:'Counterspell',free:true})).rejects.toThrow(/pending spell/);
});

test('double strike keeps a dead blocker blocking, trample assigns lethal once and both sides gain life',async()=>{
  const ctx=match();
  ctx.game.startTurn();
  const a=creature(ctx,'agent','Test attacker',5,5,'Double strike, trample, deathtouch, lifelink');
  const b=creature(ctx,'human','Test blocker',2,4,'First strike, lifelink');
  await runTool(ctx,'attack',{attackers:[a]});
  await runTool(ctx,'declare_blocks',{blocks:[{attacker:a,blocker:b}]});
  await expect(runTool(ctx,'combat_damage',{to:'player',hits:[{source:a,amount:5}]})).rejects.toThrow();
  await runTool(ctx,'resolve_combat',{});
  expect(ctx.game.byId(b)).toBeNull();
  expect(ctx.game.s.human.life).toBe(38);
  reload(ctx);
  await runTool(ctx,'resolve_combat',{});
  expect(ctx.game.s.human.life).toBe(33);
  expect(ctx.game.s.agent.life).toBe(50);
  await expect(runTool(ctx,'resolve_combat',{})).rejects.toThrow();
});

test('a blink invalidates an attacker and a pending Aura even with the same ID',async()=>{
  const ctx=match();
  ctx.game.startTurn();
  const id=creature(ctx,'agent','Runner',2,2,'Vigilance');
  await runTool(ctx,'attack',{attackers:[id]});
  await expect(runTool(ctx,'attack',{attackers:[id]})).rejects.toThrow();
  await runTool(ctx,'player_cast',{card:'Pacifism',permission:true,pending:true,free:true,attach_to:id});
  ctx.game.moveCard(id,'exile');
  ctx.game.moveCard(id,'battlefield');
  reload(ctx);
  await runTool(ctx,'resolve_top',{});
  expect(ctx.game.s.human.graveyard.at(-1).name).toBe('Pacifism');
  await expect(runTool(ctx,'combat_damage',{to:'player',hits:[{source:id,amount:2}]})).rejects.toThrow();
});

test('completed games reject new actions and conflicting results across reloads',async()=>{
  const ctx=match();
  await runTool(ctx,'end_game',{winner:'you',summary:'Concession'});
  reload(ctx);
  await runTool(ctx,'end_game',{winner:'you',summary:'Concession'});
  await expect(runTool(ctx,'end_game',{winner:'player'})).rejects.toThrow();
  await expect(runTool(ctx,'draw_cards',{count:1})).rejects.toThrow();
  expect(ctx.profile.d.record.agent).toBe(1);
  expect(ctx.game.s.winner).toBe('agent');
});

test('flying and menace require two eligible blockers and block attempts are atomic',async()=>{
  const ctx=match();
  ctx.game.startTurn();
  const attacker=creature(ctx,'agent','Dragon',4,4,'Flying, menace');
  const blockers=['','Reach','Flying'].map((ability,i)=>({
    attacker,blocker:creature(ctx,'human','Guard '+i,1,1,ability)
  }));
  await runTool(ctx,'attack',{attackers:[attacker]});
  await expect(runTool(ctx,'declare_blocks',{blocks:blockers.slice(0,2)})).rejects.toThrow();
  await expect(runTool(ctx,'declare_blocks',{blocks:blockers.slice(1,2)})).rejects.toThrow();
  await runTool(ctx,'declare_blocks',{blocks:blockers.slice(1)});
  await runTool(ctx,'resolve_combat',{});
  expect(ctx.game.s.human.life).toBe(40);
  expect(ctx.game.s.human.battlefield.map(c=>c.id)).toEqual([blockers[0].blocker]);
});

test.each([['Hexproof','human',false],['Hexproof','agent',true],['Shroud','agent',false],['Protection from white','human',false]])(
  '%s on %s checks the spell controller and color',async(ability,side,allowed)=>{
    const ctx=match();
    ctx.game.startTurn();
    ctx.cards.put({name:'Test removal',type_line:'Instant',colors:['W'],oracle_text:'Exile target creature.'});
    const target=creature(ctx,side,'Guard',2,2,ability);
    const spell=ctx.game.mk('Test removal');
    ctx.game.s.agent.hand.push(spell);
    const action=runTool(ctx,'cast_spell',{card:spell.id,free:true,targets:target,pending:true});
    if (allowed) await action;
    else {
      await expect(action).rejects.toThrow(/target/);
      expect(ctx.game.s.agent.hand.map(c=>c.id)).toContain(spell.id);
    }
  }
);
