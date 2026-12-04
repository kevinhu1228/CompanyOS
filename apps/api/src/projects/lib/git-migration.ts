import { changeRequests, connectorConnections, projectGitConnections, projectSessions } from '@kortix/db';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { db, withDbTransaction } from '../../shared/db';
import { metadataReplace, projectsView, updateProjectRowsReturning } from '../../workspaces/rows';
import { getBackend } from '../git-backends/registry';
import { invalidateProjectMirror } from '../git';
import { createInstallationToken, getGitHubAppInstallation, verifyGitHubInstallationAdmin, parseGitHubRepoUrl } from '../github';
import { gitHostingRepository, resolveGitHostingCredential } from '../git-hosting';
import { getProjectGitConnection, getProjectGitRemote, resolveProjectUpstream } from './git';
import { ACTIVE_SESSION_STATUSES } from './session-status';
import { canonicalMigrationUrl, copyMigrationRefs, GitMigrationCopyError } from './git-migration-copy';
import { RepositoryChangedError } from './repository-replacement';
import { upsertProjectGitCredential } from './project-git-write';

export async function migrateProjectGit(input: {
  projectId: string; accountId: string; actorId: string;
  provider: 'github' | 'gitlab' | 'bitbucket'; repoUrl: string; expectedRepoUrl: string;
  token?: string; connectionId?: string; installationId?: string; githubUserToken?: string;
}) {
  const repoUrl = canonicalMigrationUrl(input.provider, input.repoUrl);
  let token = input.token;
  if (input.installationId && input.provider === 'github' && input.githubUserToken) {
    const parsed = parseGitHubRepoUrl(repoUrl);
    if (!parsed) throw new GitMigrationCopyError('Invalid GitHub repository');
    try {
      const installation = await getGitHubAppInstallation(input.installationId);
      await verifyGitHubInstallationAdmin(input.githubUserToken, installation);
      if (installation.account?.login?.toLowerCase() !== parsed.owner.toLowerCase() || installation.permissions?.contents !== 'write') {
        throw new Error('Invalid grant');
      }
      token = (await createInstallationToken(input.installationId, [parsed.repo])).token;
    } catch { throw new GitMigrationCopyError('Could not authorize GitHub App repository grant'); }
  }
  // Resolve before the transaction: an OAuth refresh rotates the provider's
  // refresh token, and a refused migration must not roll back the stored one.
  if (input.connectionId) token = await resolveGitHostingCredential({ projectId: input.projectId, accountId: input.accountId,
    provider: input.provider, connectionId: input.connectionId });
  if (!token) throw new GitMigrationCopyError('A Git provider connection is required');
  const credentialToken = token;
  const result = await withDbTransaction(async () => {
    // One migration pins one DB connection while Git transfers. Bound both the
    // quiet transaction and each DB statement; the whole transfer caps at 70 s.
    await db.execute(sql`set local idle_in_transaction_session_timeout = '90s'`);
    await db.execute(sql`set local statement_timeout = '25s'`);
    const locked = await db.execute(sql`select pg_try_advisory_xact_lock(hashtextextended(${input.projectId}, 5409)) as locked`);
    if (!locked[0]?.locked) throw new RepositoryChangedError('Repository has concurrent writers; retry later');
    const [project] = await db.select().from(projectsView).where(eq(projectsView.projectId, input.projectId)).for('update');
    if (!project || project.accountId !== input.accountId || project.status !== 'active') throw new RepositoryChangedError('Project is no longer available');
    if (input.connectionId) {
      const [sourceConnection] = await db.select({ id: connectorConnections.connectionId }).from(connectorConnections)
        .where(and(eq(connectorConnections.connectionId, input.connectionId), eq(connectorConnections.projectId, input.projectId),
          eq(connectorConnections.accountId, input.accountId), eq(connectorConnections.status, 'active'))).for('update');
      if (!sourceConnection) throw new RepositoryChangedError('Git provider connection is no longer available');
    }
    const connection = await getProjectGitConnection(input.projectId);
    if (project.repoUrl === repoUrl && connection?.provider === input.provider && !connection.managed) return { project, connection };
    if (project.repoUrl !== input.expectedRepoUrl) throw new RepositoryChangedError('Project repository changed; reload and retry');
    if (!getProjectGitRemote(project, connection).managed) throw new RepositoryChangedError('Only managed repositories can be migrated');
    const [session] = await db.select({ id: projectSessions.sessionId }).from(projectSessions).where(and(
      eq(projectSessions.projectId, input.projectId), inArray(projectSessions.status, [...ACTIVE_SESSION_STATUSES]),
    )).limit(1);
    const [cr] = await db.select({ id: changeRequests.crId }).from(changeRequests).where(and(
      eq(changeRequests.projectId, input.projectId), eq(changeRequests.status, 'open'),
    )).limit(1);
    if (session || cr) throw new RepositoryChangedError('Stop active sessions and close open change requests before migration');
    // Refs that already match push nothing, so the copy alone never proves the
    // credential can write. The GitHub App grant checked contents: write above.
    if (!input.installationId && !(await gitHostingRepository(input.provider, credentialToken, repoUrl)).writable) {
      throw new GitMigrationCopyError('This connection cannot push to the destination repository');
    }
    const source = await resolveProjectUpstream(project, 'write');
    if (!source?.url || source.credentialUnavailable) throw new GitMigrationCopyError('Managed repository credentials unavailable; retry later');
    const parts = new URL(repoUrl).pathname.slice(1, -4).split('/');
    const repoName = parts.pop() ?? '';
    const repoOwner = parts.join('/');
    const destination = getBackend(input.provider).buildUpstream({ provider: input.provider, upstreamUrl: repoUrl,
      externalRepoId: null, repoOwner, repoName, installationId: null, credentialRef: null,
      defaultBranch: project.defaultBranch, managed: false, metadata: {} }, credentialToken, 'write');
    await copyMigrationRefs(source, destination, getProjectGitRemote(project, connection).provider);
    const now = new Date();
    const credentialRef = !input.connectionId && !input.installationId ? await upsertProjectGitCredential(db, {
      accountId: input.accountId, projectId: input.projectId, provider: input.provider,
      token: credentialToken, createdBy: input.actorId, now,
    }) : null;
    const connectionMetadata = input.connectionId ? {
      hosting_connection_id: input.connectionId, hosting_project_id: input.projectId, hosting_account_id: input.accountId,
    } : input.installationId ? { project_grant: true } : {};
    const authMethod = input.connectionId ? 'oauth' : input.installationId ? 'github_app' : 'project_credential';
    const values = { provider: input.provider, repoUrl, upstreamUrl: repoUrl, managed: false,
      repoOwner, repoName, externalRepoId: null, defaultBranch: project.defaultBranch, authMethod,
      installationId: input.installationId ?? null, credentialRef, permissions: {}, visibility: null,
      webhookId: null, status: 'connected', lastValidatedAt: now, lastErrorCode: null,
      lastErrorMessage: null, metadata: connectionMetadata, updatedAt: now };
    const [savedConnection] = await db.insert(projectGitConnections).values({ ...values,
      accountId: input.accountId, projectId: input.projectId,
    }).onConflictDoUpdate({ target: projectGitConnections.projectId, set: values }).returning();
    const metadata: Record<string, unknown> = { ...project.metadata,
      git_migration: { source_repo_url: project.repoUrl, destination_repo_url: repoUrl, migrated_at: now.toISOString() },
      git: { url: repoUrl, provider: input.provider, owner: repoOwner, name: repoName, managed: false,
        default_branch: project.defaultBranch, auth: { method: authMethod } } };
    // Remove the old managed GitHub identity: provider-neutral readers use git.
    delete metadata.github;
    const [savedProject] = await updateProjectRowsReturning(eq(projectsView.projectId, input.projectId), {
      repoUrl, metadata: metadataReplace(metadata), updatedAt: now,
    });
    if (!savedProject || !savedConnection) throw new Error('Migration was not persisted');
    return { project: savedProject, connection: savedConnection };
  });
  invalidateProjectMirror(input.projectId);
  void import('./config-convergence-triggers')
    .then(triggers => triggers.notifyBaseBranchMoved(input.projectId, result.project.defaultBranch, 'git-migration'))
    .catch(() => {});
  return result;
}
