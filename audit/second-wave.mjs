// From the repository root: node audit/second-wave.mjs [MTGJSON cache] [seed]
import {mkdirSync,existsSync,writeFileSync,readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import {Game} from '../src/game.js';
import {CardDB} from '../src/cards.js';
import {runTool} from '../src/tools.js';
const dir=process.argv[2]||'node_modules/.cache/betta-next';
mkdirSync(dir,{recursive:true});
const db=new CardDB({});
const decks=[];
for(const slug of 'BuckleUp_NEC CorruptingInfluence_ONC RebellionRising_ONC GrandLarceny_OTC QuickDraw_OTC TrickyTerrain_M3C SquirreledAway_BLC JumpScare_DSC DeadlyDisguise_MKC UrzaSIronAlliance_BRC CavalryCharge_MOC ExplorersOfTheDeep_LCC SliverSwarm_CMM QuantumQuandrix_C21 GraveyardOverdrive_M3C BloodRites_LCC'.split(' ')){
  const f=dir+'/'+slug+'.json';
  if(!existsSync(f)){
    const r=await fetch('https://mtgjson.com/api/v5/decks/'+slug+'.json');
    if(!r.ok)throw Error(slug);
    writeFileSync(f,await r.text());
  }
  const {data:d}=JSON.parse(readFileSync(f));
  for(const c of [...d.commander,...d.mainBoard])db.put({...c,mana_cost:c.manaCost,oracle_text:c.text,type_line:c.type,color_identity:c.colorIdentity,cmc:c.manaValue});
  assert.equal(d.mainBoard.reduce((n,c)=>n+c.count,0),99);
  decks.push({slug,commanders:d.commander.map(c=>c.name),cards:d.mainBoard.map(({name,count})=>({name,count}))});
}
db.lookup=async name=>db.get(name);
const make=(i=0,j=1)=>Game.create({agentDeck:decks[i],humanDeck:decks[j]},db);
const totals={games:0,rounds:0,casts:0,landPlays:0,attacks:0,reloads:0,life:0,commander:0,poison:0,limit:0};
const issues=new Map();
function flag(key,seed,detail){
  const rec=issues.get(key)||{seeds:new Set(),example:[seed,detail]};
  rec.seeds.add(seed);issues.set(key,rec);
}
function simulate(i,j,seed){
  let state=seed;
  function mix(arr){
    for(let k=arr.length-1;k>0;k--){
      state=(Math.imul(1664525,state)+1013904223)>>>0;
      const a=state%(k+1);
      [arr[k],arr[a]]=[arr[a],arr[k]];
    }
    return arr;
  }
  let g=make(i,j);
  const a=g.s.agent;
  a.library=mix([...a.hand.splice(0),...a.library].sort((x,y)=>Number(x.id.slice(1))-Number(y.id.slice(1))));
  g.drawCards(7,{quiet:true});
  const paper=mix(decks[j].cards.flatMap(c=>Array(c.count).fill(c.name)));
  const hand=paper.splice(0,7);
  totals.games++;
  for(let round=1;round<=18;round++){
    totals.rounds++;
    for(const side of ['human','agent']){
      const ai=side==='agent';
      if(ai)g.startTurn();
      const b=g.s[side];
      const names=ai?b.hand.map(c=>c.name):hand;
      const land=names.find(n=>db.isType(n,'land'));
      if(land){
        if(ai)g.playLand(land);
        else {g.playerPermanent({action:'add',name:land,from:'hand'});hand.splice(hand.indexOf(land),1)}
        if (/^This land enters tapped\./im.test(db.oracle(land)) && !b.battlefield.at(-1).tapped)
          flag('tapped land missed',seed,[round,side,land]);
        totals.landPlays++;
      }
      const choices=[...b.command.map(c=>c.name),...names].filter(n=>db.isType(n,'creature')&&db.get(n).mana_cost&&!db.get(n).mana_cost.includes('X')&&!n.includes('//'));
      for(const name of choices){
        const commander=b.command.some(c=>c.name===name);
        const before=b.life;
        const ready=b.battlefield.filter(c=>!c.tapped);
        let out;
        try{out=ai?g.castSpell(name):g.playerCast(name)}
        catch(e){if(/can't pay/.test(e.message))continue;throw e}
        if(!ai&&!commander)hand.splice(hand.indexOf(name),1);
        totals.casts++;
        if (/^This creature enters tapped\./im.test(db.oracle(name)) && !b.battlefield.at(-1).tapped)
          flag('unconditional tapped entry missed',seed,[round,side,name]);
        if (ready.some(c=>c.name==='Myr Convert' && c.tapped) && before-b.life<2)
          flag('Myr Convert life not paid',seed,[round,side,name]);
        if (/Myr Convert deals 1 damage/.test(out))
          flag('Myr Convert mispriced',seed,[round,side,name]);
        if(/deals 1 damage to them/.test(out)&&before===b.life)flag('pain payment unchanged',seed,[round,side,out]);
        break;
      }
      const attackers=b.battlefield.filter(c=>g.isCreature(c)&&!g.isSick(c)&&!c.tapped&&!g.hasKeyword(c,'defender')&&parseInt(g.currentPT(c))>0);
      const hits=[];
      for(const c of attackers){
        if(ai){
          try{g.attack([c.id])}catch(e){if(/can't attack/.test(e.message))continue;throw e}
        }else if(!g.hasKeyword(c,'vigilance'))c.tapped=true;
        hits.push({source:c.id,amount:parseInt(g.currentPT(c))});
      }
      const to=ai?'human':'agent';
      for(const step of [true,false]){
        const active=hits.filter(hit=>g.hasKeyword(g.byId(hit.source).card,'double strike')||step===g.hasKeyword(g.byId(hit.source).card,'first strike'));
        if(active.length)g.combatDamage(to,active,{step:step?'first':'regular'});
        totals.attacks+=active.length;
        const target=g.s[to];
        const lethal=target.life<=0?'life':target.poison>=10?'poison':Object.values(g.commanderDamageTally(to)).some(x=>x>=21)?'commander':null;
        if(lethal){totals[lethal]++;g.endGame(ai?'agent':'player',lethal);break}
      }
      const all=['library','command','hand','battlefield','graveyard','exile'].flatMap(z=>g.s.agent[z]);
      assert.equal(all.length,100);assert.equal(new Set(all.map(c=>c.id)).size,100);
      assert.equal(g.s.human.handCount,hand.length);
      const saved=new Game(JSON.parse(JSON.stringify(g.s)),db);
      assert.equal(JSON.stringify(saved.publicView()),JSON.stringify(g.publicView()));
      g=saved;totals.reloads++;
      if(g.s.over)return;
      if(ai){g.endTurn();hand.push(paper.shift())}
    }
  }
  totals.limit++;
}
for(let i=0;i<16;i++)for(let j=0;j<16;j++)if(i!==j)for(let k=0;k<2;k++){
  const seed=10000+32*i+2*j+k;
  if(process.argv[3]&&seed!==Number(process.argv[3]))continue;
  try{simulate(i,j,seed)}catch(e){console.error(seed,i,j);throw e}
}
assert(totals.games>0,'No matching replay');
console.log(totals);
for(const [key,rec] of issues)console.log(key,rec.seeds.size,rec.example);

// Independent small-board checks. Some actions are intentionally illegal.
const rows=[];
async function probe(label,expected,fn){
  const g=make(0,1);
  g.startTurn();
  const put=(name,side='human')=>{
    assert(db.get(name),name);
    g.place(side,'battlefield',g.mk(name));
    const c=g.s[side].battlefield.at(-1);
    c.enteredTurn=0;
    return c;
  };
  const pay=cost=>{
    try{g.playerPay(cost);return true}
    catch(e){if(!/can't pay/.test(e.message))throw e;return false}
  };
  const seen=await fn(g,put,pay,(name,input)=>runTool({game:g,cards:db},name,input));
  rows.push([seen===expected?'OK':'Gap',label,expected,seen]);
}
await probe('Myr Convert paying for white mana • life',38,(g,put,pay)=>{
  put('Myr Convert');assert(pay('{W}'));return g.s.human.life;
});
await probe('Can pay Myr Convert at one life',false,(g,put,pay)=>{
  put('Myr Convert');g.s.human.life=1;return pay('{G}');
});
await probe('Talisman of Hierarchy colored mode • life',39,(g,put,pay)=>{
  put('Talisman of Hierarchy');assert(pay('{B}'));return g.s.human.life;
});
await probe('Talisman of Hierarchy colorless mode • life',40,(g,put,pay)=>{
  put('Talisman of Hierarchy');assert(pay('{C}'));return g.s.human.life;
});
await probe('Can start an Azorius Signet alone',false,(g,put,pay)=>{
  put('Azorius Signet');return pay('{U}');
});
await probe('Azorius Signet filters one Forest into WU',true,(g,put,pay)=>{
  put('Azorius Signet');put('Forest');return pay('{W}{U}');
});
await probe('Exotic Orchard makes blue opposite no lands',false,(g,put,pay)=>{
  put('Exotic Orchard');return pay('{U}');
});
await probe('Fellwar Stone makes blue opposite only Forest',false,(g,put,pay)=>{
  put('Fellwar Stone');put('Forest','agent');return pay('{U}');
});
await probe('Three Urza lands can produce seven',true,(g,put,pay)=>{
  for(const n of ['Mine','Tower','Power Plant'])put("Urza's "+n);
  return pay('{7}');
});
await probe('Gemhide Sliver grants Galerider a mana ability',true,(g,put,pay)=>{
  const c=put('Gemhide Sliver');c.tapped=true;put('Galerider Sliver');return pay('{R}');
});
await probe('Sliver lord grants size across both boards','2/2',(g,put)=>{
  put('Sinew Sliver');return g.currentPT(put('Galerider Sliver','agent'));
});
await probe('Hardened Scales • counters after one +1/+1 event',2,(g,put)=>{
  put('Hardened Scales');const c=put('Galerider Sliver');g.addCounters(c.id,'+1/+1');return c.counters['+1/+1'];
});
await probe('Temple of Silence enters tapped by default',true,(g)=>{
  g.s.agent.hand.push(g.mk('Temple of Silence'));g.playLand('Temple of Silence');return g.s.agent.battlefield[0].tapped;
});
await probe('Glistening Sphere resolves tapped',true,(g)=>{
  g.playerCast('Glistening Sphere',{free:true});return g.s.human.battlefield[0].tapped;
});
await probe('Stolen commander • owner keeps identity',true,g=>{
  const c=g.s.agent.command[0];g.moveCard(c.id,'battlefield');g.changeControl(c.id,'player');
  return g.commanderColors('agent').includes('U');
});
await probe('Stolen commander • thief does not gain blue',false,g=>{
  const c=g.s.agent.command[0];g.moveCard(c.id,'battlefield');g.changeControl(c.id,'player');
  return g.commanderColors('human').includes('U');
});
await probe('Stolen commander dies • goes to owner command',1,g=>{
  const c=g.s.agent.command[0];g.moveCard(c.id,'battlefield');g.changeControl(c.id,'player');
  g.playerPermanent({action:'remove',id:c.id});return g.s.agent.command.length;
});
await probe('Face-down Krosan Colossus on paper board • size','2/2',g=>{
  g.playerCast('Krosan Colossus',{free:true,note:'face down'});return g.publicView().human.battlefield[0].size;
});
await probe('Paper morph name visible to opponent snapshot',false,g=>{
  g.playerCast('Krosan Colossus',{free:true,note:'face down'});return g.agentSnapshot().includes('Krosan Colossus');
});
await probe('Agent face-down creature pays for Sol Ring as mana source',false,(g)=>{
  g.s.agent.hand.push(g.mk('Krosan Colossus'),g.mk('Sol Ring'));
  g.castSpell('Krosan Colossus',{free:true,note:'face down'});g.endTurn();g.startTurn();
  try{g.castSpell('Sol Ring',{tap:[g.s.agent.battlefield[0].id]});return true}
  catch(e){if(!/pay/.test(e.message))throw e;return false}
});
await probe('Same attacker twice in one damage step • life',39,(g,put)=>{
  const c=put('Galerider Sliver','agent');
  g.attack([c.id]);g.combatDamage('player',[{source:c.id,amount:1},{source:c.id,amount:1}]);return g.s.human.life;
});
await probe('Countered commander • next tax',2,g=>{
  g.castSpell(g.s.agent.command[0].id,{free:true,resolvesTo:'countered'});
  return g.commanderTax('agent',decks[0].commanders[0]);
});
await probe('Scry zero exposes a card ID',false,g=>g.lookAtTop(0).includes(g.s.agent.library[0].id));
await probe('Repeated tracked exile cast can reuse one Sol Ring',false,async(g,put,pay,tool)=>{
  g.endTurn();
  g.playerInfo({exile_add:['Sol Ring']});
  const cast=()=>tool('player_cast',{card:'Sol Ring',from:'exile',free:true});
  await cast();
  assert.equal(g.s.human.battlefield.length,1);
  await assert.rejects(cast(),/exile/);
  return g.s.human.battlefield.length>1;
});
console.log('|Result|Probe|Expected|Observed|\n|---|---|---|---|');
for(const row of rows)console.log('|'+row.join('|')+'|');
console.log(rows.filter(r=>r[0]==='Gap').length,'gaps in',rows.length,'probes');

assert.equal(rows.length,24);
assert.equal(rows.filter(row=>row[0]==='Gap').length,0);
assert.equal(issues.size,0);
if(!process.argv[3])assert.equal(totals.games,480);
