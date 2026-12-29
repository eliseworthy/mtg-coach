import {readFileSync, existsSync, mkdirSync, writeFileSync} from 'node:fs';
import {parseDecklist} from '../src/deck.js';
import {Game} from '../src/game.js';
import {CardDB} from '../src/cards.js';
import {runTool} from '../src/tools.js';
import {ruleTopics} from '../src/rule-topics.js';
import assert from 'node:assert/strict';

const dir = process.argv[2] || 'node_modules/.cache/betta-precons';
mkdirSync(dir,{recursive:true});
const db = new CardDB({});
db.lookup = async name => {assert(db.get(name),name); return db.get(name)};
const decks = {};
console.log('# Precon audit results\n\n|Deck|Commander|Cards|Warnings|\n|---|---|---|---|');
for(const slug of 'EvasiveManeuvers_C13 MindSeize_C13 GuidedByNature_C14 PlunderTheGraves_C15 BreedLethality_C16 ArcaneWizardry_C17 NatureSVengeance_C18 SubjectiveReality_C18 MysticIntellect_C19 PrimalGenesis_C19 FacelessMenace_C19 TimelessWisdom_C20'.split(' ')){
  const file = dir+'/'+slug+'.json';
  const url = 'https://mtgjson.com/api/v5/decks/'+slug+'.json';
  if(!existsSync(file)){
    const res = await fetch(url);
    if(!res.ok) throw Error(slug+' '+res.status);
    writeFileSync(file,await res.text());
  }
  const {data:d} = JSON.parse(readFileSync(file));
  const all = [...d.commander,...d.mainBoard];
  for(const c of all) db.put({...c, type_line:c.type, mana_cost:c.manaCost, oracle_text:c.text, cmc:c.manaValue});
  const deck = parseDecklist(all.map(c=>c.count+' '+c.name).join('\n'),d.commander[0].name);
  decks[slug.split('_')[0]]=deck;
  console.log('|['+d.name+']('+url+')|'+deck.commanders+'|'+deck.total+'|'+deck.warnings.join(', ')+'|');
}
const game = (agentDeck,humanDeck=agentDeck)=>Game.create({agentDeck,humanDeck},db);
let runs=0;
for(const a of Object.values(decks)) for(const b of Object.values(decks)){
  if(a===b) continue;
  let g=game(a,b);
  g.mulligan();g.mulligan();g.putOnBottom([g.s.agent.hand[0].id]);
  assert.equal(g.s.agent.hand.length,6);
  for(let i=0;i<10;i++){
    g.startTurn();
    const land=g.s.agent.hand.find(c=>g.isLand(c));
    if(land) g.playLand(land.id);
    g.endTurn();
    g=new Game(JSON.parse(JSON.stringify(g.s)),db);
    const s=g.s.agent;
    const cards=[...s.hand,...s.library,...s.command,...s.battlefield];
    assert.equal(new Set(cards.map(c=>c.id)).size,100);
    assert.equal(cards.length,100);
    assert.equal(s.hand.length+s.battlefield.length,7+i);
    assert.equal(g.s.human.handCount,8+i);
    assert.equal(g.s.human.command[0].name,b.commanders[0]);
    g.publicView();g.agentSnapshot();g.coachSnapshot();
  }
  runs++;
}
console.log('\n'+runs+' ordered pairings passed ten rounds of draw, land, hand-count and JSON reload checks after mulligans.\n');
console.log('|Deck|Scenario|Expected|Observed|Result|\n|---|---|---|---|---|');
let n=0, gaps=0;
async function probe(key,title,expected,fn){
  const g=game(decks[key]);
  const tool=(name,input)=>runTool({game:g,cards:db},name,input);
  const actual=await fn(g,g.s.agent,g.s.human,tool);
  const pass=actual===expected;
  n++;if(!pass)gaps++;
  console.log('|'+[key,title,expected,actual,pass?'OK':'Gap'].join('|')+'|');
}
const reject=async fn=>{try{await fn()}catch(e){assert.match(e.message,/find|available|isn't|not |No |mana|pay|land/i);return true}return false};
const top='SubjectiveReality', wind='NatureSVengeance', elf='GuidedByNature', atr='BreedLethality', flash='MysticIntellect';
for(const mode of ['duplicate','missing']){
  await probe(top,'Rejected arrange_top ('+mode+') cards lost',0,async(g,a,h,t)=>{
    g.lookAtTop(3);
    const id=a.library[0].id, before=a.library.length;
    assert(await reject(()=>t('arrange_top',{top:[id],hand:[mode==='duplicate'?id:'bad-id']})));
    return before-a.library.length;
  });
}
await probe(top,'Look at 1, take card 8 into hand: rejected',true,async(g,a,h,t)=>{
  g.lookAtTop(1);return reject(()=>t('arrange_top',{hand:[a.library[7].id]}));
});
await probe(atr,'Failed proliferate: counters left on first target',0,async(g,a,h,t)=>{
  g.createTokens({name:'Saproling'});
  const c=a.battlefield[0];
  assert(await reject(()=>t('add_counters',{cards:[c.id,'bad-id'],kind:'+1/+1',amount:1})));
  return c.counters?.['+1/+1']||0;
});
await probe('EvasiveManeuvers','Derevi enters by activated ability: next tax',0,async(g,a,h,t)=>{
  await t('player_permanent',{action:'add',name:h.command[0].name,from:'command'});
  return g.commanderTax('human',h.battlefield[0].name);
});
await probe('EvasiveManeuvers','Owner elects to leave dead commander in graveyard',1,(g,a,h)=>{
  g.moveCard(a.command[0].id,'battlefield');g.moveCard(a.battlefield[0].id,'graveyard',{keepZone:true});return a.graveyard.length;
});
for(const [key,name,from] of [[wind,'Forest','graveyard'],['PlunderTheGraves','Sakura-Tribe Elder','graveyard'],[top,'Sol Ring','exile']]){
  await probe(key,name+' returned from '+from+' via player_permanent: old copies remaining',0,async(g,a,h,t)=>{
    g.playerInfo({[from+'_add']:[name]});
    await t('player_permanent',{action:'add',name,from});
    assert.equal(h.battlefield.length,1);return h[from].length;
  });
}
await probe('MindSeize','Steal tapped creature without untap: still tapped',true,(g,a,h)=>{
  g.createTokens({name:'Zombie',tapped:true});g.changeControl(a.battlefield[0].id,'player');return h.battlefield[0].tapped;
});
await probe('MindSeize','Stolen nontoken dies: in original owner graveyard',1,(g,a,h)=>{
  g.place('agent','battlefield',g.mk('Sol Ring'));g.changeControl(a.battlefield[0].id,'player');
  g.playerPermanent({action:'remove',id:h.battlefield[0].id});return a.graveyard.length;
});
for(const who of ['agent','human']) for(const countered of [true,false]){
  await probe(flash,who+' flashback Think Twice '+(countered?'countered':'resolved')+' using default destination: exiled',1,async(g,a,h,t)=>{
    const name='Think Twice';
    g.place(who,'graveyard',g.mk(name));
    for(let i=0;i<3;i++) g.place(who,'battlefield',g.mk('Island'));
    await t(who==='agent'?'cast_spell':'player_cast',{card:name,from:'graveyard',cost:'{2}{U}',note:'flashback',...(countered?{resolves_to:'countered'}:{})});
    assert.equal(g.s[who].battlefield.filter(c=>c.tapped).length,3);
    return g.s[who].exile.length;
  });
}
await probe('ArcaneWizardry','Token copy bounced: extra cards in hand',0,(g,a,h)=>{
  g.playerPermanent({action:'add',name:'Wizard',token:true});
  g.playerPermanent({action:'remove',name:'Wizard',to:'hand'});return h.handCount-7;
});
for(const count of [0,1,50,64]) await probe('PrimalGenesis','Requested '+count+' tokens',count,(g,a)=>{
  g.createTokens({name:'Rhino',count});return a.battlefield.length;
});
await probe(elf,'Opponent casts commander with no mana on empty board: rejected',true,(g,a)=>reject(()=>g.castSpell(a.command[0].id)));
await probe(elf,'Paper player casts commander with no mana on empty board: rejected',true,(g,a,h)=>reject(()=>g.playerCast(h.command[0].name)));
await probe(elf,'Opponent casts a Forest as a spell: rejected',true,(g,a)=>{
  g.place('agent','hand',g.mk('Forest'));return reject(()=>g.castSpell('Forest'));
});
await probe(atr,'Ambiguous prefix selects neither of two distinct cards',-1,g=>g.indexOf([g.mk('Sol Ring'),g.mk('Solidarity of Heroes')],'Sol'));
await probe('TimelessWisdom','Cycle a card, draw one: hand size',7,(g,a,h)=>{
  g.playerInfo({discarded:['Island'],drew:1});return h.handCount;
});
const reload=g=>new Game(JSON.parse(JSON.stringify(g.s)),db);
await probe(top,'Failed arrange followed by reload: total agent cards',100,async(g,a,h,t)=>{
  g.lookAtTop(2);
  assert(await reject(()=>t('arrange_top',{top:[a.library[0].id,'missing']})));
  const saved=reload(g).s.agent;
  return saved.library.length+saved.hand.length+saved.command.length;
});
await probe(atr,'Retry corrected counter batch after reload: first target counters',1,async(g,a,h,t)=>{
  g.createTokens({name:'Saproling',count:2});
  const ids=a.battlefield.map(c=>c.id);
  assert(await reject(()=>t('add_counters',{cards:[ids[0],'bad-id'],kind:'+1/+1'})));
  const saved=reload(g);
  saved.addCounters(ids,'+1/+1');
  return saved.s.agent.battlefield[0].counters['+1/+1'];
});
await probe(wind,'Two returns of one destroyed Forest after reload: lands on board',1,async(g,a,h,t)=>{
  g.playerInfo({graveyard_add:['Forest']});
  const add={action:'add',name:'Forest',from:'graveyard'};
  await t('player_permanent',add);
  g.playerPermanent({action:'remove',name:'Forest'});
  const saved=reload(g);
  saved.playerPermanent(add);
  return saved.s.human.battlefield.length;
});
await probe(wind,'Same cycle: ghost lands in graveyard',0,(g,a,h)=>{
  g.playerInfo({graveyard_add:['Forest']});
  for(let i=0;i<2;i++){
    g.playerPermanent({action:'add',name:'Forest',from:'graveyard'});
    if(!i)g.playerPermanent({action:'remove',name:'Forest'});
  }
  return reload(g).s.human.graveyard.length;
});
await probe('EvasiveManeuvers','Failed tap batch: tapped after reload',false,async(g,a,h,t)=>{
  g.createTokens({name:'Bird'});
  assert(await reject(()=>t('set_tapped',{cards:[a.battlefield[0].id,'missing'],tapped:true})));
  return reload(g).s.agent.battlefield[0].tapped;
});
await probe('FacelessMenace','Named morph with face-down note: true name visible on board',false,async(g,a,h,t)=>{
  g.startTurn();
  const name='Chromeshell Crab';
  g.place('agent','hand',g.mk(name));
  for(let i=0;i<3;i++) g.place('agent','battlefield',g.mk('Island'));
  await t('cast_spell',{card:name,note:'face down (morph)'});
  const board=reload(g).publicView().agent.battlefield;
  assert.equal(board.at(-1).size,'2/2');
  return board.some(c=>c.name===name);
});
await probe('TimelessWisdom','Zero-card draw: hand delta',0,async(g,a,h,t)=>{
  await t('draw_cards',{count:0});return a.hand.length-7;
});
await probe('TimelessWisdom','Private hand marker reaches opponent snapshot',false,g=>{
  g.setPrivateHand(['PRIVATE_SENTINEL']);return reload(g).agentSnapshot().includes('PRIVATE_SENTINEL');
});
await probe('TimelessWisdom','Private hand marker reaches coach snapshot',true,g=>{
  g.setPrivateHand(['PRIVATE_SENTINEL']);return reload(g).coachSnapshot().includes('PRIVATE_SENTINEL');
});
await probe('ArcaneWizardry','Failed cast from empty exile: mana source tapped',false,async(g,a,h,t)=>{
  g.place('agent','battlefield',g.mk('Sol Ring'));
  assert(await reject(()=>t('cast_spell',{card:'missing',from:'exile',tap:[a.battlefield[0].id]})));
  return reload(g).s.agent.battlefield[0].tapped;
});
console.log('\n'+gaps+' gaps / '+n+' selected scenarios.\n');
const terms='morph manifest megamorph cycling madness dredge retrace flashback populate proliferate blink foretell escape adventure discover cascade myriad encore unearth landfall mutate suspend exploit convoke ninjutsu surveil scry mill'.split(' ');
const missing = terms.filter(term=>!ruleTopics(term).length);
console.log('Missing topics: '+(missing.join(', ') || 'none')+'.');
assert.equal(runs,132);
assert.equal(n,35);
assert.equal(gaps,0);
assert.deepEqual(missing,[]);
