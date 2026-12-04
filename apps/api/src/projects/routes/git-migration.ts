import { createRoute, z } from '@hono/zod-openapi';
import { PROJECT_ACTIONS } from '../../iam';
import { auth, errors, json } from '../../openapi';
import { assertProjectCapability } from '../lib/access';
import { projectsApp, ProjectSchema } from '../lib/app';
import { migrateProjectGit } from '../lib/git-migration';
import { GitMigrationCopyError } from '../lib/git-migration-copy';
import { RepositoryChangedError } from '../lib/repository-replacement';
import { serializeProject, serializeProjectGitConnection } from '../lib/serializers';
import { gitAdminScope } from '../lib/git-admin-scope';

const Body = z.object({
  provider: z.enum(['github', 'gitlab', 'bitbucket']),
  repo_url: z.string().url(), expected_repo_url: z.string().url(),
  connection_id: z.string().min(1).optional(), token: z.string().min(1).optional(),
  installation_id: z.string().min(1).optional(), github_user_token: z.string().min(1).optional(),
}).strict().refine(b => {
  const appGrant = b.provider === 'github' && Boolean(b.installation_id && b.github_user_token);
  if ((b.installation_id || b.github_user_token) && !appGrant) return false;
  return Number(Boolean(b.connection_id)) + Number(Boolean(b.token)) + Number(appGrant) === 1;
});

export function registerGitMigrationRoutes(): void {
  projectsApp.openapi(createRoute({
    method: 'post', path: '/{workspaceId}/git/migrate', tags: ['git'],
    summary: 'Copy managed Git history to an external repository and switch the project', ...auth,
    request: { params: z.object({ workspaceId: z.string().uuid() }), body: { content: { 'application/json': { schema: Body } } } },
    responses: { 200: json(z.object({ project: ProjectSchema, git_connection: z.record(z.string(), z.unknown()).nullable() }), 'Migrated repository'), ...errors(400, 403, 404, 409) },
  }), async c => {
    const scope = await gitAdminScope(c);
    await assertProjectCapability(c, scope.userId, scope.accountId, scope.projectId, PROJECT_ACTIONS.PROJECT_CONNECTOR_WRITE);
    const parsed = Body.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'Invalid Git migration request' }, 400);
    try {
      const { project, connection } = await migrateProjectGit({ projectId: scope.projectId, accountId: scope.accountId,
        actorId: scope.userId, provider: parsed.data.provider, repoUrl: parsed.data.repo_url,
        expectedRepoUrl: parsed.data.expected_repo_url, token: parsed.data.token,
        connectionId: parsed.data.connection_id, installationId: parsed.data.installation_id,
        githubUserToken: parsed.data.github_user_token });
      return c.json({ project: serializeProject(project, { projectRole: scope.projectRole, effectiveRole: scope.effectiveRole }),
        git_connection: serializeProjectGitConnection(connection) });
    } catch (error) {
      if (error instanceof RepositoryChangedError) return c.json({ error: error.message }, 409);
      if (error instanceof GitMigrationCopyError) return c.json({ error: error.message }, 400);
      // Credential providers and Git subprocesses can include secrets in errors.
      return c.json({ error: 'Git migration failed; source retained, retry after checking provider access' }, 400);
    }
  });
}
