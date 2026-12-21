// The front door: Google sign-in, sessions, "who am I", and handing every
// other /api request to the player's seat. Platform-neutral (web Request in,
// Response out); server.js runs it under Node, worker/index.js on Cloudflare.
import { json, errorResponse, SECURITY } from './seat.js';

const publicUser = (u) => ({ id: u.id, name: u.name, email: u.email || '', picture: u.picture || '', admin: !!u.admin, local: !!u.local });

function redirect(location, cookies = []) {
  const headers = new Headers({ location, 'cache-control': 'no-store', ...SECURITY });
  for (const c of cookies) headers.append('set-cookie', c);
  return new Response(null, { status: 302, headers });
}

// options:
//   auth, users, usage   from src/auth.js, src/users.js, src/usage.js
//   seatFor(user)        → { fetch(request, user) → Response }
//   localAllowed(req)    → true if local play (no sign-in) may answer this request
//   donateUrl, publicUrl
export function createApp({ auth, users, usage, seatFor, localAllowed = () => false, donateUrl = '', publicUrl = process.env.PUBLIC_URL }) {
  // POSTs must come from this site's own pages. (The session cookie is
  // SameSite=Lax too, so other sites' forms can't use it.)
  function sameOrigin(request) {
    const origin = request.headers.get('origin');
    if (!origin) return true;
    let host;
    try {
      host = new URL(origin).host;
    } catch {
      return false;
    }
    const allowed = new Set([new URL(request.url).host, request.headers.get('host'), request.headers.get('x-forwarded-host')].filter(Boolean));
    if (publicUrl) {
      try {
        allowed.add(new URL(publicUrl).host);
      } catch { /* ignore a malformed PUBLIC_URL */ }
    }
    return allowed.has(host);
  }

  async function currentUser(request) {
    if (!auth.enabled) return localAllowed(request) ? users.local() : null;
    const sess = auth.session({ headers: { cookie: request.headers.get('cookie') || '' } });
    if (!sess) return null;
    const u = await users.get(sess.u);
    if (!u || (u.sessionVersion || 0) !== (sess.v || 0)) return null;
    return u;
  }

  async function handleAuth(request, url) {
    if (url.pathname === '/auth/google' && request.method === 'GET') {
      if (!auth.enabled) return redirect('/');
      const { location, cookie } = auth.start(url.searchParams.get('return') || '/');
      return redirect(location, [cookie]);
    }
    if (url.pathname === '/auth/google/callback' && request.method === 'GET') {
      try {
        const { person, back, clearFlow } = await auth.finish(url.searchParams, { headers: { cookie: request.headers.get('cookie') || '' } });
        const user = await users.signIn(person);
        console.log(`[users] ${user.isNew ? 'new player' : 'signed in'}: ${user.email}${user.admin ? ' (admin)' : ''}`);
        return redirect(back, [clearFlow, auth.sessionCookie(user.id, user.sessionVersion || 0)]);
      } catch (e) {
        console.error('[auth]', e.message);
        return redirect(`/?signin_error=${encodeURIComponent(e.message)}`);
      }
    }
    if ((url.pathname === '/auth/logout' || url.pathname === '/auth/logout-everywhere') && request.method === 'POST') {
      if (!sameOrigin(request)) return json({ error: 'Cross-site request refused.' }, 403);
      if (url.pathname === '/auth/logout-everywhere') {
        const user = await currentUser(request);
        if (user && !user.local) await users.bumpSession(user);
      }
      return json({ ok: true }, 200, { 'set-cookie': auth.clearCookie() });
    }
    return json({ error: 'Not found' }, 404);
  }

  async function handleApi(request, url) {
    const key = `${request.method} ${url.pathname}`;
    if (request.method === 'POST' && !sameOrigin(request)) return json({ error: 'Cross-site request refused.' }, 403);
    const user = await currentUser(request);

    // Who's signed in (works signed out, too).
    if (key === 'GET /api/me') {
      return json({
        authEnabled: auth.enabled,
        signedIn: !!user,
        localBlocked: !auth.enabled && !user,
        user: user ? publicUser(user) : null,
        standing: user ? await usage.standing(user) : null,
        donateUrl,
      });
    }

    if (!user) return json({ error: auth.enabled ? 'Sign in to play.' : "Sign-in isn't set up on this server, so it only plays from the computer it runs on.", signIn: auth.enabled }, 401);
    await users.touch(user);
    const seat = await seatFor(user);
    const res = await seat.fetch(request, user);
    // A deleted account is signed out too.
    if (key === 'POST /api/account/delete' && res.ok) {
      const headers = new Headers(res.headers);
      headers.append('set-cookie', auth.clearCookie());
      return new Response(res.body, { status: res.status, headers });
    }
    return res;
  }

  return {
    async fetch(request) {
      const url = new URL(request.url);
      try {
        if (url.pathname.startsWith('/auth/')) return await handleAuth(request, url);
        if (url.pathname.startsWith('/api/')) return await handleApi(request, url);
        return json({ error: 'Not found' }, 404);
      } catch (e) {
        return errorResponse(e, donateUrl);
      }
    },
  };
}
