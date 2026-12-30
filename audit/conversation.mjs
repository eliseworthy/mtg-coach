// node audit/conversation.mjs [9b2e17b 49ed3c3 work]
// Scripted model, real game loop. No production data or API calls.
import {execFileSync} from 'node:child_process';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
const refs=process.argv.length>2?process.argv.slice(2):['9b2e17b','49ed3c3','work'];
const log=console.log;
const rows=new Map();
const say=text=>({type:'text',text});
const tool=(name,input={})=>({type:'tool_use',name,input,id:'t'+name});
async function audit(root,ref){
  const load=name=>import(pathToFileURL(join(root,'src',name+'.js')));
  const [{Game},{CardDB},{Profile},{runAgent},{TOOLS}]=await Promise.all(['game','cards','profile','agent','tools'].map(load));
  const stack=TOOLS.some(t=>t.name==='resolve_top');
  function setup(){
    const cards=new CardDB('test/fixtures/cards.json');
    cards.offline=true;
    const game=Game.create({firstPlayer:'human',playerName:'Sam',agentDeck:{commanders:[],cards:[{name:'Forest',count:30}]}},cards);
    const ctx={game,cards,profile:new Profile({})};
    const send=async(message,...script)=>{
      let calls=0;
      const llm={create:async()=>({content:script[calls++] || [say('Okay.')]})};
      const result=await runAgent({...ctx,llm},'Sam: '+message);
      return {...result,calls};
    };
    return {game,s:game.s,cards,send};
  }
  function check(label,ok){
    if(!rows.has(label)) rows.set(label,{});
    rows.get(label)[ref]=ok===null?'—':ok?'pass':'FAIL';
  }
  for(const msg of ['Mountain, pass','Island and pass to you','Forest, go','Plains. Your turn.','Swamp, done']){
    const {s,send}=setup();
    await send(msg);
    check(msg,s.human.battlefield.length===1 && s.active==='agent');
  }
  for(const msg of ['I play a Forest.','Forest','Island, cast Mind Stone','I play Forest, any responses?','Plains, and then Mind Stone']){
    const {s,send}=setup();
    await send(msg);
    check('land: '+msg,s.human.battlefield.length===1);
  }
  {
    const {s,send}=setup();
    await send('I play Forest.');
    await send('I played a Forest and pass to you',[tool('player_permanent',{action:'add',name:'Forest'})]);
    check('restated land once',s.human.battlefield.length===1);
  }
  for(const msg of ['Can I play Forest?','If I play a Forest, can you respond?','What happens if I attack?']){
    const {s,send}=setup();
    await send(msg,[tool('start_my_turn')]);
    check('pause: '+msg,s.active==='human' && !s.human.battlefield.length);
  }
  for(const msg of ['I cast Sol Ring','I cast Sol Ring. Any responses?','I cast Sol Ring, any responses?']){
    const {s,send,game}=setup();
    game.playerPermanent({action:'add',name:'Forest'});
    await send(msg,[tool('player_cast',{card:'Sol Ring',pending:false})]);
    check(msg,s.human.battlefield.some(c=>c.name==='Sol Ring'));
  }
  {
    const {s,send}=setup();
    await send('pass',[say('Untapping.'),tool('start_my_turn')],[say('Forest. <coach>Keep mana up.</coach> Your turn.'),tool('end_my_turn')],[say('Forest. <coach>Keep mana up.</coach> Your turn.')]);
    check('one opponent bubble',s.transcript.filter(t=>t.role==='opponent').length===1);
    check('one coach bubble',s.transcript.filter(t=>t.role==='coach').length===1);
  }
  {
    const {send}=setup();
    const {entries,calls}=await send('I attack with Scout',[say('Scout just came down. He needs to wait a turn.')]);
    check('keep legal explanation',calls===1 && entries[0].text.includes('wait a turn'));
  }
  for (const msg of ['I play Island','I play my Forest','I play an Island tapped','I play a basic Forest','Okay. I play Forest.']) {
    const {s,send}=setup();
    await send(msg);
    const [land]=s.human.battlefield;
    check('ordinary: '+msg,s.human.handCount===6 && !!land && !!land.tapped===msg.includes('tapped'));
  }
  for(const msg of ['Can I cast Sol Ring?','I might cast Sol Ring','I play Island or Forest.','I have Forest in my hand','If I play Forest, any responses?']){
    const {s,send}=setup();
    await send(msg,[say('You have options.')]);
    check('no inferred play: '+msg,s.human.battlefield.length===0 && s.human.handCount===7);
  }
  for(const msg of ['pass','Your turn','Thanks, I’m done']){
    const {s,send}=setup();
    const result=await send(msg,[tool('start_my_turn')],[tool('end_my_turn')],[say('Back to you.')]);
    check('turn: '+msg,s.turn===3 && s.active==='human' && result.entries.length===1);
  }
  for(const [ask,reply,resolve] of [
    ['Any response?','yes',false],['Any response?','no',true],
    ['Let it resolve?','yes',true],['Let it resolve?','no',false],
    ['Do you have a response or should I resolve it?','yes',false],
    ['Does it resolve?','not yet',false],['Any response?','No, wait, I have a trick',false],
  ]){
    const {s,send,game}=setup();
    s.active='agent';
    s.stack=[{card:game.mk('Sol Ring'),side:'agent',zone:'battlefield',waiting:true}];
    s.transcript.push({role:'opponent',text:ask},{role:'user',text:reply});
    await send(reply,[tool('resolve_top')]);
    check(ask+' / '+reply,!stack?null:(s.stack.length===0)===resolve);
  }
  for(const msg of ['no','Oh dear, no','Wahhh nope','Not to the casting',"I’m done responding",'no thanks','all yours','nope go ahead','no response from me','that’s fine','let it resolve','nothing here','yes','wait','No, I cast Counterspell','Can I respond?']){
    const {s,send,game}=setup();
    const card=game.mk('Sol Ring');
    s.active='agent';
    s.stack=[{card,side:'agent',zone:'battlefield',waiting:true}];
    await send(msg,[tool('resolve_top')]);
    const hold=['yes','wait','No, I cast Counterspell','Can I respond?'].includes(msg);
    check('priority: '+msg,!stack?null:hold?s.stack.length===1:s.stack.length===0);
  }
}
try{
  console.log=()=>{};
  for(const ref of refs){
    if(ref==='work'){await audit(process.cwd(),ref);continue;}
    if(!/^[0-9a-f]{7,40}$/.test(ref))throw Error('Expected a commit hash');
    const dir=mkdtempSync(join(tmpdir(),'betta-replay-'));
    try{
      const input=execFileSync('git',['archive',ref,'src','package.json']);
      execFileSync('tar',['-x','-C',dir],{input});
      await audit(dir,ref);
    }finally{rmSync(dir,{recursive:true,force:true});}
  }
}finally{console.log=log;}
for(const [label,result] of rows) log(label,...refs.map(ref=>result[ref]));
for(const ref of refs){
  const values=[...rows.values()].map(row=>row[ref]).filter(v=>v!=='—');
  log(ref, values.filter(v=>v==='pass').length+'/'+values.length);
  if (ref==='work' && values.includes('FAIL')) process.exitCode=1;
}
