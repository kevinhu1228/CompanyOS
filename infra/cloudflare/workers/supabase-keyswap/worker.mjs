// Supabase public-key swap for the London → Frankfurt project move.
//
// Problem: a new Supabase project accepts only its own public key strings.
// Its API gateway compares the `apikey` value byte for byte; a correctly
// signed anon JWT with another string answers 401 "Invalid API key"
// (measured on dev, 2026-12-02). Installed mobile builds ship the London
// project's public key (publishable on current builds, the legacy anon JWT
// on older Android and iOS builds), and they cannot be changed without a
// store release.
//
// This Worker sits on the Supabase hostname the clients call
// (supa.kortix.com) and replaces an OLD public key with the NEW project's
// public key in the three places a client sends it:
//   1. the `apikey` header;
//   2. `Authorization: Bearer <public key>` (supabase-js sends the anon key
//      there before sign-in; a user access token is never touched);
//   3. the `apikey` query parameter (the realtime websocket URL).
// Everything else passes through byte for byte: method, body stream,
// websocket upgrade, CORS headers and redirects (`redirect: 'manual'`, so a
// Location header reaches the client unchanged).
//
// Bindings:
//   KEY_MAP  secret, JSON object {"<old public key>": "<new public key>"}.
//            Only public keys are honoured: an entry whose old or new value is
//            a secret key (sb_secret_…) or a JWT whose role is not "anon" is
//            dropped, so this Worker can never turn a public request into a
//            privileged one.
//   ORIGIN   optional, e.g. https://<ref>.supabase.co. Unset = forward to the
//            same URL, which Cloudflare sends to the hostname's DNS target
//            (orange-to-orange onto the Supabase custom domain).
//
//   EXTRA_JWKS optional, JSON {"keys":[...]}: public signing keys of the OLD
//            project. GET /auth/v1/.well-known/jwks.json returns the upstream
//            keys plus these, so the API and the web keep verifying an access
//            token the old project issued until it expires. Only public EC/RSA
//            keys are kept; an entry with private material ("d") is dropped.
//   FREEZE   optional, "auth" during the switch window: every request that
//            could write to Supabase answers 503 with Retry-After, so the old
//            project takes no auth or storage write while its data is copied.
//            Reads pass: GET/HEAD/OPTIONS, except the GET auth endpoints that
//            write (authorize, callback, verify, sso). supabase-js retries a
//            503 and keeps the session.
//
// No KEY_MAP, or a malformed one, means pass-through: the Worker then behaves
// like no Worker at all.

const PUBLIC_JWT_ROLE = 'anon';

function decodeJwtRole(token) {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const json = atob(parts[1].replace(/-/g, '+').replace(/_/g, '/'));
    const payload = JSON.parse(json);
    return typeof payload.role === 'string' ? payload.role : '';
  } catch {
    return null;
  }
}

/** True only for a key that is safe to hand to anyone: publishable or anon. */
export function isPublicKey(key) {
  if (typeof key !== 'string' || key.length < 20) return false;
  if (key.startsWith('sb_publishable_')) return true;
  if (key.startsWith('sb_')) return false; // sb_secret_, sb_temp_, anything new
  return decodeJwtRole(key) === PUBLIC_JWT_ROLE;
}

/** Parse KEY_MAP into a Map of public → public keys. Bad entries are dropped. */
export function parseKeyMap(raw) {
  const map = new Map();
  if (!raw) return map;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return map;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return map;
  for (const [from, to] of Object.entries(parsed)) {
    if (from !== to && isPublicKey(from) && isPublicKey(to)) map.set(from, to);
  }
  return map;
}

const BEARER = /^bearer\s+(.+)$/i;

/** The upstream request: keys swapped, host moved to ORIGIN when set. */
export function rewriteRequest(request, env) {
  const map = parseKeyMap(env.KEY_MAP);
  const url = new URL(request.url);
  const headers = new Headers(request.headers);

  if (map.size > 0) {
    const apikey = headers.get('apikey');
    if (apikey && map.has(apikey)) headers.set('apikey', map.get(apikey));

    const match = BEARER.exec(headers.get('authorization') ?? '');
    if (match && map.has(match[1].trim())) {
      headers.set('authorization', `Bearer ${map.get(match[1].trim())}`);
    }

    const queryKey = url.searchParams.get('apikey');
    if (queryKey && map.has(queryKey)) url.searchParams.set('apikey', map.get(queryKey));
  }

  if (env.ORIGIN) {
    const origin = new URL(env.ORIGIN);
    url.protocol = origin.protocol;
    url.host = origin.host;
  }

  const hasBody = request.method !== 'GET' && request.method !== 'HEAD';
  return new Request(url.toString(), {
    method: request.method,
    headers,
    body: hasBody ? request.body : undefined,
    redirect: 'manual',
  });
}

const JWKS_PATH = '/auth/v1/.well-known/jwks.json';

/** Public keys from EXTRA_JWKS. Anything with private material is dropped. */
export function parseExtraJwks(raw) {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    const keys = Array.isArray(parsed?.keys) ? parsed.keys : [];
    return keys.filter(
      (k) => k && typeof k === 'object' && typeof k.kid === 'string' && !('d' in k) && (k.kty === 'EC' || k.kty === 'RSA'),
    );
  } catch {
    return [];
  }
}

/** Upstream JWKS plus the extra public keys whose kid it does not list. */
export function mergeJwks(upstream, extra) {
  const keys = Array.isArray(upstream?.keys) ? [...upstream.keys] : [];
  const seen = new Set(keys.map((k) => k?.kid));
  for (const k of extra) if (!seen.has(k.kid)) keys.push(k);
  return { ...(upstream && typeof upstream === 'object' ? upstream : {}), keys };
}

const FREEZE_WRITE_GET = /^\/auth\/v1\/(authorize|callback|verify|sso)(\/|$)/;

/** True when the switch-window freeze refuses this request. */
export function isFrozen(request, env) {
  if (env.FREEZE !== 'auth') return false;
  const method = request.method.toUpperCase();
  if (method === 'OPTIONS') return false;
  if (method !== 'GET' && method !== 'HEAD') return true;
  return FREEZE_WRITE_GET.test(new URL(request.url).pathname);
}

function frozenResponse() {
  return new Response(
    JSON.stringify({ code: 503, error_code: 'maintenance', msg: 'Sign-in is paused for a few minutes for maintenance. Please retry shortly.' }),
    {
      status: 503,
      headers: {
        'content-type': 'application/json',
        'retry-after': '30',
        'cache-control': 'no-store',
        'access-control-allow-origin': '*',
        'x-maintenance-mode': 'supabase-move',
      },
    },
  );
}

async function jwksResponse(request, env) {
  const upstream = await fetch(rewriteRequest(request, env));
  const extra = parseExtraJwks(env.EXTRA_JWKS);
  if (!upstream.ok || extra.length === 0) return upstream;
  let body;
  try {
    body = await upstream.clone().json();
  } catch {
    return upstream;
  }
  const headers = new Headers(upstream.headers);
  headers.delete('content-length');
  headers.delete('content-encoding');
  headers.delete('etag');
  headers.set('content-type', 'application/json');
  return new Response(JSON.stringify(mergeJwks(body, extra)), { status: 200, headers });
}

export default {
  async fetch(request, env) {
    if (isFrozen(request, env)) return frozenResponse();
    if (request.method === 'GET' && new URL(request.url).pathname === JWKS_PATH) {
      return jwksResponse(request, env);
    }
    return fetch(rewriteRequest(request, env));
  },
};
