/**
 * The config version routes (Config Volume Plan P4.3): save a config change,
 * list the versions, read one with its files and diff, restore files of an
 * older version, revert one version. The SDK, the CLI and the web Versions
 * panel call them. The service and its rules: `config-versions/service.ts`.
 *
 * - `POST /{workspaceId}/config/changes` (`ConfigChangeRequestSchema`)
 * - `GET /{workspaceId}/config/versions?limit&cursor`
 * - `GET /{workspaceId}/config/versions/{versionId}`
 * - `POST /{workspaceId}/config/restore` (`ConfigRestoreRequestSchema`)
 * - `POST /{workspaceId}/config/versions/{versionId}/revert` (`ConfigRevertRequestSchema`)
 *
 * Reads take the read permission of `GET /files` (`project.file.read`) and
 * hide the paths the caller's agent and skill scope hides. Writes load the
 * project for read, keep an agent session inside its workspace, then ask
 * `directApplyRefusal` who may save directly. A workspace whose config is in
 * git answers 409 `config_volume_off` on every route.
 */
import { createRoute, z } from '@hono/zod-openapi';
import {
  CONFIG_VERSIONS_PAGE_DEFAULT,
  CONFIG_VERSIONS_PAGE_MAX,
  ConfigChangeRequestSchema,
  ConfigChangeResultSchema,
  ConfigRestoreRequestSchema,
  ConfigRevertRequestSchema,
  ConfigVersionDetailSchema,
  ConfigVersionListSchema,
} from '@kortix/api-contract';
import type { Context } from 'hono';
import { PROJECT_ACTIONS } from '../../iam';
import { actorOf } from '../../middleware/actor';
import { getAgentGrant, isProjectSessionPrincipal } from '../../middleware/agent-scope';
import { auth, errors, json } from '../../openapi';
import { workspaceIdParam } from '../../shared/route-params';
import type { AppEnv } from '../../types';
import { volumeReadUnavailable } from '../config-source';
import {
  configVolumeOff,
  directApplyRefusal,
  listConfigVersionPage,
  readConfigVersionDetail,
  restoreConfig,
  revertConfigVersion,
  storageRefusal,
  submitConfigChange,
  versionIdRefusal,
  versionReadRefusal,
  type ConfigRouteAnswer,
  type ConfigRouteRefusal,
  type ConfigWriter,
} from '../config-versions/service';
import { projectsApp } from '../lib/app';
import { servedConfigVolume } from '../lib/config-volume-files';
import { assertAgentSessionWorkspaceAllowsRepository, assertProjectCapability, loadProjectForUser } from '../lib/http-project-access';
import { resourceDenierForRequest } from '../lib/project-resources';

type Loaded = NonNullable<Awaited<ReturnType<typeof loadProjectForUser>>>;

const VersionIdParams = z.object({ workspaceId: z.string(), versionId: z.string() });

const refuse = (c: Context<AppEnv>, refusal: ConfigRouteRefusal): Response => c.json(refusal.body, refusal.status);

/** Send a service answer: 200 with its body, or its refusal. */
const send = <T>(c: Context<AppEnv>, answer: ConfigRouteAnswer<T>): Response => (answer.ok ? c.json(answer.body as object, 200) : refuse(c, answer));

/**
 * Run `work` and answer what it throws as these routes answer it: an unknown
 * version 404, a save that may have landed or a storage service without the
 * save contract its code, a volume outage the global handler's 503.
 */
async function answering(c: Context<AppEnv>, projectId: string, work: () => Promise<Response>): Promise<Response> {
  try {
    return await work();
  } catch (err) {
    const known = versionReadRefusal(err) ?? storageRefusal(err);
    if (known) return refuse(c, known);
    throw volumeReadUnavailable(projectId, err) ?? err;
  }
}

/** The project and its served config volume for a read; a response when there is none to read. */
async function forRead(c: Context<AppEnv>) {
  const projectId = workspaceIdParam(c);
  const loaded = await loadProjectForUser(c, projectId, 'read');
  if (!loaded) return { response: c.json({ error: 'Not found' }, 404) as Response };
  await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_FILE_READ);
  const cv = await servedConfigVolume(loaded.row);
  if (!cv) return { response: refuse(c, configVolumeOff()) };
  return { projectId, loaded, cv };
}

/** The caller's agent and skill scope, as `GET /files` applies it: a path it answers false for is hidden. */
async function visibleTo(c: Context<AppEnv>, loaded: Loaded): Promise<((path: string) => boolean) | undefined> {
  const denier = await resourceDenierForRequest({
    userId: loaded.userId,
    accountId: loaded.row.accountId,
    projectId: loaded.row.projectId,
    actingTokenId: (c.get('iamTokenId') as string | undefined) ?? undefined,
    row: loaded.row,
  });
  return denier ? (path: string) => !denier.isDenied(path) : undefined;
}

/** The project, its served config volume and the writer for a write; a response when it may not write. */
async function forWrite(c: Context<AppEnv>) {
  const projectId = workspaceIdParam(c);
  const loaded = await loadProjectForUser(c, projectId, 'read');
  if (!loaded) return { response: c.json({ error: 'Not found' }, 404) as Response };
  await assertAgentSessionWorkspaceAllowsRepository(c, loaded.row.accountId, projectId);
  const cv = await servedConfigVolume(loaded.row);
  if (!cv) return { response: refuse(c, configVolumeOff()) };
  const writer: ConfigWriter = {
    actor: await actorOf(c, loaded.row.accountId),
    authType: (c.get('authType') as string | undefined) ?? '',
    sessionPrincipal: isProjectSessionPrincipal(c),
    agentGrant: getAgentGrant(c),
  };
  const denied = await directApplyRefusal(writer, loaded.row);
  if (denied) return { response: refuse(c, denied) };
  return { projectId, loaded, cv, writer };
}

const WRITE_ERRORS = errors(400, 401, 403, 404, 409, 422, 503);

const WRITE_ANSWERS =
  'Refusals of the one write path are sent unchanged: the body is the refusal (`status: "refused"`, `http_status`, `code`, `error` and its detail). ' +
  '409 `config_volume_off`: the workspace keeps its config in git. 409 `config_change_needs_review`: an agent session may not save without review ' +
  '(the flag `change_request_automerge` is off, or the agent does not hold `project.config.automerge`); nothing was saved. ' +
  "403 for a person without `project.gitops.push`.";

export function registerConfigVersionRoutes(): void {
  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/config/changes',
      tags: ['config'],
      summary: 'Save a config change as one version',
      description:
        'Writes the files of the change (whole) and removes its `removes`, on the version the writer read (`base`), as one new version with the caller as author and `message`. ' +
        WRITE_ANSWERS,
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string() }),
        body: { required: true, content: { 'application/json': { schema: ConfigChangeRequestSchema } } },
      },
      responses: { 200: json(ConfigChangeResultSchema, 'Saved, or `noop` when the change equals the head'), ...WRITE_ERRORS },
    }),
    async (c) => {
      const ready = await forWrite(c);
      if ('response' in ready) return ready.response as never;
      const body = c.req.valid('json');
      return (await answering(c, ready.projectId, async () =>
        send(
          c,
          await submitConfigChange(ready.writer, ready.loaded.row, {
            files: body.files,
            removes: body.removes,
            base: body.base,
            message: body.message,
            ...(body.allow_secrets !== undefined ? { allowSecrets: body.allow_secrets } : {}),
          }),
        ),
      )) as never;
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/config/versions',
      tags: ['config'],
      summary: 'List config versions, newest first',
      description: `Each version with its id, parent, author, message, time and the paths it changed. \`limit\` from 1 to ${CONFIG_VERSIONS_PAGE_MAX} (default ${CONFIG_VERSIONS_PAGE_DEFAULT}); send \`next_cursor\` as \`cursor\` for the next page.`,
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string() }),
        query: z.object({
          limit: z.coerce.number().int().min(1).max(CONFIG_VERSIONS_PAGE_MAX).optional(),
          cursor: z.string().optional(),
        }),
      },
      responses: { 200: json(ConfigVersionListSchema, 'One page of versions'), ...errors(400, 401, 403, 404, 409, 503) },
    }),
    async (c) => {
      const ready = await forRead(c);
      if ('response' in ready) return ready.response as never;
      const query = c.req.valid('query');
      return (await answering(c, ready.projectId, async () =>
        send(
          c,
          await listConfigVersionPage(
            ready.cv,
            ready.projectId,
            { limit: query.limit ?? CONFIG_VERSIONS_PAGE_DEFAULT, ...(query.cursor !== undefined ? { cursor: query.cursor } : {}) },
            await visibleTo(c, ready.loaded),
          ),
        ),
      )) as never;
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/config/versions/{versionId}',
      tags: ['config'],
      summary: 'Read one config version: its files and its diff',
      description:
        'The version, every file it holds (sha256, size, mode), and its diff against its parent: per path `added`, `removed` or `changed`, with a unified text diff for a text file under the bound (`patch_omitted` says why there is none). ' +
        '400 `config_version_invalid` for a malformed id; 404 `config_version_not_found` for a version the config does not hold.',
      ...auth,
      request: { params: VersionIdParams },
      responses: { 200: json(ConfigVersionDetailSchema, 'The version'), ...errors(400, 401, 403, 404, 409, 503) },
    }),
    async (c) => {
      const { versionId } = c.req.valid('param');
      const ready = await forRead(c);
      if ('response' in ready) return ready.response as never;
      const invalid = versionIdRefusal(versionId);
      if (invalid) return refuse(c, invalid) as never;
      return (await answering(c, ready.projectId, async () => send(c, await readConfigVersionDetail(ready.cv, ready.projectId, versionId, await visibleTo(c, ready.loaded))))) as never;
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/config/restore',
      tags: ['config'],
      summary: 'Restore files, or the whole config, to an older version',
      description:
        'Makes the head equal to `version` for `paths` (every path when omitted) as one new version, with the message `Restore <paths or all> to <version>` and the caller\'s `message` after it. ' +
        'Every check of a change applies. Paths that already match: 200 with `noop`. More paths than one change names: 400 `config_change_too_large`, nothing saved. ' +
        WRITE_ANSWERS,
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string() }),
        body: { required: true, content: { 'application/json': { schema: ConfigRestoreRequestSchema } } },
      },
      responses: { 200: json(ConfigChangeResultSchema, 'Restored, or `noop`'), ...WRITE_ERRORS },
    }),
    async (c) => {
      const ready = await forWrite(c);
      if ('response' in ready) return ready.response as never;
      const body = c.req.valid('json');
      return (await answering(c, ready.projectId, async () => send(c, await restoreConfig(ready.writer, ready.loaded.row, ready.cv, body)))) as never;
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/config/versions/{versionId}/revert',
      tags: ['config'],
      summary: 'Undo one config version',
      description:
        'Undoes the version on the current head as one new version (`Revert <version>`): each path it changed goes back to its parent\'s content, or is removed when the version added it. ' +
        'A path the head changed since: 409 `config_conflict` naming it, nothing saved. The first version: 400 `config_version_no_parent`. ' +
        WRITE_ANSWERS,
      ...auth,
      request: {
        params: VersionIdParams,
        body: { required: false, content: { 'application/json': { schema: ConfigRevertRequestSchema } } },
      },
      responses: { 200: json(ConfigChangeResultSchema, 'Reverted, or `noop`'), ...WRITE_ERRORS },
    }),
    async (c) => {
      const { versionId } = c.req.valid('param');
      const ready = await forWrite(c);
      if ('response' in ready) return ready.response as never;
      const invalid = versionIdRefusal(versionId);
      if (invalid) return refuse(c, invalid) as never;
      const body = (c.req.valid('json') as { message?: string } | undefined) ?? {};
      return (await answering(c, ready.projectId, async () => send(c, await revertConfigVersion(ready.writer, ready.loaded.row, ready.cv, versionId, body.message)))) as never;
    },
  );
}
