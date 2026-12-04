import { afterEach, expect, test } from 'bun:test';
import { accountDeletionRequests, accounts, connectorConnections, connectors, projectGitConnections } from '@kortix/db';
import { eq, inArray } from 'drizzle-orm';
import { db, withDbTransaction } from './db';
import { deleteProjectRows, insertProjectRow, projectsView } from '../workspaces/rows';
import { assertGitHostingSourceDeletable } from './git-hosting-dependency';
import { purgeProjectConnectors } from '../projects/lib/project-deletion';
import { lockOwnGitSource } from '../projects/own-host-provision';
import { createDeletionRequest } from '../billing/repositories/account-deletion';
const accountIds = [crypto.randomUUID(), crypto.randomUUID()];
const projectIds = [crypto.randomUUID(), crypto.randomUUID()];
afterEach(async () => {
  await db.delete(accountDeletionRequests).where(inArray(accountDeletionRequests.accountId, accountIds));
  await deleteProjectRows(inArray(projectsView.projectId, projectIds));
  await db.delete(accounts).where(inArray(accounts.accountId, accountIds));
});
test('account erasure excludes its own Git binding but blocks a different account dependency', async () => {
  if (!Bun.env.TEST_DATABASE_URL) throw new Error('TEST_DATABASE_URL is required');
  for (let i = 0; i < 2; i++) {
    await db.insert(accounts).values({ accountId: accountIds[i], name: 'Delegation test' });
    await insertProjectRow({ projectId: projectIds[i], accountId: accountIds[i], name: 'Delegation test', repoUrl: 'https://gitlab.com/example/repo.git', status: 'active' });
  }
  await db.insert(projectGitConnections).values({ projectId: projectIds[0], accountId: accountIds[0], provider: 'gitlab', repoUrl: 'https://gitlab.com/example/repo.git', defaultBranch: 'main', authMethod: 'oauth', metadata: { hosting_account_id: accountIds[0], hosting_project_id: projectIds[0] } });
  await expect(assertGitHostingSourceDeletable({ accountId: accountIds[0] })).resolves.toBeUndefined();
  await db.insert(projectGitConnections).values({ projectId: projectIds[1], accountId: accountIds[1], provider: 'gitlab', repoUrl: 'https://gitlab.com/example/other.git', defaultBranch: 'main', authMethod: 'oauth', metadata: { hosting_account_id: accountIds[0], hosting_project_id: projectIds[0] } });
  await expect(assertGitHostingSourceDeletable({ accountId: accountIds[0] })).rejects.toThrow('Git sign-in');
});
test('the connector purge keeps a Git sign-in another workspace repository uses', async () => {
  if (!Bun.env.TEST_DATABASE_URL) throw new Error('TEST_DATABASE_URL is required');
  for (let i = 0; i < 2; i++) {
    await db.insert(accounts).values({ accountId: accountIds[i], name: 'Delegation test' });
    await insertProjectRow({ projectId: projectIds[i], accountId: accountIds[i], name: 'Delegation test', repoUrl: 'https://gitlab.com/example/repo.git', status: 'active' });
  }
  await db.insert(connectors).values({ accountId: accountIds[0], projectId: projectIds[0], slug: 'gitlab-sign-in', name: 'GitLab', providerType: 'composio' });
  await db.insert(projectGitConnections).values({ projectId: projectIds[1], accountId: accountIds[1], provider: 'gitlab', repoUrl: 'https://gitlab.com/example/other.git', defaultBranch: 'main', authMethod: 'oauth', metadata: { hosting_account_id: accountIds[0], hosting_project_id: projectIds[0] } });
  await expect(purgeProjectConnectors(projectIds[0])).rejects.toThrow('Git sign-in');
  expect(await db.select().from(connectors).where(eq(connectors.projectId, projectIds[0]))).toHaveLength(1);
  await db.delete(projectGitConnections).where(eq(projectGitConnections.projectId, projectIds[1]));
  await purgeProjectConnectors(projectIds[0]);
  expect(await db.select().from(connectors).where(eq(connectors.projectId, projectIds[0]))).toHaveLength(0);
});

async function seedSourceConnection(): Promise<{ workspaceId: string; projectId: string; connectionId: string }> {
  for (let i = 0; i < 2; i++) {
    await db.insert(accounts).values({ accountId: accountIds[i], name: 'Delegation test' });
    await insertProjectRow({ projectId: projectIds[i], accountId: accountIds[i], name: 'Delegation test', repoUrl: 'https://gitlab.com/example/repo.git', status: 'active' });
  }
  const [connector] = await db.insert(connectors).values({ accountId: accountIds[0], projectId: projectIds[0], slug: 'gitlab-git-hosting', name: 'GitLab', providerType: 'http' }).returning();
  const [connection] = await db.insert(connectorConnections).values({ accountId: accountIds[0], projectId: projectIds[0], connectorId: connector!.connectorId, label: 'GitLab' }).returning();
  return { workspaceId: projectIds[0]!, projectId: projectIds[0]!, connectionId: connection!.connectionId };
}
const scheduledFor = () => new Date(Date.now() + 14 * 86_400_000).toISOString();

test('a bind after the source workspace started closing is refused', async () => {
  if (!Bun.env.TEST_DATABASE_URL) throw new Error('TEST_DATABASE_URL is required');
  const source = await seedSourceConnection();
  await createDeletionRequest(accountIds[0]!, crypto.randomUUID(), scheduledFor());
  await expect(withDbTransaction(() => lockOwnGitSource(source))).rejects.toThrow('being deleted');
});

test('a close that races a bind waits for it, then refuses the new dependency', async () => {
  if (!Bun.env.TEST_DATABASE_URL) throw new Error('TEST_DATABASE_URL is required');
  const source = await seedSourceConnection();
  let locked!: () => void;
  let release!: () => void;
  const bindLocked = new Promise<void>((resolve) => { locked = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const bind = withDbTransaction(async () => {
    await lockOwnGitSource(source);
    await db.insert(projectGitConnections).values({ projectId: projectIds[1], accountId: accountIds[1], provider: 'gitlab', repoUrl: 'https://gitlab.com/example/other.git', defaultBranch: 'main', authMethod: 'oauth', metadata: { hosting_connection_id: source.connectionId, hosting_account_id: accountIds[0], hosting_project_id: projectIds[0] } });
    locked();
    await gate;
  });
  await bindLocked;
  let closeSettled = false;
  const close = createDeletionRequest(accountIds[0]!, crypto.randomUUID(), scheduledFor()).finally(() => { closeSettled = true; });
  await Bun.sleep(300);
  expect(closeSettled).toBe(false);
  release();
  await bind;
  await expect(close).rejects.toThrow('Git sign-in');
});
