// Talking to the server. Signed-in players carry a session cookie, so there's
// nothing to attach; a 401 means the session ended, a 429 means a limit.
let onSignedOut = () => {};
export const whenSignedOut = (fn) => { onSignedOut = fn; };

// The last few things that went wrong on this page, sent with a bug report.
const errors = [];
export function noteError(text) {
  errors.push(`${new Date().toTimeString().slice(0, 8)} ${String(text).slice(0, 300)}`);
  if (errors.length > 10) errors.shift();
}
export const recentErrors = () => errors.slice();

const pathOf = (url) => {
  try {
    return new URL(url, location.href).pathname;
  } catch {
    return String(url);
  }
};

export function apiError(res, data = {}) {
  const err = new Error(data.error || res.statusText || `Request failed (${res.status})`);
  Object.assign(err, { status: res.status, view: data.view, limit: data.limit });
  if (res.status === 401) onSignedOut(err);
  else noteError(`${res.status} ${pathOf(res.url)}: ${err.message}`);
  return err;
}

export async function api(path, body) {
  let res;
  try {
    res = await fetch(path, {
      method: body ? 'POST' : 'GET',
      headers: body ? { 'content-type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
      credentials: 'same-origin',
    });
  } catch (e) {
    noteError(`no response from ${pathOf(path)}: ${e.message}`);
    throw e;
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw apiError(res, data);
  return data;
}

// For responses that aren't JSON when they succeed (audio).
export async function checked(res) {
  if (res.ok) return res;
  throw apiError(res, await res.json().catch(() => ({})));
}

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
