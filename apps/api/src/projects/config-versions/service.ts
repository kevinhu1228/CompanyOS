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
 * them in between answers 409 too, so a 200 always leaves the head equal to
 * the version for every restored path.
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
 * The agent and skill scope (`resourceDenierAtRef`): a path is hidden from a
 * caller when the head config, or the config at a version the request reads,
 * makes it the file of an agent or a skill outside the caller's scope.
 * - The detail hides paths by the head and by the version and its parent.
 * - The list hides each version's paths by the head and by that version and
 *   its parent; a version whose config (or its parent's) fails to load shows
 *   no paths. When the scope applies, a page holds at most
 *   `CONFIG_VERSIONS_SCOPED_PAGE_MAX` versions (one config read each).
 * - A write that touches a hidden path (a change by the head and its `base`,
 *   a restore by the head and the version, a revert by the head and the
 *   version and its parent) answers 404 `config_file_not_found`, which names
 *   no path, and saves nothing. A restore of every path leaves hidden paths
 *   out. No refusal names a hidden path.
 *
 * Restore and revert compare files by their bytes. Two limits, both of the
 * write path: a file is written as UTF-8 text (bytes that are not valid UTF-8
 * answer 422 `config_file_not_text`), and a written file keeps the mode it
 * has at the head (a mode change alone is not restored).
 *
 * Cost: versions never change, so what Platinum says about one is kept per
 * process, per (volume, version): the paths a version changed (when the path
 * index lacks them) and the detail's files and diff, each in a bounded LRU.
 * The detail hashes each file as it reads it and keeps only the hash; it
 * lists at most `CONFIG_VERSION_FILES_MAX` files (`files_truncated`). The
 * list and the detail read author and message from the path index each time.
 * No error carries file content.
 */
import {
  CONFIG_CHANGE_MAX_PATHS,
  CONFIG_CHANGE_NEEDS_REVIEW_CODE,
  CONFIG_CONFLICT_CODE,
  CONFIG_FILE_HIDDEN_CODE,
  CONFIG_FILE_NOT_TEXT_CODE,
  CONFIG_PATH_NOT_FOUND_CODE,
  CONFIG_VERSION_DIFF_TEXT_MAX_BYTES,
  CONFIG_VERSION_FILES_MAX,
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
import { fileChangePatch, gitFileMode, looksBinary } from '../git/commits';
import { normalizeTreePath } from '../git/mirror';
import type { ProjectRow } from '../lib/serializers';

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

/** The caller's agent and skill scope at the head and at each of `refs` (at most 2), as one test. */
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

/** A bounded LRU of promises: a rejected load is dropped, so the next request reads again. */
function lruGet<T>(map: Map<string, Promise<T>>, max: number, key: string, load: () => Promise<T>): Promise<T> {
  const hit = map.get(key);
  if (hit) {
    map.delete(key);
    map.set(key, hit);
    return hit;
  }
  const loading = load();
  map.set(key, loading);
  loading.catch(() => map.delete(key));
  while (map.size > max) map.delete(map.keys().next().value!);
  return loading;
}

/** Versions whose changed paths (from Platinum's diff) one process keeps. */
const CHANGED_PATHS_MEMO_MAX = 2_000;
/** Version details (files and diff) one process keeps. */
const CONTENT_MEMO_MAX = 32;

// replica-local: versions never change; each replica keeps what it read of one, bounded, and a miss reads Platinum again.
const changedPathsMemo = new Map<string, Promise<string[]>>();
// replica-local: versions never change; each replica keeps what it read of one, bounded, and a miss reads Platinum again.
const contentMemo = new Map<string, Promise<VersionContent>>();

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
      (parent ? await lruGet(changedPathsMemo, CHANGED_PATHS_MEMO_MAX, memoKey(cv, commit.id), async () => (await volumeCommitChangedPaths(cv.volume, commit.id)).sort(byteOrder)) : []);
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

/** Files one version read fetches at once. */
const READ_CONCURRENCY = 8;
/** The time the text diffs of one version detail may take in all; a file the diff does not finish in it is `too_large`. */
const DETAIL_DIFF_BUDGET_MS = 2_000;

async function treeAt(cv: ConfigVolume, at: string): Promise<Map<string, ConfigTreeEntry>> {
  return new Map((await readConfigTree(cv, { at })).map((e) => [e.path, e]));
}

/** The bytes of `path` at `at` when `tree` lists it; null when it does not. */
const bytesOf = async (cv: ConfigVolume, at: string, tree: Map<string, ConfigTreeEntry>, path: string): Promise<Uint8Array | null> =>
  tree.has(path) ? readConfigFileBytes(cv, path, { at }) : null;

/** The bytes of each of `paths` at `at` that `tree` lists; a path it does not list is null. */
async function bytesAt(cv: ConfigVolume, at: string, tree: Map<string, ConfigTreeEntry>, paths: string[]): Promise<Map<string, Uint8Array | null>> {
  return new Map(await mapWithConcurrency(paths, READ_CONCURRENCY, async (path) => [path, await bytesOf(cv, at, tree, path)] as const));
}

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const sameBytes = (a: Uint8Array | null | undefined, b: Uint8Array | null | undefined) => (a ?? null) === null || (b ?? null) === null ? (a ?? null) === (b ?? null) : Buffer.compare(a!, b!) === 0;

/** One path's change for the detail: a unified diff, or none for a binary file or one over the bound. */
function diffFile(path: string, before: Uint8Array | null, after: Uint8Array | null, modes: [number | undefined, number | undefined], deadline: number): ConfigVersionDiffFile {
  const status = before === null ? 'added' : after === null ? 'removed' : 'changed';
  const omitted = (why: 'binary' | 'too_large'): ConfigVersionDiffFile => ({ path, status, patch: null, patch_omitted: why });
  if (looksBinary(before ?? new Uint8Array()) || looksBinary(after ?? new Uint8Array())) return omitted('binary');
  if ((before?.byteLength ?? 0) + (after?.byteLength ?? 0) > CONFIG_VERSION_DIFF_TEXT_MAX_BYTES) return omitted('too_large');
  const left = deadline - performance.now();
  const change = fileChangePatch(path, before, after, { oldMode: gitFileMode(modes[0]), newMode: gitFileMode(modes[1]), maxTextBytes: CONFIG_VERSION_DIFF_TEXT_MAX_BYTES, timeoutMs: left });
  // The line diff did not finish in the time left: git's binary form.
  if (/\nBinary files .* differ\n$/.test(change.patch)) return omitted('too_large');
  return { path, status, patch: change.patch, patch_omitted: null };
}

/** What a detail reads from Platinum for one version, every path included: kept per (volume, version). */
interface VersionContent {
  files: ConfigVersionFile[];
  filesTruncated: boolean;
  diff: ConfigVersionDiffFile[];
}

/**
 * The files of version `id` (the first {@link CONFIG_VERSION_FILES_MAX} in
 * byte order, each hashed as it is read and its bytes dropped) and its diff
 * against `parent` for `changed` (each pair read, diffed and dropped).
 */
async function readVersionContent(cv: ConfigVolume, id: string, parent: string | null, changed: string[]): Promise<VersionContent> {
  const [tree, parentTree] = await Promise.all([treeAt(cv, id), parent ? treeAt(cv, parent) : Promise.resolve(new Map<string, ConfigTreeEntry>())]);
  const listed = [...tree.keys()].slice(0, CONFIG_VERSION_FILES_MAX);
  const files = await mapWithConcurrency(listed, READ_CONCURRENCY, async (path): Promise<ConfigVersionFile> => {
    const bytes = (await bytesOf(cv, id, tree, path))!;
    return { path, sha256: sha256(bytes), size: bytes.byteLength, mode: tree.get(path)?.mode ?? null };
  });
  const deadline = performance.now() + DETAIL_DIFF_BUDGET_MS;
  const diffs = await mapWithConcurrency(changed, READ_CONCURRENCY, async (path) => {
    const [old, cur] = await Promise.all([parent ? bytesOf(cv, parent, parentTree, path) : Promise.resolve(null), bytesOf(cv, id, tree, path)]);
    const modes: [number | undefined, number | undefined] = [parentTree.get(path)?.mode, tree.get(path)?.mode];
    if (sameBytes(old, cur) && gitFileMode(modes[0]) === gitFileMode(modes[1])) return null;
    return diffFile(path, old, cur, modes, deadline);
  });
  return { files, filesTruncated: tree.size > listed.length, diff: diffs.filter((d): d is ConfigVersionDiffFile => d !== null) };
}

/**
 * `GET /config/versions/:id`: the version, its files (sha256, size, mode),
 * and its diff against its parent for the paths it changed, without the
 * paths the caller's scope hides at the head, the version or its parent.
 */
export async function readConfigVersionDetail(cv: ConfigVolume, projectId: string, id: string, hiddenAt: ScopeAt): Promise<ConfigRouteAnswer<ConfigVersionDetail>> {
  const commit = await readVersion(cv, id);
  if (!commit) return versionNotFound(id);
  const parent = await parentOf(cv, commit);
  const [entry] = await entriesOf(cv, projectId, [{ commit, parent }]);
  const [hidden, content] = await Promise.all([
    hiddenAt(parent ? [id, parent] : [id]),
    lruGet(contentMemo, CONTENT_MEMO_MAX, memoKey(cv, id), () => readVersionContent(cv, id, parent, entry!.paths)),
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

/** The bytes of a scope label in a generated message, at most: past it the message counts the paths. */
const SCOPE_LABEL_MAX_BYTES = 512;

const withCallerMessage = (first: string, message: string | undefined) => (message?.trim() ? `${first}\n\n${message.trim()}` : first);

/** The change that writes `writes` (path → bytes) and removes `removes`, or 422 naming each file that is not text. */
function textChange(writes: Map<string, Uint8Array>, removes: string[], base: string, message: string): ConfigChange | ({ ok: false } & ConfigRouteRefusal) {
  const files: ConfigChange['files'] = [];
  const binary: string[] = [];
  for (const [path, bytes] of writes) {
    const content = textOf(bytes);
    if (content === null) binary.push(path);
    else files.push({ path, content });
  }
  if (binary.length) return refusal(422, CONFIG_FILE_NOT_TEXT_CODE, 'These files are not UTF-8 text; a config change writes text only. Nothing was saved.', { paths: binary });
  return { files, removes, base, message };
}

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

/**
 * `POST /config/restore`: make the head equal to `version` for `paths` (every
 * path of either side the caller's scope shows, when omitted) as ONE new
 * version, `base` = the head this read. A path hidden at the head or the
 * version: 404, nothing saved. A path at neither side: 400
 * `config_path_not_found`. More paths to write or remove than one change
 * names: 400 `config_change_too_large`, counted before any file is read.
 * Every path already equal: 200 `noop`, nothing saved. The paths found equal
 * guard the save (`guardPaths`): one that another write moves before the save
 * answers 409.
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
  const removes = paths.filter((path) => !target.has(path));
  const added = paths.filter((path) => target.has(path) && !current.has(path));
  const both = paths.filter((path) => target.has(path) && current.has(path));
  // The bound, before any read: a path only one side holds is written or removed for certain.
  if (removes.length + added.length > CONFIG_CHANGE_MAX_PATHS) {
    return refusal(400, 'config_change_too_large', `A change names at most ${CONFIG_CHANGE_MAX_PATHS} paths; this restore names at least ${removes.length + added.length}. Nothing was saved.`);
  }
  const [then, nowBytes] = await Promise.all([bytesAt(cv, request.version, target, [...added, ...both]), bytesAt(cv, head, current, both)]);
  const writes = new Map<string, Uint8Array>();
  const equal: string[] = [];
  for (const path of [...added, ...both]) {
    if (sameBytes(then.get(path), nowBytes.get(path))) equal.push(path);
    else writes.set(path, then.get(path)!);
  }
  if (writes.size === 0 && removes.length === 0) return headAnswer(cv, project.projectId, head);
  const label = scope ? scope.join(', ') : 'all';
  const first = `Restore ${Buffer.byteLength(label) > SCOPE_LABEL_MAX_BYTES ? `${scope!.length} paths` : label} to ${request.version}`;
  const change = textChange(writes, removes, head, withCallerMessage(first, request.message));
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
 * `config_version_no_parent`.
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
  const [wrote, was, now] = await Promise.all([bytesAt(cv, id, atVersion, changed), bytesAt(cv, parent, atParent, changed), bytesAt(cv, head, atHead, changed)]);
  const conflicts = changed.filter((path) => !sameBytes(now.get(path), wrote.get(path)));
  if (conflicts.length) {
    return refusal(409, CONFIG_CONFLICT_CODE, `The head changed ${conflicts.join(', ')} after ${id}; nothing was saved. Edit those files instead.`, { files: conflicts });
  }
  const writes = new Map<string, Uint8Array>();
  const removes: string[] = [];
  for (const path of changed) {
    const back = was.get(path) ?? null;
    if (sameBytes(back, now.get(path))) continue;
    if (back === null) removes.push(path);
    else writes.set(path, back);
  }
  if (writes.size === 0 && removes.length === 0) return headAnswer(cv, project.projectId, head);
  const change = textChange(writes, removes, head, withCallerMessage(`Revert ${id}`, message));
  if ('ok' in change) return change;
  return answerOutcome(await applyConfigChange(writer.actor, project, change, writeOptions(writer)));
}

/** Thrown reads of an unknown version answer 404; anything else is the caller's to classify. */
export function versionReadRefusal(err: unknown): ConfigRouteRefusal | null {
  return err instanceof ConfigVersionInvalidError ? refusal(404, CONFIG_VERSION_NOT_FOUND_CODE, `The config has no version "${err.version}".`, { version: err.version }) : null;
}
