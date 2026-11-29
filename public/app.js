const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];

const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* storage unavailable */ } },
};

let passcode = store.get('passcode') || '';
let view = null;
let waiting = false;

async function api(path, body) {
  const res = await fetch(path, {
    method: body ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json', 'x-passcode': passcode },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401) {
    passcode = prompt('Passcode for this table:') || '';
    store.set('passcode', passcode);
    return api(path, body);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || res.statusText);
    err.view = data.view;
    throw err;
  }
  return data;
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const fmt = (s) => esc(s).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>').replace(/\n/g, '<br>');

// What to call your opponent, from the personality you picked.
const OPPONENT_NAMES = { riker: 'Commander Riker', riker_imzadi: 'Commander Riker', weird_uncle: 'Your uncle' };
const opponentName = (v = view) => OPPONENT_NAMES[v?.persona] || 'Your opponent';

// ---------- setup ----------
async function showSetup() {
  $('#table').classList.add('hidden');
  $('#setup').classList.remove('hidden');
  $('#turnInfo').textContent = '';
  const last = store.get('playerName');
  if (last) $('#setupForm').playerName.value = last;

  try {
    const [status, decks] = await Promise.all([api('/api/status'), api('/api/decks')]);
    $('#statusLine').innerHTML = `Model: ${esc(status.model)} via ${esc(status.llm)} · ${status.cardsCached} cards cached · rules ${status.rulesLoaded ? 'loaded' : '<span class="bad">not loaded</span>'}`;
    for (const sel of $$('select.saved')) {
      sel.innerHTML = '<option value="">Saved decks…</option>' + decks.map((d) => `<option value="${esc(d.id)}">${esc(d.id.replace(/-/g, ' '))}</option>`).join('');
      sel.onchange = () => {
        const d = decks.find((x) => x.id === sel.value);
        if (!d) return;
        const ta = $('#setupForm')[sel.dataset.target];
        ta.value = d.text;
        checkDeck(ta);
      };
    }
  } catch (e) {
    $('#statusLine').innerHTML = `<span class="bad">${esc(e.message)}</span>`;
  }
}

async function checkDeck(ta) {
  const out = $(`.deck-check[data-for="${ta.name}"]`);
  const cmdr = $('#setupForm')[ta.name === 'agentDeck' ? 'agentCommander' : 'humanCommander'].value;
  if (!ta.value.trim()) { out.textContent = ''; return; }
  try {
    const d = await api('/api/parse-deck', { text: ta.value, commander: cmdr });
    const head = `${d.total} cards${d.commanders.length ? ` · Commander: ${d.commanders.join(' + ')}` : ''}`;
    out.textContent = d.warnings.length ? `${head} — ${d.warnings.join(' ')}` : head;
    out.className = `deck-check ${d.warnings.length ? 'warn' : 'ok'}`;
  } catch (e) {
    out.textContent = e.message;
  }
}

for (const name of ['agentDeck', 'humanDeck']) $(`#setupForm [name=${name}]`).addEventListener('blur', (e) => checkDeck(e.target));

// Playing as Deanna Troi: put her name at your seat (you can still change it).
$('#setupForm [name=persona]').addEventListener('change', (e) => {
  const nameField = $('#setupForm [name=playerName]');
  if (e.target.value === 'riker_imzadi') {
    nameField.dataset.before = nameField.value;
    nameField.value = 'Deanna';
  } else if (nameField.value === 'Deanna' && nameField.dataset.before !== undefined) {
    nameField.value = nameField.dataset.before;
  }
});
for (const name of ['agentCommander', 'humanCommander']) {
  $(`#setupForm [name=${name}]`).addEventListener('blur', () => checkDeck($(`#setupForm [name=${name.replace('Commander', 'Deck')}]`)));
}

$('#setupForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  const body = Object.fromEntries(new FormData(f).entries());
  store.set('playerName', body.playerName || '');
  $('#startBtn').disabled = true;
  $('#startBtn').textContent = 'Shuffling…';
  try {
    if (body.saveDecks) {
      for (const [deck, cmdr] of [['agentDeck', 'agentCommander'], ['humanDeck', 'humanCommander']]) {
        if (!body[deck].trim()) continue;
        const parsed = await api('/api/parse-deck', { text: body[deck], commander: body[cmdr] });
        if (parsed.commanders.length) await api('/api/decks', { name: parsed.commanders.join(' ').slice(0, 50), text: body[deck] });
      }
    }
    startingNewGame = true;
    localNotes.length = 0; // a fresh chat for a fresh game
    stopSpeaking();
    const data = await api('/api/game', body);
    render(data.view);
    poll();
  } catch (err) {
    $('#statusLine').innerHTML = `<span class="bad">${esc(err.message)}</span>`;
    if (err.view) render(err.view);
  } finally {
    $('#startBtn').disabled = false;
    $('#startBtn').textContent = 'Shuffle up';
  }
});

// ---------- table ----------
function chip(c, { cmd = false } = {}) {
  const cls = ['chip', c.tapped && 'tapped', c.sick && 'sick', c.token && 'token', cmd && 'cmd'].filter(Boolean).join(' ');
  const title = [c.id, c.text, c.sick ? 'Summoning sick' : ''].filter(Boolean).join('\n');
  const tax = cmd && c.tax ? ` <small>(+${c.tax})</small>` : '';
  return `<span class="${cls}" data-id="${esc(c.id)}" title="${esc(title)}">${esc(c.name)}${tax}${c.note ? `<span class="note">${esc(c.note)}</span>` : ''}</span>`;
}

function zone(label, cards, opts) {
  if (!cards?.length) return '';
  return `<div class="zone"><h4>${label} <span class="n">${cards.length}</span></h4><div class="chips">${cards.map((c) => chip(c, opts)).join('')}</div></div>`;
}

function zones(side) {
  const lands = side.battlefield.filter((c) => c.type.includes('land') && !c.type.includes('creature'));
  const other = side.battlefield.filter((c) => !lands.includes(c));
  const html = [
    zone('Command zone', side.command, { cmd: true }),
    zone('Battlefield', other),
    zone('Lands', lands),
    zone('Graveyard', side.graveyard),
    zone('Exile', side.exile),
  ].join('');
  return html || '<div class="empty">Nothing on the table yet.</div>';
}

function render(v) {
  view = v;
  if (!v) return showSetup();
  $('#setup').classList.add('hidden');
  $('#table').classList.remove('hidden');

  const opp = opponentName(v);
  const whose = v.over
    ? v.winner === 'player' ? `${esc(v.playerName)} wins` : v.winner === 'agent' ? `${esc(opp)} wins` : 'A draw'
    : v.active === 'agent' ? `${esc(opp)}’s turn` : v.active === 'human' ? 'Your turn' : 'Mulligans';
  $('#turnInfo').innerHTML = `<span class="turn-num">${v.turn || '–'}</span><span class="turn-who${v.active === 'human' && !v.over ? ' yours' : ''}">${whose}</span>`;
  $('#agentName').textContent = opp;

  const a = v.agent;
  const h = v.human;
  $('#agentDeckName').textContent = a.deckName || '';
  $('#agentLife').textContent = a.life;
  $('#agentLife').classList.toggle('low', a.life <= 10);
  const cmdDmg = (d) => Object.entries(d || {}).map(([n, k]) => `${esc(n)}: ${k}/21`).join(', ');
  $('#agentCounts').innerHTML = [`Hand ${a.handCount}`, `Library ${a.libraryCount}`, cmdDmg(a.commanderDamageTaken) && `Cmdr dmg ${cmdDmg(a.commanderDamageTaken)}`, v.active === 'agent' && (v.landPlayed ? 'Land played' : 'Land available')].filter(Boolean).map((x) => `<span>${x}</span>`).join('');
  $('#agentZones').innerHTML = zones(a);
  $('#agentHand').innerHTML = a.hand ? zone('Hand (hidden from you)', a.hand) : '';

  $('#humanName').textContent = v.playerName;
  $('#humanDeckName').textContent = h.deckName || '';
  $('#humanLife').textContent = h.life;
  $('#humanLife').classList.toggle('low', h.life <= 10);
  $('#humanCounts').innerHTML = [`Hand ${h.handCount ?? '?'}`, cmdDmg(h.commanderDamageTaken) && `Cmdr dmg ${cmdDmg(h.commanderDamageTaken)}`].filter(Boolean).map((x) => `<span>${x}</span>`).join('');
  $('#humanZones').innerHTML = zones(h);
  renderHand(v);

  $('#log').innerHTML = v.log.map((l) => `<li>T${l.turn} ${esc(l.who)}: ${esc(l.text)}</li>`).join('');
  renderViewer();
  renderTranscript();
  speakNew(v);
}

// ---------- your hand (private coach) ----------
let deckListFor = null;
let seenHumanIds = null;
let seenHumanGame = null;

const handNames = () => (view?.human.privateHand || []).map((c) => c.name);

function renderHand(v) {
  const hand = v.human.privateHand || [];
  $('#handChips').innerHTML = hand.length
    ? hand.map((c) => `<span class="chip" data-id="${esc(c.id)}" title="${esc(c.text || '')}">${esc(c.name)}<button type="button" class="x" data-remove="${esc(c.id)}" aria-label="Remove ${esc(c.name)}">×</button></span>`).join('')
    : '<span class="empty">Add the cards you\'re holding to get advice on your options.</span>';
  if (deckListFor !== v.id) {
    deckListFor = v.id;
    $('#deckNames').innerHTML = [...new Set(v.humanDeckNames || [])].map((n) => `<option value="${esc(n)}">`).join('');
  }
  prunePlayed(v);
}

// When a card you were holding shows up on your side of the table, take it
// out of your hand automatically.
function prunePlayed(v) {
  const mine = [...v.human.battlefield, ...v.human.graveyard, ...v.human.exile].filter((c) => !c.token);
  if (seenHumanGame !== v.id || !seenHumanIds) {
    seenHumanGame = v.id;
    seenHumanIds = new Set(mine.map((c) => c.id));
    return;
  }
  const fresh = mine.filter((c) => !seenHumanIds.has(c.id));
  fresh.forEach((c) => seenHumanIds.add(c.id));
  const hand = handNames();
  let changed = false;
  for (const c of fresh) {
    const i = hand.findIndex((n) => n.toLowerCase() === c.name.toLowerCase());
    if (i >= 0) {
      hand.splice(i, 1);
      changed = true;
    }
  }
  if (changed) saveHand(hand);
}

async function saveHand(hand) {
  try {
    const data = await api('/api/hand', { hand });
    render(data.view);
  } catch (e) {
    note(`Couldn't save your hand: ${e.message}`);
  }
}

$('#handForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const input = $('#handInput');
  const names = input.value.split(/\s*[,;]\s*/).filter(Boolean);
  input.value = '';
  if (names.length) saveHand([...handNames(), ...names]);
});
// Picking a suggestion from the list adds it straight away.
$('#handInput').addEventListener('input', (e) => {
  const val = e.target.value;
  if (view?.humanDeckNames?.includes(val) && e.inputType !== 'insertText' && e.inputType !== 'deleteContentBackward') {
    e.target.value = '';
    saveHand([...handNames(), val]);
  }
});
$('#handChips').addEventListener('click', (e) => {
  const rm = e.target.closest('[data-remove]');
  if (!rm) return;
  e.stopPropagation();
  const idx = Number(rm.dataset.remove.slice(1));
  const hand = handNames();
  hand.splice(idx, 1);
  saveHand(hand);
});

async function askTheCoach(question) {
  if (waiting || view?.busy) return;
  dictation.stop();
  waiting = true;
  renderTranscript();
  try {
    const data = await api('/api/coach', { question, voice: voiceOn || handsFree });
    waiting = false;
    render(data.view);
  } catch (e) {
    waiting = false;
    if (e.view) render(e.view);
    else {
      note(`Error: ${e.message}`);
    }
  }
  poll();
}

$('#coachForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const q = $('#coachQ').value;
  $('#coachQ').value = '';
  askTheCoach(q);
});
$('#coachMeBtn').addEventListener('click', () => {
  if (handNames().length) askTheCoach('');
  else say('Coach me: what should I be thinking about right now?');
});

// ---------- card viewer ----------
// Shows the agent's latest play; click any card on the board to look at it.
let pinnedId = null;
let lastSeq = null;

function boardCards(v) {
  const out = [];
  for (const [owner, side] of [['agent', v.agent], ['human', v.human]]) {
    for (const zone of ['battlefield', 'command', 'graveyard', 'exile', 'hand']) {
      for (const c of side[zone] || []) out.push({ ...c, owner, zone });
    }
  }
  for (const c of v.human.privateHand || []) out.push({ ...c, owner: 'human', zone: 'hand' });
  return out;
}

function renderViewer() {
  const v = view;
  const spot = v.spotlight;
  let fresh = false;
  if (spot && spot.seq !== lastSeq) {
    fresh = lastSeq !== null || !pinnedId;
    lastSeq = spot.seq;
    pinnedId = null; // a new play always takes over the viewer
  }

  let card = null;
  let caption = '';
  if (pinnedId) {
    card = boardCards(v).find((c) => c.id === pinnedId);
    if (card) caption = `${card.owner === 'agent' ? `${esc(opponentName())}’s` : 'Your'} <strong>${esc(card.name)}</strong> (${esc(card.zone)})`;
    else pinnedId = null;
  }
  if (!card && spot) {
    card = spot;
    caption = `${esc(opponentName())} ${esc(spot.verb)} <strong>${esc(spot.name)}</strong> on turn ${spot.turn}`;
  }

  $('#viewer').classList.remove('hidden');
  for (const el of $$('.chip.viewing')) el.classList.remove('viewing');
  if (!card) {
    $('#viewerCaption').innerHTML = '';
    $('#viewerImg').classList.add('hidden');
    $('#viewerText').classList.remove('hidden');
    $('#viewerText').classList.add('is-empty');
    $('#viewerText').innerHTML = `<div class="vt-empty">${esc(opponentName())}’s spells appear here.<br>Click any card on the table to study it.</div>`;
    $('#viewerBack').classList.add('hidden');
    return;
  }
  $$(`.chip[data-id="${card.id}"]`).forEach((el) => el.classList.add('viewing'));

  $('#viewerText').classList.remove('is-empty');
  $('#viewerCaption').innerHTML = caption;
  const img = $('#viewerImg');
  const text = $('#viewerText');
  if (card.image) {
    if (img.getAttribute('src') !== card.image) img.src = card.image;
    img.alt = card.name;
    img.classList.remove('hidden');
    text.classList.add('hidden');
    if (fresh) {
      img.classList.remove('new');
      void img.offsetWidth; // restart the animation
      img.classList.add('new');
      const fig = $('#viewer');
      fig.classList.remove('flare');
      void fig.offsetWidth;
      fig.classList.add('flare');
    }
  } else {
    img.classList.add('hidden');
    text.classList.remove('hidden');
    text.innerHTML = `<div class="vt-name">${esc(card.name)}</div><div>${fmt(card.text || card.tokenText || 'No card text available.')}</div>`;
  }
  $('#viewerBack').classList.toggle('hidden', !(pinnedId && spot));
}

$('.board-col').addEventListener('click', (e) => {
  const chipEl = e.target.closest('.chip[data-id]');
  if (!chipEl || !view) return;
  pinnedId = chipEl.dataset.id;
  renderViewer();
  if (window.matchMedia('(max-width: 860px)').matches) $('#viewer').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
});
$('#viewerBack').addEventListener('click', () => {
  pinnedId = null;
  renderViewer();
});

// Notices from the browser itself (errors, voice fallbacks). They're kept
// separately so a refresh of the game view from the server doesn't erase them.
const localNotes = [];
function note(text) {
  localNotes.push({ role: 'system', text, ts: Date.now(), local: true });
  if (view) renderTranscript();
}

function renderTranscript() {
  const t = $('#transcript');
  const label = { user: view.playerName, opponent: opponentName(), coach: 'The coach', system: '' };
  const busy = waiting || view.busy;
  const latest = view.progress?.length ? `<span class="progress">${esc(view.progress[view.progress.length - 1])}</span>` : '';
  const atBottom = t.scrollHeight - t.scrollTop - t.clientHeight < 80;
  const entries = localNotes.length ? [...view.transcript, ...localNotes].sort((a, b) => (a.ts || 0) - (b.ts || 0)) : view.transcript;
  t.innerHTML = entries
    .map((m) => {
      const who = m.private ? (m.role === 'user' ? `${view.playerName}, privately to the coach` : 'The coach, privately') : label[m.role];
      return `<div class="msg ${m.role}${m.private ? ' private' : ''}">${who ? `<div class="label">${esc(who)}</div>` : ''}<div class="text">${fmt(m.text)}</div></div>`;
    })
    .join('') + (busy ? `<div class="msg thinking"><span class="candle" aria-hidden="true"></span>Thinking<span class="dots"></span>${latest}</div>` : '');
  if (atBottom || busy) t.scrollTop = t.scrollHeight;
  $('#sendBtn').disabled = busy;
  $('#coachBtn').disabled = busy;
  for (const b of $$('.quick button:not(#voiceToggle)')) b.disabled = busy;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let polling = false;

// While the agent works in the background, check in about once a second so
// its plays show up as they happen.
async function poll() {
  if (polling) return;
  polling = true;
  let failures = 0;
  try {
    while (view?.busy) {
      await sleep(1000);
      try {
        render(await api(`/api/game${$('#peek').checked ? '?reveal=1' : ''}`));
        failures = 0;
      } catch (e) {
        if (++failures >= 8) {
          view.busy = false;
          note(`Lost touch with the server (${e.message}). Refresh the page to reconnect.`);
        }
      }
    }
  } finally {
    polling = false;
  }
}

async function say(text) {
  pendingSpeech = '';
  pendingWaits = 0;
  sendNow = false;
  text = String(text || '').trim();
  if (!text || waiting || view?.busy) return;
  dictation.stop();
  waiting = true;
  view.transcript.push({ role: 'user', text });
  renderTranscript();
  try {
    const data = await api('/api/message', { text, voice: voiceOn || handsFree });
    waiting = false;
    render(data.view);
  } catch (e) {
    waiting = false;
    if (e.view) render(e.view);
    else {
      note(`Error: ${e.message}`);
    }
  }
  poll();
}

async function refresh() {
  const v = await api(`/api/game${$('#peek').checked ? '?reveal=1' : ''}`);
  render(v);
  poll();
}

$('#sayForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const input = $('#sayInput');
  const text = input.value.trim().replace(/…$/, '');
  if (!text) return;
  if (waiting || view?.busy) {
    // Keep what you typed; send it when the agent is done.
    input.classList.add('wait');
    setTimeout(() => input.classList.remove('wait'), 1500);
    return;
  }
  dictation.stop(); // a late speech result must not refill the box
  input.value = '';
  say(text);
});
$('#sayInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    $('#sayForm').requestSubmit();
  }
});
for (const b of $$('.quick button[data-say]')) b.addEventListener('click', () => say(b.dataset.say));
$('#peek').addEventListener('change', refresh);
$('#newGameBtn').addEventListener('click', () => {
  if (view && !view.over && !confirm('Leave this game and start a new one?')) return;
  showSetup();
});

// ---------- memory ----------
$('#memoryBtn').addEventListener('click', async () => {
  const p = await api('/api/profile');
  const games = p.games.slice(-8).reverse().map((g) => `<li>${esc(g.date)} — ${esc(g.agentDeck)} vs ${esc(g.playerDeck || '?')}: <strong>${esc(g.winner)}</strong>. ${esc(g.summary || '')}</li>`).join('');
  const lessons = p.lessons.slice().reverse().map((l) => `<li><span class="cat">${esc(l.category)}</span>${esc(l.text)} <small>(${esc(l.date)})</small></li>`).join('');
  $('#memoryBody').innerHTML = `
    <p>You've won ${p.record.player || 0}, your opponent has won ${p.record.agent || 0}${p.record.draw ? `, and ${p.record.draw} ended in a draw` : ''}.</p>
    <h3>Notes on your play</h3>${lessons ? `<ul>${lessons}</ul>` : '<p class="empty">Nothing yet. Play a game!</p>'}
    <h3>Recent games</h3>${games ? `<ul>${games}</ul>` : '<p class="empty">No finished games yet.</p>'}`;
  $('#memory').showModal();
});

// ---------- voice ----------
// Speaking: the server turns the agent's lines into audio (ElevenLabs or
// Deepgram); without either, the browser's built-in voice reads them.
// The coach can have a different voice from your opponent.
//
// Listening, three ways:
//   • click the mic: talk, and it sends when you pause
//   • hold Space (when you're not typing): talk, let go to send
//   • hands-free: after the agent finishes talking, it listens again by itself
// Transcription is Deepgram (primed with card names) when it's set up,
// otherwise the browser's own speech recognition.
let voiceInfo = null;
let voiceOn = store.get('voiceOn') === '1'; // off until you turn it on
let handsFree = store.get('handsFree') === '1';
let spokenUpTo = null;
let spokenGame = null;
let startingNewGame = false;
const queue = [];
let playing = false;
// One audio element for every line. Safari and phones only play sound that
// starts from a tap, so the first click or key press anywhere plays a silent
// clip on this element, and after that it can play lines by itself.
const player = new Audio();
const SILENT = 'data:audio/mpeg;base64,SUQzBAAAAAAAI1RTU0UAAAAPAAADTGF2ZjYwLjE2LjEwMAAAAAAAAAAAAAAA//NwwAAAAAAAAAAAAEluZm8AAAAPAAAABgAAAykAWlpaWlpaWlpaWlpaWlpaWnt7e3t7e3t7e3t7e3t7e3t7nJycnJycnJycnJycnJycnL29vb29vb29vb29vb29vb293t7e3t7e3t7e3t7e3t7e3t7/////////////////////AAAAAExhdmM2MC4zMQAAAAAAAAAAAAAAACQCowAAAAAAAAMpso+sIAAAAAAAAAAAAAAAAAD/80DEAAAAA0gAAAAATEFNRTMuMTAwVVVVVVVVVVVVVUxBTUUzLjEwMFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVf/zQsRbAAADSAAAAABVVVVVVVVVVVVVVVVVVVVVVVVVVUxBTUUzLjEwMFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVf/zQMSkAAADSAAAAABVVVVVVVVVVVVVVVVVVVVVVVVVTEFNRTMuMTAwVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV//NCxKMAAANIAAAAAFVVVVVVVVVVVVVVVVVVVVVVVVVVTEFNRTMuMTAwVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV//NAxKQAAANIAAAAAFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVX/80LEowAAA0gAAAAAVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVU=';
let audioUnlocked = false;
let blockedLines = []; // lines the browser refused to play, replayed after a click
let finishLine = null; // ends the line that's playing (stopSpeaking)
function unlockAudio() {
  if (audioUnlocked || playing || !player.paused) return;
  player.onended = player.onerror = null;
  player.src = SILENT;
  player.play().then(() => {
    audioUnlocked = true;
    if (blockedLines.length && voiceOn) {
      queue.unshift(...blockedLines);
      blockedLines = [];
      playNext();
    }
  }).catch(() => {});
}
for (const type of ['pointerdown', 'keydown', 'touchend']) addEventListener(type, unlockAudio, { capture: true });

async function loadVoice() {
  if (voiceInfo) return voiceInfo;
  try {
    voiceInfo = await api('/api/voice');
  } catch {
    voiceInfo = { speak: null, listen: null, voices: [] };
  }
  setupListening();
  renderVoiceControls();
  return voiceInfo;
}

function cleanForBrowser(text) {
  return text.replace(/<\/?coach>/g, ' ').replace(/\b[ctp]\d+\b/g, '').replace(/\{T\}/g, 'tap').replace(/[{}*_#]/g, ' ');
}

// Browser voices, for when no voice service is reachable. (Careful: Chrome's
// "Google US English" is a woman's voice.)
const MALE_VOICES = /\b(daniel|alex|aaron|fred|tom|arthur|rishi|oliver|evan|nathan|reed|rocko|grandpa|google uk english male|microsoft (david|guy|mark|christopher|eric|roger|steffan|andrew|brian))\b/i;
const FEMALE_VOICES = /\b(samantha|karen|victoria|moira|tessa|ava|allison|susan|zoe|fiona|serena|flo|google us english|google uk english female|microsoft (zira|aria|jenny|michelle|ana|emma|ava))\b/i;

function browserSay(text, role) {
  return new Promise((resolve) => {
    if (!window.speechSynthesis) return resolve();
    const u = new SpeechSynthesisUtterance(cleanForBrowser(text));
    const voices = speechSynthesis.getVoices().filter((v) => v.lang.startsWith('en'));
    const male = voices.find((v) => /en-US/i.test(v.lang) && MALE_VOICES.test(v.name)) || voices.find((v) => MALE_VOICES.test(v.name) && !FEMALE_VOICES.test(v.name));
    const female = voices.find((v) => /en-US/i.test(v.lang) && FEMALE_VOICES.test(v.name)) || voices.find((v) => FEMALE_VOICES.test(v.name));
    u.voice = (role === 'coach' ? female : male) || voices[0] || null;
    if (role !== 'coach' && !male) u.pitch = 0.8; // no man's voice installed: at least lower it
    u.onend = resolve;
    u.onerror = resolve;
    speechSynthesis.speak(u);
  });
}

// The server casts the voices: one for your opponent, one for the coach.
async function fetchAudio(text, role) {
  const res = await fetch('/api/speak', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-passcode': passcode },
    body: JSON.stringify({ text, role }),
  });
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || res.statusText);
  return URL.createObjectURL(await res.blob());
}

// Start fetching audio right away so lines play back to back.
function enqueue(text, role = 'opponent') {
  queue.push({ text, role, audio: voiceInfo?.speak ? fetchAudio(text, role).catch((e) => ({ error: e })) : null });
  playNext();
}

async function playNext() {
  if (playing) return;
  if (!queue.length) return maybeListen(); // done talking: your turn to speak
  playing = true;
  setStatus('speaking');
  const item = queue.shift();
  try {
    const url = item.audio ? await item.audio : null;
    if (url && typeof url === 'string') {
      const blocked = await new Promise((resolve) => {
        finishLine = () => resolve(false);
        player.onended = () => resolve(false);
        player.onerror = () => resolve(false);
        player.src = url;
        player.play().then(() => (audioUnlocked = true)).catch((e) => resolve(e.name === 'NotAllowedError' ? true : (console.warn('Audio failed:', e), false)));
      });
      player.onended = player.onerror = null;
      finishLine = null;
      if (blocked) {
        // Hold this line and the rest of the queue until the next click.
        audioUnlocked = false;
        blockedLines = [{ ...item, audio: Promise.resolve(url) }, ...queue.splice(0)];
        soundNotice();
      } else URL.revokeObjectURL(url);
    } else {
      if (url?.error) {
        console.warn('Voice service failed, using the browser voice:', url.error.message);
        voiceNotice(`Couldn't reach the voice service (${url.error.message}), so this is your browser's built-in voice for now.`);
      } else if (!voiceInfo?.speak) {
        voiceNotice("No voice service is connected (ElevenLabs or Deepgram), so this is your browser's built-in voice. Run npm run check-voice to see why.");
      }
      await browserSay(item.text, item.role);
    }
  } finally {
    playing = false;
    setStatus('');
    playNext();
  }
}

// Say once per page load why voice sounds robotic, instead of failing quietly.
let voiceNoticed = false;
function voiceNotice(text) {
  if (voiceNoticed || !view) return;
  voiceNoticed = true;
  note(text);
}

// The browser refused to play sound until the page is clicked.
let soundNoticed = false;
function soundNotice() {
  if (soundNoticed || !view) return;
  soundNoticed = true;
  note('Your browser is holding back sound until you click on the page. Click anywhere and the voices will start.');
}

function stopSpeaking() {
  queue.length = 0;
  blockedLines = [];
  if (!player.paused) player.pause();
  finishLine?.();
  window.speechSynthesis?.cancel();
}

// Called on every render: read out agent lines that are new since last time.
function speakNew(v) {
  if (spokenGame !== v.id) {
    // First load of this game: don't read the history out loud.
    spokenUpTo = spokenGame === null && !startingNewGame ? v.transcript.length : 0;
    spokenGame = v.id;
    startingNewGame = false;
  }
  const fresh = v.transcript.slice(spokenUpTo);
  spokenUpTo = v.transcript.length;
  const agentLines = fresh.filter((m) => m.role === 'opponent' || m.role === 'coach');
  if (agentLines.length) {
    quietUntilNextLine = false; // the agent said something: listen again after
    idleSince = Date.now();
  }
  if (voiceOn) for (const m of agentLines) enqueue(m.text, m.role);
  if (!playing && !queue.length) maybeListen();
}

// ---------- listening ----------
let listener = { active: false, start() {}, finish() {}, cancel() {} };
let quietUntilNextLine = false; // after a silent hands-free attempt, wait for the agent

function setStatus(state) {
  const el = $('#voiceStatus');
  const text = {
    listening: !handsFree ? 'Listening… pause or click the mic to send'
      : gatheringTurn() ? 'Listening… take your time. Say “go” or “your turn” when you’re done, or press Enter'
      : 'Listening… pause when you’re done',
    ptt: 'Listening… let go of Space to send',
    transcribing: 'Got it, transcribing…',
    speaking: handsFree ? 'Speaking… (click the mic or hold Space to cut in)' : '',
  }[state] || '';
  el.textContent = text;
  el.classList.toggle('hidden', !text);
  const mic = $('#micBtn');
  mic.classList.toggle('on', state === 'listening' || state === 'ptt');
  mic.classList.toggle('busy', state === 'transcribing');
}

// In hands-free mode, start listening when it's your turn to talk.
function maybeListen() {
  if (!handsFree || listener.active || quietUntilNextLine) return;
  if (!view || view.over || waiting || view.busy || playing || queue.length) return;
  if ($('#table').classList.contains('hidden') || document.hidden) return;
  listener.start('auto');
}

// What to do with what you said. Hands-free follows table talk:
//  • On your turn it gathers everything you say, across pauses of any length,
//    and sends when you hand off ("go", "your turn", "pass", "I'm done"), ask
//    something, or declare attackers. Enter sends it any time; so does a
//    minute of quiet.
//  • When your opponent has asked you something ("Blocks?"), your answer goes
//    after a normal pause.
// Anywhere, a sentence that trails off ("I play Forest and…") waits for the rest.
const TRAILING = /(?:[,;:\u2014-]|\b(?:and|then|or|but|with|plus|also|so|um|uh|er|into|onto|at|to|the|a|an|my|your|target))$/i;
const HAND_OFF = /\b(?:go|your (?:turn|go|move|play)|pass(?:ing)?(?: (?:it|the turn))?(?: (?:to|over to|back to) you)?|(?:i'?m |i am )?done|over to you|back to you|that'?s (?:it|all)|end (?:of )?(?:my )?turn|you'?re up)(?:,? (?:riker|commander|number one|will|imzadi|sir))?$/i;
const ATTACKS = /\b(?:attack|attacking|swing|swinging)\b/i;
const GATHER_LIMIT_MS = 60_000; // a minute of quiet sends what you've said
const IDLE_LIMIT_MS = 180_000; // three minutes of nothing: stop listening until your opponent speaks
let pendingSpeech = '';
let pendingWaits = 0;
let sendNow = false;
let lastHeardAt = 0;
let idleSince = Date.now();

const bare = (t) => t.replace(/[\s.!…]+$/, ''); // Deepgram ends sentences with a period
function lastWord(role) {
  return [...(view?.transcript || [])].reverse().find((m) => m.role === role || m.role === 'user');
}
// Your turn, and your opponent isn't waiting on an answer from you.
function gatheringTurn() {
  if (!handsFree || !view || view.over || view.active !== 'human') return false;
  const last = lastWord('opponent');
  return !(last?.role === 'opponent' && /\?["”’)]*\s*$/.test(last.text.trim()));
}

function heard(raw, mode) {
  raw = (raw || '').trim();
  const input = $('#sayInput');
  const forced = sendNow;
  sendNow = false;
  const gathering = mode === 'auto' && gatheringTurn() && !forced;
  const text = pendingSpeech ? `${pendingSpeech} ${raw}`.trim() : raw;
  const now = Date.now();
  if (raw) lastHeardAt = idleSince = now;

  if (!raw) {
    if (pendingSpeech && gathering && now - lastHeardAt < GATHER_LIMIT_MS) return listenAgain(mode);
    if (pendingSpeech) return sendSpeech(text); // nothing more came: send what we have
    if (mode === 'auto') {
      if (now - idleSince < IDLE_LIMIT_MS) return listenAgain(mode); // still thinking
      quietUntilNextLine = true; // nobody's there: wait for your opponent's next line
    }
    return;
  }
  if (mode === 'manual-fill') {
    input.value = text;
    input.focus();
    return;
  }
  const end = bare(raw);
  const trailsOff = TRAILING.test(bare(text));
  const handsOff = HAND_OFF.test(end) || /\?$/.test(end) || (ATTACKS.test(raw) && !trailsOff);
  const wait = forced ? false : gathering ? !handsOff : (mode === 'auto' || mode === 'manual') && trailsOff && pendingWaits < 2;
  if (wait && listener.ready) {
    if (!gathering) pendingWaits++;
    pendingSpeech = text;
    input.value = `${text}…`;
    return listenAgain(mode);
  }
  sendSpeech(text);
}

// Start listening again once the last session has closed (it can take a moment).
function listenAgain(mode, tries = 40) {
  setTimeout(() => {
    if (waiting || view?.busy || (mode === 'auto' && !handsFree)) return;
    if (listener.active) return tries > 0 && listenAgain(mode, tries - 1);
    listener.start(mode);
  }, tries === 40 ? 0 : 100);
}

function sendSpeech(text) {
  const input = $('#sayInput');
  if (input.value.endsWith('…')) input.value = '';
  say(text);
}

// Watch the mic level and call back when you stop talking (or never start).
let roomNoise = null;
function watchSilence(stream, { silenceMs = 1100, giveUpMs = 8000, onDone }) {
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return () => {};
  const ctx = new AC();
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 1024;
  ctx.createMediaStreamSource(stream).connect(analyser);
  const buf = new Float32Array(analyser.fftSize);
  const t0 = performance.now();
  let noise = 0.004;
  let calibrated = false;
  let spoke = false;
  let loudMs = 0; // a click or a cough isn't speech: it takes 150ms of sound
  let peak = 0; // a real mic always hears a little; exact silence means a dead stream
  let quietSince = t0;
  const timer = setInterval(() => {
    analyser.getFloatTimeDomainData(buf);
    let sum = 0;
    for (const x of buf) sum += x * x;
    const rms = Math.sqrt(sum / buf.length);
    peak = Math.max(peak, rms);
    const now = performance.now();
    if (now - t0 < 300) {
      noise = Math.max(noise, rms); // room noise for the first moment
      return;
    }
    if (!calibrated) {
      // If you were already talking as it started, don't mistake that for room noise.
      calibrated = true;
      if (roomNoise !== null) noise = Math.min(noise, roomNoise * 1.5);
    }
    if (rms > Math.max(0.012, noise * 2.5)) {
      loudMs += 50;
      if (loudMs >= 150) spoke = true;
      quietSince = now;
    } else {
      loudMs = 0;
      if (spoke && now - quietSince > silenceMs) done(true);
      else if (!spoke && now - t0 > giveUpMs) done(false);
    }
    if (now - t0 > 30000) done(spoke);
  }, 50);
  let finished = false;
  function done(spokeAtAll) {
    if (finished) return;
    finished = true;
    if (!spokeAtAll && calibrated) roomNoise = noise; // a quiet stretch: a good noise sample
    if (!spokeAtAll && performance.now() - t0 > 3000 && peak < 1e-5) setTimeout(() => dropMic('it heard nothing at all'), 0);
    clearInterval(timer);
    ctx.close().catch(() => {});
    onDone(spokeAtAll);
  }
  return () => done(spoke);
}

// The mic stays open between turns: opening it can take Chrome a second or
// two, and Safari clips your first word. It closes after a quiet spell.
let micStream = null;
let micTimer = null;
// If another app takes the mic (a screen recorder, a call) or the input
// device changes, an open stream can end or go silent without an error, so
// the mic is reopened whenever it looks unhealthy.
const micHealthy = (st) => st?.getAudioTracks().some((t) => t.readyState === 'live' && t.enabled && !t.muted);
function dropMic(why) {
  if (!micStream) return;
  console.warn(`Reopening the microphone (${why})`);
  micStream.getTracks().forEach((t) => t.stop());
  micStream = null;
  if (listener.active) {
    listener.cancel();
    setTimeout(() => maybeListen(), 400); // hands-free carries on with a fresh mic
  }
}
async function getMic() {
  clearTimeout(micTimer);
  if (micHealthy(micStream)) return micStream;
  if (micStream) dropMic('it went quiet');
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
  for (const t of stream.getAudioTracks()) {
    t.addEventListener('ended', () => micStream === stream && dropMic('it was closed'));
    t.addEventListener('mute', () => micStream === stream && dropMic('it was muted'));
  }
  micStream = stream;
  return micStream;
}
navigator.mediaDevices?.addEventListener?.('devicechange', () => dropMic('the audio devices changed'));
function releaseMicLater(ms = handsFree ? 5 * 60_000 : 60_000) {
  clearTimeout(micTimer);
  micTimer = setTimeout(() => {
    if (listener.active) return releaseMicLater(ms);
    micStream?.getTracks().forEach((t) => t.stop());
    micStream = null;
  }, ms);
}

function setupListening() {
  if (listener.ready) return;
  const mic = $('#micBtn');
  const canRecord = !!(navigator.mediaDevices?.getUserMedia && window.MediaRecorder);
  const Speech = window.SpeechRecognition || window.webkitSpeechRecognition;

  if (voiceInfo?.listen && canRecord) {
    // Deepgram: record, detect the pause, send the audio, get text back.
    let recorder = null;
    let startedAt = 0;
    let stopWatch = () => {};
    let mode = null;
    let discard = false;
    listener = {
      ready: true,
      active: false,
      async start(m) {
        if (this.active) return;
        stopSpeaking();
        this.active = true;
        mode = m;
        discard = false;
        setStatus(mode === 'ptt' ? 'ptt' : 'listening'); // show it right away
        let stream;
        try {
          stream = await getMic();
        } catch (e) {
          this.active = false;
          setStatus('');
          handsFree = false;
          renderVoiceControls();
          return note(`Microphone blocked: ${e.message}`);
        }
        if (discard) {
          // Cancelled while the mic was opening.
          this.active = false;
          return setStatus('');
        }
        const mime = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'].find((t) => MediaRecorder.isTypeSupported(t));
        recorder = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
        const chunks = [];
        recorder.ondataavailable = (e) => e.data.size && chunks.push(e.data);
        recorder.onstop = async () => {
          releaseMicLater();
          stopWatch();
          this.active = false;
          if (discard) return setStatus('');
          const blob = new Blob(chunks, { type: (recorder.mimeType || 'audio/webm').split(';')[0] });
          if (blob.size < 2000 || performance.now() - startedAt < 600) {
            setStatus('');
            return heard('', mode); // too short to be speech
          }
          setStatus('transcribing');
          try {
            const res = await fetch('/api/listen', { method: 'POST', headers: { 'content-type': blob.type, 'x-passcode': passcode }, body: blob });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || res.statusText);
            setStatus('');
            heard(data.text, mode);
          } catch (e) {
            setStatus('');
            note(`Voice input failed: ${e.message}`);
          }
        };
        recorder.start();
        startedAt = performance.now();
        if (mode !== 'ptt') {
          stopWatch = watchSilence(stream, {
            silenceMs: mode === 'auto' ? 1700 : 2200, // room to think mid-sentence
            giveUpMs: mode === 'auto' ? 20000 : 15000,
            onDone: (spoke) => {
              if (recorder?.state !== 'recording' || mode === 'ptt') return; // Space took over
              if (!spoke) discard = true;
              recorder.stop();
              if (!spoke) heard('', mode);
            },
          });
        }
      },
      finish() {
        if (recorder?.state === 'recording') recorder.stop();
      },
      // Holding Space while it's already listening: keep this recording going
      // until you let go, instead of sending at the next pause.
      takeOver() {
        if (recorder?.state !== 'recording') return false;
        mode = 'ptt';
        stopWatch();
        setStatus('ptt');
        return true;
      },
      cancel() {
        if (recorder?.state === 'recording') {
          discard = true;
          recorder.stop();
        } else if (this.active) discard = true; // still opening the mic
      },
    };
  } else if (Speech) {
    // Browser speech recognition: it ends by itself when you pause.
    const rec = new Speech();
    rec.lang = 'en-US';
    rec.interimResults = true;
    let mode = null;
    let text = '';
    let live = false;
    rec.onresult = (e) => {
      if (!live) return;
      text = [...e.results].map((r) => r[0].transcript).join('');
      if (mode === 'manual-fill') $('#sayInput').value = text;
    };
    rec.onend = () => {
      const wasLive = live;
      live = false;
      listener.active = false;
      setStatus('');
      if (wasLive) heard(text, mode);
    };
    rec.onerror = () => {};
    listener = {
      ready: true,
      active: false,
      start(m) {
        if (this.active) return;
        stopSpeaking();
        // Without Deepgram, a mic click fills the box so you can fix card names.
        mode = m === 'manual' && !handsFree ? 'manual-fill' : m;
        text = '';
        live = true;
        this.active = true;
        setStatus(m === 'ptt' ? 'ptt' : 'listening');
        try {
          rec.start();
        } catch {
          live = false;
          this.active = false;
          setStatus('');
        }
      },
      finish() {
        if (live) rec.stop(); // keep what was said
      },
      takeOver() {
        if (!live) return false;
        mode = 'ptt';
        setStatus('ptt');
        return true;
      },
      cancel() {
        if (!live) return;
        live = false;
        this.active = false;
        rec.abort(); // throw away anything still on its way
        setStatus('');
      },
    };
  } else {
    return; // no way to listen in this browser
  }

  mic.classList.remove('hidden');
  mic.addEventListener('click', () => {
    if (listener.active) {
      sendNow = true; // clicking the mic means "that's it, send"
      return listener.finish();
    }
    if (pendingSpeech) return sendSpeech(pendingSpeech);
    quietUntilNextLine = false;
    listener.start('manual');
  });

  // Hold Space to talk (when you're not typing in a box).
  const typing = () => /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || '');
  let spaceDown = false;
  document.addEventListener('keydown', (e) => {
    if (e.code !== 'Space' || e.repeat || typing() || $('#table').classList.contains('hidden')) return;
    e.preventDefault();
    spaceDown = true;
    if (listener.active && listener.takeOver?.()) return; // already listening: hold it open
    if (listener.active) listener.cancel();
    listenAgain('ptt'); // starts once any closing session is done
  });
  document.addEventListener('keyup', (e) => {
    if (e.code !== 'Space' || !spaceDown) return;
    e.preventDefault();
    spaceDown = false;
    listener.finish();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && listener.active) listener.cancel();
    if (!document.hidden) maybeListen(); // back on the page: hands-free picks up again
  });
}

// Anything that sends a message ends listening first, so a late result can't
// refill the box or double-send.
const dictation = { stop: () => listener.cancel() };

function renderVoiceControls() {
  const b = $('#voiceToggle');
  b.textContent = 'Voice';
  b.classList.toggle('off', !voiceOn);
  b.setAttribute('aria-pressed', String(voiceOn));
  const h = $('#handsFreeToggle');
  h.classList.toggle('hidden', !listener.ready);
  h.textContent = 'Hands-free';
  h.classList.toggle('off', !handsFree);
  h.setAttribute('aria-pressed', String(handsFree));
}
$('#voiceToggle').addEventListener('click', () => {
  voiceOn = !voiceOn;
  store.set('voiceOn', voiceOn ? '1' : '0');
  if (!voiceOn) stopSpeaking();
  renderVoiceControls();
});
$('#handsFreeToggle').addEventListener('click', () => {
  handsFree = !handsFree;
  store.set('handsFree', handsFree ? '1' : '0');
  if (handsFree && !voiceOn) {
    voiceOn = true; // hands-free means it talks back
    store.set('voiceOn', '1');
  }
  if (!handsFree) {
    listener.cancel();
    releaseMicLater(5000);
  }
  quietUntilNextLine = false;
  renderVoiceControls();
  maybeListen();
});
renderVoiceControls();

// ---------- boot ----------
loadVoice();
api('/api/game')
  .then((v) => {
    render(v);
    poll();
  })
  .catch(() => showSetup());
