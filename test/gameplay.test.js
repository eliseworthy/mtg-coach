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
  await act(['start_my_turn'],['play_land',{card:'Forest'}],['cast_spell',{card}],['end_my_turn']);
  const turns=infect?2:5;
  for(let turn=1;turn<=turns;turn++){
    await act(['start_my_turn'],['attack',{attackers:[card]}]);
    await act(['combat_damage',{to:'player',hits:[{source:card,amount:5}]}],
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
