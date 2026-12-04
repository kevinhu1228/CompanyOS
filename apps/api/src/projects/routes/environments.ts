import { createRoute, z } from '@hono/zod-openapi';
import { environmentBuildsImage } from '@kortix/shared/sandbox';
import { PROJECT_ACTIONS } from '../../iam/actions';
import { auth, errors, json } from '../../openapi';
import { workspaceIdParam } from '../../shared/route-params';
import { assertProjectCapability, loadProjectForUser } from '../lib/access';
import { projectsApp } from '../lib/app';
import { configReaderAt, rethrowConfigVolumeUnavailable } from '../config-source';

// The environments a workspace's kortix.yaml declares (`environments`): the
// machines its agents work on. kortix.yaml owns them; this only reads them,
// for the agent editor's Environment picker.

const EnvironmentSchema = z.object({
  name: z.string(),
  display_name: z.string(),
  builds_image: z.boolean(),
  network: z.object({
    mode: z.enum(['open', 'allow', 'deny']),
    allow: z.array(z.string()).nullable(),
    deny: z.array(z.string()).nullable(),
    residential_proxy: z.boolean(),
  }),
  repos: z.number(),
  setup: z.number(),
});

const EnvironmentsBody = z.object({
  default_environment: z.string().nullable(),
  environments: z.array(EnvironmentSchema),
});

const strings = (value: unknown): string[] | null => (Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : null);

/** The editor's view of `environments`, from a parsed (deprecation-rewritten) manifest. */
export function environmentsView(raw: Record<string, unknown>): z.infer<typeof EnvironmentsBody> {
  const declared = raw.environments && typeof raw.environments === 'object' && !Array.isArray(raw.environments) ? (raw.environments as Record<string, unknown>) : {};
  const environments = Object.entries(declared).map(([name, value]) => {
    const env = value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
    const network = env.network && typeof env.network === 'object' ? (env.network as Record<string, unknown>) : {};
    const allow = strings(network.allow);
    const deny = strings(network.deny);
    return {
      name,
      display_name: typeof env.name === 'string' && env.name.trim() ? env.name.trim() : name,
      builds_image: environmentBuildsImage(env),
      network: { mode: allow ? ('allow' as const) : deny ? ('deny' as const) : ('open' as const), allow, deny, residential_proxy: Boolean(network.residential_proxy) },
      repos: Array.isArray(env.repos) ? env.repos.length : 0,
      setup: Array.isArray(env.setup) ? env.setup.length : 0,
    };
  });
  const named = typeof raw.default_environment === 'string' ? raw.default_environment.trim() : '';
  return { default_environment: named && named !== 'default' && named in declared ? named : null, environments };
}

export function registerEnvironmentsRoutes(): void {
  // GET /v1/projects/:projectId/environments
  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/environments',
      tags: ['agents'],
      summary: 'List the environments kortix.yaml declares',
      description:
        "The `environments` of the workspace's kortix.yaml on its default branch: each one's image, outbound network, repos and setup count, and `default_environment`. Change them in kortix.yaml.",
      ...auth,
      request: { params: z.object({ workspaceId: z.string() }) },
      responses: { 200: json(EnvironmentsBody, 'Environments'), ...errors(400, 404) },
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      const loaded = await loadProjectForUser(c, projectId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_AGENT_READ);
      // The config volume head of a workspace served from it, else git (`configReaderAt`).
      const reader = await configReaderAt(loaded.row, loaded.row.defaultBranch, { gitAuth: 'eager' });
      // A config volume that is down answers 503 (http-errors.ts), not "no readable kortix.yaml".
      const manifest = await reader.readServedManifest({ rethrowReadErrors: true }).catch((err: unknown) => {
        rethrowConfigVolumeUnavailable(err);
        return undefined;
      });
      if (manifest === undefined) return c.json({ error: 'The project has no readable kortix.yaml.', code: 'manifest_read' }, 400);
      return c.json(environmentsView(manifest?.raw ?? {}), 200);
    },
  );
}
