import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { accounts, projectGitConnections } from '@kortix/db';
import { eq, inArray, sql } from 'drizzle-orm';
import { db } from '../../shared/db';
import { deleteProjectRows, insertProjectRow, projectsView, updateProjectRows } from '../../workspaces/rows';
import { deleteManagedProjectRepo } from './project-deletion';

const accountIds = [crypto.randomUUID(), crypto.randomUUID()];
const ids = [crypto.randomUUID(), crypto.randomUUID()];
const source = 'https://github.com/managed-owner/retained.git';
const destination = 'https://gitlab.com/example/destination.git';
async function cleanup() {
  await deleteProjectRows(inArray(projectsView.projectId, ids));
  await db.delete(accounts).where(inArray(accounts.accountId, accountIds));
}
beforeEach(async () => {
  if (!Bun.env.TEST_DATABASE_URL) throw new Error('TEST_DATABASE_URL is required');
  await cleanup();
  for (let i = 0; i < ids.length; i++) {
    await db.insert(accounts).values({ accountId: accountIds[i], name: 'Retained source test' });
    await insertProjectRow({ projectId: ids[i], accountId: accountIds[i], name: 'Synthetic workspace', repoUrl: destination,
      defaultBranch: 'main', status: 'active', metadata: i === 0 ? { git: { managed: false, provider: 'gitlab' }, git_migration: { source_repo_url: source } } : {} });
  }
});
afterEach(cleanup);

async function deleteTarget() {
  const [project] = await db.select().from(projectsView).where(eq(projectsView.projectId, ids[0]));
  if (!project) throw new Error('Missing seeded project');
  const deleteRepo = mock(async (_ref: unknown) => {});
  const deleted = await deleteManagedProjectRepo(project, { getConnection: async () => null, getBackend: () => ({ deleteRepo }), managedOwner: () => 'managed-owner' });
  return { deleted, deleteRepo };
}

test('real reference SQL preserves HTTPS, case-insensitive, SSH and retained metadata references', async () => {
  for (const url of [source, 'https://GITHUB.COM/MANAGED-OWNER/RETAINED', 'git@github.com:managed-owner/retained.git', `${source}/`]) {
    await updateProjectRows(eq(projectsView.projectId, ids[1]), { repoUrl: url, metadata: sql`'{}'::jsonb` });
    const result = await deleteTarget();
    expect(result.deleted).toBe(false);
    expect(result.deleteRepo).not.toHaveBeenCalled();
  }
  await updateProjectRows(eq(projectsView.projectId, ids[1]), { repoUrl: destination, metadata: sql`${JSON.stringify({ git_migration: { source_repo_url: 'git@github.com:MANAGED-OWNER/retained.git' } })}::jsonb` });
  expect((await deleteTarget()).deleted).toBe(false);
});

test('real connection reference SQL prevents deletion; absent reference deletes only retained source', async () => {
  await db.insert(projectGitConnections).values({ accountId: accountIds[1], projectId: ids[1], provider: 'github', repoUrl: destination,
    upstreamUrl: 'https://GITHUB.COM/managed-owner/retained', defaultBranch: 'main', managed: false, authMethod: 'oauth' });
  expect((await deleteTarget()).deleted).toBe(false);
  await db.delete(projectGitConnections).where(eq(projectGitConnections.projectId, ids[1]));
  const result = await deleteTarget();
  expect(result.deleted).toBe(true);
  expect(result.deleteRepo).toHaveBeenCalledTimes(1);
  expect(result.deleteRepo.mock.calls[0]).toEqual([expect.objectContaining({ upstreamUrl: source, managed: true })]);
});
