import { afterEach, describe, expect, test } from 'bun:test';
import worker, { isPublicKey, parseKeyMap, rewriteRequest } from './worker.mjs';

// Synthetic keys only. A JWT here is header.payload.signature with a fake
// signature: the Worker reads the role, it never verifies.
function fakeJwt(role) {
  const enc = (o) => btoa(JSON.stringify(o)).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
  return `${enc({ alg: 'HS256', typ: 'JWT' })}.${enc({ iss: 'supabase', ref: 'synthetic', role })}.c2lnbmF0dXJlLXN5bnRoZXRpYw`;
}

const OLD_PUB = 'sb_publishable_oldoldoldoldoldoldold';
const NEW_PUB = 'sb_publishable_newnewnewnewnewnewnew';
const OLD_ANON = fakeJwt('anon');
const NEW_ANON = fakeJwt('anon') + 'x';
const SERVICE = fakeJwt('service_role');
const USER_TOKEN = fakeJwt('authenticated');
const ENV = { KEY_MAP: JSON.stringify({ [OLD_PUB]: NEW_PUB, [OLD_ANON]: NEW_ANON }) };

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

describe('isPublicKey', () => {
  test('accepts publishable and anon keys, refuses secret and service keys', () => {
    expect(isPublicKey(OLD_PUB)).toBe(true);
    expect(isPublicKey(OLD_ANON)).toBe(true);
    expect(isPublicKey('sb_secret_aaaaaaaaaaaaaaaaaaaaaaaa')).toBe(false);
    expect(isPublicKey(SERVICE)).toBe(false);
    expect(isPublicKey(USER_TOKEN)).toBe(false);
    expect(isPublicKey('short')).toBe(false);
  });
});

describe('parseKeyMap', () => {
  test('drops any entry that would map to or from a privileged key', () => {
    const map = parseKeyMap(
      JSON.stringify({ [OLD_PUB]: NEW_PUB, [OLD_ANON]: SERVICE, 'sb_secret_aaaaaaaaaaaaaaaaaaaaaaaa': NEW_PUB }),
    );
    expect([...map.entries()]).toEqual([[OLD_PUB, NEW_PUB]]);
  });

  test('a missing or malformed map is empty', () => {
    expect(parseKeyMap(undefined).size).toBe(0);
    expect(parseKeyMap('{not json').size).toBe(0);
    expect(parseKeyMap('[1,2]').size).toBe(0);
  });
});

describe('rewriteRequest', () => {
  test('swaps the apikey header and a Bearer that carries the public key', () => {
    const out = rewriteRequest(
      new Request('https://supa.example.test/auth/v1/settings', {
        headers: { apikey: OLD_ANON, authorization: `Bearer ${OLD_ANON}` },
      }),
      ENV,
    );
    expect(out.headers.get('apikey')).toBe(NEW_ANON);
    expect(out.headers.get('authorization')).toBe(`Bearer ${NEW_ANON}`);
  });

  test('never touches a user access token', () => {
    const out = rewriteRequest(
      new Request('https://supa.example.test/rest/v1/x', {
        headers: { apikey: OLD_PUB, authorization: `Bearer ${USER_TOKEN}` },
      }),
      ENV,
    );
    expect(out.headers.get('apikey')).toBe(NEW_PUB);
    expect(out.headers.get('authorization')).toBe(`Bearer ${USER_TOKEN}`);
  });

  test('swaps the apikey query parameter of a realtime websocket URL', () => {
    const out = rewriteRequest(
      new Request(`https://supa.example.test/realtime/v1/websocket?apikey=${OLD_PUB}&vsn=1.0.0`, {
        headers: { upgrade: 'websocket' },
      }),
      ENV,
    );
    const url = new URL(out.url);
    expect(url.searchParams.get('apikey')).toBe(NEW_PUB);
    expect(url.searchParams.get('vsn')).toBe('1.0.0');
    expect(out.headers.get('upgrade')).toBe('websocket');
  });

  test('leaves an unknown key as it is', () => {
    const out = rewriteRequest(
      new Request('https://supa.example.test/auth/v1/settings', { headers: { apikey: NEW_PUB } }),
      ENV,
    );
    expect(out.headers.get('apikey')).toBe(NEW_PUB);
  });

  test('ORIGIN moves the host and keeps path and query', () => {
    const out = rewriteRequest(
      new Request('https://supa.example.test/auth/v1/authorize?provider=google&redirect_to=x'),
      { ...ENV, ORIGIN: 'https://synthetic-ref.supabase.co' },
    );
    expect(out.url).toBe('https://synthetic-ref.supabase.co/auth/v1/authorize?provider=google&redirect_to=x');
  });

  test('without ORIGIN the URL host stays, so Cloudflare routes it to the DNS target', () => {
    const out = rewriteRequest(new Request('https://supa.example.test/auth/v1/settings'), ENV);
    expect(new URL(out.url).host).toBe('supa.example.test');
  });

  test('keeps redirects for the client and forwards the body', async () => {
    const out = rewriteRequest(
      new Request('https://supa.example.test/auth/v1/token?grant_type=password', {
        method: 'POST',
        headers: { apikey: OLD_PUB, 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'synthetic@example.test', password: 'x' }),
      }),
      ENV,
    );
    expect(out.redirect).toBe('manual');
    expect(out.method).toBe('POST');
    expect(await out.text()).toBe(JSON.stringify({ email: 'synthetic@example.test', password: 'x' }));
  });

  test('with no KEY_MAP the request passes through unchanged', () => {
    const out = rewriteRequest(
      new Request('https://supa.example.test/auth/v1/settings', { headers: { apikey: OLD_PUB } }),
      {},
    );
    expect(out.headers.get('apikey')).toBe(OLD_PUB);
  });
});

describe('fetch handler', () => {
  test('returns the upstream response untouched, including a redirect', async () => {
    let seen;
    globalThis.fetch = async (req) => {
      seen = req;
      return new Response(null, { status: 302, headers: { location: 'https://accounts.example.test/o' } });
    };
    const res = await worker.fetch(
      new Request('https://supa.example.test/auth/v1/authorize?provider=google', { headers: { apikey: OLD_PUB } }),
      ENV,
    );
    expect(seen.headers.get('apikey')).toBe(NEW_PUB);
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('https://accounts.example.test/o');
  });
});

describe('merged JWKS', () => {
  const NEW_KEY = { kty: 'EC', crv: 'P-256', kid: 'new-kid', x: 'x1', y: 'y1', alg: 'ES256' };
  const OLD_KEY = { kty: 'EC', crv: 'P-256', kid: 'old-kid', x: 'x2', y: 'y2', alg: 'ES256' };
  const PRIVATE = { ...OLD_KEY, kid: 'leak', d: 'secret' };
  const env = { ORIGIN: 'https://new.example.test', EXTRA_JWKS: JSON.stringify({ keys: [OLD_KEY, PRIVATE, { ...NEW_KEY }] }) };

  test('returns the upstream keys plus the old public keys, never a private key, no duplicate kid', async () => {
    let seen;
    globalThis.fetch = async (req) => {
      seen = req.url;
      return new Response(JSON.stringify({ keys: [NEW_KEY] }), { status: 200, headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=600' } });
    };
    const res = await worker.fetch(new Request('https://supa.example.test/auth/v1/.well-known/jwks.json'), env);
    expect(seen).toBe('https://new.example.test/auth/v1/.well-known/jwks.json');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('public, max-age=600');
    const body = await res.json();
    expect(body.keys.map((k) => k.kid)).toEqual(['new-kid', 'old-kid']);
  });

  test('passes an upstream error through unchanged', async () => {
    globalThis.fetch = async () => new Response('nope', { status: 502 });
    const res = await worker.fetch(new Request('https://supa.example.test/auth/v1/.well-known/jwks.json'), env);
    expect(res.status).toBe(502);
    expect(await res.text()).toBe('nope');
  });
});

describe('switch-window freeze', () => {
  const env = { FREEZE: 'auth', ORIGIN: 'https://old.example.test' };
  const frozen = async (method, path) => {
    let called = false;
    globalThis.fetch = async () => {
      called = true;
      return new Response('{}', { status: 200 });
    };
    const res = await worker.fetch(new Request(`https://supa.example.test${path}`, { method }), env);
    return { status: res.status, called, retry: res.headers.get('retry-after'), cors: res.headers.get('access-control-allow-origin') };
  };

  test('refuses token refresh, sign-up, uploads and the GET endpoints that write', async () => {
    for (const [m, p] of [['POST', '/auth/v1/token?grant_type=refresh_token'], ['POST', '/auth/v1/signup'], ['POST', '/storage/v1/object/b/x.png'], ['GET', '/auth/v1/authorize?provider=google'], ['GET', '/auth/v1/callback?code=c'], ['GET', '/auth/v1/verify?token=t'], ['PATCH', '/rest/v1/t']]) {
      const r = await frozen(m, p);
      expect([m, p, r.status, r.called, r.retry, r.cors]).toEqual([m, p, 503, false, '30', '*']);
    }
  });

  test('lets reads and CORS preflights through', async () => {
    for (const [m, p] of [['GET', '/auth/v1/user'], ['GET', '/storage/v1/object/public/b/x.png'], ['OPTIONS', '/auth/v1/token'], ['GET', '/auth/v1/settings']]) {
      const r = await frozen(m, p);
      expect([m, p, r.status, r.called]).toEqual([m, p, 200, true]);
    }
  });

  test('does nothing without FREEZE=auth', async () => {
    globalThis.fetch = async () => new Response('{}', { status: 200 });
    const res = await worker.fetch(new Request('https://supa.example.test/auth/v1/token', { method: 'POST', body: '{}' }), {});
    expect(res.status).toBe(200);
  });
});
