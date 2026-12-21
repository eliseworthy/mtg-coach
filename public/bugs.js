// The "Report a bug" button and form. A report carries what the player wrote
// and, if they leave it checked, their game: the server adds the decks, the
// last messages, the game log and the board. The browser adds its own details
// and the last errors the page ran into (kept in api.js).
import { api, noteError, recentErrors } from './api.js';

const $ = (s) => document.querySelector(s);
let about = ''; // the message a "Report this" link was on

const onTable = () => !$('#table').classList.contains('hidden');
const isOff = (sel) => $(sel)?.classList.contains('off');

export function initBugReports() {
  addEventListener('error', (e) => noteError(`page: ${e.message}${e.filename ? ` (${e.filename.split('/').pop()}:${e.lineno})` : ''}`));
  addEventListener('unhandledrejection', (e) => noteError(`page: ${e.reason?.message || e.reason}`));
  $('#bugBtn').addEventListener('click', () => openBugReport());
  $('#bugCancel').addEventListener('click', () => $('#bugReport').close());
  $('#bugDone').addEventListener('click', () => $('#bugReport').close());
  $('#bugForm').addEventListener('submit', send);
  $('#bugText').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      $('#bugForm').requestSubmit();
    }
  });
}

// Opens the form. What the player has typed stays if they close it unsent.
export function openBugReport({ about: on = '' } = {}) {
  const d = $('#bugReport');
  if (d.open) return;
  about = on;
  $('#bugAbout').textContent = on ? `About: “${on.length > 160 ? `${on.slice(0, 160)}…` : on}”` : '';
  $('#bugAbout').classList.toggle('hidden', !on);
  $('#bugForm').classList.remove('hidden');
  $('#bugSent').classList.add('hidden');
  $('#bugError').classList.add('hidden');
  $('#bugGameRow').classList.toggle('hidden', !onTable());
  $('#bugIncludeGame').checked = true;
  d.showModal();
  $('#bugText').focus();
}

function clientInfo() {
  return {
    page: onTable() ? 'table' : !$('#setup').classList.contains('hidden') ? 'setup' : 'other',
    browser: navigator.userAgent,
    viewport: `${innerWidth}×${innerHeight}`,
    voice: !isOff('#voiceToggle'),
    handsFree: !$('#handsFreeToggle').classList.contains('hidden') && !isOff('#handsFreeToggle'),
    learning: !isOff('#learnToggle'),
    about,
    errors: recentErrors(),
  };
}

async function send(e) {
  e.preventDefault();
  const text = $('#bugText').value.trim();
  const err = $('#bugError');
  if (!text) {
    err.textContent = 'Say what went wrong first.';
    err.classList.remove('hidden');
    return $('#bugText').focus();
  }
  const btn = $('#bugSend');
  btn.disabled = true;
  btn.textContent = 'Sending…';
  try {
    await api('/api/bug-reports', { text, includeGame: onTable() && $('#bugIncludeGame').checked, client: clientInfo() });
    $('#bugText').value = '';
    about = '';
    $('#bugForm').classList.add('hidden');
    $('#bugSent').classList.remove('hidden');
    $('#bugDone').focus();
  } catch (x) {
    err.textContent = `Couldn't send the report: ${x.message}`;
    err.classList.remove('hidden');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Send report';
  }
}
