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
    const data = await api('/api/game', body);
    render(data.view);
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
  return `<span class="${cls}" title="${esc(title)}">${esc(c.name)}${tax}${c.note ? `<span class="note">${esc(c.note)}</span>` : ''}</span>`;
}

function zone(label, cards, opts) {
  if (!cards?.length) return '';
  return `<div class="zone"><h4>${label} · ${cards.length}</h4><div class="chips">${cards.map((c) => chip(c, opts)).join('')}</div></div>`;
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

  const whose = v.over ? `<strong>Game over</strong> — ${v.winner === 'player' ? `${esc(v.playerName)} wins` : v.winner === 'agent' ? 'the agent wins' : 'draw'}` : v.active === 'agent' ? "<strong>Agent's turn</strong>" : v.active === 'human' ? '<strong>Your turn</strong>' : 'Mulligans';
  $('#turnInfo').innerHTML = `Turn ${v.turn || '–'} · ${whose}`;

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
  $('#humanCounts').innerHTML = [`Hand ${h.handCount ?? '?'}`, cmdDmg(h.commanderDamageTaken) && `Cmdr dmg ${cmdDmg(h.commanderDamageTaken)}`, h.knownHand?.length && `Told coach: ${esc(h.knownHand.join(', '))}`].filter(Boolean).map((x) => `<span>${x}</span>`).join('');
  $('#humanZones').innerHTML = zones(h);

  $('#log').innerHTML = v.log.map((l) => `<li>T${l.turn} ${esc(l.who)}: ${esc(l.text)}</li>`).join('');
  renderTranscript();
}

function renderTranscript() {
  const t = $('#transcript');
  const label = { user: view.playerName, opponent: 'Agent', coach: 'Coach', system: '' };
  t.innerHTML = view.transcript
    .map((m) => `<div class="msg ${m.role}">${label[m.role] ? `<div class="label">${esc(label[m.role])}</div>` : ''}${fmt(m.text)}</div>`)
    .join('') + (waiting ? '<div class="msg opponent thinking">Thinking<span class="dots"></span></div>' : '');
  t.scrollTop = t.scrollHeight;
}

async function say(text) {
  text = text.trim();
  if (!text || waiting) return;
  waiting = true;
  $('#sendBtn').disabled = true;
  view.transcript.push({ role: 'user', text });
  renderTranscript();
  try {
    const data = await api('/api/message', { text });
    waiting = false;
    render(data.view);
    if ($('#peek').checked) refresh();
  } catch (e) {
    waiting = false;
    if (e.view) render(e.view);
    else {
      view.transcript.push({ role: 'system', text: `Error: ${e.message}` });
      renderTranscript();
    }
  } finally {
    $('#sendBtn').disabled = false;
  }
}

async function refresh() {
  const v = await api(`/api/game${$('#peek').checked ? '?reveal=1' : ''}`);
  render(v);
}

$('#sayForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const input = $('#sayInput');
  const text = input.value;
  input.value = '';
  say(text);
});
$('#sayInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    $('#sayForm').requestSubmit();
  }
});
for (const b of $$('.quick button')) b.addEventListener('click', () => say(b.dataset.say));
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
    <p>Record — you ${p.record.player || 0}, agent ${p.record.agent || 0}${p.record.draw ? `, draws ${p.record.draw}` : ''}.</p>
    <h3>Notes on your play</h3>${lessons ? `<ul>${lessons}</ul>` : '<p class="empty">Nothing yet. Play a game!</p>'}
    <h3>Recent games</h3>${games ? `<ul>${games}</ul>` : '<p class="empty">No finished games yet.</p>'}`;
  $('#memory').showModal();
});

// ---------- voice ----------
const Speech = window.SpeechRecognition || window.webkitSpeechRecognition;
if (Speech) {
  const mic = $('#micBtn');
  mic.classList.remove('hidden');
  const rec = new Speech();
  rec.lang = 'en-US';
  rec.interimResults = true;
  let base = '';
  rec.onresult = (e) => {
    const text = [...e.results].map((r) => r[0].transcript).join('');
    $('#sayInput').value = `${base}${text}`;
  };
  rec.onend = () => mic.classList.remove('on');
  mic.addEventListener('click', () => {
    if (mic.classList.contains('on')) return rec.stop();
    base = $('#sayInput').value ? `${$('#sayInput').value} ` : '';
    mic.classList.add('on');
    rec.start();
  });
}

// ---------- boot ----------
api('/api/game').then(render).catch(() => showSetup());
