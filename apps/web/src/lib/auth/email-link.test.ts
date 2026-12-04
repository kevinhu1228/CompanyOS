import { describe, expect, test } from 'bun:test';

import {
  EMAIL_LINK_CONTINUE_PATH,
  emailLinkPageUrl,
  emailLinkRecipient,
  emailLinkRecipientHash,
  goTrueVerifyUrl,
  resolveEmailLinkAction,
} from './email-link';

const ORIGIN = 'https://app.example.test';

describe('resolveEmailLinkAction', () => {
  test('a link back to the web callback POSTs the token hash and its callback parameters there', () => {
    const action = resolveEmailLinkAction({
      tokenHash: 'pkce_synthetic',
      type: 'magiclink',
      redirectTo: `${ORIGIN}/auth/callback?returnUrl=%2Fworkspaces&terms_accepted=true&token_hash=stale&code=stale`,
      origin: ORIGIN,
    });
    expect(action).toEqual({
      action: '/auth/callback',
      fields: [
        ['returnUrl', '/workspaces'],
        ['terms_accepted', 'true'],
        ['token_hash', 'pkce_synthetic'],
        ['type', 'magiclink'],
      ],
    });
  });

  test('apex and www are the same web app', () => {
    const action = resolveEmailLinkAction({
      tokenHash: 'h',
      type: 'signup',
      redirectTo: 'https://www.app.example.test/auth/callback',
      origin: ORIGIN,
    });
    expect(action?.action).toBe('/auth/callback');
  });

  test('a mobile signup link POSTs to the mobile callback with its state and binding', () => {
    const action = resolveEmailLinkAction({
      tokenHash: 'h',
      type: 'signup',
      redirectTo: `${ORIGIN}/auth/mobile/callback?mobile_callback=1&state=s&browser_binding=b`,
      origin: ORIGIN,
    });
    expect(action).toEqual({
      action: '/auth/mobile/callback',
      fields: [
        ['mobile_callback', '1'],
        ['state', 's'],
        ['browser_binding', 'b'],
        ['token_hash', 'h'],
        ['type', 'signup'],
      ],
    });
  });

  test('a recovery link to the reset page verifies through the web callback', () => {
    const action = resolveEmailLinkAction({
      tokenHash: 'h',
      type: 'recovery',
      redirectTo: `${ORIGIN}/auth/reset-password`,
      origin: ORIGIN,
    });
    expect(action).toEqual({ action: '/auth/callback', fields: [['token_hash', 'h'], ['type', 'recovery']] });
  });

  test('every other target goes to GoTrue after the click, with its redirect untouched', () => {
    for (const redirectTo of [
      'kortix://auth/callback?state=s',
      'kortix://auth/reset-password',
      'https://customer.example.org/auth/callback',
      'https://evil.example.test/auth/callback',
      `${ORIGIN}/dashboard`,
      `${ORIGIN}/auth/reset-password`,
      `http://app.example.test/auth/callback`,
      `https://app.example.test:8443/auth/callback`,
      `https://user:pass@app.example.test/auth/callback`,
      `${ORIGIN}/auth/callback#fragment`,
      null,
    ]) {
      const action = resolveEmailLinkAction({ tokenHash: 'h', type: 'magiclink', redirectTo, origin: ORIGIN });
      expect(action?.action).toBe(EMAIL_LINK_CONTINUE_PATH);
      expect(action?.fields).toEqual(
        redirectTo
          ? [['token_hash', 'h'], ['type', 'magiclink'], ['redirect_to', redirectTo]]
          : [['token_hash', 'h'], ['type', 'magiclink']],
      );
    }
  });

  test('a link without a token hash or with a non-email type has nothing to submit', () => {
    for (const [tokenHash, type] of [
      [null, 'magiclink'],
      ['  ', 'magiclink'],
      ['h', null],
      ['h', 'sms'],
      ['h', 'phone_change'],
    ] as const) {
      expect(resolveEmailLinkAction({ tokenHash, type, redirectTo: `${ORIGIN}/auth/callback`, origin: ORIGIN })).toBeNull();
    }
  });
});

test('goTrueVerifyUrl is the verify URL GoTrue mailed before', () => {
  expect(
    goTrueVerifyUrl({ supabaseUrl: 'https://supa.example.test/', tokenHash: 'h', type: 'recovery', redirectTo: 'kortix://x?a=1' }),
  ).toBe('https://supa.example.test/auth/v1/verify?token=h&type=recovery&redirect_to=kortix%3A%2F%2Fx%3Fa%3D1');
});

test('emailLinkPageUrl carries the token hash, the type and the full redirect target', () => {
  const url = emailLinkPageUrl({ origin: ORIGIN, tokenHash: 'h', type: 'signup', redirectTo: `${ORIGIN}/auth/callback?a=1&b=2` });
  expect(url.pathname).toBe('/auth/email-link');
  expect(url.searchParams.get('redirect_to')).toBe(`${ORIGIN}/auth/callback?a=1&b=2`);
});

test('the recipient hash matches the API hook (apps/api/src/auth/send-email-hook/payload.ts)', () => {
  // sha256("user@example.test")[0..16]: the API test pins the same value.
  expect(emailLinkRecipientHash(' User@Example.TEST ')).toBe(emailLinkRecipientHash('user@example.test'));
  expect(emailLinkRecipientHash('user@example.test')).toBe('5d948c5573e1d347');
});

test('the recipient comes from the hook hash, or from the address a GoTrue template carries', () => {
  expect(emailLinkRecipient({ e: '5d948c5573e1d347', email: null })).toBe('5d948c5573e1d347');
  expect(emailLinkRecipient({ e: null, email: 'User@Example.test' })).toBe('5d948c5573e1d347');
  expect(emailLinkRecipient({ e: '5d948c5573e1d347', email: 'other@example.test' })).toBe('5d948c5573e1d347');
  expect(emailLinkRecipient({ e: 'not-a-hash', email: null })).toBeNull();
  expect(emailLinkRecipient({ e: null, email: 'no-at-sign' })).toBeNull();
  expect(emailLinkRecipient({ e: null, email: null })).toBeNull();
});
