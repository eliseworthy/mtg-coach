// The admin dashboard (/admin): this month's totals, games per day, and a
// sortable, searchable table of every player. Admins only: the server refuses
// GET /api/admin/dashboard to anyone else.
import { api, esc } from './api.js';

const $ = (s) => document.querySelector(s);
const SVG = 'http://www.w3.org/2000/svg';
const BAR = '#18a9bf'; // checked for lightness and contrast on the card
const BAR_HOVER = '#2fb8c9';

let data = null;
let sort = { key: 'lastSeen', dir: -1 };
let query = '';

// ---------- formatting ----------
const money = (x) => `$${(x || 0).toFixed(2)}`;
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const dayLabel = (key) => new Date(`${key}T12:00:00Z`).toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });
const date = (iso) => (iso ? new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: new Date(iso).getFullYear() === new Date().getFullYear() ? undefined : 'numeric' }) : '—');
function ago(iso) {
  if (!iso) return '—';
  const days = Math.floor((startOfToday() - new Date(iso).setHours(0, 0, 0, 0)) / 86400_000);
  if (days <= 0) return 'Today';
  if (days === 1) return 'Yesterday';
  if (days < 30) return `${days} days ago`;
  return date(iso);
}
const startOfToday = () => new Date().setHours(0, 0, 0, 0);
function duration(min) {
  if (!min) return '—';
  if (min < 60) return `${min} min`;
  return `${Math.floor(min / 60)} h${min % 60 ? ` ${min % 60} min` : ''}`;
}
const SMALL = new Set(['of', 'the', 'a', 'an', 'and', 'to', 'in', 'on', 'for']);
function deckName(s) {
  if (!s) return '—';
  if (/\s/.test(s) || !s.includes('-')) return s;
  return s.split('-').map((w, i) => (i && SMALL.has(w) ? w : w.charAt(0).toUpperCase() + w.slice(1))).join(' ');
}
const initials = (name) => String(name || '?').split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join('') || '?';

// ---------- loading ----------
function status(html) {
  $('#dash').innerHTML = `<p id="dashStatus" class="empty">${html}</p>`;
}

async function boot() {
  let me;
  try {
    me = await api('/api/me');
  } catch (e) {
    return status(`Couldn't reach the server: ${esc(e.message)}`);
  }
  if (!me.signedIn) return status('Sign in first, then come back here. <a href="/">Go to the sign-in page</a>');
  if (!me.user?.admin) return status('This page is for the people who run Betta. Your own record and games are in your profile. <a href="/">Back to the table</a>');
  await load();
}

async function load() {
  const btn = $('#dashRefresh');
  if (btn) btn.disabled = true;
  try {
    data = await api('/api/admin/dashboard');
    render();
  } catch (e) {
    if (!data) status(`Couldn't load the dashboard: ${esc(e.message)}`);
    else alert(`Couldn't refresh: ${e.message}`);
  } finally {
    if ($('#dashRefresh')) $('#dashRefresh').disabled = false;
  }
}

// ---------- the page ----------
function render() {
  const t = data.totals;
  const month = new Date(`${data.month}-15T12:00:00Z`).toLocaleDateString(undefined, { month: 'long', timeZone: 'UTC' });
  const share = t.budget ? Math.min(100, (t.spentThisMonth / t.budget) * 100) : 0;
  const updated = new Date(data.generatedAt).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  $('#dash').innerHTML = `
    <div class="dash-head">
      <h1>Dashboard</h1>
      <p class="fine">Updated at ${esc(updated)} <button type="button" id="dashRefresh" class="ghost small">Refresh</button></p>
    </div>

    <section class="tiles" aria-label="Totals">
      ${tile('Players', t.players, `${plural(t.newThisWeek, 'new player')} this week`)}
      ${tile('Active this week', t.activeThisWeek, 'Used Betta in the last 7 days')}
      ${tile(`Games in ${month}`, t.gamesThisMonth, `${plural(t.gamesToday, 'game')} today`)}
      ${tile(`AI spend in ${month}`, money(t.spentThisMonth), `of the ${money(t.budget)} budget`, `<div class="meter" role="meter" aria-label="Budget spent" aria-valuemin="0" aria-valuemax="${t.budget}" aria-valuenow="${t.spentThisMonth}"><span style="width:${share.toFixed(1)}%"></span></div>`)}
      ${tile('New bug reports', t.newBugReports, t.newBugReports ? '<a href="/#bug-reports">Read them</a>' : 'None waiting')}
    </section>

    <section class="dash-card" aria-labelledby="chartTitle">
      <h2 id="chartTitle">Games started each day</h2>
      <p class="fine">The last 30 days, all players. Point at a day to see who played and what it cost.</p>
      <div id="chart" class="dash-chart"></div>
      <details class="log"><summary>Show as a table</summary>
        <table class="tbl"><thead><tr><th>Day</th><th class="n">Games</th><th class="n">Players</th><th class="n">AI spend</th></tr></thead>
        <tbody>${data.days.slice().reverse().map((d) => `<tr><td>${esc(dayLabel(d.day))}</td><td class="n">${d.games}</td><td class="n">${d.players}</td><td class="n">${money(d.cost)}</td></tr>`).join('')}</tbody></table>
      </details>
    </section>

    <section class="dash-card" aria-labelledby="playersTitle">
      <div class="dash-card-head">
        <h2 id="playersTitle">Players</h2>
        <input id="dashSearch" type="search" placeholder="Search by name, email or deck" aria-label="Search players" value="${esc(query)}">
      </div>
      <div class="table-scroll"><table class="tbl dash-table">
        <thead><tr>${COLS.map((c) => `<th${c.num ? ' class="n"' : ''} aria-sort="none"><button type="button" data-sort="${c.key}">${esc(c.label)}</button></th>`).join('')}</tr></thead>
        <tbody id="playerRows"></tbody>
      </table></div>
      <p class="fine">"Last seen" updates once a day. Games include ones still in progress; the record counts finished games. AI spend is everything a player's games have cost since they joined.</p>
    </section>`;
  $('#dashRefresh').addEventListener('click', load);
  $('#dashSearch').addEventListener('input', (e) => {
    query = e.target.value;
    renderRows();
  });
  $('.dash-table thead').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-sort]');
    if (!b) return;
    // A new column starts with the biggest or newest first (names A to Z).
    const firstDir = COLS.find((c) => c.key === b.dataset.sort).num || ['lastSeen', 'joined'].includes(b.dataset.sort) ? -1 : 1;
    sort = { key: b.dataset.sort, dir: sort.key === b.dataset.sort ? -sort.dir : firstDir };
    renderRows();
  });
  renderChart();
  renderRows();
}

function tile(label, value, note, extra = '') {
  return `<div class="tile"><div class="tile-label">${esc(label)}</div><div class="tile-value">${esc(value)}</div>${extra}<div class="tile-note">${note}</div></div>`;
}

// ---------- players table ----------
const COLS = [
  { key: 'name', label: 'Player', sort: (p) => (p.name || p.email).toLowerCase(), cell: playerCell },
  { key: 'joined', label: 'Joined', sort: (p) => p.joined || '', cell: (p) => esc(date(p.joined)) },
  { key: 'lastSeen', label: 'Last seen', sort: (p) => p.lastSeen || '', cell: (p) => esc(ago(p.lastSeen)) },
  { key: 'games', label: 'Games', num: true, sort: (p) => p.games, cell: (p) => `${p.games}${p.inProgress ? `<small>${p.inProgress} in progress</small>` : ''}` },
  { key: 'wins', label: 'Won–lost', num: true, sort: (p) => p.wins * 1000 - p.losses, cell: (p) => (p.finished ? `${p.wins}–${p.losses}${p.draws ? `–${p.draws}` : ''}` : '—') },
  { key: 'winRate', label: 'Win rate', num: true, sort: (p) => p.winRate ?? -1, cell: (p) => (p.winRate == null ? '—' : `${p.winRate}%`) },
  { key: 'avgRounds', label: 'Avg rounds', num: true, sort: (p) => p.avgRounds ?? -1, cell: (p) => (p.avgRounds == null ? '—' : String(p.avgRounds)) },
  { key: 'minutes', label: 'Time played', num: true, sort: (p) => p.minutes, cell: (p) => esc(duration(p.minutes)) },
  { key: 'topDeck', label: 'Plays most', sort: (p) => (p.topDeck || '').toLowerCase(), cell: (p) => esc(deckName(p.topDeck)) },
  { key: 'decks', label: 'Saved decks', num: true, sort: (p) => p.decks, cell: (p) => String(p.decks || '—') },
  { key: 'bugReports', label: 'Bug reports', num: true, sort: (p) => p.bugReports, cell: (p) => String(p.bugReports || '—') },
  { key: 'spent', label: 'AI spend', num: true, sort: (p) => p.spent, cell: (p) => money(p.spent) },
  { key: 'today', label: 'Today', num: true, sort: (p) => p.today.spent, cell: (p) => (p.today.games || p.today.spent ? `${plural(p.today.games, 'game')}<small>${money(p.today.spent)}</small>` : '—') },
];

function playerCell(p) {
  const face = p.picture ? `<img class="avatar" src="${esc(p.picture)}" alt="" referrerpolicy="no-referrer">` : `<span class="avatar initials" aria-hidden="true">${esc(initials(p.name || p.email))}</span>`;
  return `<div class="who-cell">${face}<div><strong>${esc(p.name || 'No name')}</strong>${p.admin ? ' <span class="pill">Admin</span>' : ''}<small>${esc(p.email)}</small></div></div>`;
}

function renderRows() {
  const col = COLS.find((c) => c.key === sort.key);
  const q = query.trim().toLowerCase();
  const rows = data.players
    .filter((p) => !q || [p.name, p.email, p.topDeck].some((v) => String(v || '').toLowerCase().includes(q)))
    .sort((a, b) => {
      const x = col.sort(a);
      const y = col.sort(b);
      return (x < y ? -1 : x > y ? 1 : 0) * sort.dir;
    });
  $('#playerRows').innerHTML = rows.length
    ? rows.map((p) => `<tr>${COLS.map((c) => `<td${c.num ? ' class="n"' : ''}>${c.cell(p)}</td>`).join('')}</tr>`).join('')
    : `<tr><td colspan="${COLS.length}" class="empty">${q ? 'No players match that search.' : 'No players yet.'}</td></tr>`;
  for (const th of document.querySelectorAll('.dash-table th')) {
    const key = th.querySelector('button').dataset.sort;
    th.setAttribute('aria-sort', key === sort.key ? (sort.dir > 0 ? 'ascending' : 'descending') : 'none');
  }
}

// ---------- games per day ----------
function niceScale(max) {
  if (max <= 4) return { top: 4, step: 1 };
  const steps = [1, 2, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1000];
  const step = steps.find((s) => Math.ceil(max / s) <= 5) || Math.ceil(max / 5);
  return { top: Math.ceil(max / step) * step, step };
}

function el(name, attrs = {}) {
  const e = document.createElementNS(SVG, name);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  return e;
}

function renderChart() {
  const box = $('#chart');
  const days = data.days;
  const W = Math.max(320, box.clientWidth);
  const H = 220;
  const m = { top: 12, right: 6, bottom: 28, left: 34 };
  const pw = W - m.left - m.right;
  const ph = H - m.top - m.bottom;
  const { top, step } = niceScale(Math.max(0, ...days.map((d) => d.games)));
  const y = (v) => m.top + ph - (v / top) * ph;
  const band = pw / days.length;
  const bw = Math.min(24, Math.max(4, band - 4));

  const svg = el('svg', { viewBox: `0 0 ${W} ${H}`, width: W, height: H, role: 'img', 'aria-label': `Games started each day for the last ${days.length} days` });
  for (let v = 0; v <= top; v += step) {
    svg.append(el('line', { x1: m.left, x2: W - m.right, y1: y(v), y2: y(v), class: v ? 'grid' : 'axis' }));
    const t = el('text', { x: m.left - 8, y: y(v) + 4, 'text-anchor': 'end', class: 'tick' });
    t.textContent = v.toLocaleString();
    svg.append(t);
  }
  days.forEach((d, i) => {
    const x0 = m.left + i * band + (band - bw) / 2;
    const g = el('g', { class: 'bar', tabindex: '0', role: 'img', 'aria-label': `${dayLabel(d.day)}: ${plural(d.games, 'game')}, ${plural(d.players, 'player')}, ${money(d.cost)}` });
    g.append(el('rect', { x: m.left + i * band, y: m.top, width: band, height: ph, fill: 'transparent' }));
    if (d.games > 0) {
      const yt = y(d.games);
      const r = Math.min(4, bw / 2, y(0) - yt);
      const x1 = x0 + bw;
      g.append(el('path', { d: `M${x0},${y(0)} V${yt + r} Q${x0},${yt} ${x0 + r},${yt} H${x1 - r} Q${x1},${yt} ${x1},${yt + r} V${y(0)} Z`, fill: BAR }));
    }
    const show = () => showTip(g, d);
    g.addEventListener('pointerenter', show);
    g.addEventListener('focus', show);
    g.addEventListener('pointerleave', hideTip);
    g.addEventListener('blur', hideTip);
    svg.append(g);
    // A date under every 7th day, counting back from today.
    if ((days.length - 1 - i) % 7 === 0) {
      const t = el('text', { x: m.left + i * band + band / 2, y: H - 8, 'text-anchor': 'middle', class: 'tick' });
      t.textContent = i === days.length - 1 ? 'Today' : dayLabel(d.day);
      svg.append(t);
    }
  });
  box.replaceChildren(svg);
  if (!days.some((d) => d.games)) {
    const p = document.createElement('p');
    p.className = 'chart-empty';
    p.textContent = 'No games in the last 30 days yet.';
    box.append(p);
  }
}

function showTip(g, d) {
  for (const b of document.querySelectorAll('.bar path')) b.setAttribute('fill', BAR);
  g.querySelector('path')?.setAttribute('fill', BAR_HOVER);
  const tip = $('#dashTip');
  tip.replaceChildren();
  const strong = document.createElement('strong');
  strong.textContent = plural(d.games, 'game');
  const when = document.createElement('span');
  when.textContent = dayLabel(d.day);
  const more = document.createElement('span');
  more.textContent = `${plural(d.players, 'player')} · ${money(d.cost)}`;
  tip.append(strong, when, more);
  tip.classList.remove('hidden');
  // Above the bar, or above the baseline on a day with no games.
  const mark = g.querySelector('path');
  const r = (mark || g).getBoundingClientRect();
  const tw = tip.offsetWidth;
  tip.style.left = `${Math.min(innerWidth - tw - 8, Math.max(8, r.left + r.width / 2 - tw / 2)) + scrollX}px`;
  tip.style.top = `${(mark ? r.top : r.bottom) + scrollY - tip.offsetHeight - 8}px`;
}

function hideTip() {
  $('#dashTip').classList.add('hidden');
  for (const b of document.querySelectorAll('.bar path')) b.setAttribute('fill', BAR);
}

let resizeTimer;
addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => data && renderChart(), 150);
});

boot();
