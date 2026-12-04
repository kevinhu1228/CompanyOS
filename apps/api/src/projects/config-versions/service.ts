/**
 * The config version routes (Config Volume Plan P4.3), `routes/config-versions.ts`:
 * save a change, list the versions, read one with its files and diff, restore
 * files of an older version, revert one version. Workspaces served from their
 * config volume only: the route answers 409 `config_volume_off`
 * ({@link configVolumeOff}) for a workspace whose config is in git. No new
 * write path into git.
 *
 * Every refusal has the write path's shape (`status: "refused"`,
 * `http_status`, `code`, `error`, detail); a refusal of the write path is sent
 * unchanged.
 *
 * Every write goes through `applyConfigChange` (the one write path): its
 * checks, its refusals and its retry. A restore and a revert build ONE change
 * against the head they read (`base`), so a write that moved the head in
 * between answers as any change does: saved on the new head when no path of
 * the change moved, else 409 `config_conflict`. A restore also passes the
 * paths it found already equal as `guardPaths`: a write that moves one of
 * them in between answers 409 too. Two cases stay open by design:
 * - a restore of every path guards only the paths it read: a file another
 *   write adds between the read and the save is in neither listing, and it
 *   stays at the head after the 200;
 * - a guarded path whose mode alone another write changes answers 409
 *   `config_conflict`, although a restore does not restore modes: the write
 *   path's conflict check compares bytes and mode.
 *
 * Who may save directly is decided in ONE place, {@link directApplyRefusal}
 * (P4.4 replaces its agent answer with a held change):
 * - a person: needs `project.gitops.push` (the right `applyConfigChange`
 *   leaves to its caller for a direct write); every other right is its checks';
 * - an agent session (any session principal): only where the project flag
 *   `change_request_automerge` is on AND the agent holds
 *   `project.config.automerge`: its kortix.yaml grant names it and its IAM
 *   ceiling holds it, as the change request auto-merge decides (never
 *   `authorize` alone). Otherwise 409 `config_change_needs_review`, nothing
 *   saved.
 *
 * The agent and skill scope: a path is hidden from a caller when the head
 * config, or the config at a version the request reads, makes it the file of
 * an agent or a skill outside the caller's scope. A version whose config (or
 * its parent's) cannot be read hides every path for such a caller (fail
 * closed).
 * - The detail hides paths by the head and by the version and its parent.
 * - The list hides each version's paths by the head and by that version and
 *   its parent. When the scope applies, a page holds at most
 *   `CONFIG_VERSIONS_SCOPED_PAGE_MAX` versions (one config read each).
 * - A write that touches a hidden path (a change by the head and its `base`,
 *   a restore by the head and the version, a revert by the head and the
 *   version and its parent) answers 404 `config_file_not_found`, which names
 *   no path, and saves nothing. A restore of every path leaves hidden paths
 *   out. No refusal names a hidden path, and a restore's message names how
 *   many paths it restores, never which.
 *
 * Restore and revert compare files by their bytes. Two limits, both of the
 * write path: a file is written as UTF-8 text (bytes that are not valid UTF-8
 * answer 422 `config_file_not_text`), and a written file keeps the mode it
 * has at the head (a mode change alone is not restored).
 *
 * Restore and revert hold only the bytes they will write, plus a fixed window
 * of reads:
 * - a path one side holds, or whose two listed sizes differ, is a write (or a
 *   remove) for certain: only the side to write is read (a revert first
 *   checks that the head still holds what the version wrote, by the listings,
 *   and by the bytes only when the head is not the version and the listed
 *   sizes are equal);
 * - a path whose sizes are equal (or not listed) is read on both sides,
 *   compared, and both copies are dropped unless it is a write;
 * - the writes are counted as they are found, the certain ones before any
 *   read: past `CONFIG_CHANGE_MAX_PATHS` paths or `CONFIG_CHANGE_MAX_BYTES`
 *   bytes, 400 `config_change_too_large` at once, no further read starts (the
 *   reads in flight are aborted), nothing saved.
 * At most {@link READ_CONCURRENCY} paths are compared at once, and each holds
 * at most two files (a revert reads three sides of a path, two at a time).
 * The peak is the write bound (`CONFIG_CHANGE_MAX_BYTES`, plus the one file
 * that passes it) + `READ_CONCURRENCY` × 2 × the largest file compared.
 *
 * Detail and list cost: versions never change, so what Platinum says about
 * one is kept per process, per (volume, version), in LRUs bounded by entries
 * and by bytes ({@link VersionMemo}): the paths a version changed (when the
 * path index lacks them) and the detail's files and diff. The detail hashes
 * each file as it reads it and keeps only the hash ({@link READ_CONCURRENCY}
 * files at once); it lists at most `CONFIG_VERSION_FILES_MAX` files
 * (`files_truncated`). It hashes at most `CONFIG_VERSION_HASH_MAX_BYTES` of
 * files by their listed sizes, in byte order: a file that does not fit in
 * what is left, or whose size the listing does not name, is not read and is
 * listed with `sha256: null`, its listed size and its mode; a later file that
 * fits is still hashed. The diff's reads are not counted in that budget.
 * The diff reads at most `CONFIG_VERSION_DIFF_READ_MAX_BYTES` by the listed
 * sizes of both sides of each changed path, in byte order: a path whose two
 * sizes together pass `CONFIG_VERSION_DIFF_TEXT_MAX_BYTES`, that does not fit
 * in what is left, or that a listing names no size for, is not read and is
 * `too_large` with its status from the listings; a later path that fits is
 * still read ({@link diffReads}). It reads the two sides of each path it
 * takes, {@link READ_CONCURRENCY} paths ahead of the one it diffs (at most
 * 2 × (`READ_CONCURRENCY` + 1) files at once). Its text diffs are bounded in
 * event-loop time, diff CPU and patch bytes (`detail-diff.ts`); a detail in
 * which a file hit a time bound is never kept. The list and the detail read
 * author and message from the path index each time. No error carries file
 * content.
 */
import {
  CONFIG_CHANGE_MAX_BYTES,
  CONFIG_CHANGE_MAX_PATHS,
  CONFIG_CHANGE_NEEDS_REVIEW_CODE,
  CONFIG_CONFLICT_CODE,
  CONFIG_FILE_HIDDEN_CODE,
  CONFIG_FILE_NOT_TEXT_CODE,
  CONFIG_PATH_NOT_FOUND_CODE,
  CONFIG_VERSION_DIFF_READ_MAX_BYTES,
  CONFIG_VERSION_DIFF_TEXT_MAX_BYTES,
  CONFIG_VERSION_FILES_MAX,
  CONFIG_VERSION_HASH_MAX_BYTES,
  CONFIG_VERSION_INVALID_CODE,
  CONFIG_VERSION_NO_PARENT_CODE,
  CONFIG_VERSION_NOT_FOUND_CODE,
  CONFIG_VOLUME_OFF_CODE,
  type ConfigChangeRefused,
  type ConfigChangeResult,
  type ConfigRestoreRequest,
  type ConfigRouteRefused,
  type ConfigVersionDetail,
  type ConfigVersionDiffFile,
  type ConfigVersionEntry,
  type ConfigVersionFile,
  type ConfigVersionList,
} from '@kortix/api-contract';
import type { AgentGrant } from '@kortix/db';
import { createHash } from 'node:crypto';
import { DriveStorageError, getVolumeCommit, listVolumeCommits, volumeCommitChangedPaths, type VolumeCommit } from '../../drives/volumes';
import { resolveFeatureFlag } from '../../feature-flags/registry';
import { PROJECT_ACTIONS } from '../../iam/actions';
import type { Actor } from '../../iam/actor';
import { authorize } from '../../iam/authorize';
import { buildDenialError } from '../../iam/denial-message';
import { mapWithConcurrency } from '../../shared/map-with-concurrency';
import { grantHolds } from '../agents/automerge-grant';
import { applyConfigChange, type ApplyConfigChangeOptions, type ConfigChange, type ConfigChangeOutcome } from '../config-source/apply-change';
import { isContentPath } from '../config-source/config-paths';
import { ConfigVersionInvalidError, VOLUME_VERSION_ID, type ConfigTreeEntry } from '../config-source/types';
import {
  CONFIG_SAVE_MAY_HAVE_LANDED,
  ConfigBaseUnsupportedError,
  ConfigRemovesUnsupportedError,
  authorKindOf,
  readConfigFileBytes,
  readConfigTree,
  type ConfigVolume,
} from '../config-volume';
import { versionPathLists, versionRecords } from '../config-volume/paths';
import { normalizeTreePath } from '../git/mirror';
import type { ProjectRow } from '../lib/serializers';
import { diffVersionFiles } from './detail-diff';
import { VersionMemo } from './memo';

/** A refusal a route sends as is: its status and its JSON body, in the write path's shape. */
export interface ConfigRouteRefusal {
  status: ConfigRouteRefused['http_status'];
  body: ConfigRouteRefused;
}

export type ConfigRouteAnswer<T> = { ok: true; body: T } | ({ ok: false } & ConfigRouteRefusal);

const refusal = (status: ConfigRouteRefusal['status'], code: string, error: string, detail: Partial<ConfigRouteRefused> = {}): { ok: false } & ConfigRouteRefusal => ({
  ok: false,
  status,
  body: { status: 'refused', http_status: status, code, error, ...detail },
});

/** A refusal of the write path, sent unchanged: its status is `http_status`, its body the whole refusal. */
const writeRefusal = (refused: ConfigChangeRefused): { ok: false } & ConfigRouteRefusal => ({ ok: false, status: refused.http_status, body: refused });

/** The answer of every route on a workspace whose config is in git. */
export function configVolumeOff(): ConfigRouteRefusal {
  return refusal(409, CONFIG_VOLUME_OFF_CODE, 'This workspace keeps its config in git: push a branch and open a change request.');
}

/** 404 for a version the config volume does not hold. */
const versionNotFound = (id: string) => refusal(404, CONFIG_VERSION_NOT_FOUND_CODE, `The config has no version "${id}".`, { version: id });

/** 400 for a version id that is not one; null for a well-formed id. */
export function versionIdRefusal(id: string): ConfigRouteRefusal | null {
  return VOLUME_VERSION_ID.test(id) ? null : refusal(400, CONFIG_VERSION_INVALID_CODE, `"${id.slice(0, 64)}" is not a config version id.`);
}

/** 404 for a write that touches a path the caller's scope hides: as `PUT /files/content` answers it, naming no path. */
const hiddenPathRefusal = () => refusal(404, CONFIG_FILE_HIDDEN_CODE, 'File not found. Nothing was saved.');

// ─── the caller's scope ──────────────────────────────────────────────────────

/** A test for paths the caller's scope hides; null when it hides none. */
export type HiddenPaths = ((path: string) => boolean) | null;

/** The caller's agent and skill scope at the head and at each of `refs` (at most 2), as one test; every path when a ref's config cannot be read. */
export type ScopeAt = (refs: string[]) => Promise<HiddenPaths>;

/**
 * The caller's scope for a list: null when it does not apply. `at(ref)`: the
 * test at the head and `ref`, or undefined when that ref's config could not
 * be read (every path of it is then hidden).
 */
export type ListScope = (refs: string[]) => Promise<{ at: (ref: string) => HiddenPaths | undefined } | null>;

// ─── who may save directly ───────────────────────────────────────────────────

/** The caller of a write route, as the route reads it from the request. */
export interface ConfigWriter {
  actor: Actor;
  /** `c.get('authType')`. */
  authType: string;
  /** `isProjectSessionPrincipal(c)`: the request acts for a session, never as the person. */
  sessionPrincipal: boolean;
  /** `getAgentGrant(c)`: the session's kortix.yaml grant, when it has one. */
  agentGrant: AgentGrant | null;
  /** The caller's agent and skill scope. */
  hiddenAt: ScopeAt;
}

const writeOptions = (writer: ConfigWriter, guardPaths?: string[]): ApplyConfigChangeOptions => ({
  authType: writer.authType,
  sessionPrincipal: writer.sessionPrincipal,
  ...(guardPaths?.length ? { guardPaths } : {}),
});

/**
 * Null when `writer` may save a config change of `project` directly; else the
 * refusal. The one place that decides it (see the header).
 */
export async function directApplyRefusal(writer: ConfigWriter, project: ProjectRow): Promise<ConfigRouteRefusal | null> {
  const resource = { type: 'project' as const, id: project.projectId };
  if (!writer.sessionPrincipal) {
    const action = PROJECT_ACTIONS.PROJECT_GITOPS_PUSH;
    const verdict = await authorize(writer.actor, action, resource);
    return verdict.allowed ? null : refusal(403, verdict.reason ?? 'forbidden', buildDenialError(action, verdict.reason).message, { action });
  }
  const needsReview = (why: string) =>
    refusal(409, CONFIG_CHANGE_NEEDS_REVIEW_CODE, `${why} An agent's config change needs review here: nothing was saved. Push a branch and open a change request.`);
  if (!resolveFeatureFlag(project.metadata, 'change_request_automerge')) return needsReview('This workspace does not let agents save config changes without review.');
  const action = PROJECT_ACTIONS.PROJECT_CONFIG_AUTOMERGE;
  const grant = writer.agentGrant;
  if (!grant || !grantHolds(grant, action) || !(await authorize(writer.actor, action, resource)).allowed) {
    return needsReview(`${grant ? `Agent "${grant.agent}"` : 'This session'} does not hold "${action}".`);
  }
  return null;
}

// ─── outcomes ────────────────────────────────────────────────────────────────

/** The answer of a write: 200 with the version (`noop` as the write path says), or the refusal unchanged. */
function answerOutcome(outcome: ConfigChangeOutcome): ConfigRouteAnswer<ConfigChangeResult> {
  if (outcome.status === 'applied') return { ok: true, body: { status: 'applied', version: outcome.version, noop: outcome.noop === true } };
  if (outcome.status === 'refused') return writeRefusal(outcome);
  // `head_moved` comes from the git store only, which these routes never write.
  return refusal(409, CONFIG_CONFLICT_CODE, 'Another write moved the config; nothing was saved. Read the config again and redo the change.');
}

/**
 * A save that threw an answer the caller can act on: one that may have landed
 * (`CONFIG_SAVE_MAY_HAVE_LANDED`: read the versions before sending it again),
 * or a storage service without the save contract. Null for anything else (an
 * outage is the global handler's 503).
 */
export function storageRefusal(err: unknown): ConfigRouteRefusal | null {
  if (err instanceof ConfigBaseUnsupportedError || err instanceof ConfigRemovesUnsupportedError) return refusal(503, err.code, `${err.message}.`);
  const landed: string[] = Object.values(CONFIG_SAVE_MAY_HAVE_LANDED);
  if (err instanceof DriveStorageError && err.code && landed.includes(err.code)) {
    return refusal(err.status === 409 ? 409 : 503, err.code, 'The save may have landed. Read the config versions before you send it again.');
  }
  return null;
}

// ─── per-process memo of immutable version reads ─────────────────────────────

/** What a detail reads from Platinum for one version, every path included: kept per (volume, version). */
interface VersionContent {
  files: ConfigVersionFile[];
  filesTruncated: boolean;
  diff: ConfigVersionDiffFile[];
  /** False when a file hit a time bound of the diff: the content is then never kept. */
  complete: boolean;
}

/** Versions whose changed paths (from Platinum's diff) one process keeps, and the characters of their paths in all. */
const CHANGED_PATHS_MEMO_MAX = 2_000;
const CHANGED_PATHS_MEMO_MAX_BYTES = 8 * 1024 * 1024;
/** Version details (files and diff) one process keeps, and the characters of their paths, hashes and patches in all. */
const CONTENT_MEMO_MAX = 32;
const CONTENT_MEMO_MAX_BYTES = 32 * 1024 * 1024;

/** The weight of a memo entry: the characters it holds, plus a fixed 32 per path for the object around each. */
const weighPaths = (paths: string[]) => paths.reduce((n, path) => n + path.length + 32, 0);
const weighContent = (content: VersionContent) =>
  content.files.reduce((n, f) => n + f.path.length + (f.sha256?.length ?? 0) + 32, 0) + content.diff.reduce((n, d) => n + d.path.length + (d.patch?.length ?? 0) + 32, 0);

// replica-local: versions never change; each replica keeps what it read of one, bounded by entries and bytes, and a miss reads Platinum again.
const changedPathsMemo = new VersionMemo<string[]>({ entries: CHANGED_PATHS_MEMO_MAX, bytes: CHANGED_PATHS_MEMO_MAX_BYTES }, weighPaths);
// replica-local: versions never change; each replica keeps what it read of one, bounded by entries and bytes, and a miss reads Platinum again.
const contentMemo = new VersionMemo<VersionContent>({ entries: CONTENT_MEMO_MAX, bytes: CONTENT_MEMO_MAX_BYTES }, weighContent);

/** Drop every memoized version read (tests). */
export function resetConfigVersionMemo(): void {
  changedPathsMemo.clear();
  contentMemo.clear();
}

const memoKey = (cv: ConfigVolume, id: string) => `${cv.volume.name}|${id}`;

// ─── reads ───────────────────────────────────────────────────────────────────

/** Platinum's version `id`, or null when the volume does not hold it. */
async function readVersion(cv: ConfigVolume, id: string): Promise<VolumeCommit | null> {
  try {
    return await getVolumeCommit(cv.volume, id);
  } catch (err) {
    if (err instanceof DriveStorageError && (err.code === 'commit_not_found' || err.code === 'read_point_gone' || (err.status === 404 && err.code !== 'volume_not_found'))) return null;
    throw err;
  }
}

/** The version before `commit`: Platinum's `parent_id`, else the next older version it lists. */
async function parentOf(cv: ConfigVolume, commit: VolumeCommit): Promise<string | null> {
  if (commit.parent_id !== undefined) return commit.parent_id;
  const [older] = await listVolumeCommits(cv.volume, 1, { before: commit.id });
  return older?.id ?? null;
}

const byteOrder = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));

/** Platinum diffs one version list asks at once, for versions the path index lacks. */
const DIFF_CONCURRENCY = 8;

/**
 * Each version as a list names it, every path included: author and message
 * from the path index, else Platinum's; paths from the index, else Platinum's
 * diff (memoized; none for a version with no parent).
 */
async function entriesOf(cv: ConfigVolume, projectId: string, versions: Array<{ commit: VolumeCommit; parent: string | null }>): Promise<ConfigVersionEntry[]> {
  const ids = versions.map((v) => v.commit.id);
  const [records, lists] = await Promise.all([versionRecords(projectId, ids), versionPathLists(projectId, ids)]);
  return mapWithConcurrency(versions, DIFF_CONCURRENCY, async ({ commit, parent }) => {
    const record = records.get(commit.id);
    const said = commit.on_behalf_of;
    const author = record?.author ?? (said ? { kind: authorKindOf(said.kind), id: said.id, label: said.label } : { kind: 'system' as const, id: null, label: 'Kortix' });
    const paths =
      lists.get(commit.id) ??
      (parent ? await changedPathsMemo.get(memoKey(cv, commit.id), async () => (await volumeCommitChangedPaths(cv.volume, commit.id)).sort(byteOrder)) : []);
    return { id: commit.id, parent_id: parent, author, message: record?.message ?? commit.message ?? '', created_at: record?.createdAt ?? commit.created_at, paths };
  });
}

/** The test that hides a path of a version in a scoped list: hidden at the head, at the version, or at its parent; everything when a config could not be read. */
function listHidden(scope: { at: (ref: string) => HiddenPaths | undefined }, id: string, parent: string | null): (path: string) => boolean {
  const tests = [scope.at(id), ...(parent ? [scope.at(parent)] : [])];
  if (tests.some((t) => t === undefined)) return () => true;
  const deny = tests.filter((t): t is (path: string) => boolean => typeof t === 'function');
  return (path) => deny.some((t) => t(path));
}

/**
 * `GET /config/versions`: newest first, `limit` per page, older than the
 * version `cursor` names. `scope` (when the caller's scope applies; the route
 * caps `limit` then) hides each version's paths at that version.
 */
export async function listConfigVersionPage(
  cv: ConfigVolume,
  projectId: string,
  page: { limit: number; cursor?: string },
  scope: ListScope | null,
): Promise<ConfigRouteAnswer<ConfigVersionList>> {
  if (page.cursor !== undefined) {
    if (!VOLUME_VERSION_ID.test(page.cursor)) return refusal(400, CONFIG_VERSION_INVALID_CODE, 'The cursor is not a config version id.');
    if (!(await readVersion(cv, page.cursor))) return versionNotFound(page.cursor);
  }
  // One more than asked: it says whether more follow, and it is the last one's parent.
  const commits = await listVolumeCommits(cv.volume, page.limit + 1, page.cursor ? { before: page.cursor } : {});
  const shown = commits.slice(0, page.limit).map((commit, i) => ({ commit, parent: commit.parent_id !== undefined ? commit.parent_id : (commits[i + 1]?.id ?? null) }));
  const entries = await entriesOf(cv, projectId, shown);
  const refs = [...new Set(shown.flatMap((v) => [v.commit.id, ...(v.parent ? [v.parent] : [])]))];
  const scoped = scope ? await scope(refs) : null;
  return {
    ok: true,
    body: {
      versions: entries.map((e) => {
        if (!scoped) return e;
        const hidden = listHidden(scoped, e.id, e.parent_id);
        return { ...e, paths: e.paths.filter((path) => !hidden(path)) };
      }),
      next_cursor: commits.length > page.limit ? (shown.at(-1)?.commit.id ?? null) : null,
      head: cv.head!,
    },
  };
}

/** Files one version read fetches at once; the paths a restore or a revert compares at once. */
const READ_CONCURRENCY = 8;

async function treeAt(cv: ConfigVolume, at: string): Promise<Map<string, ConfigTreeEntry>> {
  return new Map((await readConfigTree(cv, { at })).map((e) => [e.path, e]));
}

/** The bytes of `path` at `at` when `tree` lists it; null when it does not. */
const bytesOf = async (cv: ConfigVolume, at: string, tree: Map<string, ConfigTreeEntry>, path: string, signal?: AbortSignal): Promise<Uint8Array | null> =>
  tree.has(path) ? readConfigFileBytes(cv, path, { at, ...(signal ? { signal } : {}) }) : null;

/** A listed size, or null when the listing names none. */
const listedSize = (entry: ConfigTreeEntry | undefined) => (entry && entry.size !== null && Number.isFinite(entry.size) ? entry.size : null);

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const sameBytes = (a: Uint8Array | null | undefined, b: Uint8Array | null | undefined) => (a ?? null) === null || (b ?? null) === null ? (a ?? null) === (b ?? null) : Buffer.compare(a!, b!) === 0;

/**
 * The paths of `listed` (in byte order) whose listed sizes fit in
 * `CONFIG_VERSION_HASH_MAX_BYTES`, taken in order: a file that does not fit in
 * what is left is passed over, and a later one that fits is still taken. A
 * file the listing names no size for is never taken: its read could not be
 * counted.
 */
function filesToHash(listed: string[], tree: Map<string, ConfigTreeEntry>): Set<string> {
  const taken = new Set<string>();
  let left = CONFIG_VERSION_HASH_MAX_BYTES;
  for (const path of listed) {
    const size = listedSize(tree.get(path));
    if (size === null || size > left) continue;
    left -= size;
    taken.add(path);
  }
  return taken;
}

/**
 * The paths of `changed` (in byte order) the diff reads, by the listed sizes
 * of both sides (an absent side is 0 bytes), taken in order while they fit in
 * `CONFIG_VERSION_DIFF_READ_MAX_BYTES`. A path whose two sizes together pass
 * `CONFIG_VERSION_DIFF_TEXT_MAX_BYTES` (its entry would be `too_large` once
 * read), that does not fit in what is left, or that a listing names no size
 * for (its read could not be counted) is not read: its entry is `too_large`,
 * its status from the two listings. A later path that fits is still read. A
 * path neither listing names (a folder entry of the path index) has no entry.
 */
function diffReads(changed: readonly string[], parentTree: Map<string, ConfigTreeEntry>, tree: Map<string, ConfigTreeEntry>) {
  const read: string[] = [];
  const unread = new Map<string, ConfigVersionDiffFile>();
  let left = CONFIG_VERSION_DIFF_READ_MAX_BYTES;
  for (const path of changed) {
    const [before, after] = [parentTree.get(path), tree.get(path)];
    if (!before && !after) continue;
    const [b, a] = [before ? listedSize(before) : 0, after ? listedSize(after) : 0];
    const bytes = b === null || a === null ? Number.POSITIVE_INFINITY : b + a;
    if (bytes <= CONFIG_VERSION_DIFF_TEXT_MAX_BYTES && bytes <= left) {
      left -= bytes;
      read.push(path);
      continue;
    }
    unread.set(path, { path, status: !before ? 'added' : !after ? 'removed' : 'changed', patch: null, patch_omitted: 'too_large' });
  }
  return { read, unread };
}

/**
 * The files of version `id` (the first {@link CONFIG_VERSION_FILES_MAX} in
 * byte order; the ones {@link filesToHash} takes are hashed as they are read
 * and their bytes dropped, the others are not read: `sha256` null, the listed
 * size and mode) and its diff against `parent` for `changed`: the paths
 * {@link diffReads} takes are read in pairs, diffed and dropped, within the
 * bounds of `detail-diff.ts`; the others are `too_large` unread.
 */
async function readVersionContent(cv: ConfigVolume, id: string, parent: string | null, changed: string[]): Promise<VersionContent> {
  const [tree, parentTree] = await Promise.all([treeAt(cv, id), parent ? treeAt(cv, parent) : Promise.resolve(new Map<string, ConfigTreeEntry>())]);
  const listed = [...tree.keys()].slice(0, CONFIG_VERSION_FILES_MAX);
  const hashed = filesToHash(listed, tree);
  const files = await mapWithConcurrency(listed, READ_CONCURRENCY, async (path): Promise<ConfigVersionFile> => {
    const mode = tree.get(path)?.mode ?? null;
    if (!hashed.has(path)) return { path, sha256: null, size: listedSize(tree.get(path)), mode };
    const bytes = (await bytesOf(cv, id, tree, path))!;
    return { path, sha256: sha256(bytes), size: bytes.byteLength, mode };
  });
  const plan = diffReads(changed, parentTree, tree);
  const { diff, timeBound } = await diffVersionFiles(plan.read, READ_CONCURRENCY, async (path) => {
    const [before, after] = await Promise.all([parent ? bytesOf(cv, parent, parentTree, path) : Promise.resolve(null), bytesOf(cv, id, tree, path)]);
    return { path, before, after, modes: [parentTree.get(path)?.mode, tree.get(path)?.mode] };
  });
  const entries = new Map([...plan.unread, ...diff.map((d) => [d.path, d] as const)]);
  return { files, filesTruncated: tree.size > listed.length, diff: changed.flatMap((path) => entries.get(path) ?? []), complete: !timeBound };
}

/**
 * `GET /config/versions/:id`: the version, its files (sha256, size, mode),
 * and its diff against its parent for the paths it changed, without the
 * paths the caller's scope hides at the head, the version or its parent (all
 * of them when the config at the version or its parent cannot be read).
 */
export async function readConfigVersionDetail(cv: ConfigVolume, projectId: string, id: string, hiddenAt: ScopeAt): Promise<ConfigRouteAnswer<ConfigVersionDetail>> {
  const commit = await readVersion(cv, id);
  if (!commit) return versionNotFound(id);
  const parent = await parentOf(cv, commit);
  const [entry] = await entriesOf(cv, projectId, [{ commit, parent }]);
  const [hidden, content] = await Promise.all([
    hiddenAt(parent ? [id, parent] : [id]),
    contentMemo.get(memoKey(cv, id), () => readVersionContent(cv, id, parent, entry!.paths), (read) => read.complete),
  ]);
  const show = (path: string) => !hidden?.(path);
  return {
    ok: true,
    body: {
      version: { ...entry!, paths: entry!.paths.filter(show) },
      files: content.files.filter((f) => show(f.path)),
      files_truncated: content.filesTruncated,
      diff: content.diff.filter((d) => show(d.path)),
    },
  };
}

/** The head version as a write answers it when nothing changed (`noop`). */
async function headAnswer(cv: ConfigVolume, projectId: string, head: string): Promise<ConfigRouteAnswer<ConfigChangeResult>> {
  const commit = await readVersion(cv, head);
  if (!commit) return versionNotFound(head);
  const [entry] = await entriesOf(cv, projectId, [{ commit, parent: null }]);
  const { id, author, message, created_at } = entry!;
  return { ok: true, body: { status: 'applied', version: { id, author, message, created_at }, noop: true } };
}

// ─── writes ──────────────────────────────────────────────────────────────────

/** `POST /config/changes`: 404 when it touches a path hidden at the head or `base`; else the write path's outcome, as it answers. */
export async function submitConfigChange(writer: ConfigWriter, project: ProjectRow, change: ConfigChange): Promise<ConfigRouteAnswer<ConfigChangeResult>> {
  const hidden = await writer.hiddenAt(VOLUME_VERSION_ID.test(change.base) ? [change.base] : []);
  if (hidden && [...change.files.map((f) => f.path), ...change.removes].some(hidden)) return hiddenPathRefusal();
  return answerOutcome(await applyConfigChange(writer.actor, project, change, writeOptions(writer)));
}

/** UTF-8 text of `bytes`, or null when they are not valid UTF-8. A leading byte order mark stays. */
function textOf(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

const withCallerMessage = (first: string, message: string | undefined) => (message?.trim() ? `${first}\n\n${message.trim()}` : first);

/** The change that writes `writes` (path → bytes) and removes `removes`, in byte order, or 422 naming each file that is not text. */
function textChange(writes: Map<string, Uint8Array>, removes: string[], base: string, message: string): ConfigChange | ({ ok: false } & ConfigRouteRefusal) {
  const files: ConfigChange['files'] = [];
  const binary: string[] = [];
  for (const path of [...writes.keys()].sort(byteOrder)) {
    const content = textOf(writes.get(path)!);
    if (content === null) binary.push(path);
    else files.push({ path, content });
  }
  if (binary.length) return refusal(422, CONFIG_FILE_NOT_TEXT_CODE, 'These files are not UTF-8 text; a config change writes text only. Nothing was saved.', { paths: binary });
  return { files, removes: [...removes].sort(byteOrder), base, message };
}

/** A restore or a revert found more to write than one change holds; the reads stop at once. */
class ChangeTooLargeError extends Error {}

/**
 * The writes and removes a restore or a revert finds, counted against the
 * bounds of one change as they are found: the bytes of a write it knows from
 * a listing before it reads them (`reserve`), the others as it reads them.
 * Past a bound: the reads in flight abort, and {@link ChangeTooLargeError}.
 */
class ChangeTally {
  readonly writes = new Map<string, Uint8Array>();
  readonly removes: string[] = [];
  private readonly reserved = new Map<string, number>();
  private bytes = 0;
  private readonly stop = new AbortController();

  constructor(private readonly what: 'restore' | 'revert') {}

  /** Aborts the reads in flight once a bound passed. */
  get signal(): AbortSignal {
    return this.stop.signal;
  }

  /** A write of `path` whose bytes are not read yet: `listed` of them, by the listing. */
  reserve(path: string, listed: number): void {
    this.reserved.set(path, listed);
    this.bytes += listed;
    this.check();
  }

  write(path: string, bytes: Uint8Array): void {
    this.bytes += bytes.byteLength - (this.reserved.get(path) ?? 0);
    this.reserved.delete(path);
    this.writes.set(path, bytes);
    this.check();
  }

  remove(path: string): void {
    this.removes.push(path);
    this.check();
  }

  private check(): void {
    const paths = this.writes.size + this.reserved.size + this.removes.length;
    if (paths <= CONFIG_CHANGE_MAX_PATHS && this.bytes <= CONFIG_CHANGE_MAX_BYTES) return;
    this.stop.abort();
    throw new ChangeTooLargeError(
      `A change writes or removes at most ${CONFIG_CHANGE_MAX_PATHS} paths and ${CONFIG_CHANGE_MAX_BYTES} bytes of files; this ${this.what} needs more ` +
        `(${paths} paths and ${this.bytes} bytes when it stopped counting). Nothing was saved.`,
    );
  }
}

/** Run `count`; the 400 a passed bound answers, else null. */
async function withinChangeBounds(count: () => Promise<void>): Promise<({ ok: false } & ConfigRouteRefusal) | null> {
  try {
    await count();
    return null;
  } catch (err) {
    if (err instanceof ChangeTooLargeError) return refusal(400, 'config_change_too_large', err.message);
    throw err;
  }
}

/** Whether the listings alone show that two files differ: one side only, or two known sizes that differ. */
const listingsDiffer = (a: ConfigTreeEntry | undefined, b: ConfigTreeEntry | undefined) =>
  !a || !b ? a !== b : listedSize(a) !== null && listedSize(b) !== null && listedSize(a) !== listedSize(b);

/** The request's restore paths, normalized; a refusal naming the ones that name no file or name workspace content (`memory/`, `apps/<slug>/`). */
function restoreScope(paths: string[]): string[] | ({ ok: false } & ConfigRouteRefusal) {
  const normalized = paths.map((path) => {
    try {
      const p = normalizeTreePath(path);
      return p && !isContentPath(p) ? p : null;
    } catch {
      return null;
    }
  });
  const bad = paths.filter((_, i) => !normalized[i]);
  if (bad.length) return refusal(400, 'config_path_invalid', 'A restore path names one config file, relative to the config root; memory/ and apps/<slug>/ are workspace content.', { paths: bad });
  return [...new Set(normalized as string[])];
}

/** The first line of a restore's message: how many paths, never which (a path may be hidden from a reader of the message), and the version. */
const restoreMessage = (paths: string[] | null, version: string) => `Restore ${paths ? `${paths.length} ${paths.length === 1 ? 'path' : 'paths'}` : 'all'} to ${version}`;

/**
 * `POST /config/restore`: make the head equal to `version` for `paths` (every
 * path of either side the caller's scope shows, when omitted) as ONE new
 * version, `base` = the head this read. A path hidden at the head or the
 * version: 404, nothing saved. A path at neither side: 400
 * `config_path_not_found`. More to write or remove than one change holds:
 * 400 `config_change_too_large`, counted as the writes are found (see the
 * header). Every path already equal: 200 `noop`, nothing saved. The paths
 * found equal guard the save (`guardPaths`): one that another write moves
 * before the save answers 409.
 */
export async function restoreConfig(
  writer: ConfigWriter,
  project: ProjectRow,
  cv: ConfigVolume,
  request: ConfigRestoreRequest,
): Promise<ConfigRouteAnswer<ConfigChangeResult>> {
  const invalid = versionIdRefusal(request.version);
  if (invalid) return { ok: false, ...invalid };
  const head = cv.head!;
  if (!(await readVersion(cv, request.version))) return versionNotFound(request.version);
  const scope = request.paths ? restoreScope(request.paths) : null;
  if (scope && 'ok' in scope) return scope;
  const hidden = await writer.hiddenAt([request.version]);
  if (scope && hidden && scope.some(hidden)) return hiddenPathRefusal();
  const [target, current] = await Promise.all([treeAt(cv, request.version), treeAt(cv, head)]);
  const paths = scope ?? [...new Set([...target.keys(), ...current.keys()])].filter((path) => !hidden?.(path)).sort(byteOrder);
  const missing = paths.filter((path) => !target.has(path) && !current.has(path));
  if (missing.length) return refusal(400, CONFIG_PATH_NOT_FOUND_CODE, `Neither ${request.version} nor the head holds a file at these paths.`, { paths: missing });
  const tally = new ChangeTally('restore');
  const equal: string[] = [];
  const tooLarge = await withinChangeBounds(async () => {
    // The listings first: a path only the head holds is removed, and a path whose sizes differ is written, for certain.
    for (const path of paths) if (!target.has(path)) tally.remove(path);
    const certain = paths.filter((path) => target.has(path) && listingsDiffer(target.get(path), current.get(path)));
    for (const path of certain) tally.reserve(path, listedSize(target.get(path)) ?? 0);
    const sure = new Set(certain);
    const read = (at: string, tree: Map<string, ConfigTreeEntry>, path: string) => bytesOf(cv, at, tree, path, tally.signal);
    await mapWithConcurrency(
      paths.filter((path) => target.has(path)),
      READ_CONCURRENCY,
      async (path) => {
        // A certain write reads the version's side only.
        if (sure.has(path)) return tally.write(path, (await read(request.version, target, path))!);
        const [then, now] = await Promise.all([read(request.version, target, path), read(head, current, path)]);
        if (sameBytes(then, now)) equal.push(path);
        else tally.write(path, then!);
      },
    );
  });
  if (tooLarge) return tooLarge;
  if (tally.writes.size === 0 && tally.removes.length === 0) return headAnswer(cv, project.projectId, head);
  const change = textChange(tally.writes, tally.removes, head, withCallerMessage(restoreMessage(scope, request.version), request.message));
  if ('ok' in change) return change;
  return answerOutcome(await applyConfigChange(writer.actor, project, change, writeOptions(writer, equal)));
}

/**
 * `POST /config/versions/:id/revert`: undo version `id` on the head as ONE new
 * version, `base` = the head this read. Each path `id` changed goes back to
 * its parent's content (removed when `id` added it) when the head still holds
 * what `id` wrote; a path the head changed since: 409 `config_conflict` naming
 * it, nothing saved. A version that changed a path hidden at the head, the
 * version or its parent: 404, nothing saved. A version with no parent: 400
 * `config_version_no_parent`. More to write or remove than one change holds:
 * 400 `config_change_too_large`, counted as the writes are found (see the
 * header); it answers before a conflict does, as the scan never stops at a
 * conflict.
 */
export async function revertConfigVersion(
  writer: ConfigWriter,
  project: ProjectRow,
  cv: ConfigVolume,
  id: string,
  message: string | undefined,
): Promise<ConfigRouteAnswer<ConfigChangeResult>> {
  const commit = await readVersion(cv, id);
  if (!commit) return versionNotFound(id);
  const parent = await parentOf(cv, commit);
  if (!parent) return refusal(400, CONFIG_VERSION_NO_PARENT_CODE, `${id} is the first version of this config: there is no version before it to go back to.`, { version: id });
  const head = cv.head!;
  const [entry] = await entriesOf(cv, project.projectId, [{ commit, parent }]);
  const changed = entry!.paths;
  const hidden = await writer.hiddenAt([id, parent]);
  if (hidden && changed.some(hidden)) return hiddenPathRefusal();
  const [atVersion, atParent, atHead] = await Promise.all([treeAt(cv, id), treeAt(cv, parent), treeAt(cv, head)]);
  const tally = new ChangeTally('revert');
  const conflicts: string[] = [];
  const read = (at: string, tree: Map<string, ConfigTreeEntry>, path: string) => bytesOf(cv, at, tree, path, tally.signal);
  /**
   * Does the head still hold what the version wrote at `path`, by the
   * listings alone? False when they differ, true when the head is the version
   * or neither holds the path, null when only the bytes can tell.
   */
  const heldByListing = (path: string): boolean | null => {
    const [wrote, now] = [atVersion.get(path), atHead.get(path)];
    if (listingsDiffer(wrote, now)) return false;
    return id === head || !now ? true : null;
  };
  /** The head's bytes of `path` when they are what the version wrote; null when the head changed it since. The version's copy is dropped on return. */
  const stillWritten = async (path: string): Promise<Uint8Array | null> => {
    const [wrote, now] = await Promise.all([read(id, atVersion, path), read(head, atHead, path)]);
    return sameBytes(wrote, now) ? now : null;
  };
  const tooLarge = await withinChangeBounds(async () => {
    // The listings first: every conflict, remove and write they settle is counted before any read.
    const toRead: string[] = [];
    for (const path of changed) {
      const held = heldByListing(path);
      const [now, was] = [atHead.get(path), atParent.get(path)];
      if (held === false) conflicts.push(path);
      else if (held && !was) {
        if (now) tally.remove(path);
      } else {
        if (held && listingsDiffer(was, now)) tally.reserve(path, listedSize(was) ?? 0);
        toRead.push(path);
      }
    }
    await mapWithConcurrency(toRead, READ_CONCURRENCY, async (path) => {
      const [now, was] = [atHead.get(path), atParent.get(path)];
      let nowBytes: Uint8Array | null = null;
      if (heldByListing(path) === null) {
        nowBytes = await stillWritten(path);
        if (!nowBytes) return void conflicts.push(path);
        if (!was) return tally.remove(path);
        if (listingsDiffer(was, now)) tally.reserve(path, listedSize(was) ?? 0);
      }
      // Back to the parent's content: written for certain when the listings differ, else when the bytes do.
      if (listingsDiffer(was, now)) return tally.write(path, (await read(parent, atParent, path))!);
      const [back, current] = await Promise.all([read(parent, atParent, path), nowBytes ?? read(head, atHead, path)]);
      if (!sameBytes(back, current)) tally.write(path, back!);
    });
  });
  if (tooLarge) return tooLarge;
  if (conflicts.length) {
    conflicts.sort(byteOrder);
    return refusal(409, CONFIG_CONFLICT_CODE, `The head changed ${conflicts.join(', ')} after ${id}; nothing was saved. Edit those files instead.`, { files: conflicts });
  }
  if (tally.writes.size === 0 && tally.removes.length === 0) return headAnswer(cv, project.projectId, head);
  const change = textChange(tally.writes, tally.removes, head, withCallerMessage(`Revert ${id}`, message));
  if ('ok' in change) return change;
  return answerOutcome(await applyConfigChange(writer.actor, project, change, writeOptions(writer)));
}

/** Thrown reads of an unknown version answer 404; anything else is the caller's to classify. */
export function versionReadRefusal(err: unknown): ConfigRouteRefusal | null {
  return err instanceof ConfigVersionInvalidError ? refusal(404, CONFIG_VERSION_NOT_FOUND_CODE, `The config has no version "${err.version}".`, { version: err.version }) : null;
}
