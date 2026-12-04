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
 * hide the paths the caller's agent and skill scope hides at the head and at
 * the versions they read (`resourceDeniersAtVersions`), failing closed: a
 * version whose config cannot be read shows none of its paths to a caller
 * the scope applies to.
 * Writes load the project for read, take `project.file.read` too (a write
 * reads the files it restores or reverts), keep an agent session inside its
 * workspace, then ask `directApplyRefusal` who may save directly; the service
 * refuses a write that touches a hidden path. A workspace whose config is in
 * git answers 409 `config_volume_off` on every route.
 */
import { createRoute, z } from '@hono/zod-openapi';
import {
  CONFIG_VERSION_DIFF_MAX_BYTES,
  CONFIG_VERSION_DIFF_READ_MAX_BYTES,
  CONFIG_VERSION_DIFF_TEXT_MAX_BYTES,
  CONFIG_VERSION_FILES_MAX,
  CONFIG_VERSION_HASH_MAX_BYTES,
  CONFIG_VERSIONS_PAGE_DEFAULT,
  CONFIG_VERSIONS_PAGE_MAX,
  CONFIG_VERSIONS_SCOPED_PAGE_MAX,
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
  type ListScope,
  type ScopeAt,
} from '../config-versions/service';
import { projectsApp } from '../lib/app';
import { servedConfigVolume } from '../lib/config-volume-files';
import { assertProjectCapability, loadProjectForUser } from '../lib/http-project-access';
import { resourceDeniersAtVersions, resourceScopeApplies, type ResourceDenier } from '../lib/project-resources';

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

/** The request context of the caller's agent and skill scope. */
const scopeContext = (c: Context<AppEnv>, loaded: Loaded) => ({
  userId: loaded.userId,
  accountId: loaded.row.accountId,
  projectId: loaded.row.projectId,
  actingTokenId: (c.get('iamTokenId') as string | undefined) ?? undefined,
  row: loaded.row,
});

/**
 * The caller's scope at the head and at `refs` (a version and its parent), as
 * `GET /commits/:sha` builds it, failing closed: when the config at one of
 * `refs` cannot be read, every path is hidden (as the list hides that
 * version's paths). Reads then show none of the version's files; a write
 * that touches a path answers 404, and a restore of every path restores none.
 */
function hiddenAt(c: Context<AppEnv>, loaded: Loaded): ScopeAt {
  return async (refs) => {
    const deniers = await resourceDeniersAtVersions(scopeContext(c, loaded), refs, refs.length);
    if (!deniers) return null;
    const atRefs = refs.map((ref) => deniers.at(ref));
    if (atRefs.some((denier) => denier === undefined)) return () => true;
    const all = [deniers.head, ...atRefs].filter((denier): denier is ResourceDenier => !!denier);
    return all.length ? (path: string) => all.some((denier) => denier.isDenied(path)) : null;
  };
}

/** The most configs one scoped list page reads: each version and its parent. */
const SCOPED_PAGE_CONFIG_READS = 2 * CONFIG_VERSIONS_SCOPED_PAGE_MAX + 1;

/** The caller's scope for a list page: each version's config read once (see `resourceDeniersAtVersions`). */
function listScope(c: Context<AppEnv>, loaded: Loaded): ListScope {
  return async (refs) => {
    const deniers = await resourceDeniersAtVersions(scopeContext(c, loaded), refs, SCOPED_PAGE_CONFIG_READS);
    if (!deniers) return null;
    return {
      at: (ref) => {
        const denier = deniers.at(ref);
        return denier === undefined ? undefined : denier ? (path: string) => denier.isDenied(path) : null;
      },
    };
  };
}

/** The project, its served config volume and the writer for a write; a response when it may not write. */
async function forWrite(c: Context<AppEnv>) {
  const projectId = workspaceIdParam(c);
  const loaded = await loadProjectForUser(c, projectId, 'read');
  if (!loaded) return { response: c.json({ error: 'Not found' }, 404) as Response };
  // A write reads the files it restores or reverts: the read right of `GET /files` first. As a
  // repository action it also runs `assertAgentSessionWorkspaceAllowsRepository` (an agent session
  // whose workspace has no repository access: 403 `session_repository_access_denied`).
  await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_FILE_READ);
  const cv = await servedConfigVolume(loaded.row);
  if (!cv) return { response: refuse(c, configVolumeOff()) };
  const writer: ConfigWriter = {
    actor: await actorOf(c, loaded.row.accountId),
    authType: (c.get('authType') as string | undefined) ?? '',
    sessionPrincipal: isProjectSessionPrincipal(c),
    agentGrant: getAgentGrant(c),
    hiddenAt: hiddenAt(c, loaded),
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
  '403 without `project.file.read`, and for a person without `project.gitops.push`. ' +
  '404 `config_file_not_found`, naming no path: the write touches a file the caller\'s agent and skill scope hides; nothing was saved. ' +
  'Every refusal has the shape `status: "refused"`, `http_status`, `code`, `error` and its detail.';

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
      description:
        `Each version with its id, parent, author, message, time and the paths it changed, and \`head\`, the current version. \`limit\` from 1 to ${CONFIG_VERSIONS_PAGE_MAX} (default ${CONFIG_VERSIONS_PAGE_DEFAULT}); send \`next_cursor\` as \`cursor\` for the next page. ` +
        `Paths the caller's agent and skill scope hides at the head, at the version or at its parent are left out; when that scope applies, a page holds at most ${CONFIG_VERSIONS_SCOPED_PAGE_MAX} versions, and a version whose config cannot be read lists no paths.`,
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
      const scoped = await resourceScopeApplies(scopeContext(c, ready.loaded));
      const asked = query.limit ?? CONFIG_VERSIONS_PAGE_DEFAULT;
      const limit = scoped ? Math.min(asked, CONFIG_VERSIONS_SCOPED_PAGE_MAX) : asked;
      return (await answering(c, ready.projectId, async () =>
        send(
          c,
          await listConfigVersionPage(
            ready.cv,
            ready.projectId,
            { limit, ...(query.cursor !== undefined ? { cursor: query.cursor } : {}) },
            scoped ? listScope(c, ready.loaded) : null,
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
        `The version, its files (sha256, size, mode; the first ${CONFIG_VERSION_FILES_MAX} in byte order, \`files_truncated\` when it holds more), and its diff against its parent: per path \`added\`, \`removed\` or \`changed\`, with a unified text diff for a text file under the bound (\`patch_omitted\` says why there is none). ` +
        `Files are hashed in byte order while their listed sizes fit in ${CONFIG_VERSION_HASH_MAX_BYTES} bytes: a file that does not fit in what is left, or whose size the listing does not name, is not read and has \`sha256: null\` with its listed size and mode; a later file that fits is still hashed. ` +
        `The diff reads both sides of each changed path, in byte order, while their listed sizes fit in ${CONFIG_VERSION_DIFF_READ_MAX_BYTES} bytes: a path whose two sizes together pass ${CONFIG_VERSION_DIFF_TEXT_MAX_BYTES} bytes, that does not fit in what is left, or that a listing names no size for, is not read and has \`patch_omitted: "too_large"\` with its status from the listings; a later path that fits is still read. ` +
        `The patches of one version hold at most ${CONFIG_VERSION_DIFF_MAX_BYTES} bytes in all, and its line diffs run within a time budget; a file past either has \`patch_omitted: "too_large"\`. ` +
        "Paths the caller's agent and skill scope hides at the head, at the version or at its parent are left out; when that scope applies and the config at the version or its parent cannot be read, the version lists no files. " +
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
      return (await answering(c, ready.projectId, async () => send(c, await readConfigVersionDetail(ready.cv, ready.projectId, versionId, hiddenAt(c, ready.loaded))))) as never;
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/config/restore',
      tags: ['config'],
      summary: 'Restore files, or the whole config, to an older version',
      description:
        'Makes the head equal to `version` for `paths` (every path when omitted) as one new version, with the message `Restore <N paths or all> to <version>` (it names no path) and the caller\'s `message` after it. ' +
        'Every check of a change applies. Paths that already match: 200 with `noop`. More paths to write or remove, or more bytes to write, than one change holds: 400 `config_change_too_large`, nothing saved. ' +
        "Without `paths`, the paths the caller's agent and skill scope hides are left out. A path that already matched and that another write moves before the save: 409 `config_conflict`, nothing saved. " +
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
        'A path the head changed since: 409 `config_conflict` naming it, nothing saved. The first version: 400 `config_version_no_parent`. More paths or bytes than one change holds: 400 `config_change_too_large`, nothing saved. ' +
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
