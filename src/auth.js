// Sign-in with Google (OpenID Connect: authorization code + PKCE) and signed
// session cookies. Zero dependencies: node:crypto and fetch.
//
// The flow:
//   GET /auth/google            → redirect to Google, with state, nonce and a
//                                 PKCE challenge kept in a short-lived cookie
//   GET /auth/google/callback   → exchange the code for an ID token, check it,
//                                 set the session cookie
// The ID token comes straight from Google's token endpoint over HTTPS, in
// exchange for our client secret, so its signature doesn't need checking
// (Google's OpenID guide says the same); its audience, issuer, expiry and
// nonce still are.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { dataPath } from './store.js';

const GOOGLE_AUTH = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN = 'https://oauth2.googleapis.com/token';
const ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];
export const SESSION_COOKIE = 'mtgc_session';
const FLOW_COOKIE = 'mtgc_signin';
const SESSION_DAYS = 30;

const b64url = (buf) => Buffer.from(buf).toString('base64url');

// The key that signs cookies: SESSION_SECRET, or one made on first run and
// kept in data/ (so sessions survive restarts).
export function sessionSecret() {
  if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
  const file = dataPath('session-secret');
  try {
    return fs.readFileSync(file, 'utf8').trim();
  } catch {
    const secret = b64url(crypto.randomBytes(32));
    fs.mkdirSync(dataPath(), { recursive: true });
    fs.writeFileSync(file, secret, { mode: 0o600 });
    return secret;
  }
}

export function parseCookies(header = '') {
  const out = {};
  for (const part of String(header).split(';')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    try {
      out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
    } catch {
      // A malformed cookie from another service must not break sign-in.
      continue;
    }
  }
  return out;
}

// secret: the key that signs cookies. Under Node it defaults to
// sessionSecret(); on Cloudflare the caller passes one (SESSION_SECRET, or a
// key kept in the database).
export function makeAuth({ clientId = process.env.GOOGLE_CLIENT_ID, clientSecret = process.env.GOOGLE_CLIENT_SECRET, publicUrl = process.env.PUBLIC_URL, secret = null } = {}) {
  const key = secret || sessionSecret();
  const base = String(publicUrl || '').replace(/\/+$/, '');
  const secure = base.startsWith('https://');
  const redirectUri = `${base}/auth/google/callback`;
  const enabled = !!(clientId && clientSecret && base);

  const sign = (payload) => {
    const body = b64url(JSON.stringify(payload));
    return `${body}.${b64url(crypto.createHmac('sha256', key).update(body).digest())}`;
  };
  const verify = (token) => {
    const [body, sig] = String(token || '').split('.');
    if (!body || !sig) return null;
    const want = crypto.createHmac('sha256', key).update(body).digest();
    const got = Buffer.from(sig, 'base64url');
    if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return null;
    try {
      const p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
      return p.exp && p.exp > Date.now() ? p : null;
    } catch {
      return null;
    }
  };
  const cookie = (name, value, maxAgeSec) =>
    `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${secure ? '; Secure' : ''}`;

  return {
    enabled,
    redirectUri,

    // A session for a user. `v` lets "sign out everywhere" invalidate old ones.
    sessionCookie(userId, v = 0) {
      return cookie(SESSION_COOKIE, sign({ u: userId, v, exp: Date.now() + SESSION_DAYS * 86400_000 }), SESSION_DAYS * 86400);
    },
    clearCookie: () => cookie(SESSION_COOKIE, '', 0),
    session(req) {
      return verify(parseCookies(req.headers.cookie)[SESSION_COOKIE]);
    },

    // Step 1: where to send the browser, and the cookie that remembers this sign-in.
    start(returnTo = '/') {
      if (!enabled) throw new Error('Google sign-in is not set up.');
      const state = b64url(crypto.randomBytes(16));
      const nonce = b64url(crypto.randomBytes(16));
      const verifier = b64url(crypto.randomBytes(32));
      const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
      const url = new URL(GOOGLE_AUTH);
      url.search = new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        response_type: 'code',
        scope: 'openid email profile',
        state,
        nonce,
        code_challenge: challenge,
        code_challenge_method: 'S256',
        prompt: 'select_account',
      });
      const back = /^\/(?!\/)/.test(returnTo) ? returnTo : '/';
      return { location: url.toString(), cookie: cookie(FLOW_COOKIE, sign({ state, nonce, verifier, back, exp: Date.now() + 10 * 60_000 }), 600) };
    },

    // Step 2: Google sent the browser back. Returns the person, or throws.
    async finish(query, req) {
      if (!enabled) throw new Error('Google sign-in is not set up.');
      const flow = verify(parseCookies(req.headers.cookie)[FLOW_COOKIE]);
      if (query.get('error')) throw new Error(`Google said: ${query.get('error')}`);
      if (!flow) throw new Error('This sign-in took too long or started in another browser. Try again.');
      if (!query.get('state') || query.get('state') !== flow.state) throw new Error('Sign-in check failed (state). Try again.');
      const res = await fetch(GOOGLE_TOKEN, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          code: query.get('code') || '',
          client_id: clientId,
          client_secret: clientSecret,
          redirect_uri: redirectUri,
          grant_type: 'authorization_code',
          code_verifier: flow.verifier,
        }),
        signal: AbortSignal.timeout(15_000),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || !body.id_token) throw new Error(`Google sign-in failed (${res.status}): ${body.error_description || body.error || 'no ID token'}`);
      const claims = JSON.parse(Buffer.from(body.id_token.split('.')[1] || '', 'base64url').toString('utf8'));
      if (!ISSUERS.includes(claims.iss)) throw new Error('Sign-in check failed (issuer).');
      if (claims.aud !== clientId) throw new Error('Sign-in check failed (audience).');
      if (!claims.exp || claims.exp * 1000 < Date.now()) throw new Error('Sign-in check failed (expired).');
      if (claims.nonce !== flow.nonce) throw new Error('Sign-in check failed (nonce).');
      if (!claims.sub) throw new Error('Google sent no account id.');
      return {
        person: { sub: claims.sub, email: claims.email || '', emailVerified: claims.email_verified === true || claims.email_verified === 'true', name: claims.name || claims.given_name || '', picture: claims.picture || '' },
        back: flow.back || '/',
        clearFlow: cookie(FLOW_COOKIE, '', 0),
      };
    },
  };
}
