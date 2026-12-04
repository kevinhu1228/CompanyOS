import { beforeEach, expect, mock, test } from 'bun:test';

// Keep the creation service and analytics adapter real; replace their external stores.
const writes: string[] = [];
const captured: Array<{ event: string; uuid?: string; distinctId: string; properties: Record<string, unknown> }> = [];
let failure: 'account' | 'membership' | 'role' | undefined;
let accountId = '11111111-1111-4111-8111-111111111111';
mock.module('../../config', () => ({ config: {
  POSTHOG_PROJECT_KEY: 'phc_synthetic', POSTHOG_HOST: 'http://localhost',
  INTERNAL_KORTIX_ENV: 'prod', KORTIX_BILLING_INTERNAL_ENABLED: false,
} }));
mock.module('posthog-node', () => ({ PostHog: class {
  capture(event: typeof captured[number]) { writes.push('capture'); captured.push(event); }
} }));
mock.module('../../shared/db', () => ({ db: {
  insert: () => ({ values: async () => {
    if (failure === 'membership') throw new Error('membership failed');
    writes.push('membership');
  } }),
} }));
// The other names: drives/project-folder.ts (rows) and iam/expiry-sweeper.ts (assignments) import them; inert here.
mock.module('../../workspaces/rows', () => ({ insertAccountRow: async () => {
  if (failure === 'account') throw new Error('account failed');
  writes.push('account');
  return { accountId };
}, metadataMerge: () => ({}), projectsView: {}, updateProjectRows: async () => {} }));
mock.module('../../iam/assignments', () => ({ SYSTEM_ACTOR: {}, followAssignment: async () => {}, assignRole: async () => {
  if (failure === 'role') throw new Error('role failed');
  writes.push('role');
} }));
mock.module('../../billing/services/free-credit-claims', () => ({ claimFirstWorkspaceFreeCredits: async () => false }));
mock.module('../../billing/services/free-tier', () => ({ initializeFreeTierAccount: async () => {} }));
mock.module('../mailtrap-contacts', () => ({ syncSignupContactToMailtrap: async () => {} }));

const { createOwnedAccount } = await import('./create-account');
const { stableEventUuid } = await import('../../shared/product-analytics');
beforeEach(() => { writes.length = 0; captured.length = 0; failure = undefined; accountId = '11111111-1111-4111-8111-111111111111'; });

test('creation captures one private-safe fact after account, membership and owner persistence', async () => {
  const account = await createOwnedAccount({ userId: 'synthetic-person', name: 'Private workspace', email: 'synthetic@example.test' });
  expect(writes).toEqual(['account', 'membership', 'role', 'capture']);
  expect(captured).toEqual([{
    distinctId: 'synthetic-person', event: 'account_created',
    uuid: stableEventUuid(`account_created:${account.accountId}`),
    properties: { account_id: account.accountId, environment: 'production', $lib_custom: 'kortix-api' },
  }]);
});

for (const stage of ['account', 'membership', 'role'] as const) {
  test(`no creation fact when ${stage} persistence fails`, async () => {
    failure = stage;
    await expect(createOwnedAccount({ userId: 'synthetic-person', name: 'Private' })).rejects.toThrow(`${stage} failed`);
    expect(captured).toEqual([]);
  });
}

test('replays use the same event uuid; a second account has a distinct fact', async () => {
  const input = { userId: 'synthetic-person', name: 'Private', accountId };
  await createOwnedAccount(input);
  await createOwnedAccount(input);
  accountId = '22222222-2222-4222-8222-222222222222';
  await createOwnedAccount({ ...input, accountId });
  expect(captured).toHaveLength(3);
  expect(captured[0]?.uuid).toBe(captured[1]?.uuid);
  expect(captured[2]?.uuid).not.toBe(captured[0]?.uuid);
});
