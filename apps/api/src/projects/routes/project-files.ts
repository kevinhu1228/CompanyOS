/** A project's repository contents: files, archive, search, history, branches, commits, and diffs. */
import { isManifestSyntaxError, manifestCandidatePaths, parseManifestText } from '@kortix/manifest-schema';
import { createHash } from 'node:crypto';
import type { Context } from 'hono';
import type { AppEnv } from '../../types';
import { DriveStorageError } from '../../drives/volumes';
import { logger } from '../../lib/logger';
import { canonicalTreePath, normalizeTreePath } from '../git/mirror';
import { callerKortixSessionId } from '../../middleware/caller-session';
import { requestDeadlineSignal } from '../../middleware/request-deadline';
import { commitFileToBranch, GitFileRevisionConflictError } from '../git/commit-writer';
import { assertAgentSessionWorkspaceAllowsRepository } from '../lib/access';
import { PROJECT_ACTIONS } from '../../iam';
import { auth, errors, json, queryText } from '../../openapi';
import {
  archiveRepoSubtree,
  getBranchDiff,
  getCommit,
  getCommitDiff,
  getFileHistory,
  grepRepoFiles,
  isRepoFileNotFoundError,
  listBranches,
  listCommits,
  listRepoFiles,
  readRepoFile,
  readRepoFileBytes,
  searchRepoFileNames,
} from '../git';
// From the leaf, not the barrel: suites that stub '../git' by listing its
// exports would otherwise lose these names and fail at import.
import { remoteBranchExists, BRANCH_LIST_MAX_LIMIT, filterBranchesForResponse, isSessionBranchName } from '../git/branches';
import { CommitDiffTooLargeError, commitParents } from '../git/commits';
import {
  DIRECTORY_LISTING_LIMIT,
  DIRECTORY_PAGE_LIMIT,
  DIRECTORY_PAGE_MAX_LIMIT,
  decodeDirectoryCursor,
  encodeDirectoryCursor,
  isRepoContentTooLargeError,
  listRepoDirectory,
} from '../git/files';
import { createRoute, z } from '@hono/zod-openapi';
import { assertProjectCapability, loadProjectForUser } from '../lib/access';
import { resourceDenierAtRef, resourceDenierForRequest } from '../lib/project-resources';
import { CommitSchema, projectsApp } from '../lib/app';
import { isGitRefNotFoundError } from '../git/mirror';
import { withProjectGitAuth } from '../lib/git';
import { recordServerBranchMove } from '../lib/session-foreign-push';
import { sessionReadRef } from '../lib/session-read-ref';
import { projectReadView } from '../lib/project-read-view';
import { withSessionLabels } from '../lib/session-branch-labels';
import { normalizeString } from '../lib/serializers';
import { rethrowDatabaseError } from '../../shared/database-errors';
import { workspaceIdParam } from '../../shared/route-params';
import { ConfigPathInvalidError, ConfigVersionInvalidError, configVolumeUnavailableBody, volumeReadUnavailable } from '../config-source';
import { VOLUME_VERSION_ID } from '../config-source/volume';
import { RepoFileNotFoundError, rankFileNameMatches } from '../git/files';
import { CONFIG_VOLUME_SERVED_CODE } from '../manifest-io';
import { refusedServedConfigPaths, volumeServedWriteRule } from '../lib/config-volume-head';
import { revisionConflictMessage, saveConfigChange } from '../lib/config-save';
import { configReaderAt } from '../config-source';
import { requestConfigWriter } from '../../middleware/config-writer';
import {
  VersionWalkTooDeepError,
  VolumeArchiveBusyError,
  VolumeArchiveTooManyFilesError,
  VolumeDiffTooLargeError,
  archiveVolumeFolder,
  fileStoreFor,
  fileStoreSource,
  grepVolumeFiles,
  listVolumeDirectory,
  listVolumeFiles,
  listVolumeVersions,
  servedConfigVolume,
  volumeCommitDetail,
  volumeCommitDiff,
  volumePathHistory,
  volumeVersionDiff,
  volumeVersionParent,
  type FileStore,
  type VolumeFiles,
} from '../lib/config-volume-files';

function isMissingGitPathError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error || '');
  return /^fatal: path '.+' does not exist in '.+'$/m.test(message);
}

/**
 * The repo file a single-file read names, or null when it can name none: an
 * absolute, traversal or NUL-containing path (a sandbox path such as
 * /workspace/AGENTS.md is not a repo file), or the root
 * (`.`, `./`). The visibility check and the git read both take this value, so
 * a respelled path (`.//x`, `x/`) is checked as the file git reads.
 */
function repoFilePath(path: string): string | null {
  if (path.startsWith('/') || path.includes('..') || path.includes('\0')) return null;
  return normalizeTreePath(path);
}

/** Entry cap of the recursive `GET /files` list (no `depth`). */
const RECURSIVE_LIST_LIMIT = 1000;

/** A folder page size from `?limit=`: a decimal integer from 1 to the ceiling, else null. */
function pageLimit(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const limit = Number(raw);
  return limit >= 1 && limit <= DIRECTORY_PAGE_MAX_LIMIT ? limit : null;
}

/** The store that answered a listing or a history: the config volume or git (`fileStoreSource`). */
const FileSourceSchema = z.enum(['config_volume', 'git']).openapi({
  description:
    'The store that answered: `config_volume` when the workspace is served from its config volume (the `config_volume` flag on and the volume holds a version) or `ref` names a version, else `git`.',
});

const DirectoryListingSchema = z
  .object({
    entries: z.array(
      z.object({
        path: z.string().openapi({ description: 'Repository-relative path.' }),
        type: z.enum(['file', 'directory']),
        size: z.number().int().optional().openapi({ description: 'Bytes of a file. A folder has none.' }),
      }),
    ),
    truncated: z.boolean().openapi({ description: 'More entries follow this response.' }),
    next_cursor: z.string().nullable().openapi({
      description: 'Send as `cursor` to read the next page. Null on the last page, and on a response to a request without `limit` or `cursor`.',
    }),
    source: FileSourceSchema,
  })
  .openapi('ProjectDirectoryListing');

/**
 * The code of a config volume archive asked for while this API process builds
 * or sends one of the same workspace, one of the same caller, or its bound in
 * all (`VolumeArchiveBusyError`): `429` with `Retry-After`. Retryable.
 */
export const CONFIG_ARCHIVE_BUSY_CODE = 'config_archive_busy';

/**
 * The answer to a config volume read that a retry can outlast
 * (`volumeReadUnavailable`: the provider down or busy, the volume gone, the
 * read deadline passed): 503 `config_volume_unavailable` with `Retry-After`,
 * logged as a warning (never a 500, never Sentry). Every other route answers
 * the same through the global handler (http-errors.ts). Null for any other
 * error. A missing path or version is mapped before this, by the read that
 * met it. These routes also call the volume client directly (search, history,
 * diffs), so the provider's own error is classified here too.
 */
function volumeUnavailable(c: Context<AppEnv>, projectId: string, error: unknown): Response | null {
  const unavailable = volumeReadUnavailable(projectId, error);
  if (!unavailable) return null;
  const storage = unavailable.cause instanceof DriveStorageError ? unavailable.cause : null;
  logger.warn('[projects] config volume read failed', { projectId, status: storage?.status ?? null, code: storage ? (storage.code ?? null) : 'read_deadline' });
  c.header('Retry-After', '10');
  return c.json(configVolumeUnavailableBody(unavailable), 503);
}

/** The volume view of a store; a volume version id on a workspace with no config volume throws as an unknown version. */
function volumeFilesOf(store: Exclude<FileStore, { kind: 'git' }>, ref: string): VolumeFiles {
  if (store.kind === 'no_volume') throw new ConfigVersionInvalidError(ref, 'this workspace has no config volume');
  return store.files;
}

/** The version a read at `ref` serves: the config volume version a volume store reads, else `ref`. */
function servedVersion(store: FileStore, ref: string): string {
  return store.kind === 'volume' ? store.files.at : ref;
}

/** The request context of the caller's agent and skill scope. */
function denierContext(c: Context<AppEnv>, loaded: NonNullable<Awaited<ReturnType<typeof loadProjectForUser>>>, projectId: string) {
  return { userId: loaded.userId, accountId: loaded.row.accountId, projectId, actingTokenId: (c.get('iamTokenId') as string | undefined) ?? undefined, row: loaded.row };
}

/**
 * A single-file read on the config volume that failed, answered as the git
 * read answers it: an unknown version is a missing ref. These are a missing
 * file:
 * - a missing path, a path under a file (`kortix.yaml/x`) included: Platinum
 *   looks the whole path up in the version's file index and answers
 *   `404 path_not_found` (`RepoFileNotFoundError`);
 * - a folder: Platinum answers `409 not_a_file`, git finds a tree, not a file;
 * - a path the seam refuses, or a name Platinum's path rule refuses (`400`: a
 *   NUL byte, a path over 4,096 bytes, a name over 255 bytes).
 * Any other failure throws.
 */
function volumeReadFailure(error: unknown): { status: 404; error: string } {
  if (error instanceof ConfigVersionInvalidError) return { status: 404, error: 'ref not found' };
  const refused = error instanceof DriveStorageError && (error.status === 400 || (error.status === 409 && error.code === 'not_a_file'));
  if (refused || error instanceof RepoFileNotFoundError || error instanceof ConfigPathInvalidError) return { status: 404, error: 'File not found' };
  throw error;
}

/** Why `content` may not be saved as the manifest at `path`, or null (not the manifest, or valid YAML). */
function manifestSyntaxErrorOf(path: string, content: string, manifestPath: string | null): string | null {
  if (!manifestCandidatePaths(manifestPath).includes(path)) return null;
  try {
    parseManifestText(content);
    return null;
  } catch (err) {
    if (!isManifestSyntaxError(err)) return null;
    const at = err.line ? `${path}:${err.line}${err.column ? `:${err.column}` : ''}` : path;
    return `${at} is not valid YAML (${err.message}). Fix it and save again.`;
  }
}

/**
 * `GET files` on the config volume: the same answers as the git listing
 * below (one folder level with paging, or the recursive list cut at 1,000),
 * at the version `store` names.
 */
async function listVolumeFolder(
  c: Context<AppEnv>,
  loaded: NonNullable<Awaited<ReturnType<typeof loadProjectForUser>>>,
  store: Exclude<FileStore, { kind: 'git' }>,
  query: { ref?: string; path?: string; depth?: string; limit?: string; cursor?: string },
): Promise<Response> {
  const projectId = loaded.row.projectId;
  // A config volume version no store serves: the workspace has no config
  // volume, or its volume does not hold the version (`ConfigVersionInvalidError`,
  // as `/files/content` answers it). Not an empty folder, and not a failed read.
  const refNotFound = () => c.json({ error: 'ref not found' }, 404);
  if (store.kind === 'no_volume') return refNotFound();
  // Any other failed listing read (an outage included) logs one warn line and
  // sets `X-Kortix-Repo-Status: unavailable`. The first page then answers 200
  // with an empty listing; a later page (`cursor`) answers 503.
  const unavailable = (error: unknown) => {
    logger.warn('[projects] repo file listing unavailable', { projectId, error: error instanceof Error ? error.message : String(error) });
    c.header('X-Kortix-Repo-Status', 'unavailable');
  };
  // At the head's paths and at the listed version's.
  const denier = await resourceDenierAtRef(denierContext(c, loaded, projectId), store.kind === 'volume' ? store.files.at : (query.ref ?? ''));
  if (query.depth === '1') {
    const paged = query.limit !== undefined || query.cursor !== undefined;
    const limit = query.limit === undefined ? DIRECTORY_PAGE_LIMIT : pageLimit(query.limit);
    if (limit === null) return c.json({ error: `Invalid limit: send an integer from 1 to ${DIRECTORY_PAGE_MAX_LIMIT}` }, 400);
    const after = query.cursor === undefined ? undefined : decodeDirectoryCursor(query.cursor, query.path);
    if (after === null) return c.json({ error: 'Invalid cursor' }, 400);
    try {
      const listing = await listVolumeDirectory(volumeFilesOf(store, query.ref ?? ''), query.path, {
        limit: paged ? limit : DIRECTORY_LISTING_LIMIT,
        ...(after ? { after: after.key } : {}),
        ...(denier ? { visible: (path: string) => !denier.isDenied(path) } : {}),
      });
      const nextCursor = paged && listing.nextKey ? encodeDirectoryCursor(listing.commit, query.path, listing.nextKey) : null;
      return c.json({ entries: listing.entries, truncated: listing.truncated, next_cursor: nextCursor, source: fileStoreSource(store) }, 200);
    } catch (error) {
      if (error instanceof ConfigVersionInvalidError) return refNotFound();
      unavailable(error);
      if (after) return c.json({ error: 'The repository listing is unavailable. Try again.' }, 503);
      return c.json({ entries: [], truncated: false, next_cursor: null, source: fileStoreSource(store) }, 200);
    }
  }
  let files: Awaited<ReturnType<typeof listVolumeFiles>> = [];
  try {
    files = await listVolumeFiles(volumeFilesOf(store, query.ref ?? ''), query.path);
  } catch (error) {
    if (error instanceof ConfigVersionInvalidError) return refNotFound();
    unavailable(error);
  }
  const visible = denier ? files.filter((f) => !denier.isDenied(f.path)) : files;
  if (visible.length > RECURSIVE_LIST_LIMIT) c.header('X-Kortix-Truncated', '1');
  return c.json(visible.slice(0, RECURSIVE_LIST_LIMIT), 200);
}

/** 409 `served_from_config_volume`: a file write the config volume does not take yet (not a config path, not the default branch). */
function servedFileRefusal(c: Context) {
  return c.json(
    { error: 'This workspace is served from its config volume. Saving files here is not available yet.', code: CONFIG_VOLUME_SERVED_CODE },
    409,
  );
}

/**
 * A file editor save on a workspace served from its config volume: a config
 * path of the default branch is saved on the volume head (`saveConfigChange`)
 * when the file there still has `expectedRevision` (its git blob sha, as the
 * read answers it); else today's 409 revision conflict. Any other path keeps
 * 409 `served_from_config_volume`. `commit_sha` is the new version id.
 */
async function saveFileOnVolume(
  c: Context<AppEnv>,
  loaded: NonNullable<Awaited<ReturnType<typeof loadProjectForUser>>>,
  head: string,
  path: string,
  content: string,
  expectedRevision: string,
) {
  const rule = await volumeServedWriteRule(loaded.row, loaded.row.defaultBranch);
  if (refusedServedConfigPaths(rule, [path]).length === 0) return servedFileRefusal(c);
  let bytes: Uint8Array;
  try {
    bytes = await (await configReaderAt(loaded.row, head)).readFileBytes(path);
  } catch (error) {
    if (error instanceof RepoFileNotFoundError) return c.json({ error: revisionConflictMessage(path) }, 409);
    throw volumeReadUnavailable(loaded.row.projectId, error) ?? error;
  }
  const revision = createHash('sha1').update(`blob ${bytes.byteLength}\0`).update(bytes).digest('hex');
  if (revision !== expectedRevision) return c.json({ error: revisionConflictMessage(path) }, 409);
  const saved = await saveConfigChange(requestConfigWriter(c, loaded.row.accountId), loaded.row, {
    files: [{ path, content }], removes: [], base: head, message: `Edit ${path}`,
  }, path);
  if (!saved.ok) return c.json(saved.body, saved.status);
  return c.json({ commit_sha: saved.version.id }, 200);
}

export function registerProjectFilesRoutes(): void {
  projectsApp.openapi(
    createRoute({
      method: 'put',
      path: '/{workspaceId}/files/content',
      tags: ['files'],
      summary: 'Commit an edited repository file',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string() }),
        body: { required: true, content: { 'application/json': { schema: z.object({
          path: z.string().min(1), ref: z.string().regex(/^[A-Za-z0-9._\-/]+$/).refine((ref) => !ref.startsWith('-') && !ref.includes('..')),
          content: z.string().max(2_000_000),
          expected_revision: z.string().regex(/^[0-9a-f]{40}$/),
        }) } } },
      },
      responses: { 200: json(z.object({ commit_sha: z.string().openapi({ description: 'The new commit, or on a workspace served from its config volume the new config version id (`vc_…`).' }) }), 'Committed'), ...errors(400, 403, 404, 409, 422, 503) },
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      const loaded = await loadProjectForUser(c, projectId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      await assertAgentSessionWorkspaceAllowsRepository(c, loaded.row.accountId, projectId);
      await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_FILE_WRITE);
      await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_GITOPS_PUSH);
      const body = c.req.valid('json');
      if (body.path.startsWith('/') || body.path.includes('..') || body.path.includes('\\') || body.path.includes('\0')) {
        return c.json({ error: 'Invalid file path' }, 400);
      }
      const path = normalizeTreePath(body.path);
      if (!path) return c.json({ error: 'Invalid file path' }, 400);
      // Served from its config volume: a git commit would land where no read
      // looks. A config file of the default branch is saved on the volume
      // below; any other write is not available yet.
      const servedVolume = await servedConfigVolume(loaded.row);
      if (servedVolume && body.ref !== loaded.row.defaultBranch) return servedFileRefusal(c);
      if (!(await (await projectReadView(c, loaded)).refsVisible(body.ref))) return c.json({ error: 'Not found' }, 404);
      // Server-side commits bypass the git proxy: preserve the session's branch boundary here.
      const callerSessionId = callerKortixSessionId(c);
      if (callerSessionId !== null && body.ref !== callerSessionId) {
        return c.json({ error: 'A session may only write its own branch; use a change request for other branches' }, 403);
      }
      const denier = await resourceDenierForRequest({
        userId: loaded.userId, accountId: loaded.row.accountId, projectId,
        actingTokenId: c.get('iamTokenId'), row: loaded.row,
      });
      if (denier?.isDenied(path)) return c.json({ error: 'File not found' }, 404);
      // The push gate's rule for an edit made here: the default branch never
      // gets a kortix.yaml that is not YAML (the git proxy checks pushes).
      const syntaxError = body.ref === loaded.row.defaultBranch ? manifestSyntaxErrorOf(path, body.content, loaded.row.manifestPath) : null;
      if (syntaxError) return c.json({ error: syntaxError, code: 'manifest_invalid' }, 409);
      if (servedVolume) return saveFileOnVolume(c, loaded, servedVolume.head!, path, body.content, body.expected_revision);
      try {
        const gitProject = await withProjectGitAuth(loaded.row);
        if (!(await remoteBranchExists(gitProject, body.ref))) return c.json({ error: 'Branch not found' }, 404);
        const result = await commitFileToBranch(gitProject, {
          path, content: body.content, branch: body.ref,
          message: `Edit ${path}`,
          expectedFileRevision: { path, sha: body.expected_revision },
        });
        // A commit to a session's own branch: recorded as that session's own
        // move when it wrote it, else a mark on that session (flag on only).
        await recordServerBranchMove({
          project: loaded.row,
          branch: body.ref,
          moverSessionId: callerSessionId,
          oldSha: result.parentSha,
          newSha: result.commitSha,
        });
        return c.json({ commit_sha: result.commitSha }, 200);
      } catch (error) {
        if (error instanceof GitFileRevisionConflictError) return c.json({ error: error.message }, 409);
        throw error;
      }
    },
  );

  // GET /v1/projects/:projectId/files

  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/files',
      tags: ['files'],
      summary: 'List files in the project repository',
      description:
        'With `depth=1`: one folder level as `{ entries, truncated, next_cursor }`. A request without `limit` or `cursor` returns up to 5,000 entries. ' +
        'A request with either is paged: `limit` entries (default 500), and `next_cursor` while entries remain. Every page reads the commit the first page read. ' +
        'Without `depth`: every file under `path`, recursively, cut at 1,000; a cut list carries `X-Kortix-Truncated: 1`.',
      ...auth,
        request: {
          params: z.object({ workspaceId: z.string() }),
          // Documented, not enforced: every field reads as text, as
          // `c.req.query()` read it before (a repeated key keeps its first
          // value). Only the `depth=1` branch checks `limit` and `cursor`, so
          // the recursive list takes any query it took before.
          query: z
            .object({
              ref: queryText('Branch, tag or commit. Default: the default branch.'),
              path: queryText('Folder, relative to the repository root. Default: the root.'),
              depth: queryText('`1` lists one folder level.'),
              limit: queryText(
                `With \`depth=1\`: entries per page, an integer from 1 to ${DIRECTORY_PAGE_MAX_LIMIT}. Default ${DIRECTORY_PAGE_LIMIT}. Anything else is a 400.`,
              ),
              cursor: queryText('With `depth=1`: the `next_cursor` of the previous page, for the same `path`. A malformed cursor is a 400.'),
            })
            .passthrough(),
        },
      responses: {
          200: json(
            z.union([
              DirectoryListingSchema,
              z.array(z.object({ path: z.string(), type: z.literal('file'), size: z.number().nullable() })),
            ]),
            'With `depth=1`: one folder level. Without it: the recursive file list.',
          ),
          ...errors(400, 404, 503),
      },
    }),
    async (c) => {
    const projectId = workspaceIdParam(c);
    const loaded = await loadProjectForUser(c, projectId, 'read');
    if (!loaded) return c.json({ error: 'Not found' }, 404);
    await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_FILE_READ);

    const query = c.req.valid('query');
    // A folder page's cursor names the version its first page read: a volume version keeps reading the volume.
    const cursorAt = query.depth === '1' && query.cursor ? decodeDirectoryCursor(query.cursor, query.path)?.commit : undefined;
    const store = await fileStoreFor(loaded.row, cursorAt && VOLUME_VERSION_ID.test(cursorAt) ? cursorAt : query.ref || undefined);
    if (store.kind !== 'git') return (await listVolumeFolder(c, loaded, store, query)) as never;
    const gitProject = await withProjectGitAuth(loaded.row);
    const ref = await sessionReadRef(gitProject, query.ref || loaded.row.defaultBranch);
    const unavailable = (error: unknown) => {
      console.warn('[projects] repo file listing unavailable', {
        projectId,
        error: error instanceof Error ? error.message : String(error),
      });
      c.header('X-Kortix-Repo-Status', 'unavailable');
    };
    // Visibility isolation: drop files of agents/skills this member is scoped out
    // of, at the head's paths and at the listed version's: `ref`, and the commit a
    // folder page's cursor names, which the page reads. No-op (one memo check)
    // when the project scopes nothing.
    const denier = await resourceDenierAtRef(denierContext(c, loaded, projectId), async () => [query.ref || loaded.row.defaultBranch, cursorAt]);

    // `depth=1`: one folder level, complete up to its own entry cap. The Files
    // tree reads this; the recursive list below cuts at 1,000 files (KRTX-1723).
    // `limit` or `cursor` pages it: `next_cursor` names the commit and the last
    // key, so the next page reads the same snapshot.
    if (query.depth === '1') {
      const paged = query.limit !== undefined || query.cursor !== undefined;
      const limit = query.limit === undefined ? DIRECTORY_PAGE_LIMIT : pageLimit(query.limit);
      if (limit === null) return c.json({ error: `Invalid limit: send an integer from 1 to ${DIRECTORY_PAGE_MAX_LIMIT}` }, 400);
      const after = query.cursor === undefined ? undefined : decodeDirectoryCursor(query.cursor, query.path);
      if (after === null) return c.json({ error: 'Invalid cursor' }, 400);
      try {
        // git-only: the store is git (the flag is off, or `ref` names a git commit); a served workspace lists its volume above.
        const listing = await listRepoDirectory(gitProject, ref, query.path, {
          freshOnMiss: true,
          limit: paged ? limit : undefined,
          after,
          // Before the cut, so a page stays full and a cursor never names a hidden entry.
          visible: denier ? (path) => !denier.isDenied(path) : undefined,
        });
        const nextCursor =
          paged && listing.nextKey && listing.commit ? encodeDirectoryCursor(listing.commit, query.path, listing.nextKey) : null;
        return c.json({ entries: listing.entries, truncated: listing.truncated, next_cursor: nextCursor, source: fileStoreSource(store) }, 200);
      } catch (error) {
        unavailable(error);
        // An empty later page would read as the end of the folder.
        if (after) return c.json({ error: 'The repository listing is unavailable. Try again.' }, 503);
        return c.json({ entries: [], truncated: false, next_cursor: null, source: fileStoreSource(store) }, 200);
      }
    }

    let files: Awaited<ReturnType<typeof listRepoFiles>> = [];
    try {
      // git-only: the store is git (the flag is off, or `ref` names a git commit); a served workspace lists its volume above.
      files = await listRepoFiles(gitProject, ref, query.path, { freshOnMiss: true });
    } catch (error) {
      unavailable(error);
    }
    const visible = denier ? files.filter((f) => !denier.isDenied(f.path)) : files;
    // The recursive list stays capped for its callers; it says so when it is.
    if (visible.length > RECURSIVE_LIST_LIMIT) c.header('X-Kortix-Truncated', '1');
    return c.json(visible.slice(0, RECURSIVE_LIST_LIMIT), 200);
  },
  );

  // GET /v1/projects/:projectId/files/archive?path=...&ref=...
  // Streams a zip archive of the repo (or a subtree) at the given ref. A
  // workspace served from its config volume gets a zip of the volume's files
  // at its version (`archiveVolumeFolder`), never git. That zip is built in
  // memory, a bounded number at once until each is sent: past the bound, `429`
  // with `Retry-After`. Its build stops at the request deadline. A path git's
  // tree rule refuses answers `400` from either store; a folder over the files
  // or bytes one zip holds answers `413` before any file is read.

  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/files/archive',
      tags: ['files'],
      summary: 'Download the project repository as an archive',
      ...auth,
        request: {
          params: z.object({ workspaceId: z.string() }),
          query: z.object({}).passthrough(),
        },
      responses: {
          200: { description: 'Binary archive', content: { 'application/octet-stream': { schema: z.any() } } },
          ...errors(400, 403, 404, 413, 429, 503),
      },
    }),
    async (c) => {
    const projectId = workspaceIdParam(c);
    const loaded = await loadProjectForUser(c, projectId, 'read');
    if (!loaded) return c.json({ error: 'Not found' }, 404);
    await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_FILE_READ);

    const path = normalizeString(c.req.query('path'));
    const ref = c.req.query('ref') || loaded.row.defaultBranch;
    // A path git's tree rule refuses (a leading `/`, `..`): 400 from either store, before any read.
    try {
      normalizeTreePath(path ?? null);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : 'Invalid path' }, 400);
    }

    // Visibility isolation: a zip can't be stripped mid-stream, so refuse any
    // archive whose subtree would include an agent/skill this member is scoped out
    // of (e.g. the whole repo, or `agents/`). They can still archive a narrower
    // path that contains none. No-op when nothing is scoped. The paths are the
    // head's and those of the version zipped: a file moved since is denied there too.
    // On a config volume the version zipped is the one the store serves.
    const store = await fileStoreFor(loaded.row, c.req.query('ref') || undefined);
    const denier = await resourceDenierAtRef(denierContext(c, loaded, projectId), servedVersion(store, ref));
    if (denier?.containsDenied(path ?? '')) {
      return c.json(
        { error: 'This folder includes agents or skills you are not allowed to access. Archive a more specific path instead.' },
        403,
      );
    }

    const fileName = (canonicalTreePath(path ?? '').split('/').pop() || 'workspace') + '.zip';
    const zipHeaders = {
      'Content-Type': 'application/zip',
      'Content-Disposition': `attachment; filename="${fileName.replace(/"/g, '')}"`,
      'Cache-Control': 'no-store',
    };
    if (store.kind !== 'git') {
      // The build stops when the request's deadline answers: it frees its slot, and no read starts after.
      const signal = requestDeadlineSignal(c);
      try {
        const body = await archiveVolumeFolder(volumeFilesOf(store, ref), projectId, loaded.userId, path, signal ? { signal } : {});
        return new Response(body, { status: 200, headers: zipHeaders });
      } catch (error) {
        // The deadline answered already: this handler has no client, and must not touch the response.
        if (signal?.aborted) throw error;
        rethrowDatabaseError(error);
        // Header inline: a `c.header()` before an error answer can be lost.
        if (error instanceof VolumeArchiveBusyError) return c.json({ error: error.message, code: CONFIG_ARCHIVE_BUSY_CODE }, 429, { 'Retry-After': '5' });
        const unavailable = volumeUnavailable(c, projectId, error);
        if (unavailable) return unavailable as never;
        if (isRepoContentTooLargeError(error) || error instanceof VolumeArchiveTooManyFilesError) return c.json({ error: error.message }, 413);
        const failed = volumeReadFailure(error);
        return c.json({ error: failed.error }, failed.status);
      }
    }
    try {
      const gitProject = await withProjectGitAuth(loaded.row);
      // git-only: the store is git (the flag is off, or `ref` names a git commit); a served workspace zips its volume above.
      const stream = await archiveRepoSubtree(gitProject, await sessionReadRef(gitProject, ref), path);
      return new Response(stream, { status: 200, headers: zipHeaders });
    } catch (error) {
      rethrowDatabaseError(error);
      if (isRepoContentTooLargeError(error)) return c.json({ error: error.message }, 413);
      const message = error instanceof Error ? error.message : 'Failed to archive directory';
      return c.json({ error: message }, 400);
    }
  },
  );

  // GET /v1/projects/:projectId/files/content?path=...

  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/files/search',
      tags: ['files'],
      summary: 'Search files in the project repository',
      ...auth,
        request: {
          params: z.object({ workspaceId: z.string() }),
          query: z.object({}).passthrough(),
        },
      responses: {
          200: json(z.any(), 'OK'),
          ...errors(400, 404),
      },
    }),
    async (c) => {
    const projectId = workspaceIdParam(c);
    const query = normalizeString(c.req.query('q'));
    if (!query) return c.json({ error: 'q query param is required' }, 400);

    const loaded = await loadProjectForUser(c, projectId, 'read');
    if (!loaded) return c.json({ error: 'Not found' }, 404);
    await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_FILE_READ);

    const contentSearch = c.req.query('content') === '1';
    const ref = c.req.query('ref') || loaded.row.defaultBranch;
    const limit = Math.min(Math.max(Number(c.req.query('limit')) || 50, 1), 200);

    const store = await fileStoreFor(loaded.row, c.req.query('ref') || undefined);
    if (store.kind !== 'git') {
      try {
        const files = volumeFilesOf(store, ref);
        // At the head's paths and at the searched version's.
        const denier = await resourceDenierAtRef(denierContext(c, loaded, projectId), files.at);
        if (contentSearch) {
          const matches = await grepVolumeFiles(files, projectId, query, limit);
          return c.json({ query, ref, content_search: true, results: denier ? matches.filter((m) => !denier.isDenied(m.path)) : matches }, 200);
        }
        const tree = await listVolumeFiles(files, null);
        const visible = rankFileNameMatches(denier ? tree.filter((f) => !denier.isDenied(f.path)) : tree, query, limit);
        return c.json({ query, ref, content_search: false, results: visible.map((f) => ({ path: f.path })) }, 200);
      } catch (error) {
        logger.warn('[projects] file search unavailable', { projectId, error: error instanceof Error ? error.message : String(error) });
        return c.json({ query, ref, content_search: contentSearch, results: [] }, 200);
      }
    }

    try {
      const gitProject = await withProjectGitAuth(loaded.row);
      const readRef = await sessionReadRef(gitProject, ref);
      // Visibility isolation: never surface (path or content) a scoped-out
      // agent/skill in search results, at the head's paths and at the searched
      // version's. One memo check when nothing is scoped.
      const denier = await resourceDenierAtRef({
        userId: loaded.userId,
        accountId: loaded.row.accountId,
        projectId,
        actingTokenId: (c.get('iamTokenId') as string | undefined) ?? undefined,
        row: loaded.row,
      }, ref);
      if (contentSearch) {
        // git-only: the store is git (the flag is off, or `ref` names a git commit); a served workspace searches its volume above.
        const matches = await grepRepoFiles(gitProject, query, readRef, limit);
        const results = denier ? matches.filter((m) => !denier.isDenied(m.path)) : matches;
        return c.json({ query, ref, content_search: true, results }, 200);
      }
      // git-only: the store is git (the flag is off, or `ref` names a git commit); a served workspace searches its volume above.
      const files = await searchRepoFileNames(gitProject, query, readRef, limit);
      const visible = denier ? files.filter((f) => !denier.isDenied(f.path)) : files;
      return c.json({
        query,
        ref,
        content_search: false,
        results: visible.map((f) => ({ path: f.path })),
      }, 200);
    } catch (error) {
      console.warn('[projects] file search unavailable', {
        projectId,
        error: error instanceof Error ? error.message : String(error),
      });
      return c.json({ query, ref, content_search: contentSearch, results: [] }, 200);
    }
  },
  );

  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/files/content',
      tags: ['files'],
      summary: 'Read a file from the project repository',
      ...auth,
        request: {
          params: z.object({ workspaceId: z.string() }),
          query: z.object({}).passthrough(),
        },
      responses: {
          200: json(
            z.object({
              path: z.string().openapi({ description: 'The `path` as sent.' }),
              ref: z.string(),
              content: z.string().openapi({ description: 'The file as UTF-8 text. Read `files/raw` for exact bytes.' }),
              revision: z.string().openapi({ description: 'The blob SHA-1. Send as `expected_revision` to commit an edit.' }),
            }),
            'The file as text',
          ),
          ...errors(400, 404, 413),
      },
    }),
    async (c) => {
    const projectId = workspaceIdParam(c);
    const path = normalizeString(c.req.query('path'));
    if (!path) return c.json({ error: 'path query param is required' }, 400);
    const treePath = repoFilePath(path);
    if (!treePath) return c.json({ error: 'File not found' }, 404);
    const loaded = await loadProjectForUser(c, projectId, 'read');
    if (!loaded) return c.json({ error: 'Not found' }, 404);
    await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_FILE_READ);

    // Visibility isolation: a scoped-out member can't read the raw file of an
    // agent/skill they aren't granted — return the same 404 as a missing file so
    // the path isn't even confirmed to exist.
    // The paths are the head's and those of the version read (`ref`): a file moved since is denied there too.
    // On a config volume the version read is the one the store serves.
    const ref = c.req.query('ref') || loaded.row.defaultBranch;
    const store = await fileStoreFor(loaded.row, c.req.query('ref') || undefined);
    const denier = await resourceDenierAtRef(denierContext(c, loaded, projectId), servedVersion(store, ref));
    if (denier?.isDenied(treePath)) return c.json({ error: 'File not found' }, 404);

    if (store.kind !== 'git') {
      try {
        const files = volumeFilesOf(store, ref);
        const bytes = Buffer.from(await files.source.readFileBytes(treePath, { at: files.at }));
        const revision = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
        return c.json({ path, ref, content: bytes.toString('utf8'), revision }, 200);
      } catch (error) {
        rethrowDatabaseError(error);
        const unavailable = volumeUnavailable(c, projectId, error);
        if (unavailable) return unavailable as never;
        const failed = volumeReadFailure(error);
        return c.json({ error: failed.error }, failed.status);
      }
    }
    try {
      const gitProject = await withProjectGitAuth(loaded.row);
      // git-only: the store is git (the flag is off, or `ref` names a git commit); a served workspace reads its volume above.
      const bytes = await readRepoFileBytes(gitProject, treePath, await sessionReadRef(gitProject, ref), { freshOnMiss: true });
      const revision = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
      return c.json({ path, ref, content: bytes.toString('utf8'), revision }, 200);
    } catch (error) {
      if (isGitRefNotFoundError(error)) return c.json({ error: 'ref not found' }, 404);
      if (isRepoContentTooLargeError(error)) return c.json({ error: error.message }, 413);
      // `readRepoFile` converts a `git show` "path does not exist" failure into a
      // typed `RepoFileNotFoundError` (message: `file not found in repository at
      // '<ref>:<path>'`), which the `isMissingGitPathError` regex below does NOT
      // match — without this branch the typed error leaked as an uncaught 500
      // (Better Stack pattern `5b40ec1a…`). Keep `isMissingGitPathError` as a
      // backstop for genuine `GitOperationError`s carrying the raw `fatal: path
      // … does not exist in …` message from callers that bypass `readRepoFile`.
      if (isRepoFileNotFoundError(error) || isMissingGitPathError(error)) {
        return c.json({ error: 'File not found' }, 404);
      }
      throw error;
    }
  },
  );

  // GET /v1/projects/:projectId/files/raw?path=...&ref=...
  // Streams a file's exact bytes. `/files/content` captures `git show` stdout as
  // a UTF-8 string, which corrupts every byte that is not valid UTF-8, so the
  // file previews (and downloads) on the project files page had no honest way to
  // read a PNG, PDF or DOCX. The response is always bytes; the client classifies
  // text vs binary (the same NUL-byte heuristic the sandbox daemon uses).

  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/files/raw',
      tags: ['files'],
      summary: 'Read a file\u2019s raw bytes from the project repository',
      ...auth,
        request: {
          params: z.object({ workspaceId: z.string() }),
          query: z.object({}).passthrough(),
        },
      responses: {
          200: { description: 'Raw file bytes', content: { 'application/octet-stream': { schema: z.any() } } },
          ...errors(400, 404),
      },
    }),
    async (c) => {
    const projectId = workspaceIdParam(c);
    const path = normalizeString(c.req.query('path'));
    if (!path) return c.json({ error: 'path query param is required' }, 400);
    const treePath = repoFilePath(path);
    if (!treePath) return c.json({ error: 'File not found' }, 404);
    const loaded = await loadProjectForUser(c, projectId, 'read');
    if (!loaded) return c.json({ error: 'Not found' }, 404);
    await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_FILE_READ);

    // Visibility isolation: a scoped-out member can't read the raw bytes of an
    // agent/skill they aren't granted — the same 404 as a missing file, so the
    // path isn't even confirmed to exist. Mirrors files/content (above).
    // The paths are the head's and those of the version read (`ref`): a file moved since is denied there too.
    // On a config volume the version read is the one the store serves.
    const ref = c.req.query('ref') || loaded.row.defaultBranch;
    const store = await fileStoreFor(loaded.row, c.req.query('ref') || undefined);
    const denier = await resourceDenierAtRef(denierContext(c, loaded, projectId), servedVersion(store, ref));
    if (denier?.isDenied(treePath)) return c.json({ error: 'File not found' }, 404);

    if (store.kind !== 'git') {
      try {
        const files = volumeFilesOf(store, ref);
        const bytes = await files.source.readFileBytes(treePath, { at: files.at });
        return new Response(new Uint8Array(bytes), { status: 200, headers: { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store' } });
      } catch (error) {
        rethrowDatabaseError(error);
        const unavailable = volumeUnavailable(c, projectId, error);
        if (unavailable) return unavailable as never;
        const failed = volumeReadFailure(error);
        return c.json({ error: failed.error }, failed.status);
      }
    }
    try {
      const gitProject = await withProjectGitAuth(loaded.row);
      // git-only: the store is git (the flag is off, or `ref` names a git commit); a served workspace reads its volume above.
      const bytes = await readRepoFileBytes(gitProject, treePath, await sessionReadRef(gitProject, ref), { freshOnMiss: true });
      return new Response(new Uint8Array(bytes), {
        status: 200,
        headers: {
          'Content-Type': 'application/octet-stream',
          'Cache-Control': 'no-store',
        },
      });
    } catch (error) {
      if (isGitRefNotFoundError(error)) return c.json({ error: 'ref not found' }, 404);
      if (isRepoContentTooLargeError(error)) return c.json({ error: error.message }, 413);
      if (isRepoFileNotFoundError(error) || isMissingGitPathError(error)) {
        return c.json({ error: 'File not found' }, 404);
      }
      throw error;
    }
  },
  );

  // GET /v1/projects/:projectId/files/history?path=...&ref=...&limit=...&skip=...

  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/files/history',
      tags: ['files'],
      summary: 'List the commit history of a file',
      ...auth,
        request: {
          params: z.object({ workspaceId: z.string() }),
          query: z.object({}).passthrough(),
        },
      responses: {
          200: json(
            z.object({
              path: z.string(),
              ref: z.string(),
              commits: z.array(CommitSchema),
              hasMore: z.boolean(),
              source: FileSourceSchema,
            }),
            'File history',
          ),
          ...errors(400, 404),
      },
    }),
    async (c) => {
    const projectId = workspaceIdParam(c);
    const path = normalizeString(c.req.query('path'));
    if (!path) return c.json({ error: 'path query param is required' }, 400);
    const treePath = repoFilePath(path);
    if (!treePath) return c.json({ error: 'File not found' }, 404);
    const loaded = await loadProjectForUser(c, projectId, 'read');
    if (!loaded) return c.json({ error: 'Not found' }, 404);
    await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_FILE_READ);

    // Visibility isolation: a scoped-out member can't read the commit history of
    // an agent/skill they aren't granted — return the same 404 as a missing file
    // so the path isn't confirmed to exist. Mirrors files/content (above).
    // See F-5 (weekly pentest run #4). `git log -- <folder>` lists every commit
    // under the folder, so a folder that holds a hidden file is refused too.
    // The paths are the head's and those of the version read (`ref`): a file moved since is denied there too.
    // On a config volume the version read is the one the store serves.
    const ref = c.req.query('ref') || loaded.row.defaultBranch;
    const store = await fileStoreFor(loaded.row, c.req.query('ref') || undefined);
    const denier = await resourceDenierAtRef(denierContext(c, loaded, projectId), servedVersion(store, ref));
    if (denier?.containsDenied(treePath)) return c.json({ error: 'File not found' }, 404);

    const limit = Number(c.req.query('limit') || '50');
    const skip = Number(c.req.query('skip') || '0');
    if (store.kind !== 'git') {
      try {
        const result = await volumePathHistory(volumeFilesOf(store, ref), projectId, treePath, { limit, skip });
        return c.json({ path, ref, ...result, source: fileStoreSource(store) }, 200);
      } catch (error) {
        rethrowDatabaseError(error);
        if (error instanceof ConfigVersionInvalidError) return c.json({ error: 'ref not found' }, 404);
        const unavailable = volumeUnavailable(c, projectId, error);
        if (unavailable) return unavailable as never;
        return c.json({ error: error instanceof Error ? error.message : 'Failed to load history' }, 400);
      }
    }
    try {
      const gitProject = await withProjectGitAuth(loaded.row);
      // git-only: the store is git (the flag is off, or `ref` names a git commit); a served workspace reads the path index above.
      const result = await getFileHistory(gitProject, treePath, { ref: await sessionReadRef(gitProject, ref), limit, skip });
      return c.json({ path, ref, ...result, source: fileStoreSource(store) }, 200);
    } catch (error) {
      rethrowDatabaseError(error);
      const message = error instanceof Error ? error.message : 'Failed to load history';
      return c.json({ error: message }, 400);
    }
  },
  );

  // GET /v1/projects/:projectId/branches?q=...&limit=...&include_session_branches=...
  //
  // A project's remote can carry thousands of session branches — each is
  // named after its session's UUID, and the box pushes it with the session's
  // first publish. Session create pushed one for every session until
  // 2026-10-30, so older projects carry one per session. The response is capped (default 500, the default
  // branch always kept). Session branches stay in by default — the Files
  // version selector and the change-request head picker list them on purpose —
  // and `include_session_branches=false` drops them for a default-branch picker.

  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/branches',
      tags: ['files'],
      summary: 'List repository branches',
      ...auth,
        request: {
          params: z.object({ workspaceId: z.string() }),
          query: z.object({
            q: z.string().optional(),
            limit: z.coerce.number().int().min(1).max(BRANCH_LIST_MAX_LIMIT).optional(),
            // Not z.coerce.boolean(): Boolean('false') is true.
            include_session_branches: z.enum(['true', 'false']).optional(),
          }),
        },
      responses: {
          200: json(z.any(), 'OK'),
          ...errors(404),
      },
    }),
    async (c) => {
    const projectId = workspaceIdParam(c);
    const loaded = await loadProjectForUser(c, projectId, 'read');
    if (!loaded) return c.json({ error: 'Not found' }, 404);
    await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_GITOPS_READ);

    const query = c.req.valid('query');
    try {
      const includeSessionBranches = query.include_session_branches !== 'false';
      // Only the web's Files and Git views send `include_session_branches=false`;
      // they may show a listing up to 5 min old (`branch-list-cache.ts`). Every
      // caller that omits it (CLIs, sandboxes, the change-request picker) keeps
      // reading the upstream live.
      const listed = await listBranches(await withProjectGitAuth(loaded.row), {
        allowRecent: !includeSessionBranches,
      });
      // Only the session branches of sessions whose work the caller reads: a
      // non-manager's they may open, a manager's outside hidden private channels.
      const view = await projectReadView(c, loaded);
      const visibleSessions = includeSessionBranches
        ? await view.visibleSessionIds(listed.filter((b) => isSessionBranchName(b.name)).map((b) => b.name))
        : new Set<string>();
      const allBranches = listed.filter((b) => b.is_default || !isSessionBranchName(b.name) || visibleSessions.has(b.name));
      const branches = filterBranchesForResponse(allBranches, {
        q: query.q,
        limit: query.limit,
        includeSessionBranches,
      });
      return c.json({
        default_branch: loaded.row.defaultBranch,
        // A session branch is named by its session id: say which session it is.
        branches: await withSessionLabels(projectId, branches, {
          userId: loaded.userId,
          openableSessionIds: view.openableSessionIds,
        }),
      }, 200);
    } catch (error) {
      console.warn('[projects] branch listing unavailable', {
        projectId,
        error: error instanceof Error ? error.message : String(error),
      });
      c.header('X-Kortix-Repo-Status', 'unavailable');
      return c.json({ default_branch: loaded.row.defaultBranch, branches: [] }, 200);
    }
  },
  );

  // GET /v1/projects/:projectId/commits?ref=...&path=...&limit=...&skip=...

  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/commits',
      tags: ['files'],
      summary: 'List repository commits',
      ...auth,
        request: {
          params: z.object({ workspaceId: z.string() }),
          query: z.object({}).passthrough(),
        },
      responses: {
          200: json(z.object({ commits: z.array(CommitSchema), hasMore: z.boolean(), ref: z.string(), path: z.string().nullable(), source: FileSourceSchema }), 'Commits'),
          ...errors(400, 404),
      },
    }),
    async (c) => {
    const projectId = workspaceIdParam(c);
    const loaded = await loadProjectForUser(c, projectId, 'read');
    if (!loaded) return c.json({ error: 'Not found' }, 404);
    await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_GITOPS_READ);

    const ref = c.req.query('ref') || loaded.row.defaultBranch;
    if (!(await (await projectReadView(c, loaded)).refsVisible(ref))) return c.json({ error: 'Not found' }, 404);
    const path = normalizeString(c.req.query('path'));
    const limit = Number(c.req.query('limit') || '50');
    const skip = Number(c.req.query('skip') || '0');
    const store = await fileStoreFor(loaded.row, c.req.query('ref') || undefined);
    const treePath = normalizeTreePath(path ?? null);
    // A path's history answers as files/history: a path that is, or holds, an agent or skill file outside the caller's scope is a missing file.
    // Without a path the answer is the commit list, which names no file.
    if (treePath && (await resourceDenierAtRef(denierContext(c, loaded, projectId), servedVersion(store, ref)))?.containsDenied(treePath)) return c.json({ error: 'File not found' }, 404);
    if (store.kind !== 'git') {
      try {
        const files = volumeFilesOf(store, ref);
        const result = treePath
          ? await volumePathHistory(files, projectId, treePath, { limit, skip })
          : await listVolumeVersions(files, projectId, { limit, skip });
        return c.json({ ref, path: path ?? null, ...result, source: fileStoreSource(store) }, 200);
      } catch (error) {
        rethrowDatabaseError(error);
        if (error instanceof ConfigVersionInvalidError) return c.json({ error: 'ref not found' }, 404);
        const unavailable = volumeUnavailable(c, projectId, error);
        if (unavailable) return unavailable as never;
        return c.json({ error: error instanceof Error ? error.message : 'Failed to load commits' }, 400);
      }
    }
    try {
      const gitProject = await withProjectGitAuth(loaded.row);
      const result = await listCommits(gitProject, { ref: await sessionReadRef(gitProject, ref), path, limit, skip });
      return c.json({ ref, path: path ?? null, ...result, source: fileStoreSource(store) }, 200);
    } catch (error) {
      rethrowDatabaseError(error);
      const message = error instanceof Error ? error.message : 'Failed to load commits';
      return c.json({ error: message }, 400);
    }
  },
  );

  // GET /v1/projects/:projectId/commits/:sha

  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/commits/{sha}',
      tags: ['files'],
      summary: 'Get a repository commit',
      ...auth,
        request: {
          params: z.object({ workspaceId: z.string(), sha: z.string() }),
        },
      responses: {
          200: json(z.any(), 'OK'),
          ...errors(400, 404),
      },
    }),
    async (c) => {
    const projectId = workspaceIdParam(c);
    const sha = c.req.param('sha');
    const loaded = await loadProjectForUser(c, projectId, 'read');
    if (!loaded) return c.json({ error: 'Not found' }, 404);
    await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_GITOPS_READ);

    // `sha` resolves any git ref, a session branch name included.
    if (!(await (await projectReadView(c, loaded)).refsVisible(sha))) return c.json({ error: 'Commit not found' }, 404);
    if (VOLUME_VERSION_ID.test(sha)) {
      try {
        const files = volumeFilesOf(await fileStoreFor(loaded.row, sha) as Exclude<FileStore, { kind: 'git' }>, sha);
        // An agent or skill file outside the caller's scope is left out before any read,
        // at the head's paths and at those of the version and the one before it.
        const denier = await resourceDenierAtRef(denierContext(c, loaded, projectId), async () => [sha, await volumeVersionParent(files.cv, sha)]);
        return c.json(await volumeCommitDetail(files.cv, projectId, sha, { visible: denier ? (p) => !denier.isDenied(p) : undefined }), 200);
      } catch (error) {
        rethrowDatabaseError(error);
        if (error instanceof ConfigVersionInvalidError) return c.json({ error: 'Commit not found' }, 404);
        const unavailable = volumeUnavailable(c, projectId, error);
        if (unavailable) return unavailable as never;
        return c.json({ error: error instanceof Error ? error.message : 'Failed to load commit' }, 400);
      }
    }
    try {
      const commit = await getCommit(await withProjectGitAuth(loaded.row), sha);
      if (!commit) return c.json({ error: 'Commit not found' }, 404);
      // An agent or skill file outside the caller's scope is left out, under its new or its old name,
      // at the head's paths and at those of the commit and its first parent.
      const denier = await resourceDenierAtRef(denierContext(c, loaded, projectId), async () => [sha, commit.parents[0]]);
      if (!denier) return c.json(commit, 200);
      return c.json({ ...commit, files: commit.files.filter((f) => !denier.isDenied(f.path) && !(f.old_path && denier.isDenied(f.old_path))) }, 200);
    } catch (error) {
      rethrowDatabaseError(error);
      const message = error instanceof Error ? error.message : 'Failed to load commit';
      return c.json({ error: message }, 400);
    }
  },
  );

  // GET /v1/projects/:projectId/commits/:sha/diff?path=...

  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/commits/{sha}/diff',
      tags: ['files'],
      summary: 'Get the diff of a commit',
      ...auth,
        request: {
          params: z.object({ workspaceId: z.string(), sha: z.string() }),
          query: z.object({}).passthrough(),
        },
      responses: {
          200: json(z.any(), 'OK'),
          ...errors(400, 404, 413),
      },
    }),
    async (c) => {
    const projectId = workspaceIdParam(c);
    const sha = c.req.param('sha');
    const path = normalizeString(c.req.query('path'));
    const loaded = await loadProjectForUser(c, projectId, 'read');
    if (!loaded) return c.json({ error: 'Not found' }, 404);
    await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_GITOPS_READ);

    if (!(await (await projectReadView(c, loaded)).refsVisible(sha))) return c.json({ error: 'Not found' }, 404);
    if (VOLUME_VERSION_ID.test(sha)) {
      const treePath = normalizeTreePath(path ?? null);
      try {
        const files = volumeFilesOf(await fileStoreFor(loaded.row, sha) as Exclude<FileStore, { kind: 'git' }>, sha);
        // An agent or skill file outside the caller's scope is left out before any read, at the head's paths and at those
        // of the version and the one before it; a `path` that is, or holds, one answers as files/history.
        const denier = await resourceDenierAtRef(denierContext(c, loaded, projectId), async () => [sha, await volumeVersionParent(files.cv, sha)]);
        if (treePath && denier?.containsDenied(treePath)) return c.json({ error: 'File not found' }, 404);
        const diff = await volumeCommitDiff(files.cv, projectId, sha, treePath, { visible: denier ? (p) => !denier.isDenied(p) : undefined });
        return c.json({ path: path ?? null, ...diff }, 200);
      } catch (error) {
        rethrowDatabaseError(error);
        if (error instanceof ConfigVersionInvalidError) return c.json({ error: 'Not found' }, 404);
        if (error instanceof VolumeDiffTooLargeError) return c.json({ error: error.message }, 413);
        const unavailable = volumeUnavailable(c, projectId, error);
        if (unavailable) return unavailable as never;
        return c.json({ error: error instanceof Error ? error.message : 'Failed to load diff' }, 400);
      }
    }
    try {
      const gitProject = await withProjectGitAuth(loaded.row);
      // As on the volume: a `path` that is, or holds, an agent or skill file outside the caller's scope answers as files/history,
      // and the patch leaves those files out. The paths are the head's and those of the commit and its first parent.
      const denier = await resourceDenierAtRef(denierContext(c, loaded, projectId), async () => [sha, (await commitParents(gitProject, sha))[0]]);
      if (path && denier?.containsDenied(path)) return c.json({ error: 'File not found' }, 404);
      const diff = await getCommitDiff(gitProject, sha, { path, ...(denier ? { hide: denier } : {}) });
      return c.json({ path: path ?? null, ...diff }, 200);
    } catch (error) {
      rethrowDatabaseError(error);
      if (error instanceof CommitDiffTooLargeError) return c.json({ error: error.message }, 413);
      const message = error instanceof Error ? error.message : 'Failed to load diff';
      return c.json({ error: message }, 400);
    }
  },
  );

  // GET /v1/projects/:projectId/version-diff?from=<ref>&into=<ref>
  // Lightweight preview used by the "Open change request" dialog so the user
  // can see whether there's anything to merge BEFORE creating the CR. Returns
  // a summary (no patch body) so the dialog can show "X files changed, +Y -Z"
  // live and gate the submit button.

  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/version-diff',
      tags: ['files'],
      summary: 'Compare two repository versions',
      ...auth,
        request: {
          params: z.object({ workspaceId: z.string() }),
          query: z.object({}).passthrough(),
        },
      responses: {
          200: json(z.any(), 'OK'),
          ...errors(400, 404),
      },
    }),
    async (c) => {
    const projectId = workspaceIdParam(c);
    const fromRef = normalizeString(c.req.query('from') ?? c.req.query('head'));
    const intoRef = normalizeString(c.req.query('into') ?? c.req.query('base'));
    if (!fromRef || !intoRef) {
      return c.json({ error: 'from and into query params are required' }, 400);
    }
    const loaded = await loadProjectForUser(c, projectId, 'read');
    if (!loaded) return c.json({ error: 'Not found' }, 404);
    await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_GITOPS_READ);
    if (!(await (await projectReadView(c, loaded)).refsVisible(fromRef, intoRef))) {
      return c.json({ error: 'Not found' }, 404);
    }

    if (fromRef === intoRef) {
      return c.json({
        from: fromRef,
        into: intoRef,
        from_sha: null,
        into_sha: null,
        merge_base: null,
        files_changed: 0,
        additions: 0,
        deletions: 0,
        is_up_to_date: true,
        is_same_ref: true,
      }, 200);
    }

    const [intoStore, fromStore] = await Promise.all([fileStoreFor(loaded.row, intoRef), fileStoreFor(loaded.row, fromRef)]);
    if (intoStore.kind !== 'git' || fromStore.kind !== 'git') {
      if (intoStore.kind === 'git' || fromStore.kind === 'git') {
        return c.json({ error: 'Compare two config volume versions, or two git refs: not one of each' }, 400);
      }
      try {
        const into = volumeFilesOf(intoStore, intoRef);
        const from = volumeFilesOf(fromStore, fromRef);
        // An agent or skill file outside the caller's scope is left out before any read, and from every count,
        // at the head's paths and at those of both versions.
        const denier = await resourceDenierAtRef(denierContext(c, loaded, projectId), async () => [into.at, from.at]);
        // A config volume's history is one line: the two versions are compared directly, with no merge base.
        const diff = from.at === into.at
          ? { files_changed: 0, additions: 0, deletions: 0 }
          : await volumeVersionDiff(into.cv, projectId, into.at, from.at, { visible: denier ? (p) => !denier.isDenied(p) : undefined });
        return c.json({
          from: fromRef,
          into: intoRef,
          from_sha: from.at,
          into_sha: into.at,
          merge_base: null,
          ...diff,
          is_up_to_date: from.at === into.at,
          is_same_ref: false,
        }, 200);
      } catch (error) {
        rethrowDatabaseError(error);
        if (error instanceof ConfigVersionInvalidError) return c.json({ error: 'Not found' }, 404);
        const unavailable = volumeUnavailable(c, projectId, error);
        if (unavailable) return unavailable as never;
        return c.json({ error: error instanceof Error ? error.message : 'Failed to compute diff preview' }, 400);
      }
    }

    try {
      const gitProject = await withProjectGitAuth(loaded.row);
      // An unpublished session diffs as its base (`sessionReadRef`).
      const [intoRead, fromRead] = await Promise.all([
        sessionReadRef(gitProject, intoRef),
        sessionReadRef(gitProject, fromRef),
      ]);
      const diff = await getBranchDiff(gitProject, intoRead, fromRead);
      // As on the volume: an agent or skill file outside the caller's scope is left out of every count,
      // at the head's paths and at those of both versions and their merge base.
      const denier = await resourceDenierAtRef(denierContext(c, loaded, projectId), async () => [fromRead, intoRead, diff.merge_base]);
      const visible = denier ? diff.files.filter((f) => !denier.isDenied(f.path) && !(f.old_path && denier.isDenied(f.old_path))) : null;
      return c.json({
        from: fromRef,
        into: intoRef,
        from_sha: diff.head_sha,
        into_sha: diff.base_sha,
        merge_base: diff.merge_base,
        files_changed: visible ? visible.length : diff.files_changed,
        additions: visible ? visible.reduce((sum, f) => sum + f.additions, 0) : diff.additions,
        deletions: visible ? visible.reduce((sum, f) => sum + f.deletions, 0) : diff.deletions,
        is_up_to_date: diff.head_sha === diff.base_sha,
        is_same_ref: false,
      }, 200);
    } catch (error) {
      rethrowDatabaseError(error);
      return c.json({
        error: error instanceof Error ? error.message : 'Failed to compute diff preview',
      }, 400);
    }
  },
  );
}
