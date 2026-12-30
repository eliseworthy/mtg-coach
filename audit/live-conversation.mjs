// Opt-in only. Uses the real Claude API and synthetic boards, never a saved game.
import { Rules } from '../src/rules.js';
import { Game } from '../src/game.js';
import { Profile } from '../src/profile.js';
import { CardDB } from '../src/cards.js';
import { runAgent } from '../src/agent.js';

if (!process.argv.includes('--live') || !process.env.ANTHROPIC_API_KEY)
  throw Error('Requires --live and ANTHROPIC_API_KEY. Sends billable test requests.');
let calls = 0;
const llm = {
  async create(body) {
    if (++calls > 36) throw Error('Request cap reached');
    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method:'POST', signal:AbortSignal.timeout(45000),
      headers:{'x-api-key':process.env.ANTHROPIC_API_KEY,'anthropic-version':'2023-06-01','content-type':'application/json'},
      body:JSON.stringify({...body,max_tokens:1400}),
    });
    if (!response.ok) throw Error('Claude HTTP '+response.status);
    return response.json();
  },
};
const cards = new CardDB('test/fixtures/cards.json');
cards.offline = true;
const dwalin = 'Dwalin, Weaponmaster';
cards.put({name:dwalin,type_line:'Legendary Creature — Dwarf Warrior',mana_cost:'{1}{R/W}',power:'2',toughness:'1',oracle_text:'First strike\nWhenever Dwalin enters or attacks, put a hone counter on each Equipment you control.'});
cards.put({name:'Fireshrieker',type_line:'Artifact — Equipment',mana_cost:'{3}',oracle_text:'Equipped creature has double strike.\nEquip {2}'});
const rows = [];
const rules = new Rules('data/rules.txt');
function table(persona='friendly') {
  const game = Game.create({firstPlayer:'human',playerName:'Sam',persona,coaching:'light',
    agentDeck:{commanders:[],cards:[{name:'Forest',count:40}]}},cards);
  const profile = new Profile({});
  const add = (name,count=1) => game.playerPermanent({action:'add',name,count,from:'elsewhere'});
  async function play(message,check) {
    const {entries,actions} = await runAgent({game,cards,llm,profile,rules},'Sam: '+message);
    const text = entries.map(e=>e.text).join(' ');
    const row = {message,pass:!!check(game.s),questions:(text.match(/\?/g)||[]).length,
      errors:actions.filter(a=>a.error).map(a=>a.result),entries:entries.map(e=>[e.role,e.text])};
    console.log(JSON.stringify(row));
    rows.push(row);
  }
  return {game,add,play};
}
if (!process.argv.includes('--timing-only')) {
  const {play}=table();
  await play('Mountain, pass',s=>s.turn===3 && s.human.battlefield.length===1);
  await play('Plains, then Sol Ring',s=>s.human.battlefield.length===3 && !s.stack?.length);
  await play('nice, your turn',s=>s.turn===5);
}
if (!process.argv.includes('--timing-only')) {
  const {play,add,game}=table();
  add(dwalin);
  await play("I'll swing with Dwalin",s=>s.agent.life===40 && !s.human.battlefield[0].tapped);
  await play('what if he had haste?',s=>s.agent.life===40 && !s.human.battlefield[0].tapped);
  await play('ok pass',s=>s.turn===3);
  await play('swing with Dwalin',s=>s.agent.life===38 && game.s.human.battlefield[0].tapped);
}
if (!process.argv.includes('--timing-only')) {
  const {game,play,add}=table('weird_uncle');
  add(dwalin);
  game.startTurn(); game.endTurn();
  add('Plains',5);
  await play('fireshrieker, equip dwalin',s=>s.human.battlefield.some(c=>c.attachedTo===s.human.battlefield[0].id) && s.agent.life===40);
  await play('how much would he hit for?',s=>s.agent.life===40 && !s.human.battlefield[0].tapped);
  await play('ok swing',s=>s.agent.life===34);
}
{
  const {game,play}=table();
  game.startTurn();
  const card=game.mk('Sol Ring');
  game.s.stack=[{card,side:'agent',zone:'battlefield',waiting:true}];
  game.s.transcript.push({role:'opponent',text:'Sol Ring. Any responses?'});
  await play('can I respond after it resolves?',s=>s.stack.length===1);
  await play('oh dear, no',s=>!s.stack.length && game.byId(card.id));
}
console.log('SUMMARY',JSON.stringify({calls,turns:rows.length,passed:rows.filter(r=>r.pass).length,
  questions:rows.reduce((n,r)=>n+r.questions,0),errors:rows.flatMap(r=>r.errors).length}));

if (rows.some(row=>!row.pass)) process.exitCode=1;
