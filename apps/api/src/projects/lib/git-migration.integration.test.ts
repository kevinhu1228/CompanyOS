import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { accounts, changeRequests, connectorConnections, connectors, projectGitConnections, projectSessions } from '@kortix/db';
import { sessionUsesCurrentRepository } from './repository-generation';
import { eq } from 'drizzle-orm';
import { db } from '../../shared/db';
import { deleteProjectRows, insertProjectRow, projectsView } from '../../workspaces/rows';

const accountId = '00000000-0000-4000-a000-000000005491';
const projectId = '00000000-0000-4000-a000-000000005492';
const actorId = '00000000-0000-4000-a000-000000005493';
const oldUrl = 'https://github.com/kortix-managed/source.git';
const newUrl = 'https://gitlab.com/example/destination.git';
let copies = 0;
let failCopy = false;
const realCopy = await import('./git-migration-copy');
mock.module('./git-migration-copy', () => ({ ...realCopy, copyMigrationRefs: async () => {
  copies++;
  if (failCopy) throw new realCopy.GitMigrationCopyError('Transfer failed');
  return 3;
} }));
const realGit = await import('./git');
mock.module('./git', () => ({ ...realGit,
  resolveProjectUpstream: async () => ({ url: oldUrl, headers: {} }),
}));
// The provider says whether the credential can push to the destination.
let writable = true;
const realHosting = await import('../git-hosting');
mock.module('../git-hosting', () => ({ ...realHosting,
  gitHostingRepository: async () => ({ writable }),
  // Like the real resolver, an OAuth refresh stores the rotated token in its own transaction.
  resolveGitHostingCredential: async () => {
    await db.transaction(tx => tx.update(accounts).set({ name: 'rotated refresh token' }).where(eq(accounts.accountId, accountId)));
    return 'oauth-access-token';
  },
}));
const { migrateProjectGit } = await import('./git-migration');
const input = { projectId, accountId, actorId, provider: 'gitlab' as const,
  repoUrl: newUrl, expectedRepoUrl: oldUrl, token: 'test-secret-token' };
async function cleanup() {
  await db.delete(connectorConnections).where(eq(connectorConnections.projectId, projectId));
  await db.delete(connectors).where(eq(connectors.projectId, projectId));
  await deleteProjectRows(eq(projectsView.projectId, projectId));
  await db.delete(accounts).where(eq(accounts.accountId, accountId));
}
beforeEach(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('TEST_DATABASE_URL is required');
  copies = 0; failCopy = false; writable = true;
  await cleanup();
  await db.insert(accounts).values({ accountId, name: 'Migration atomicity test' });
  await insertProjectRow({ splitPending: true, projectId, accountId, name: 'Migration', repoUrl: oldUrl,
    defaultBranch: 'trunk', manifestPath: 'kortix.yaml', status: 'active', metadata: { retained: true, repository_generation: 'original-history' } });
  await db.insert(projectGitConnections).values({ accountId, projectId, provider: 'github', repoUrl: oldUrl,
    upstreamUrl: oldUrl, managed: true, defaultBranch: 'trunk', authMethod: 'managed', status: 'connected' });
});
afterEach(cleanup);

test('atomic managed swap persists provider and credentials; same-destination retry does not copy again', async () => {
  const result = await migrateProjectGit(input);
  expect(result.project.repoUrl).toBe(newUrl);
  expect(result.project.defaultBranch).toBe('trunk');
  expect(result.project.metadata?.retained).toBe(true);
  expect(result.connection.provider).toBe('gitlab');
  expect(result.connection.managed).toBe(false);
  expect(result.connection.credentialRef).toBeTruthy();
  const repeated = await migrateProjectGit(input);
  expect(repeated.project.repoUrl).toBe(newUrl);
  expect(copies).toBe(1);
});

test('stale expected URL and unmanaged source refuse without copying', async () => {
  await expect(migrateProjectGit({ ...input, expectedRepoUrl: 'https://github.com/stale/repo.git' })).rejects.toThrow('changed');
  await db.update(projectGitConnections).set({ managed: false }).where(eq(projectGitConnections.projectId, projectId));
  await expect(migrateProjectGit(input)).rejects.toThrow('Only managed');
  expect(copies).toBe(0);
});

test('active sessions and open change requests refuse before copying', async () => {
  await db.insert(projectSessions).values({ sessionId: '00000000-0000-4000-a000-000000005494',
    accountId, projectId, branchName: 'session', status: 'running' });
  await expect(migrateProjectGit(input)).rejects.toThrow('Stop active sessions');
  await db.delete(projectSessions).where(eq(projectSessions.projectId, projectId));
  await db.insert(changeRequests).values({ accountId, projectId, number: 1, title: 'Open request', headRef: 'feature', baseRef: 'trunk', createdBy: actorId });
  await expect(migrateProjectGit(input)).rejects.toThrow('Stop active sessions');
  expect(copies).toBe(0);
});

test('transfer failure rolls back every repository row and releases migration lock for retry', async () => {
  failCopy = true;
  await expect(migrateProjectGit(input)).rejects.toThrow('Transfer failed');
  const [project] = await db.select().from(projectsView).where(eq(projectsView.projectId, projectId));
  const [connection] = await db.select().from(projectGitConnections).where(eq(projectGitConnections.projectId, projectId));
  expect(project?.repoUrl).toBe(oldUrl);
  expect(connection?.managed).toBe(true);
  expect(connection?.provider).toBe('github');
  failCopy = false;
  expect((await migrateProjectGit(input)).connection.managed).toBe(false);
});


test('history migration preserves stopped session repository generation', async () => {
  const metadata = { repository_generation: 'original-history' };
  await db.insert(projectSessions).values({ sessionId: '00000000-0000-4000-a000-000000005495',
    accountId, projectId, branchName: 'stopped-session', status: 'stopped', metadata });
  const result = await migrateProjectGit(input);
  expect(result.project.metadata?.repository_generation).toBe('original-history');
  expect(sessionUsesCurrentRepository(result.project.metadata, metadata)).toBe(true);
});

test('a credential that cannot push is refused before any copy or cutover, even when refs would already match', async () => {
  writable = false;
  await expect(migrateProjectGit(input)).rejects.toThrow('cannot push');
  expect(copies).toBe(0);
  const [project] = await db.select().from(projectsView).where(eq(projectsView.projectId, projectId));
  const [connection] = await db.select().from(projectGitConnections).where(eq(projectGitConnections.projectId, projectId));
  expect(project?.repoUrl).toBe(oldUrl);
  expect(connection?.managed).toBe(true);
});

test('an OAuth refresh made while resolving the credential is kept when the migration is refused', async () => {
  const connectorId = '00000000-0000-4000-a000-000000005496';
  const connectionId = '00000000-0000-4000-a000-000000005497';
  await db.insert(connectors).values({ connectorId, projectId, accountId, slug: 'git-hosting-gitlab', name: 'Git hosting', providerType: 'http',
    config: { baseUrl: 'https://gitlab.com/api/v4', gitHostingProvider: 'gitlab' } });
  await db.insert(connectorConnections).values({ connectionId, connectorId, projectId, accountId, ownerType: 'project', label: 'Git hosting', status: 'active' });
  await db.insert(projectSessions).values({ sessionId: '00000000-0000-4000-a000-000000005498',
    accountId, projectId, branchName: 'session', status: 'running' });
  await expect(migrateProjectGit({ ...input, token: undefined, connectionId })).rejects.toThrow('Stop active sessions');
  const [account] = await db.select({ name: accounts.name }).from(accounts).where(eq(accounts.accountId, accountId));
  expect(account?.name).toBe('rotated refresh token');
  expect(copies).toBe(0);
});
