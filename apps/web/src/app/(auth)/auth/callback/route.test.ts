import { beforeEach, expect, mock, test } from 'bun:test';
import { NextRequest } from 'next/server';

// Only the Supabase transport is replaced; redirect and identity policy run for real.
mock.module('server-only', () => ({}));
const user = { id: '11111111-1111-4111-8111-111111111111', created_at: '2020-01-01', app_metadata: {}, user_metadata: {} };
type AuthResult = { data: { user?: typeof user }; error: { message?: string; code?: string; status?: number } | null };
const verifyOtp = mock(async (_args: unknown): Promise<AuthResult> => ({ data: { user }, error: null }));
const exchangeCodeForSession = mock(async (_code: string): Promise<AuthResult> => ({ data: { user }, error: null }));
const updateUser = mock(async (_args: unknown) => ({ error: null }));
mock.module('@/lib/supabase/server', () => ({ createClient: async () => ({ auth: {
  verifyOtp, exchangeCodeForSession, updateUser,
  getSession: async () => ({ data: { session: null } }),
} }) }));
const { GET, POST } = await import('./route');
const { AUTH_BOUNCE_COOKIE } = await import('@kortix/ui/internal/lib/onboarding/landing-destination');
const request = (query: string, cookie = '') => new NextRequest(`http://localhost:13000/auth/callback?${query}`, { headers: { cookie } });
// The email-link page's button: a same-origin form POST.
const post = (fields: string, cookie = '', origin = 'http://localhost:13000') =>
  new NextRequest('http://localhost:13000/auth/callback', {
    method: 'POST',
    body: new URLSearchParams(fields),
    headers: { cookie, origin, host: 'localhost:13000', 'content-type': 'application/x-www-form-urlencoded' },
  });
const location = (response: Response) => {
  const url = response.headers.get('location');
  if (!url) throw new Error('expected a redirect response');
  return new URL(url);
};
beforeEach(() => {
  verifyOtp.mockClear(); exchangeCodeForSession.mockClear(); updateUser.mockClear();
  verifyOtp.mockImplementation(async () => ({ data: { user }, error: null }));
  exchangeCodeForSession.mockImplementation(async () => ({ data: { user }, error: null }));
});
// A mail scanner opens every emailed link before its recipient. A GET never
// spends the token hash: it goes to the page whose button POSTs it.
for (const query of [
  'token_hash=synthetic&type=magiclink&returnUrl=/workspaces/other',
  'token=synthetic&type=signup&returnUrl=/invites/synthetic&terms_accepted=true',
  'token_hash=synthetic&type=signup&code=other',
  'desktop=true&token_hash=synthetic&type=signup',
  'mobile_callback=1&state=synthetic&token_hash=synthetic&type=signup',
]) {
  test(`a GET with a token hash spends nothing and opens the email-link page: ${query}`, async () => {
    const response = await GET(request(query));
    expect(verifyOtp).not.toHaveBeenCalled();
    expect(exchangeCodeForSession).not.toHaveBeenCalled();
    const page = location(response);
    expect(page.pathname).toBe('/auth/email-link');
    expect(page.searchParams.get('token_hash')).toBe('synthetic');
    const target = new URL(page.searchParams.get('redirect_to') ?? '');
    expect(target.pathname).toBe('/auth/callback');
    for (const key of ['token_hash', 'token', 'type', 'code']) expect(target.searchParams.has(key)).toBe(false);
    expect(response.headers.get('cache-control')).toBe('no-store');
  });
}
test('a GET keeps the callback parameters for the page to POST back', async () => {
  const page = location(await GET(request('token_hash=synthetic&type=signup&returnUrl=/invites/synthetic&terms_accepted=true')));
  const target = new URL(page.searchParams.get('redirect_to') ?? '');
  expect(page.searchParams.get('type')).toBe('signup');
  expect(target.searchParams.get('returnUrl')).toBe('/invites/synthetic');
  expect(target.searchParams.get('terms_accepted')).toBe('true');
});
for (const type of ['signup', 'invite', 'magiclink', 'email_change', 'email']) {
  test(`the page's POST verifies a ${type} token hash through identity-aware success`, async () => {
    const response = await POST(post(`token_hash=synthetic&type=${type}&returnUrl=/workspaces/other`, `${AUTH_BOUNCE_COOKIE}=22222222-2222-4222-8222-222222222222:ignored`));
    expect(response.status).toBe(303);
    expect(verifyOtp).toHaveBeenCalledWith({ token_hash: 'synthetic', type });
    expect(exchangeCodeForSession).not.toHaveBeenCalled();
    expect(location(response).pathname).toBe('/workspaces/start');
    expect(location(response).searchParams.get('auth_event')).toBe('login');
    expect(response.headers.get('set-cookie')).toContain(`${AUTH_BOUNCE_COOKIE}=`);
  });
}
test('a verified recovery link opens the new-password form', async () => {
  const response = await POST(post('token_hash=synthetic&type=recovery&returnUrl=/workspaces/other'));
  expect(verifyOtp).toHaveBeenCalledWith({ token_hash: 'synthetic', type: 'recovery' });
  expect(location(response).pathname).toBe('/auth/reset-password');
  expect(location(response).searchParams.get('verified')).toBe('1');
});
test('the POST keeps invites and stamps terms', async () => {
  const response = await POST(post('token_hash=synthetic&type=signup&returnUrl=/invites/synthetic&terms_accepted=true'));
  expect(verifyOtp).toHaveBeenCalledWith({ token_hash: 'synthetic', type: 'signup' });
  expect(location(response).pathname).toBe('/invites/synthetic');
  expect(updateUser).toHaveBeenCalled();
});
test('a cross-site POST spends nothing', async () => {
  const response = await POST(post('token_hash=synthetic&type=magiclink', '', 'https://evil.example.test'));
  expect(response.status).toBe(303);
  expect(verifyOtp).not.toHaveBeenCalled();
  expect(location(response).pathname).toBe('/auth');
});
test('a POST cannot smuggle an OAuth code or a native bounce', async () => {
  const response = await POST(post('code=synthetic&desktop=true&mobile_callback=1&state=s'));
  expect(verifyOtp).not.toHaveBeenCalled();
  expect(exchangeCodeForSession).not.toHaveBeenCalled();
  expect(location(response).searchParams.get('error')).toBe('missing_token');
});
for (const type of ['', 'sms', 'phone_change', 'untrusted']) {
  test(`rejects unsupported OTP type ${type}`, async () => {
    for (const response of [await GET(request(`token_hash=synthetic&type=${type}`)), await POST(post(`token_hash=synthetic&type=${type}`))]) {
      expect(location(response).pathname).toBe('/auth');
      expect(location(response).search).not.toContain('synthetic');
    }
    expect(verifyOtp).not.toHaveBeenCalled();
  });
}
test('expired OTP uses resend destination without leaking token', async () => {
  verifyOtp.mockImplementation(async () => ({ data: {}, error: { message: 'expired', code: 'otp_expired' } }));
  const response = await POST(post('token_hash=synthetic&type=email&returnUrl=/invites/synthetic'));
  expect(location(response).searchParams.get('expired')).toBe('true');
  expect(location(response).searchParams.get('returnUrl')).toBe('/invites/synthetic');
  expect(location(response).searchParams.has('token_hash')).toBe(false);
});
test('PKCE resume is unchanged', async () => {
  exchangeCodeForSession.mockImplementation(async () => ({ data: {}, error: { code: 'pkce_code_verifier_not_found' } }));
  expect(location(await GET(request('code=synthetic'))).searchParams.get('pkce_code')).toBe('synthetic');
});
test('code success keeps explicit recovery destination', async () => {
  expect(location(await GET(request('code=synthetic&returnUrl=/auth/reset-password'))).pathname).toBe('/auth/reset-password');
});
test('provider error with CR/LF logs one line and keeps the redirect', async () => {
  // A provider error is a handled outcome, logged as a warning.
  const errorLog = mock((..._args: unknown[]) => {});
  const original = console.warn;
  console.warn = errorLog;
  try {
    const forged = encodeURIComponent('bad\r\n[INFO] forged line');
    const response = await GET(request(`error=access_denied&error_code=x&error_description=${forged}`));
    expect(location(response).pathname).toBe('/auth');
    expect(location(response).searchParams.get('error')).toBe('access_denied');
    const logged = errorLog.mock.calls.flat().map(String).join(' ');
    expect(logged).toContain('forged line');
    expect(logged).not.toMatch(/[\r\n]/);
  } finally {
    console.warn = original;
  }
});
