/**
 * The config volume of a workspace (Config Volume Plan P3.1): one Platinum
 * block volume per project, named `kc-<project id>`, that holds the
 * workspace's config. A save is ONE Platinum commit: one version, with who it
 * was for and why.
 *
 * The model:
 * - Reads take the head from Postgres (`config_volumes.head_version_id`) and
 *   call Platinum only for content. While the row has a head, a read never
 *   asks Platinum for it. A row with no head (abnormal: a new volume always
 *   has its creation commit) makes a read name no version, and Platinum
 *   serves its own head.
 * - Writes (save, restore) first reconcile: read the row, then Platinum's
 *   head, and move Postgres to Platinum's head when they differ. A save's
 *   `base` is checked against that head. A save that landed while its head
 *   record failed is healed by the next write: one that carries the old
 *   `base` answers `head_moved`; one without a base applies on top.
 * - A save that landed answers `applied` only after Postgres serves it.
 *
 * Platinum's contract of plan task P2.3, which a save needs:
 * - A save with a `base` sends it as `base_id` on the upload plan and the
 *   commit, so the check is atomic at Platinum. A Platinum that does not echo
 *   `base_id` fails the save closed ({@link ConfigBaseUnsupportedError}).
 * - A save with `removes` sends them in the same plan: one commit. A
 *   Platinum without removals fails it ({@link ConfigRemovesUnsupportedError}).
 *
 * Limits until Platinum ships plan task P2.2:
 * - Retention (P2.2): a volume created before P2.2 is live keeps Platinum's
 *   default history (the newest 50 commits and every commit of the last 7
 *   days, thinned to one per 10 minutes once older than an hour). When P2.2
 *   is live, {@link CONFIG_VOLUME_CREATE} sets never-expire on new volumes,
 *   and every older volume needs a PATCH to it.
 *
 * Nothing calls this module in production yet: the volume `ConfigSource`
 * (P3.4), the import (P3.2) and the cache (P3.3) build on it, behind the
 * `config_volume` flag. It checks no flag itself. Every Platinum call goes
 * through drives/volumes.ts, in the volume's own region. The first open
 * addresses the volume by name; every later call addresses it by its id.
 * The volume is `unfenced` (no drive row holds it, so the drive write fence
 * does not apply).
 */
import type { ConfigAuthor, ConfigVersion } from '@kortix/api-contract';
import { createHash } from 'node:crypto';
import { eq } from 'drizzle-orm';
import {
  DriveHeadMovedError,
  DriveStorageError,
  cancelVolumeUpload,
  commitVolumeUpload,
  deleteDriveVolume,
  getDriveVolume,
  getVolumeCommit,
  listVolumeCommits,
  listVolumeFilesPage,
  openDriveVolume,
  parseVolumeWriteCommit,
  planVolumeUpload,
  putVolumeUploadBlock,
  readVolumeFile,
  restoreVolume,
  statVolumeFile,
  type DriveVolume,
  type VolumeAttribution,
  type VolumeEntry,
  type VolumeCommit,
  type VolumeType,
  type VolumeWriteCommit,
  volumeCommitChangedPaths,
} from '../../drives/volumes';
import { logger } from '../../lib/logger';
import { resolveProjectSandboxRegion } from '../../platform/services/sandbox-region';
import { db } from '../../shared/db';
import { errorSqlstate } from '../../shared/error-cause';
import { projectsView } from '../../workspaces/rows';
import { ConfigPathInvalidError, ConfigVersionInvalidError, type ConfigTreeEntry, type ConfigWrite, type ConfigWriteResult } from '../config-source/types';
import { RepoFileNotFoundError } from '../git/files';
import { normalizeTreePath } from '../git/mirror';
import { authorKindOf, configAttribution, plainAttribution } from './attribution';
import { hasVersionPaths, recordVersionPaths, versionRecords } from './paths';
import { findConfigVolumeRow, insertConfigVolumeRow, moveConfigVolumeHead, type ConfigVolumeRow } from './rows';

export { authorKindOf, configAttribution } from './attribution';

/**
 * What a new config volume is created with. A block volume: every save is a
 * commit, so each one is a version. The never-expire retention setting goes
 * here when Platinum serves it (plan task P2.2).
 */
const CONFIG_VOLUME_CREATE: { type: VolumeType } = { type: 'block' };

/** Block PUTs in flight per save, as `writeVolumeFiles`. */
const BLOCK_CONCURRENCY = 8;
const BLOCK_BYTES = 1024 * 1024;

/** Waits before each retry of a read Platinum answered `409 index_pending` (the commit's file index is still being built). */
const INDEX_PENDING_WAITS_MS = [250, 500, 1_000, 2_000, 4_000];

/** Tries of the Postgres head update after a save landed. */
const HEAD_RECORD_TRIES = 2;

/**
 * The codes of a save that threw but landed, or will land, at Platinum. The
 * next write reconciles; a caller must not send the save again without a
 * `base`.
 */
export const CONFIG_SAVE_MAY_HAVE_LANDED = {
  queued: 'config_save_queued',
  headNotRecorded: 'config_head_not_recorded',
  unreadable: 'config_save_unreadable',
  /** Platinum answered `merged` to a commit that named `base_id`: its contract says it never does. */
  merged: 'config_save_merged',
  /** A commit with `base_id` whose outcome stayed unknown: every repeated call on the same upload answered 503, or one answered what does not say. */
  unknown: 'config_save_unknown',
} as const;

/** Commit calls of one upload, the first included, before its outcome counts as unknown. */
const COMMIT_CALLS = 3;
/** The wait before each repeated commit call: 0.5 s before the second, 1 s before the third. */
const COMMIT_REPEAT_WAITS_MS = [500, 1_000];

/**
 * A save with `removes` on a Platinum whose upload plan predates removals (its
 * plan answer has no `removes` count). The plan was cancelled; nothing was
 * saved. A remove is never dropped.
 */
export class ConfigRemovesUnsupportedError extends Error {
  readonly code = 'removes_unsupported';
  constructor(readonly removes: string[]) {
    super('The storage service cannot remove files in a config save yet. Nothing changed');
    this.name = 'ConfigRemovesUnsupportedError';
  }
}

/**
 * A save with a `base` on a Platinum whose upload plan does not echo
 * `base_id`: it would not check the base. The plan was cancelled; nothing was
 * saved. A save never lands without its base check.
 */
export class ConfigBaseUnsupportedError extends Error {
  readonly code = 'base_unsupported';
  constructor(readonly base: string) {
    super('The storage service cannot check the base version of a config save yet. Nothing changed');
    this.name = 'ConfigBaseUnsupportedError';
  }
}

/** Platinum's `409 head_moved`: the volume's head is not the save's base, and nothing changed. */
function isHeadMoved(err: unknown): boolean {
  return err instanceof DriveStorageError && err.status === 409 && err.code === 'head_moved';
}

/** One workspace's config volume, as every call here takes it. */
export interface ConfigVolume {
  /** Null: a volume outside any workspace (an operator's, a test's); nothing is recorded in Postgres. */
  projectId: string | null;
  /** Addressed by Platinum's volume id, in its region. */
  volume: DriveVolume;
  /** The version this object serves; null before the volume has one. Writes through this object move it. */
  head: string | null;
}

/** One version of the config, newest first in a listing. */
export interface ConfigVolumeVersion {
  id: string;
  /** ISO 8601. */
  created_at: string;
  /** Who it was for, as the save named it; null when it named none (or Platinum does not store it yet). */
  author: { kind: string; id: string; label: string } | null;
  message: string | null;
}

/** One file of a save, as exact bytes. */
export interface ConfigFileBytes {
  path: string;
  bytes: Uint8Array;
  /** Its permission bits: 0o644 (the default) or 0o755 (executable). */
  mode?: ConfigFileMode;
}

/** The permission bits a config file may have: git's two file modes, `100644` and `100755`. */
export type ConfigFileMode = 0o644 | 0o755;

/** One config file's bytes at most, for every writer (plan decision D4). The tree bound of a save is plan task P4.1. */
export const CONFIG_FILE_MAX_BYTES = 5 * 1024 * 1024;

/** A save named a file over {@link CONFIG_FILE_MAX_BYTES}; nothing was sent. */
export class ConfigFileTooLargeError extends Error {
  constructor(
    readonly paths: string[],
    readonly limitBytes: number,
  ) {
    super(`${paths.length} config file(s) are over the ${limitBytes}-byte limit of one config file: ${paths.slice(0, 5).join(', ')}`);
    this.name = 'ConfigFileTooLargeError';
  }
}

/** `kc-` plus the project id's 32 hex digits. */
export function configVolumeName(projectId: string): string {
  return `kc-${projectId.replace(/-/g, '').toLowerCase()}`;
}

const volumeOf = (row: Pick<ConfigVolumeRow, 'volumeId' | 'region'>): DriveVolume => ({ name: row.volumeId, region: row.region, unfenced: true });

/** Platinum's head of the volume; null when it has none. */
async function platinumHead(volume: DriveVolume): Promise<string | null> {
  return (await getDriveVolume(volume, AbortSignal.timeout(15_000))).head_commit_id ?? null;
}

/** Platinum's head of the config volume, read now; null when it has none. One Platinum call, no Postgres write. */
export async function readLiveConfigHead(cv: ConfigVolume): Promise<string | null> {
  return platinumHead(cv.volume);
}

/**
 * The permission bits of `path` at version `at`, from Platinum's stat (a
 * listing names the mode only from hosts whose gateway sends it); null when
 * the stat names none (`0`). One Platinum call.
 */
export async function statConfigFileMode(cv: ConfigVolume, path: string, at: string): Promise<number | null> {
  const stat = await statVolumeFile(cv.volume, volumePath(path), at);
  const bits = (stat.mode ?? 0) & 0o7777;
  return bits === 0 ? null : bits;
}

/** Open (create when missing) a block volume by name in `region`. */
async function openBlockVolume(name: string, region: string | null): Promise<{ volume: DriveVolume; head: string | null }> {
  const info = await openDriveVolume({ name, region, unfenced: true }, AbortSignal.timeout(30_000), { create: CONFIG_VOLUME_CREATE });
  if (info.type === 'sharedfs') {
    // A shared volume has no commits: no version could be read back.
    throw new DriveStorageError(409, `Volume ${name} is a shared volume, not a block volume`, 'config_volume_not_block');
  }
  return { volume: { name: info.id, region, unfenced: true }, head: info.head_commit_id ?? null };
}

/** A config volume by name, with no workspace row. For an operator or a live check: nothing is recorded in Postgres. */
export async function openConfigVolume(name: string, region: string | null = null): Promise<ConfigVolume> {
  const { volume, head } = await openBlockVolume(name, region);
  return { projectId: null, volume, head };
}

/** The workspace's config volume, or null when it has none yet. Reads Postgres only. */
export async function findConfigVolume(projectId: string): Promise<ConfigVolume | null> {
  const row = await findConfigVolumeRow(projectId);
  return row ? { projectId, volume: volumeOf(row), head: row.headVersionId } : null;
}

/** True when the volume holds no version beyond its creation. False when that cannot be read: keep the volume. */
async function holdsNoVersion(volume: DriveVolume): Promise<boolean> {
  return listVolumeCommits(volume, 2).then(
    (commits) => commits.length <= 1,
    () => false,
  );
}

/**
 * The workspace's config volume, created with its row on first use. Two
 * requests that race both open the same volume (Platinum opens by name, so
 * a retry never makes a second one); the row insert lets one win and the
 * other reads it. The volume lives in the region of the workspace's sessions.
 *
 * When the insert fails, the volume is deleted only when the workspace is
 * gone (Postgres `23503`), no row names the volume, and it holds no version
 * beyond its creation. Any other failure leaves it: the next first use opens
 * it by name.
 */
export async function ensureConfigVolume(projectId: string): Promise<ConfigVolume> {
  const existing = await findConfigVolume(projectId);
  if (existing) return existing;
  const [project] = await db.select({ metadata: projectsView.metadata }).from(projectsView).where(eq(projectsView.projectId, projectId)).limit(1);
  if (!project) throw new Error(`project ${projectId} not found`);
  // A data-boundary project's config stays in the home (EU) region whatever us_region says.
  const region = (await resolveProjectSandboxRegion(projectId, project.metadata ?? null)) ?? null;
  const { volume, head } = await openBlockVolume(configVolumeName(projectId), region);
  let created: ConfigVolumeRow | null;
  try {
    created = await insertConfigVolumeRow({ projectId, volumeId: volume.name, headVersionId: head, region });
  } catch (err) {
    if (errorSqlstate(err) === '23503' && !(await findConfigVolumeRow(projectId)) && (await holdsNoVersion(volume))) {
      await deleteDriveVolume(volume).catch((cause: unknown) => {
        logger.warn(`[config-volume] removing the volume of a vanished workspace failed: ${volume.name}`, { error: String(cause) });
      });
    }
    throw err;
  }
  if (created) return { projectId, volume, head };
  const raced = await findConfigVolume(projectId);
  if (!raced) throw new Error(`config volume row of project ${projectId} vanished after a conflicting insert`);
  return raced;
}

/** The version the API serves for the workspace: the Postgres head. Null when it has no config volume or no version. No Platinum call. */
export async function readConfigHead(projectId: string): Promise<string | null> {
  return (await findConfigVolumeRow(projectId))?.headVersionId ?? null;
}

/**
 * Bring Postgres to Platinum's head: read the row, then Platinum's head (in
 * that order: a head read before the row could be older than the row and
 * move it back), and move the row from its value to Platinum's when they
 * differ. Sets and returns `cv.head`. The write path calls it first.
 */
export async function reconcileConfigHead(cv: ConfigVolume): Promise<string | null> {
  const row = cv.projectId ? await findConfigVolumeRow(cv.projectId) : null;
  const live = await platinumHead(cv.volume);
  if (cv.projectId && row && live && row.headVersionId !== live) {
    logger.info(`[config-volume] ${cv.volume.name}: Postgres head ${row.headVersionId} → Platinum head ${live}`);
    await moveConfigVolumeHead(cv.projectId, row.headVersionId, live);
  }
  cv.head = live;
  if (cv.projectId && live) await fillPathIndex(cv, cv.projectId, live);
  return live;
}

/** Versions per page of the walk back to the newest indexed version, newest first. */
const PATH_FILL_PAGE = 20;
/** Pages one fill walks at most: the newest indexed version is looked for in the newest 200 versions. */
const PATH_FILL_PAGES = 10;
/** Versions one fill records at most (one Platinum diff each), oldest first. */
const PATH_FILL_MAX = 10;

/**
 * Fill the path index for the versions saved after the newest version that
 * has rows, when a write did not record them (a path-index write that failed
 * after its save, another writer's save, a restore). One query when the head
 * has rows (the common case: the write path records its own version), one
 * more when the project has none (its import has not recorded a version yet:
 * nothing is filled). Otherwise it walks the versions back from the head,
 * {@link PATH_FILL_PAGE} per page and at most {@link PATH_FILL_PAGES} pages
 * (one listing and one query each), to the newest version that has rows, and
 * records the oldest {@link PATH_FILL_MAX} after it: per version one Platinum
 * diff, its changed paths by the author and message the version names
 * (`system` when it names none, as production Platinum), at its time. The
 * next reconcile goes on from there. When no version within the walk has
 * rows, nothing is recorded and a warning names the volume: a hole of more
 * than 200 versions is an operator's. Never throws: a failure is logged, and
 * the next reconcile tries again.
 */
async function fillPathIndex(cv: ConfigVolume, projectId: string, head: string): Promise<void> {
  try {
    if ((await versionRecords(projectId, [head])).has(head)) return;
    if (!(await hasVersionPaths(projectId))) return;
    const unindexed: VolumeCommit[] = [];
    let anchored = false;
    let before: string | undefined;
    for (let page = 0; page < PATH_FILL_PAGES && !anchored; page++) {
      const listed = await listVolumeCommits(cv.volume, PATH_FILL_PAGE, before ? { before } : {});
      if (listed.length === 0) break;
      const recorded = await versionRecords(projectId, listed.map((c) => c.id));
      for (const c of listed) {
        if (recorded.has(c.id)) {
          anchored = true;
          break;
        }
        unindexed.push(c);
      }
      before = listed.at(-1)!.id;
    }
    if (!anchored) {
      logger.warn(`[config-volume] ${cv.volume.name}: no version with path rows in the newest ${PATH_FILL_PAGE * PATH_FILL_PAGES}; the path index is not filled`);
      return;
    }
    // The volume's first commit has no parent to diff against (and holds no file).
    const missing = unindexed.filter((c) => c.parent_id !== null).reverse().slice(0, PATH_FILL_MAX);
    for (const c of missing) {
      const paths = await volumeCommitChangedPaths(cv.volume, c.id);
      const said = c.on_behalf_of;
      const author: ConfigAuthor = said ? { kind: authorKindOf(said.kind), id: said.id, label: said.label } : { kind: 'system', id: null, label: 'Kortix' };
      await recordVersionPaths(projectId, c.id, paths, author, c.message ?? '', new Date(c.created_at));
      logger.info(`[config-volume] ${cv.volume.name}: filled the path index of version ${c.id} (${paths.length} paths)`);
    }
  } catch (err) {
    logger.warn(`[config-volume] filling the path index of ${cv.volume.name} failed; the next reconcile tries again`, {
      error: err instanceof Error ? err.name : typeof err,
      code: (err as { code?: unknown } | null)?.code ?? null,
    });
  }
}

/** The volume path of a config path (`agents/a.md` → `/agents/a.md`); throws {@link ConfigPathInvalidError}. */
function volumePath(path: string): string {
  let normalized: string | null;
  try {
    normalized = normalizeTreePath(path);
  } catch {
    normalized = null;
  }
  if (normalized === null) throw new ConfigPathInvalidError(path);
  return `/${normalized}`;
}

/**
 * The volume path of a config path a READ names. It refuses only what can
 * leave the config root: a leading `/` and a `..` segment. A `..` inside a
 * name (`team/v1..2.yaml`) is a name like any other, as git reads it, so a
 * version that holds such a file compiles as it does on git. Throws
 * {@link ConfigPathInvalidError}.
 */
function volumeReadPath(path: string): string {
  const segments = path.split('/').filter((segment) => segment !== '' && segment !== '.');
  if (path.startsWith('/') || segments.length === 0 || segments.includes('..')) throw new ConfigPathInvalidError(path);
  return `/${segments.join('/')}`;
}

/** Run a read, again while Platinum answers `409 index_pending` (right after a commit). An aborted `signal` sends no read again. */
export async function whileIndexPending<T>(read: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  for (const wait of INDEX_PENDING_WAITS_MS) {
    try {
      return await read();
    } catch (err) {
      if (!(err instanceof DriveStorageError && err.code === 'index_pending') || signal?.aborted) throw err;
      await Bun.sleep(wait);
      signal?.throwIfAborted();
    }
  }
  return read();
}

/** Platinum knows no such version of this volume: `404 commit_not_found` (also another volume's id), or a read point it no longer keeps. */
function isUnknownVersion(err: unknown): boolean {
  return err instanceof DriveStorageError && (err.code === 'commit_not_found' || err.code === 'read_point_gone');
}

/** The `ConfigVersionInvalidError` for Platinum's answer `err`, which it keeps as its `cause`. */
function unknownVersionError(at: string, err: unknown): ConfigVersionInvalidError {
  const error = new ConfigVersionInvalidError(at, 'the config volume has no such version');
  error.cause = err;
  return error;
}

/**
 * Platinum said definitively that `version` is not in this volume:
 * `404 commit_not_found`, the cause of a `ConfigVersionInvalidError` thrown
 * here. A version id never changes, so a caller may remember the answer.
 * Every other failure is not: `409 index_pending` right after a commit (also
 * after the retries), 429, 5xx, a timeout, `read_point_gone`, or a workspace
 * with no config volume row yet.
 */
export function isVersionNotInVolume(err: unknown): boolean {
  return err instanceof ConfigVersionInvalidError && err.cause instanceof DriveStorageError && err.cause.code === 'commit_not_found';
}

/**
 * Platinum's answer for a path that is not in the version: `404 path_not_found`.
 * Every other 404 (`volume_not_found`, `not_found` for a route or an org that
 * is switched off, a code a gateway passes through) is a failure, never "absent".
 */
function isMissingPath(err: unknown): boolean {
  return err instanceof DriveStorageError && err.status === 404 && err.code === 'path_not_found';
}

/**
 * One file's exact bytes at `at` (default: the head). Throws `RepoFileNotFoundError` only for Platinum's `path_not_found`,
 * `ConfigVersionInvalidError` for an unknown version. `signal` stops the read (the volume client then throws its `503`).
 */
export async function readConfigFileBytes(cv: ConfigVolume, path: string, opts: { at?: string; signal?: AbortSignal } = {}): Promise<Uint8Array> {
  const at = opts.at ?? cv.head ?? undefined;
  const target = volumeReadPath(path);
  try {
    return new Uint8Array(await whileIndexPending(async () => (await readVolumeFile(cv.volume, target, undefined, at, opts.signal)).arrayBuffer(), opts.signal));
  } catch (err) {
    if (isUnknownVersion(err)) throw unknownVersionError(at ?? 'head', err);
    if (isMissingPath(err)) throw new RepoFileNotFoundError(path, at ?? 'head', err);
    throw err;
  }
}

/**
 * One file's text at `at` (default: the head), decoded as UTF-8. A leading
 * byte order mark stays in the text (as `readRepoFile` keeps it), so the text
 * saves back byte for byte. Bytes that are not valid UTF-8 are replaced
 * (U+FFFD): a caller that needs exact bytes uses
 * {@link readConfigFileBytes} and {@link saveConfigVersionBytes}. Errors as
 * {@link readConfigFileBytes}.
 */
export async function readConfigFile(cv: ConfigVolume, path: string, opts: { at?: string; signal?: AbortSignal } = {}): Promise<string> {
  return new TextDecoder('utf-8', { ignoreBOM: true }).decode(await readConfigFileBytes(cv, path, opts));
}

/**
 * Every file at `at` (default: the head), as config-relative paths in byte
 * order. `prefix` names a folder: `agents` and `agents/` list everything
 * under it; a partial name matches nothing; a file throws Platinum's
 * `409 not_a_directory`. `recursive: false` lists only the folder's own files.
 * Empty when the folder is not there (Platinum's `path_not_found`; any other
 * 404 throws). Throws `ConfigVersionInvalidError` for an unknown version.
 * `signal` stops the listing, as each page's own 60 s timeout does.
 */
export async function readConfigTree(
  cv: ConfigVolume,
  opts: { at?: string; prefix?: string; recursive?: boolean; signal?: AbortSignal } = {},
): Promise<ConfigTreeEntry[]> {
  const at = opts.at ?? cv.head ?? undefined;
  const prefix = opts.prefix?.replace(/\/+$/, '');
  const root = prefix ? volumeReadPath(prefix) : '/';
  const files: ConfigTreeEntry[] = [];
  let cursor: string | undefined;
  try {
    do {
      const pageTimeout = AbortSignal.timeout(60_000);
      const signal = opts.signal ? AbortSignal.any([opts.signal, pageTimeout]) : pageTimeout;
      const page = await whileIndexPending(() => listVolumeFilesPage(cv.volume, root, { recursive: opts.recursive ?? true, cursor, at, signal }), opts.signal);
      for (const e of page.entries as Array<VolumeEntry & { mode?: unknown }>) {
        if (e.type !== 'file') continue;
        // The permission bits, when the listing names them (P3.6: a release keeps the executable bit).
        files.push({ path: e.path.replace(/^\/+/, ''), type: 'file', size: Number(e.size), ...(Number.isInteger(e.mode) ? { mode: (e.mode as number) & 0o777 } : {}) });
      }
      cursor = page.next_cursor ?? undefined;
    } while (cursor);
  } catch (err) {
    if (isUnknownVersion(err)) throw unknownVersionError(at ?? 'head', err);
    if (isMissingPath(err)) return [];
    throw err;
  }
  // Byte order of the UTF-8 paths, as git lists a tree (`localeCompare` would put `B.md` after `a.md`).
  return files.sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
}

/** Versions, newest first: `limit` of them, older than `before` when given. */
export async function listConfigVersions(cv: ConfigVolume, opts: { limit?: number; before?: string } = {}): Promise<ConfigVolumeVersion[]> {
  const commits = await listVolumeCommits(cv.volume, opts.limit ?? 50, opts.before ? { before: opts.before } : {});
  return commits.map((c) => ({ id: c.id, created_at: c.created_at, author: c.on_behalf_of ?? null, message: c.message ?? null }));
}

/** A version as Platinum lists it: its own author, message and time. */
function listedVersion(c: VolumeCommit): ConfigVersion {
  const said = c.on_behalf_of;
  return {
    id: c.id,
    author: said
      ? { kind: authorKindOf(said.kind), id: said.id, label: said.label }
      : { kind: 'system', id: null, label: 'Kortix' },
    message: c.message ?? '',
    created_at: c.created_at,
  };
}

/**
 * Move Postgres from `from` to the head a write landed. Another writer that
 * recorded first is not an error: reconcile. An update that throws on every
 * try throws: the write landed, but the API would still serve the old head.
 */
async function recordHead(cv: ConfigVolume, from: string | null, to: string): Promise<void> {
  cv.head = to;
  if (!cv.projectId) return;
  for (let attempt = 1; ; attempt++) {
    try {
      if (!(await moveConfigVolumeHead(cv.projectId, from, to))) await reconcileConfigHead(cv);
      return;
    } catch (err) {
      if (attempt >= HEAD_RECORD_TRIES) {
        cv.head = from;
        throw new DriveStorageError(
          503,
          `The config save landed on ${cv.volume.name} as ${to}, but recording its head failed; the next save reconciles it`,
          CONFIG_SAVE_MAY_HAVE_LANDED.headNotRecorded,
        );
      }
      logger.warn(`[config-volume] recording head ${to} of ${cv.volume.name} failed; trying again`, { error: err instanceof Error ? err.message : String(err) });
    }
  }
}

interface PlannedFile {
  path: string;
  bytes: Uint8Array<ArrayBuffer>;
  size: number;
  blocks: string[];
  mode?: ConfigFileMode;
}

function planFiles(files: ConfigFileBytes[], blocks: Map<string, Uint8Array<ArrayBuffer>>): PlannedFile[] {
  const over = files.filter((f) => f.bytes.byteLength > CONFIG_FILE_MAX_BYTES).map((f) => f.path);
  if (over.length) throw new ConfigFileTooLargeError(over, CONFIG_FILE_MAX_BYTES);
  const badMode = files.find((f) => f.mode !== undefined && f.mode !== 0o644 && f.mode !== 0o755);
  if (badMode) throw new Error(`A config file's mode is 0o644 or 0o755, not 0o${badMode.mode!.toString(8)} (${badMode.path})`);
  return files.map((f) => {
    const bytes = new Uint8Array(f.bytes);
    const shas: string[] = [];
    for (let off = 0; off < bytes.byteLength; off += BLOCK_BYTES) {
      const block = bytes.subarray(off, Math.min(bytes.byteLength, off + BLOCK_BYTES));
      const sha = createHash('sha256').update(block).digest('hex');
      blocks.set(sha, block);
      shas.push(sha);
    }
    return { path: volumePath(f.path), bytes, size: bytes.byteLength, blocks: shas, ...(f.mode !== undefined ? { mode: f.mode } : {}) };
  });
}

/** A commit call whose outcome the client cannot know: a `503`, or the `404 upload not found` its retry answers after a 503. */
function isUnknownOutcome(err: unknown): boolean {
  return err instanceof DriveStorageError && (err.status === 503 || (err.status === 404 && err.code !== 'volume_not_found'));
}

/** What one upload saves: the files, the volume paths to remove, and the commit it must land on (`base_id`). */
interface StagedSave {
  files: PlannedFile[];
  removes: string[];
  base?: string;
}

/**
 * Plan the upload and send the blocks storage lacks; answers the upload id.
 * `on_behalf_of` and `message` ride in the plan, as Platinum PR #3899
 * defines (production ignores both until it ships). `removes` and `base_id`
 * ride in the plan when the save has them (plan task P2.3):
 * - a plan answer with no `removes` count (a Platinum that predates removals)
 *   is cancelled and throws {@link ConfigRemovesUnsupportedError};
 * - a plan answer that does not echo `base_id` (a Platinum that would not
 *   check it) is cancelled and throws {@link ConfigBaseUnsupportedError};
 * - `409 head_moved` (the head is not `base_id`; nothing staged) throws;
 * - `404 commit_not_found` (no commit of the volume is `base_id`) throws
 *   `ConfigVersionInvalidError` naming the base.
 * A plan Platinum answers 400 is sent once more with the plainest
 * attribution (a rule attribution.ts does not know yet must not fail the
 * save). A failed block cancels the upload: an open upload holds one of the
 * org's few upload slots until it lapses.
 */
async function stageUpload(
  cv: ConfigVolume,
  save: StagedSave,
  blocks: Map<string, Uint8Array<ArrayBuffer>>,
  said: VolumeAttribution,
): Promise<string> {
  const body = (s: VolumeAttribution) => ({
    files: save.files.map((f) => ({ path: f.path, size: f.size, blocks: f.blocks, ...(f.mode !== undefined ? { mode: f.mode } : {}) })),
    ...(save.removes.length ? { removes: save.removes } : {}),
    ...(save.base !== undefined ? { base_id: save.base } : {}),
    overwrite: true,
    ...s,
  });
  let plan: { upload_id: string; missing?: string[]; removes?: unknown; base_id?: unknown };
  try {
    plan = (await planVolumeUpload(cv.volume, body(said))) as typeof plan;
  } catch (err) {
    // The base names no commit of the volume (Platinum's `404 commit_not_found` on the plan).
    if (save.base !== undefined && isUnknownVersion(err)) throw unknownVersionError(save.base, err);
    const plain = plainAttribution(said);
    if (!(err instanceof DriveStorageError && err.status === 400) || JSON.stringify(plain) === JSON.stringify(said)) throw err;
    logger.warn(`[config-volume] Platinum refused the upload plan of ${cv.volume.name} (400 ${err.code ?? ''}); sending it with the plainest attribution`);
    plan = (await planVolumeUpload(cv.volume, body(plain))) as typeof plan;
  }
  const refusal =
    save.removes.length && typeof plan.removes !== 'number'
      ? new ConfigRemovesUnsupportedError(save.removes)
      : save.base !== undefined && plan.base_id !== save.base
        ? new ConfigBaseUnsupportedError(save.base)
        : null;
  if (refusal) {
    logger.error(`[config-volume] the upload plan of ${cv.volume.name} answered without ${refusal.code === 'removes_unsupported' ? 'a removes count' : 'the base_id echo'}; cancelled it, saved nothing`);
    await cancelVolumeUpload(cv.volume, plan.upload_id).catch(() => undefined);
    throw refusal;
  }
  try {
    const missing = [...new Set(plan.missing ?? [])];
    for (let i = 0; i < missing.length; i += BLOCK_CONCURRENCY) {
      await Promise.all(missing.slice(i, i + BLOCK_CONCURRENCY).map((sha) => putVolumeUploadBlock(cv.volume, plan.upload_id, sha, blocks.get(sha)!)));
    }
  } catch (err) {
    await cancelVolumeUpload(cv.volume, plan.upload_id).catch(() => undefined);
    throw err;
  }
  return plan.upload_id;
}

/**
 * The outcome of a commit whose first answer was unknown, from the same
 * commit call sent again on the same upload (with the same `base_id` when the
 * save has a base). Platinum answers a repeated call with the first call's
 * outcome: the commit it landed, or `409 head_moved` (thrown: nothing landed).
 * A call the first one never reached commits now. A `503` is sent again, up
 * to {@link COMMIT_CALLS} calls in all, 0.5 s and 1 s apart
 * ({@link COMMIT_REPEAT_WAITS_MS}). Any other answer does not say
 * (Platinum answers `404 not_found` for an upload that lapsed or was
 * cancelled, and for one whose record is gone, which may have landed): it
 * throws `config_save_unknown`, as does a third `503`. The upload is never
 * cancelled and planned again, and the head is never read to decide: the
 * first commit can land between that read and the cancel, and a later head
 * can hold another writer's change too.
 */
async function repeatCommit(cv: ConfigVolume, uploadId: string, base: string | undefined, first: DriveStorageError): Promise<unknown> {
  let last = first;
  for (let call = 2; call <= COMMIT_CALLS; call++) {
    await Bun.sleep(COMMIT_REPEAT_WAITS_MS[call - 2]!);
    try {
      return await commitVolumeUpload(cv.volume, uploadId, base !== undefined ? { base_id: base } : undefined);
    } catch (err) {
      if (isHeadMoved(err)) throw err;
      if (!(err instanceof DriveStorageError)) throw err;
      last = err;
      if (err.status !== 503) break;
    }
  }
  logger.error(`[config-volume] the outcome of a save on ${cv.volume.name} is unknown: its commit answered ${first.status}, its repeated call ${last.status} ${last.code ?? ''}`);
  throw new DriveStorageError(
    503,
    `The storage service did not say whether the config save on ${cv.volume.name} landed; the next write reconciles`,
    CONFIG_SAVE_MAY_HAVE_LANDED.unknown,
  );
}

/**
 * Upload the files as one commit; answers storage's commit answer (a 2xx
 * answer is final). The commit names `base_id` when the save has a base:
 * Platinum lands it only with that parent, on the head, and answers `409
 * head_moved` otherwise (thrown; nothing changed, the upload is released).
 * When the commit call's outcome is unknown (a `503`, or the `404 upload not
 * found` its retry answers), only the repeated commit call decides
 * ({@link repeatCommit}).
 */
async function commitFiles(cv: ConfigVolume, save: StagedSave, blocks: Map<string, Uint8Array<ArrayBuffer>>, said: VolumeAttribution): Promise<VolumeWriteCommit> {
  const uploadId = await stageUpload(cv, save, blocks, said);
  let raw: unknown;
  try {
    raw = await commitVolumeUpload(cv.volume, uploadId, save.base !== undefined ? { base_id: save.base } : undefined);
  } catch (err) {
    if (!isUnknownOutcome(err)) throw err;
    logger.warn(`[config-volume] a save on ${cv.volume.name} whose commit answered ${(err as DriveStorageError).status}: sending the same commit call again`);
    raw = await repeatCommit(cv, uploadId, save.base, err as DriveStorageError);
  }
  const commit = parseVolumeWriteCommit(raw);
  if (!commit) throw new DriveStorageError(503, `Platinum's answer to the config save on ${cv.volume.name} names no commit`, CONFIG_SAVE_MAY_HAVE_LANDED.unreadable);
  return commit;
}

/**
 * Save `files` (exact bytes) and `removes` as ONE version with `author` and
 * `message`.
 *
 * - Reconciles first (the write path's only head read), then checks `base`
 *   against Platinum's head: a different head answers `head_moved` and saves
 *   nothing. The base also rides to Platinum as `base_id` on the plan and the
 *   commit, so two API replicas that both pass this check cannot both land:
 *   Platinum's `409 head_moved` answers `head_moved` too, with
 *   `merge_pending: true` when Platinum says a merge job is about to move
 *   the head. A Platinum that does
 *   not echo `base_id` throws {@link ConfigBaseUnsupportedError}; one that
 *   answers `merged` to a commit with `base_id` throws `config_save_merged`.
 * - `removes` ride in the same commit. A Platinum without removals throws
 *   {@link ConfigRemovesUnsupportedError}; a remove of a path the head does
 *   not hold throws Platinum's `409 path_not_found`. Either saves nothing.
 * - `applied` names this save's own commit. Its `created_at` is the API's
 *   clock; the version list shows Platinum's time.
 * - A save that changes nothing makes a new version today: production
 *   Platinum answers `fast` with a new commit for bytes equal to the head.
 *   The `noop` branch (answer the head version as Platinum lists it) is for
 *   when Platinum sends `noop`, which plan task P2.3 asks for.
 * - A commit whose outcome is unknown is sent again on the same upload until
 *   Platinum says; one that stays unknown throws `config_save_unknown`. It is
 *   never decided by reading a later head, never cancelled and planned again.
 * - A plan whose `base_id` names no commit of the volume throws
 *   `ConfigVersionInvalidError`.
 * - A commit Platinum `queued` behind another write throws 409
 *   `config_save_queued`; the next save reconciles.
 * - A commit with no base that Platinum `merged` with another write is
 *   recorded at the merge head, with a warning.
 * - Throws `ConfigPathInvalidError` before any call for a path that names
 *   no file, {@link ConfigFileTooLargeError} for a file over
 *   {@link CONFIG_FILE_MAX_BYTES}, and `config_head_not_recorded` when the
 *   save landed but Postgres could not be moved to it.
 * - A file's `mode` (0o644 or 0o755) rides in the upload plan; without one
 *   Platinum writes 0o644.
 *
 * A save that throws a code of {@link CONFIG_SAVE_MAY_HAVE_LANDED} landed or
 * will land at Platinum; the next write reconciles, and a caller must not
 * send it again without a `base`.
 */
export async function saveConfigVersionBytes(
  cv: ConfigVolume,
  write: { files: ConfigFileBytes[]; removes?: string[]; base?: string; author: ConfigWrite['author']; message: string },
): Promise<ConfigWriteResult> {
  const removes = (write.removes ?? []).map(volumePath);
  if (!write.files.length && !removes.length) throw new Error('A config save names at least one file or one removal');
  const blocks = new Map<string, Uint8Array<ArrayBuffer>>();
  const files = planFiles(write.files, blocks);
  const head = await reconcileConfigHead(cv);
  if (write.base !== undefined && write.base !== head) return { status: 'head_moved' };
  let commit: VolumeWriteCommit;
  try {
    commit = await commitFiles(cv, { files, removes, ...(write.base !== undefined ? { base: write.base } : {}) }, blocks, configAttribution(write.author, write.message));
  } catch (err) {
    if (write.base !== undefined && isHeadMoved(err)) return { status: 'head_moved', ...(err instanceof DriveHeadMovedError && err.mergePending ? { merge_pending: true as const } : {}) };
    throw err;
  }
  switch (commit.outcome) {
    case 'queued':
      throw new DriveStorageError(409, `The config save ${commit.commit_id} on ${cv.volume.name} is queued behind another write`, CONFIG_SAVE_MAY_HAVE_LANDED.queued);
    case 'noop': {
      const at = commit.head_commit_id ?? commit.commit_id;
      if (head && at !== head) await recordHead(cv, head, at);
      return { status: 'applied', version: listedVersion(await getVolumeCommit(cv.volume, at)) };
    }
    case 'merged':
      if (write.base !== undefined) {
        // Platinum's contract: a commit that names base_id lands on it or answers head_moved, never merged.
        logger.error(`[config-volume] Platinum merged a save on ${cv.volume.name} that named base_id ${write.base}; the next write reconciles`);
        throw new DriveStorageError(503, `The storage service merged the config save ${commit.commit_id} on ${cv.volume.name} instead of checking its base`, CONFIG_SAVE_MAY_HAVE_LANDED.merged);
      }
      logger.warn(`[config-volume] a second writer wrote ${cv.volume.name} during a save with no base`);
      await recordHead(cv, head, commit.head_commit_id ?? (await platinumHead(cv.volume)) ?? commit.commit_id);
      break;
    case 'fast':
      await recordHead(cv, head, commit.commit_id);
      break;
  }
  return {
    status: 'applied',
    version: { id: commit.commit_id, author: write.author, message: write.message, created_at: new Date().toISOString() },
  };
}

/**
 * Save text files as ONE version: {@link saveConfigVersionBytes} with each
 * file's UTF-8 bytes (a leading byte order mark in the text is written as
 * `EF BB BF`). Text cannot carry bytes that are not valid UTF-8: a caller
 * that needs exact bytes uses {@link saveConfigVersionBytes} and
 * {@link readConfigFileBytes}. `removes` ride in the same commit.
 */
export async function saveConfigVersion(cv: ConfigVolume, write: ConfigWrite): Promise<ConfigWriteResult> {
  const encoder = new TextEncoder();
  return saveConfigVersionBytes(cv, {
    files: write.files.map((f) => ({ path: f.path, bytes: encoder.encode(f.content) })),
    removes: write.removes,
    ...(write.base !== undefined ? { base: write.base } : {}),
    author: write.author,
    message: write.message,
  });
}

/**
 * Restore the whole config to version `to`: a new version whose files are
 * those of `to`, with `author` and `message`. Reconciles first. Answers the
 * new head. Throws `ConfigVersionInvalidError` for a version Platinum does not know.
 */
export async function restoreConfigVersion(cv: ConfigVolume, to: string, author: ConfigWrite['author'], message: string): Promise<string> {
  const head = await reconcileConfigHead(cv);
  let commit: VolumeCommit | undefined;
  try {
    commit = await restoreVolume(cv.volume, to, configAttribution(author, message));
  } catch (err) {
    if (isUnknownVersion(err)) throw unknownVersionError(to, err);
    throw err;
  }
  const landed = commit?.id ?? (await platinumHead(cv.volume));
  if (!landed) throw new DriveStorageError(503, `The restore of ${cv.volume.name} left it with no head`, 'config_restore_no_head');
  await recordHead(cv, head, landed);
  return landed;
}
