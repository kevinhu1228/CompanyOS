import { describe, expect, test } from 'bun:test';
import type { Context } from 'hono';
import type { Actor } from '../iam/actor';
import { personRequestUserId } from './actor';

// Who counts as a person for a product analytics event (product-analytics
// skill, rule 8). An agent's session token, a service account and a sandbox
// key must never count, or automation inflates the activation funnel.

const USER = '00000000-0000-4000-8000-000000000001';

function ctx(vars: Record<string, unknown>): Context {
  return { get: (key: string) => vars[key] } as unknown as Context;
}

function actor(credential: Actor['credential']): Actor {
  return { userId: USER, accountId: 'acct', credential, ctx: {} } as Actor;
}

describe('personRequestUserId', () => {
  test('a browser sign-in is the person', () => {
    expect(personRequestUserId(ctx({ authType: 'supabase', sessionId: 'auth-session' }), actor({ kind: 'jwt' }))).toBe(USER);
  });

  test("a person's token outside any session is the person", () => {
    const pat = actor({ kind: 'pat', tokenId: 't', projectId: null });
    expect(personRequestUserId(ctx({ authType: 'pat' }), pat)).toBe(USER);
  });

  test("an agent's session token is not a person", () => {
    const pat = actor({ kind: 'pat', tokenId: 't', projectId: 'p' });
    expect(personRequestUserId(ctx({ authType: 'pat', sessionId: 'kortix-session' }), pat)).toBeNull();
  });

  test('a service account is not a person', () => {
    const sa = actor({ kind: 'service_account', serviceAccountId: 'sa' });
    expect(personRequestUserId(ctx({ authType: 'service_account' }), sa)).toBeNull();
  });

  test('a sandbox key is not a person', () => {
    expect(personRequestUserId(ctx({ authType: 'apiKey' }), actor({ kind: 'sandbox' }))).toBeNull();
  });

  test('no identity is not a person', () => {
    expect(personRequestUserId(ctx({ authType: 'supabase' }), { ...actor({ kind: 'jwt' }), userId: '' })).toBeNull();
  });
});
