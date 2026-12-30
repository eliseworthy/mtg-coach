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

test.each([false,true])('Elise equips Boots before combat, then Dwalin hits for six (extra Mountain and Treasure: %s)',async(extra)=>{
  const ctx=match();
  const {game:g,cards}=ctx;
  g.startTurn();
  g.endTurn();
  const name='Dwalin, Weaponmaster';
  const id=creature(ctx,'human',name,2,1,'First strike');
  g.byId(id).card.commander=true;
  const gear=(name,oracle_text)=>{
    cards.put({name,type_line:'Artifact — Equipment',oracle_text});
    const card=g.mk(name,'p');
    g.place('human','battlefield',card);
    return card.id;
  };
  const stick=gear('Beamtown Beatstick','Equipped creature gets +1/+0 and has menace.\nEquip {2}');
  const boots="Trailblazer's Boots";
  cards.put({name:boots,type_line:'Artifact — Equipment',mana_cost:'{2}',oracle_text:'Equipped creature has nonbasic landwalk.\nEquip {2}'});
  cards.offline=true;
  g.attach(stick,id,{side:'player',free:true});
  g.addCounters(stick,'hone',1);
  g.playerPermanent({action:'add',name:'Plains',count:3});
  if (extra) {
    g.playerPermanent({action:'add',name:'Mountain'});
    g.createTokens({name:'Treasure'},'human');
  }
  const tap=g.s.human.battlefield.filter(c=>c.name==='Plains').slice(0,2).map(c=>c.id);
  g.s.agent.life=34;
  g.addCommanderDamage('agent',name,6);
  const attach={card:boots,to:id,side:'player'};
  const attack=['player_attack',{attackers:[id]}];
  async function say(message,...batches){
    const replies=batches.map(batch=>({content:batch.map(([name,input={}],i)=>({type:'tool_use',id:String(i),name,input}))}));
    replies.push({content:[{type:'text',text:'Done.'}]});
    return runAgent({...ctx,llm:{create:async()=>replies.shift()}},g.s.playerName+': '+message);
  }
  const result=await say("plains, trailblazer's boots, equip it to dwalin",
    [['player_cast',{card:boots,tap}],['resolve_top'],['attach',{...attach,tap}],attack,
      ['combat_damage',{to:'you',hits:[{source:id,amount:5}]}]]);
  expect(result.actions.map(a=>a.error)).toEqual([false,false,false,true,true]);
  const equipped=g.s.human.battlefield.find(c=>c.name===boots);
  expect(equipped.attachedTo).toBe(id);
  const lands=g.s.human.battlefield.filter(c=>g.isLand(c));
  expect(lands.filter(c=>c.tapped)).toHaveLength(4);
  expect(lands.filter(c=>!c.tapped)).toHaveLength(extra?1:0);
  expect(g.s.human.battlefield.filter(c=>c.name==='Treasure')).toHaveLength(extra?1:0);
  expect(g.s.agent.life).toBe(34);
  expect(g.byId(id).card.tapped).toBe(false);
  const combat=await say('Dwalin attacks',[attack,['declare_blocks',{blocks:[]}],['resolve_combat'],['resolve_combat']]);
  expect(combat.actions.filter(a=>a.error)).toEqual([]);
  expect(g.byId(stick).card.counters.hone).toBe(2);
  expect(equipped.counters.hone).toBe(1);
  expect(g.s.agent.life).toBe(28);
  expect(g.s.agent.commanderDamageTaken[name]).toBe(12);
  await say('Treasure created and pass to you',[
    ['player_permanent',{action:'add',token:true,name:'Treasure'}],['start_my_turn']]);
  expect(g.s.active).toBe('agent');
  expect(g.s.human.battlefield.filter(c=>c.name==='Treasure')).toHaveLength(extra?2:1);
});

test('a failed equip stops even an announced attack and preserves the player’s mana choice',async()=>{
  const ctx=match();
  const {game:g,cards}=ctx;
  g.startTurn();
  g.endTurn();
  const id=creature(ctx,'human','Sword bearer',2,2);
  const name='Test sword';
  cards.put({name,type_line:'Artifact — Equipment',oracle_text:'Equip {2}'});
  g.playerPermanent({action:'add',name});
  g.playerPermanent({action:'add',name:'Island',tapped:true});
  g.playerPermanent({action:'add',name:'Plains',count:2});
  const island=g.s.human.battlefield.find(c=>c.name==='Island');
  const replies=[
    {content:[
      {type:'text',text:'The attack hit.'},
      {type:'tool_use',id:'equip',name:'attach',input:{side:'player',card:name,to:id,tap:[island.id]}},
      {type:'tool_use',id:'attack',name:'player_attack',input:{attackers:[id]}},
    ]},
    {content:[{type:'tool_use',id:'damage',name:'combat_damage',input:{to:'you',hits:[{source:id,amount:2}]}}]},
    {content:[{type:'text',text:'That Island is tapped. Which lands should I use?'}]},
  ];
  const result=await runAgent({...ctx,llm:{create:async()=>replies.shift()}},g.s.playerName+': Equip using my Island and attack.');
  expect(result.actions[0].result).toMatch(/already tapped/);
  expect(result.actions.every(a=>a.error)).toBe(true);
  expect(g.s.agent.life).toBe(40);
  expect(g.s.human.battlefield.filter(c=>c.tapped).map(c=>c.name)).toEqual(['Island']);
  expect(g.s.transcript.some(t=>t.text==='The attack hit.')).toBe(false);
});

test.each(['player_cast','player_pay','attach'])('%s uses Mountain and Treasure when the suggested Plains is tapped',async tool=>{
  const ctx=match();
  const {game:g,cards}=ctx;
  g.startTurn();
  g.endTurn();
  cards.offline=true;
  const card='Test gear';
  cards.put({name:card,type_line:'Artifact — Equipment',mana_cost:'{2}',oracle_text:'Equip {2}'});
  const to=creature(ctx,'human','Bearer',2,2);
  if(tool==='attach') g.playerPermanent({action:'add',name:card});
  g.playerPermanent({action:'add',name:'Plains',tapped:true});
  const tap=[g.s.human.battlefield.at(-1).id];
  g.playerPermanent({action:'add',name:'Mountain'});
  g.createTokens({name:'Treasure'},'human');
  const inputs={player_cast:{card,tap},player_pay:{cost:'{2}',tap},attach:{side:'player',card,to,tap}};
  const replies=[
    {content:[{type:'tool_use',name:tool,id:'pay',input:inputs[tool]}]},
    {content:[{type:'text',text:'Paid.'}]},
  ];
  const result=await runAgent({...ctx,llm:{create:async()=>replies.shift()}},g.s.playerName+': I pay two.');
  expect(result.actions[0].error).toBe(false);
  expect(g.s.human.battlefield.find(c=>c.name==='Mountain').tapped).toBe(true);
  expect(g.s.human.battlefield.some(c=>c.name==='Treasure')).toBe(false);
});

test('one opponent reply after tool rounds, with a separate coach note',async()=>{
  const ctx=match();
  const replies=[
    {content:[{type:'text',text:'I’ll start.'},{type:'tool_use',id:'start',name:'start_my_turn',input:{}}]},
    {content:[{type:'text',text:'I drew. <coach>Keep mana open.</coach> Ready?'}]},
  ];
  const seen=[];
  const result=await runAgent({...ctx,llm:{create:async()=>replies.shift()},
    onStep:()=>seen.push(ctx.game.s.transcript.length)},'Player: Pass.');
  expect(seen).toEqual([0,2]);
  expect(result.entries).toEqual(ctx.game.s.transcript);
  expect(result.entries.map(e=>[e.role,e.text])).toEqual([
    ['opponent','I drew. Ready?'],['coach','Keep mana open.'],
  ]);
});

test('a target choice pauses the equip until the player answers',async()=>{
  const ctx=match();
  const g=ctx.game;
  g.startTurn();
  g.endTurn();
  const id=creature(ctx,'human','Dwalin',2,1);
  ctx.cards.put({name:'Boots',type_line:'Artifact — Equipment',oracle_text:'Equip {2}'});
  g.playerPermanent({action:'add',name:'Boots'});
  g.playerPermanent({action:'add',name:'Plains',count:2});
  const attach={type:'tool_use',id:'boots',name:'attach',input:{card:'Boots',side:'player',to:id}};
  const replies=[
    {content:[{type:'text',text:'Is that okay, or do you want them on the Mauler instead?'},attach]},
    {content:[{...attach,id:'confirmed'}]},
    {content:[{type:'text',text:'Boots equipped.'}]},
  ];
  const llm={create:async()=>replies.shift()};
  await runAgent({...ctx,llm},'Player: Where are the Boots?');
  expect(g.attachmentsOf(g.byId(id).card)).toHaveLength(0);
  expect(g.s.human.battlefield.every(c=>!c.tapped)).toBe(true);
  expect(g.s.transcript).toHaveLength(1);
  await runAgent({...ctx,llm},'Player: Dwalin.');
  expect(g.attachmentsOf(g.byId(id).card)).toHaveLength(1);
  expect(g.s.transcript).toHaveLength(2);
});

async function conversation(ctx,words,...calls) {
  const replies=calls.map(([name,input={}],i)=>({content:[{type:'tool_use',id:'tool'+i,name,input}]}));
  replies.push({content:[{type:'text',text:'Done.'}]});
  return runAgent({...ctx,llm:{create:async()=>replies.shift()}},ctx.game.s.playerName+': '+words);
}

test('rules questions and an illegal response leave the original spell pending',async()=>{
  const ctx=match();
  ctx.cards.offline=true;
  ctx.game.startTurn();
  const spell=ctx.game.mk('Twins of Discord');
  ctx.cards.put({name:spell.name,type_line:'Creature',power:'8',toughness:'6'});
  ctx.cards.put({name:'Swords to Plowshares',type_line:'Instant',mana_cost:'{W}',oracle_text:'Exile target creature.'});
  ctx.game.s.agent.hand.push(spell);
  ctx.game.createTokens({name:'Treasure'},'human');
  await runTool({...ctx,interactive:true},'cast_spell',{card:spell.id,free:true});
  for(const words of ['I assume not but can gods willing protect against colorless','Is it a spell until combat?']){
    const result=await conversation(ctx,words,['resolve_top'],['end_my_turn']);
    expect(result.actions.every(a=>a.error)).toBe(true);
    reload(ctx);
    expect(ctx.game.s.stack.at(-1).waiting).toBe(true);
  }
  const attempted=await conversation(ctx,"I'll spend a treasure to cast Swords targeting Twins",
    ['player_cast',{card:'Swords to Plowshares',targets:spell.id}],['resolve_top']);
  expect(attempted.actions[0].result).toMatch(/target/);
  expect(attempted.actions[1].error).toBe(true);
  expect(ctx.game.s.human.battlefield[0].name).toBe('Treasure');
  await conversation(ctx,'alas no',['resolve_top']);
  expect(ctx.game.byId(spell.id).card.name).toBe(spell.name);
});

test('against Twins keeps the intended entry target through a reload',async()=>{
  const ctx=match();
  ctx.cards.offline=true;
  ctx.game.startTurn();
  ctx.game.endTurn();
  const id=creature(ctx,'agent','Twins of Discord',8,6);
  const card='Celebrate the Mountain-king';
  ctx.cards.put({name:card,type_line:'Enchantment',oracle_text:'When this enchantment enters, exile up to one target nonland permanent an opponent controls.'});
  await conversation(ctx,'I play a mountain and cast celebrate the mountain king against twins',['player_cast',{card,free:true}]);
  reload(ctx);
  expect(ctx.game.s.stack.at(-1).entryChoice).toBe(id);
  expect(ctx.game.s.human.battlefield.some(c=>c.name.toLowerCase()==='mountain')).toBe(true);
  const result=await runTool(ctx,'resolve_top',{});
  expect(result).toContain('Twins of Discord ('+id+')');
});

test('Mauler discounts equip and Boots prevent blocking against a nonbasic land',async()=>{
  const ctx=match();
  const {game:g,cards}=ctx;
  g.startTurn();
  g.endTurn();
  const attacker=creature(ctx,'human','Dwarven Mauler',2,1);
  const blocker=creature(ctx,'agent','Twins of Discord',8,6);
  const name="Trailblazer's Boots";
  cards.put({name,type_line:'Artifact — Equipment',oracle_text:'Equipped creature has nonbasic landwalk.\nEquip {2}'});
  cards.put({name:'Eldrazi Temple',type_line:'Land'});
  g.playerPermanent({action:'add',name});
  g.place('agent','battlefield',g.mk('Eldrazi Temple'));
  g.attach(name,attacker,{side:'human'});
  await runTool(ctx,'player_attack',{attackers:[attacker]});
  await expect(runTool(ctx,'declare_blocks',{blocks:[{attacker,blocker}]})).rejects.toThrow(/block/);
  g.moveCard('Eldrazi Temple','graveyard');
  await runTool(ctx,'declare_blocks',{blocks:[{attacker,blocker}]});
});

test('catches a skipped equip without repeating the spell, land or mana payment',async()=>{
  const ctx=match();
  const {game:g,cards}=ctx;
  cards.offline=true;
  g.startTurn();
  g.endTurn();
  const id=creature(ctx,'human','Scout',1,1);
  const card='Practice Sword';
  cards.put({name:card,type_line:'Artifact — Equipment',mana_cost:'{1}',oracle_text:'Equip {1}'});
  g.playerPermanent({action:'add',name:'Forest'});
  const replies=[
    {content:[{type:'tool_use',id:'cast',name:'player_cast',input:{card,pending:false}}]},
    {content:[{type:'text',text:'Sword resolved. Anything else?'}]},
    {content:[{type:'tool_use',id:'equip',name:'attach',input:{card,side:'player',to:id}}]},
    {content:[{type:'text',text:'Scout has the Sword.'}]},
  ];
  const result=await runAgent({...ctx,llm:{create:async()=>replies.shift()}},
    g.s.playerName+': Forest, cast Practice Sword and equip Scout.');
  expect(result.entries.map(e=>e.text)).toEqual(['Scout has the Sword.']);
  expect(result.actions.map(a=>a.tool)).toEqual(['player_cast','attach']);
  expect(g.s.human.battlefield.filter(c=>c.tapped)).toHaveLength(2);
  expect(g.s.human.battlefield.filter(c=>c.attachedTo===id)).toHaveLength(1);
  expect(g.s.stack).toHaveLength(0);
});

test('an unanswered attack instruction cannot silently become a pass',async()=>{
  const ctx=match();
  ctx.game.startTurn();
  ctx.game.endTurn();
  const id=creature(ctx,'human','Scout',1,1);
  const result=await conversation(ctx,'Scout attacks and I pass',['start_my_turn']);
  expect(result.actions[0].error).toBe(true);
  expect(ctx.game.s.active).toBe('human');
  expect(ctx.game.byId(id).card.tapped).toBe(false);
});

test('one bounded retry leaves a missing cast explicit rather than claiming success',async()=>{
  const ctx=match();
  ctx.game.startTurn();
  ctx.game.endTurn();
  let count=0;
  const llm={create:async()=>{ count++; return {content:[{type:'text',text:'Resolved.'}]}; }};
  const result=await runAgent({...ctx,llm},ctx.game.s.playerName+': I cast Sol Ring.');
  expect(count).toBe(2);
  expect(result.entries.map(e=>e.text)).toEqual([expect.stringMatching(/haven’t recorded.*cast/)]);
  expect(ctx.game.s.human.battlefield).toHaveLength(0);
});

test.each(['Oh dear, no', "I'm done responding", 'Not to the casting', 'Wahhh nope', 'NO RESPONSE'])(
  'one conversational decline is enough: %s',async words=>{
    const ctx=match();
    ctx.game.startTurn();
    const spell=ctx.game.mk('Sol Ring');
    ctx.game.s.agent.hand.push(spell);
    await runTool({...ctx,interactive:true},'cast_spell',{card:spell.id,free:true});
    reload(ctx);
    const reply=await conversation(ctx,words,['resolve_top']);
    expect(reply.actions[0].error).toBe(false);
    expect(ctx.game.s.stack).toHaveLength(0);
    expect(ctx.game.byId(spell.id).card.name).toBe('Sol Ring');
  }
);

test.each(['No, wait, I cast Counterspell', 'Oh no, can I respond?', 'Not yet'])(
  'an interruption keeps priority: %s',async words=>{
    const ctx=match();
    ctx.game.startTurn();
    const spell=ctx.game.mk('Sol Ring');
    ctx.game.s.agent.hand.push(spell);
    await runTool({...ctx,interactive:true},'cast_spell',{card:spell.id,free:true});
    const reply=await conversation(ctx,words,['resolve_top']);
    expect(reply.actions[0].error).toBe(true);
    expect(ctx.game.s.stack.at(-1).waiting).toBe(true);
  }
);

test.each(["I'll attack with Dwalin","I'm moving to combat. I'll attack with Dwalin","I'll swing at you with Dwalin"])(
  'an unambiguous illegal attack gets a reason immediately: %s',async words=>{
    const ctx=match();
    ctx.game.startTurn();
    ctx.game.endTurn();
    const id=creature(ctx,'human','Dwalin, Weaponmaster',2,1);
    ctx.game.byId(id).card.enteredTurn=ctx.game.s.turn;
    const reply=await conversation(ctx,words);
    expect(reply.entries[0].text).toMatch(/haste/);
    expect(ctx.game.s.agent.life).toBe(40);
    expect(ctx.game.byId(id).card.tapped).toBe(false);
  }
);

test('a correct explanation of an illegal play survives the skipped-action check',async()=>{
  const ctx=match();
  ctx.game.startTurn();
  ctx.game.endTurn();
  const reason="He's summoning sick. Give him a turn.";
  let calls=0;
  const llm={create:async()=>{calls++;return {content:[{type:'text',text:reason}]};}};
  const reply=await runAgent({...ctx,llm},ctx.game.s.playerName+': I attack with my commander');
  expect(calls).toBe(1);
  expect(reply.entries[0].text).toBe(reason);
});

test('a failed block cannot silently become no blocks and lethal damage',async()=>{
  const ctx=match();
  ctx.game.startTurn();
  const attacker=creature(ctx,'agent','Threat',9,9,'Menace');
  const blocker=creature(ctx,'human','Guard',1,1);
  ctx.game.s.human.life=5;
  await runTool({...ctx,interactive:true},'attack',{attackers:[attacker]});
  const result=await conversation(ctx,"I'll block Threat",['declare_blocks',{blocks:[{attacker,blocker}]}],
    ['declare_blocks',{blocks:[]}],['resolve_combat'],['end_game',{winner:'you'}]);
  expect(result.actions.every(a=>a.error)).toBe(true);
  expect(ctx.game.s.over).toBe(false);
  expect(ctx.game.s.human.life).toBe(5);
  await conversation(ctx,'Hit me',['declare_blocks',{blocks:[]}],['resolve_combat']);
  expect(ctx.game.s.human.life).toBe(-4);
});

test('differentiate fresh creatures from creatures already controlled before equipping',()=>{
  const ctx=match();
  ctx.game.startTurn();
  ctx.game.endTurn();
  const id=creature(ctx,'human','Scout',1,1);
  const card=ctx.game.byId(id).card;
  expect(ctx.game.agentSnapshot()).toContain('Scout (controlled since turn start)');
  card.enteredTurn=ctx.game.s.turn;
  expect(ctx.game.agentSnapshot()).toContain('Scout (summoning sick)');
});

test('drop routine closing prompts but preserve an outstanding response',async()=>{
  const ctx=match();
  ctx.game.startTurn();
  ctx.game.endTurn();
  const llm={create:async()=>({content:[{type:'text',text:'Sol Ring resolves. Anything else?'}]})};
  const result=await runAgent({...ctx,llm},ctx.game.s.playerName+': Okay.');
  expect(result.entries[0].text).toBe('Sol Ring resolves.');
  ctx.game.s.stack=[{side:'agent',card:ctx.game.mk('Sol Ring'),waiting:true}];
  const reply=await runAgent({...ctx,llm},ctx.game.s.playerName+': Wait.');
  expect(reply.entries[0].text).toContain('Anything else?');
});

test('a declared swing using the wrong tool routes only exact player IDs',async()=>{
  const ctx=match();
  ctx.game.startTurn();
  ctx.game.endTurn();
  const id=creature(ctx,'human','Scout',2,2);
  const attack=['attack',{attackers:[id]}];
  const bad=await conversation(ctx,'Waiting',attack);
  expect(bad.actions[0].error).toBe(true);
  expect(ctx.game.byId(id).card.tapped).toBe(false);
  const result=await conversation(ctx,'ok swing',attack,['declare_blocks',{blocks:[]}],['resolve_combat']);
  expect(result.actions.map(a=>a.tool)).toEqual(['player_attack','declare_blocks','resolve_combat']);
  expect(result.actions.every(a=>!a.error)).toBe(true);
  expect(ctx.game.s.agent.life).toBe(38);
});

test('light coaching does not repeat a summoning sickness explanation',async()=>{
  const ctx=match();
  ctx.game.startTurn();
  ctx.game.endTurn();
  const id=creature(ctx,'human','Scout',2,2);
  ctx.game.byId(id).card.enteredTurn=ctx.game.s.turn;
  const llm={create:async()=>({content:[{type:'text',text:'Scout has summoning sickness. <coach>Scout came down this turn.</coach>'}]})};
  const result=await runAgent({...ctx,llm},ctx.game.s.playerName+': I swing with Scout');
  expect(result.entries.map(e=>e.text)).toEqual(['Scout has summoning sickness.']);
});

test.each([
  ["Six got through. Your turn's done?",'Six got through.'],
  ['Boots equipped. Are you attacking, or is that it?', 'Boots equipped.'],
  ['The trigger is yours. Which creature are you targeting?', 'The trigger is yours. Which creature are you targeting?'],
])('only trim a routine trailing prompt: %s',async(text,expected)=>{
  const ctx=match();
  ctx.game.startTurn();
  ctx.game.endTurn();
  const llm={create:async()=>({content:[{type:'text',text}]})};
  const result=await runAgent({...ctx,llm},ctx.game.s.playerName+': Okay.');
  expect(result.entries[0].text).toBe(expected);
});
