import { afterEach, expect, mock, test } from 'bun:test';
import { SQL } from 'drizzle-orm';
let referenced = false;
let lastCondition: SQL | undefined;
mock.module('./db', () => ({ db: { select: () => ({ from: () => ({ where: (where: SQL) => { lastCondition = where; return { for: async () => [], limit: async () => referenced ? [{ id: 'synthetic-reference' }] : [] }; } }) }) } }));
const { assertGitHostingConnectionsUnreferenced, assertGitHostingSourceDeletable, GIT_HOSTING_DEPENDENCY_MESSAGE } = await import('./git-hosting-dependency');
afterEach(() => { referenced = false; });
test('blocks revoking a referenced source without disclosing destination identity', async () => {
  referenced = true;
  await expect(assertGitHostingConnectionsUnreferenced(undefined)).rejects.toThrow(GIT_HOSTING_DEPENDENCY_MESSAGE);
});
test('blocks source workspace and account deletion when a destination references the grant', async () => {
  referenced = true;
  await expect(assertGitHostingSourceDeletable({ projectId: '00000000-0000-4000-8000-000000000001' })).rejects.toThrow(GIT_HOSTING_DEPENDENCY_MESSAGE);
  expect(lastCondition).toBeInstanceOf(SQL);
  await expect(assertGitHostingSourceDeletable({ accountId: '00000000-0000-4000-8000-000000000002' })).rejects.toThrow(GIT_HOSTING_DEPENDENCY_MESSAGE);
});
test('allows unrelated connection, source workspace, and account deletion', async () => {
  await assertGitHostingConnectionsUnreferenced(undefined);
  await assertGitHostingSourceDeletable({ projectId: '00000000-0000-4000-8000-000000000003' });
  await assertGitHostingSourceDeletable({ accountId: '00000000-0000-4000-8000-000000000004' });
});
