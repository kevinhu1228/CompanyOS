import { expect, mock, test } from 'bun:test';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
let condition: SQL | undefined;
let credentialReads = 0;
mock.module('../shared/db', () => ({ withDbTransaction: async (fn: () => Promise<unknown>) => fn(), db: { select: () => ({ from: () => ({ innerJoin: () => ({ where: (value: SQL) => { condition = value; return { limit: async () => [] }; } }) }) }) } }));
mock.module('../connectors/credentials', () => ({ resolveConnectionCredentialValue: async () => { credentialReads++; return 'never-read'; }, connectionCredentialExists: async () => false, ensureDefaultConnection: async () => 'synthetic' }));
mock.module('../connectors/oauth2-store', () => ({ createAuthorizationCodeSession: async () => ({}), saveOAuth2Application: async () => {} }));
const { resolveGitHostingCredential } = await import('./git-hosting');
test('unknown or mismatched OAuth source cannot read a credential and SQL binds all scope fences', async () => {
  const input = { projectId: '00000000-0000-4000-8000-000000000001', accountId: '00000000-0000-4000-8000-000000000002', connectionId: '00000000-0000-4000-8000-000000000003', provider: 'gitlab' as const };
  await expect(resolveGitHostingCredential(input)).rejects.toThrow('Git hosting connection not found');
  expect(credentialReads).toBe(0);
  expect(condition).toBeDefined();
  if (!condition) throw new Error('Missing scope condition');
  const query = new PgDialect().sqlToQuery(condition);
  expect(query.params).toEqual([input.projectId, input.accountId, 'git-hosting-gitlab', input.projectId, input.accountId, input.connectionId, 'project', 'active']);
});
