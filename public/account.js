// Signing in, the account button, the profile (stats, games, decks, the
// coach's notes, and for admins what the app is spending), and the notice when
// a limit is reached.
import { api, esc } from './api.js';

const $ = (s) => document.querySelector(s);

export let me = null;
let hooks = { onResume: () => {}, onSignedOut: () => {} };
let tab = 'overview';
let data = null;

export function initAccount(h) {
  hooks = { ...hooks, ...h };
  $('#accountBtn').addEventListener('click', () => openProfile());
  $('#profileClose').addEventListener('click', () => $('#profile').close());
  $('#pastGameClose').addEventListener('click', () => $('#pastGame').close());
  $('#signOutBtn').addEventListener('click', signOut);
  $('#deleteAccountBtn').addEventListener('click', deleteAccount);
  $('#profileTabs').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-tab]');
    if (b) showTab(b.dataset.tab);
  });
  $('#profileBody').addEventListener('click', onProfileClick);
  $('#limitBanner').addEventListener('click', (e) => {
    if (e.target.closest('.dismiss')) $('#limitBanner').classList.add('hidden');
  });
}

export async function loadMe() {
  me = await api('/api/me');
  renderAccountButton();
  return me;
}

const initials = (name) => String(name || '?').split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join('') || '?';

function avatar(u, cls = 'avatar') {
  if (u?.picture) return `<img class="${cls}" src="${esc(u.picture)}" alt="" referrerpolicy="no-referrer">`;
  return `<span class="${cls} initials" aria-hidden="true">${esc(initials(u?.name || 'You'))}</span>`;
}

function renderAccountButton() {
  const b = $('#accountBtn');
  if (!me?.signedIn) return b.classList.add('hidden');
  b.classList.remove('hidden');
  const u = me.user;
  const first = u.local ? 'Your profile' : (u.name || 'Profile').split(' ')[0];
  b.innerHTML = `${avatar(u)}<span class="account-name">${esc(first)}</span>`;
  b.title = u.local ? 'Your record, games, decks and what the coach remembers' : `Signed in as ${u.email}. Your record, games, decks and what the coach remembers`;
}

// ---------- signing in ----------
export function showSignin({ error = '', blocked = false } = {}) {
  for (const id of ['#setup', '#table']) $(id).classList.add('hidden');
  $('#accountBtn').classList.add('hidden');
  $('#newGameBtn').classList.add('hidden');
  $('#learnToggle').classList.add('hidden');
  $('#signin').classList.remove('hidden');
  $('#signinAction').classList.toggle('hidden', blocked);
  $('#signinBlocked').classList.toggle('hidden', !blocked);
  const err = $('#signinError');
  err.textContent = error;
  err.classList.toggle('hidden', !error);
  const donate = $('#signinDonate');
  donate.classList.toggle('hidden', !me?.donateUrl);
  if (me?.donateUrl) donate.href = me.donateUrl;
}

export function hideSignin() {
  $('#signin').classList.add('hidden');
  $('#newGameBtn').classList.remove('hidden');
  $('#learnToggle').classList.remove('hidden');
}

async function signOut() {
  await fetch('/auth/logout', { method: 'POST', credentials: 'same-origin' }).catch(() => {});
  location.href = '/';
}

async function deleteAccount() {
  if (!confirm('Delete your account? Your games, decks, record and the coach\'s notes on you are erased for good. This can\'t be undone.')) return;
  try {
    await api('/api/account/delete', { confirm: 'delete' });
    location.href = '/';
  } catch (e) {
    alert(e.message);
  }
}

// ---------- limits ----------
export function showLimit(err) {
  const url = err.donateUrl || me?.donateUrl;
  $('#limitBanner').innerHTML = `
    <p>${esc(err.message)}</p>
    <div class="limit-actions">
      ${url ? `<a class="donate" href="${esc(url)}" target="_blank" rel="noopener">Chip in to keep the table open</a>` : ''}
      <button type="button" class="ghost dismiss">OK</button>
    </div>`;
  $('#limitBanner').classList.remove('hidden');
}

export function gamesLeftLine(standing = me?.standing) {
  if (!standing || standing.unlimited || standing.dailyGames == null) return '';
  const n = standing.gamesLeft;
  return n > 0 ? `${n} of ${standing.dailyGames} game${standing.dailyGames === 1 ? '' : 's'} left today` : 'No games left today. New games open tomorrow';
}

// ---------- the profile ----------
export async function openProfile(which = tab) {
  $('#profileBody').innerHTML = '<p class="empty">Loading…</p>';
  $('#profile').showModal();
  try {
    data = await api('/api/profile');
    if (data.user.admin) data.admin = await api('/api/admin').catch(() => null);
  } catch (e) {
    $('#profileBody').innerHTML = `<p class="bad">${esc(e.message)}</p>`;
    return;
  }
  const u = data.user;
  $('#profileWho').innerHTML = `${avatar(u, 'avatar big')}<div><h2>${esc(u.local ? 'Your profile' : u.name)}</h2>${u.email ? `<p class="email">${esc(u.email)}</p>` : ''}</div>`;
  $('#signOutBtn').classList.toggle('hidden', !!u.local);
  $('#deleteAccountBtn').classList.toggle('hidden', !!u.local);
  $('#adminTab').classList.toggle('hidden', !data.admin);
  showTab(which === 'admin' && !data.admin ? 'overview' : which);
}

function showTab(name) {
  tab = name;
  for (const b of document.querySelectorAll('#profileTabs button')) b.setAttribute('aria-selected', String(b.dataset.tab === name));
  const body = $('#profileBody');
  body.innerHTML = { overview, games, decks, notes, admin }[name]?.() || '';
  body.scrollTop = 0;
}

const pct = (w, n) => (n ? `${Math.round((w / n) * 100)}%` : '—');
const money = (x) => `$${(x || 0).toFixed(2)}`;
const date = (iso) => (iso ? new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: new Date(iso).getFullYear() === new Date().getFullYear() ? undefined : 'numeric' }) : '');
// Deck names come as typed ("Omnath, Locus of Mana") or as saved-file slugs
// ("locutus-of-borg"), which read better as words.
const SMALL = new Set(['of', 'the', 'a', 'an', 'and', 'to', 'in', 'on', 'for']);
const roundsOf = (g) => g.rounds ?? Math.ceil((g.turn || 0) / 2);
const deckName = (s) => {
  const name = String(s || 'Unnamed deck');
  if (/\s/.test(name) || !name.includes('-')) return esc(name);
  return esc(name.split('-').map((w, i) => (i && SMALL.has(w) ? w : w.charAt(0).toUpperCase() + w.slice(1))).join(' '));
};

function result(g) {
  if (!g.over) return '<span class="pill live">In progress</span>';
  if (g.winner === 'player') return '<span class="pill won">Won</span>';
  if (g.winner === 'agent') return '<span class="pill lost">Lost</span>';
  return '<span class="pill">Draw</span>';
}

function overview() {
  const s = data.stats;
  if (!s.played && !s.unfinished) {
    return `<p class="empty">No games yet. Sit down for one, and your record, stats and the coach's notes on your play show up here.</p>${todayLine()}`;
  }
  if (!s.played) {
    return `<p class="record">No finished games yet. You have ${s.unfinished === 1 ? 'a game' : `${s.unfinished} games`} in progress: pick ${s.unfinished === 1 ? 'it' : 'one'} back up from Games.</p><p class="fine">Your record and stats start with your first finished game.</p>${todayLine()}`;
  }
  const streak = s.streak ? `${s.streak.count} ${s.streak.result === 'W' ? (s.streak.count === 1 ? 'win' : 'wins') : s.streak.result === 'L' ? (s.streak.count === 1 ? 'loss' : 'losses') : 'draws'} in a row` : '—';
  const rows = (list) => list.map((d) => `<tr><td>${deckName(d.deck)}</td><td class="n">${d.games}</td><td class="n">${d.wins}</td><td class="n">${pct(d.wins, d.games)}</td></tr>`).join('');
  return `
    <p class="record"><strong>${s.wins}–${s.losses}${s.draws ? `–${s.draws}` : ''}</strong> in ${s.played} finished game${s.played === 1 ? '' : 's'}${s.winRate != null ? `, winning ${s.winRate}%` : ''}.${s.unfinished ? ` ${s.unfinished} still in progress.` : ''}</p>
    <dl class="stats">
      <div><dt>Streak</dt><dd>${streak}</dd></div>
      <div><dt>Typical game</dt><dd>${s.avgRounds != null ? `${s.avgRounds} rounds` : '—'}${s.avgMinutes ? `, ${Math.round(s.avgMinutes)} min` : ''}</dd></div>
      <div><dt>Fastest win</dt><dd>${s.fastestWin ? `Round ${s.fastestWin}` : '—'}</dd></div>
      <div><dt>Last played</dt><dd>${date(s.lastPlayed) || '—'}</dd></div>
    </dl>
    ${s.byDeck.length ? `<h3>With your decks</h3><table class="tbl"><thead><tr><th>Deck</th><th class="n">Games</th><th class="n">Wins</th><th class="n">Win rate</th></tr></thead><tbody>${rows(s.byDeck)}</tbody></table>` : ''}
    ${s.vsDeck.length ? `<h3>Against your opponent's decks</h3><table class="tbl"><thead><tr><th>Deck</th><th class="n">Games</th><th class="n">Your wins</th><th class="n">Win rate</th></tr></thead><tbody>${rows(s.vsDeck)}</tbody></table>` : ''}
    ${todayLine()}`;
}

function todayLine() {
  const left = gamesLeftLine(data.standing);
  const cost = data.stats.cost;
  const donate = data.donateUrl ? ` <a href="${esc(data.donateUrl)}" target="_blank" rel="noopener">Chip in</a> to help keep the table open.` : '';
  const parts = [];
  if (left) parts.push(`<p class="today">${esc(left)}.</p>`);
  if (!data.user.local && cost > 0) parts.push(`<p class="fine">Your games so far cost about ${money(cost)} in AI time.${donate}</p>`);
  else if (!data.user.local && data.donateUrl) parts.push(`<p class="fine">This table runs on donations.${donate}</p>`);
  return parts.join('');
}

function games() {
  if (!data.games.length) return '<p class="empty">No games yet.</p>';
  const items = data.games.map((g) => `
    <li class="game-row">
      <div class="game-main">
        <div class="game-title">${deckName(g.playerDeck || 'Your deck')} <span class="vs">vs</span> ${deckName(g.opponentDeck)}</div>
        <div class="game-meta">${esc(date(g.createdAt || g.updatedAt))}${g.turn ? ` · round ${roundsOf(g)}` : ''}${g.minutes ? ` · ${g.minutes} min` : ''}</div>
        ${g.summary ? `<p class="game-summary">${esc(g.summary)}</p>` : ''}
      </div>
      <div class="game-side">
        ${result(g)}
        <div class="game-actions">
          <button type="button" class="ghost small" data-view="${esc(g.id)}">Read</button>
          ${!g.over ? `<button type="button" class="small" data-resume="${esc(g.id)}">Resume</button>` : ''}
        </div>
      </div>
    </li>`).join('');
  return `<ul class="game-list">${items}</ul>`;
}

function decks() {
  const list = data.decks.map((d) => `<li><span>${deckName(d.id)}</span><small>${d.cards} lines</small><button type="button" class="ghost small" data-delete-deck="${esc(d.id)}">Delete</button></li>`).join('');
  return `${list ? `<ul class="deck-list">${list}</ul>` : '<p class="empty">No saved decks yet.</p>'}
    <p class="fine">Decks save when you start a game with "Save these decks for next time" checked. Pick one from "Saved decks…" when you set up a game.</p>`;
}

function notes() {
  const lessons = (data.coach.lessons || []).slice().reverse();
  if (!lessons.length) return '<p class="empty">The coach hasn\'t noted anything about your play yet. It writes notes when a game ends.</p>';
  return `<p class="fine">The coach reads these before every game and checks whether you're improving on them.</p>
    <ul class="notes">${lessons.map((l) => `<li><span class="cat">${esc(l.category)}</span><span class="note-text">${esc(l.text)}</span> <small>${esc(l.date)}</small><button type="button" class="ghost small" data-forget="${esc(l.text)}">Forget</button></li>`).join('')}</ul>`;
}

function admin() {
  const a = data.admin;
  if (!a) return '';
  const u = a.usage;
  const share = Math.min(100, u.budget ? (u.spent / u.budget) * 100 : 0);
  const month = new Date(`${u.month}-15`).toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
  const players = a.players.map((p) => `<tr><td>${esc(p.name || p.email || 'Local play')}${p.admin ? ' <small>(admin)</small>' : ''}<br><small>${esc(p.email)}</small></td><td class="n">${p.games}</td><td class="n">${money(p.cost)}</td><td class="n">${p.today ? `${p.today.games} · ${money(p.today.cost)}` : '—'}</td><td>${esc(date(p.lastSeen))}</td></tr>`).join('');
  return `
    <p class="record"><strong>${money(u.spent)}</strong> of the ${money(u.budget)} budget spent in ${esc(month)}, over ${u.games} game${u.games === 1 ? '' : 's'}.</p>
    <div class="meter" role="meter" aria-valuemin="0" aria-valuemax="${u.budget}" aria-valuenow="${u.spent}" aria-label="Budget spent"><span style="width:${share.toFixed(1)}%"></span></div>
    <p class="fine">New games stop at the budget. Games already going can finish, up to ${money(u.hardCap)}. Each player gets ${u.limits.dailyGames} new games and up to ${money(u.limits.dailyUserUsd)} of play a day; admins have no limits.</p>
    <dl class="stats">
      <div><dt>Claude</dt><dd>${money(u.breakdown.claude)}</dd></div>
      <div><dt>Voice</dt><dd>${money(u.breakdown.voice)}</dd></div>
      <div><dt>Listening</dt><dd>${money(u.breakdown.listen)}</dd></div>
      <div><dt>Today</dt><dd>${money(u.today.spent)}, ${u.today.games} game${u.today.games === 1 ? '' : 's'}, ${u.today.players} player${u.today.players === 1 ? '' : 's'}</dd></div>
    </dl>
    <h3>Players</h3>
    <table class="tbl"><thead><tr><th>Player</th><th class="n">Games</th><th class="n">Spent</th><th class="n">Today</th><th>Last seen</th></tr></thead><tbody>${players}</tbody></table>
    ${u.months.length > 1 ? `<h3>Past months</h3><table class="tbl"><tbody>${u.months.map((m) => `<tr><td>${esc(m.month)}</td><td class="n">${m.games} games</td><td class="n">${money(m.spent)}</td></tr>`).join('')}</tbody></table>` : ''}`;
}

async function onProfileClick(e) {
  const t = e.target.closest('button');
  if (!t) return;
  try {
    if (t.dataset.view) return await showPastGame(t.dataset.view);
    if (t.dataset.resume) {
      const r = await api('/api/games/resume', { id: t.dataset.resume });
      $('#profile').close();
      return hooks.onResume(r.view);
    }
    if (t.dataset.deleteDeck) {
      if (!confirm(`Delete the saved deck "${t.dataset.deleteDeck.replace(/-/g, ' ')}"?`)) return;
      await api('/api/decks/delete', { id: t.dataset.deleteDeck });
      data.decks = data.decks.filter((d) => d.id !== t.dataset.deleteDeck);
      hooks.onDecksChanged?.();
      return showTab('decks');
    }
    if (t.dataset.forget) {
      const r = await api('/api/profile/forget', { text: t.dataset.forget });
      data.coach.lessons = r.lessons;
      return showTab('notes');
    }
  } catch (err) {
    alert(err.message);
  }
}

async function showPastGame(id) {
  const g = await api(`/api/games/one?id=${encodeURIComponent(id)}`);
  const who = (m) => (m.role === 'user' ? esc(g.playerName || 'You') : m.role === 'opponent' ? 'Your opponent' : m.role === 'coach' ? 'The coach' : '');
  const lines = g.transcript
    .map((m) => `<li class="line ${esc(m.role)}${m.private ? ' private' : ''}"><span class="who">${who(m)}${m.private ? ' <small>(privately)</small>' : ''}</span><span class="said">${esc(m.text).replace(/\n/g, '<br>')}</span></li>`)
    .join('');
  $('#pastGameBody').innerHTML = `
    <h2>${deckName(g.playerDeck || 'Your deck')} <span class="vs">vs</span> ${deckName(g.opponentDeck)}</h2>
    <p class="game-meta">${esc(date(g.createdAt))}${g.turn ? ` · round ${roundsOf(g)}` : ''} · ${result(g)}</p>
    ${g.summary ? `<p class="game-summary">${esc(g.summary)}</p>` : ''}
    <ol class="past-lines">${lines || '<li class="empty">Nothing was said.</li>'}</ol>
    ${g.log.length ? `<details class="log"><summary>Game log</summary><ol>${g.log.map((l) => `<li>${esc(l)}</li>`).join('')}</ol></details>` : ''}`;
  $('#pastGame').showModal();
}
