import { getBackend, managedGithubOwner, type GitHostBackend } from '../git-backends';
import {
  buildConnectionRef,
  getProjectGitConnection,
  getProjectGitRemote,
} from './git';
import { connectors, projectGitConnections, projectSessionConnectorBindings } from '@kortix/db';
import { and, eq, ne, or, sql, type SQL } from 'drizzle-orm';
import { db, withDbTransaction } from '../../shared/db';
import { assertGitHostingSourceDeletable } from '../../shared/git-hosting-dependency';
import { projectsView } from '../../workspaces/rows';
import type { ProjectGitConnectionRow, ProjectRow } from './serializers';

export interface ProjectDeletionDeps {
  getConnection(projectId: string): Promise<ProjectGitConnectionRow | null>;
  getBackend(provider: string): Pick<GitHostBackend, 'deleteRepo'>;
  managedOwner?: () => string | null;
  sourceReferenced?: (projectId: string, canonical: string) => Promise<boolean>;
}

const defaultDeps: ProjectDeletionDeps = {
  getConnection: getProjectGitConnection,
  getBackend,
};

/** Normalize only GitHub identities, matching HTTPS and GitHub SSH representations. */
function githubIdentity(value: unknown): { owner: string; name: string; canonical: string } | null {
  if (typeof value !== 'string') return null;
  const match = /^(?:https:\/\/github\.com\/|git@github\.com:)([a-z0-9._-]+)\/([a-z0-9._-]+?)(?:\.git)?\/*$/i.exec(value);
  if (!match?.[1] || !match[2]) return null;
  const owner = match[1].toLowerCase();
  const name = match[2].toLowerCase();
  return { owner, name, canonical: `github.com/${owner}/${name}` };
}

async function retainedSourceReferenced(projectId: string, canonical: string): Promise<boolean> {
  const normalized = (value: SQL) => sql`lower(regexp_replace(regexp_replace(regexp_replace(${value}, '^https://|^git@', '', 'i'), '^github[.]com:', 'github.com/', 'i'), '([.]git)?/+$|[.]git$', '', 'i'))`;
  const [project] = await db.select({ id: projectsView.projectId }).from(projectsView).where(and(
    ne(projectsView.projectId, projectId), or(
      eq(normalized(sql`${projectsView.repoUrl}`), canonical),
      eq(normalized(sql`${projectsView.metadata}->'git'->>'upstream_url'`), canonical),
      eq(normalized(sql`${projectsView.metadata}->'git'->>'url'`), canonical),
      eq(normalized(sql`${projectsView.metadata}->'git_migration'->>'source_repo_url'`), canonical),
    ),
  )).limit(1);
  if (project) return true;
  const [connection] = await db.select({ id: projectGitConnections.projectId }).from(projectGitConnections).where(and(
    ne(projectGitConnections.projectId, projectId), or(
      eq(normalized(sql`${projectGitConnections.repoUrl}`), canonical),
      eq(normalized(sql`${projectGitConnections.upstreamUrl}`), canonical),
      eq(normalized(sql`${projectGitConnections.metadata}->'git_migration'->>'source_repo_url'`), canonical),
    ),
  )).limit(1);
  return Boolean(connection);
}

/** Delete only Kortix-managed upstreams; user-connected repositories are never touched. */
export async function deleteManagedProjectRepo(
  project: ProjectRow,
  deps: ProjectDeletionDeps = defaultDeps,
): Promise<boolean> {
  const connection = await deps.getConnection(project.projectId);
  const remote = getProjectGitRemote(project, connection);
  if (!remote.managed) {
    const migration = project.metadata?.git_migration as Record<string, unknown> | undefined;
    const source = githubIdentity(migration?.source_repo_url);
    const owner = (deps.managedOwner ?? managedGithubOwner)();
    if (!source || !owner || source.owner !== owner.toLowerCase()) return false;
    if (await (deps.sourceReferenced ?? retainedSourceReferenced)(project.projectId, source.canonical)) return false;
    await deps.getBackend('github').deleteRepo({
      provider: 'github', upstreamUrl: `https://${source.canonical}.git`,
      repoOwner: source.owner, repoName: source.name, externalRepoId: null,
      installationId: null, credentialRef: null, defaultBranch: project.defaultBranch,
      managed: true, metadata: {},
    });
    return true;
  }

  const backend = deps.getBackend(remote.provider);
  await backend.deleteRepo(buildConnectionRef(project, remote));
  return true;
}

/**
 * Delete a project's connector rows. Called by the project-delete route BEFORE
 * the archive: after it the project answers 404, so a failed purge could never
 * be retried. Without this, the rows outlived the purged project — the project
 * row survives its archive as an internal tombstone, so the
 * `connectors.project_id` FK cascade never fires, and the connectors list kept
 * serving rows for projects that no longer exist.
 *
 * The database cascades the rest of the connector family (connections,
 * credentials, policies, actions); `connector_calls` and event-subscription
 * references keep their rows with the connector reference nulled. Connector
 * state keyed by the PROJECT instead (project policies, settings, sync
 * fences) is archive-surviving by design — it cascades only when the
 * tombstone row itself goes.
 *
 * A Git sign-in another workspace's repository uses is never purged: the
 * dependency check runs in the same transaction as the deletes.
 *
 * Session connector bindings RESTRICT on the connector, so they go first —
 * both deletes in one transaction, because a connectors delete without the
 * bindings delete would leave the project purged but half its connector
 * family behind.
 */
export async function purgeProjectConnectors(projectId: string): Promise<void> {
  await withDbTransaction(async () => {
    // Locks the project's connections, then refuses (409) while another
    // workspace's repository uses one of them as its Git sign-in.
    await assertGitHostingSourceDeletable({ projectId });
    await db
      .delete(projectSessionConnectorBindings)
      .where(eq(projectSessionConnectorBindings.projectId, projectId));
    await db.delete(connectors).where(eq(connectors.projectId, projectId));
  });
}
