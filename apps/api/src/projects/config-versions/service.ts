/**
 * The config version routes (Config Volume Plan P4.3), `routes/config-versions.ts`:
 * save a change, list the versions, read one with its files and diff, restore
 * files of an older version, revert one version. Workspaces served from their
 * config volume only: the route answers 409 `config_volume_off`
 * ({@link configVolumeOff}) for a workspace whose config is in git. No new
 * write path into git.
 *
 * Every write goes through `applyConfigChange` (the one write path): its
 * checks, its refusals (status, code and detail, sent unchanged) and its
 * retry. A restore and a revert build ONE change against the head they read
 * (`base`), so a write that moved the head in between answers as any change
 * does: saved on the new head when no path of the change moved, else 409
 * `config_conflict`.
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
 * Restore and revert compare files by their bytes. Two limits, both of the
 * write path: a file is written as UTF-8 text (bytes that are not valid UTF-8
 * answer 422 `config_file_not_text`), and a written file keeps the mode it
 * has at the head (a mode change alone is not restored).
 *
 * The version list and the detail read the path index (`config_version_paths`)
 * for each version's author, message and paths; a version the index lacks
 * takes Platinum's author and message (`Kortix` when it names none) and
 * Platinum's diff for its paths. No error carries file content.
 */
import {
  CONFIG_CHANGE_MAX_PATHS,
  CONFIG_CHANGE_NEEDS_REVIEW_CODE,
  CONFIG_VERSION_DIFF_TEXT_MAX_BYTES,
  CONFIG_VERSION_INVALID_CODE,
  CONFIG_VERSION_NOT_FOUND_CODE,
  CONFIG_VOLUME_OFF_CODE,
  type ConfigChangeRefused,
  type ConfigChangeResult,
  type ConfigRestoreRequest,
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

/** A refusal a route sends as is: its status and its JSON body. */
export interface ConfigRouteRefusal {
  status: 400 | 403 | 404 | 409 | 422 | 503;
  body: Record<string, unknown>;
}

export type ConfigRouteAnswer<T> = { ok: true; body: T } | ({ ok: false } & ConfigRouteRefusal);

const refusal = (status: ConfigRouteRefusal['status'], code: string, error: string, detail: Record<string, unknown> = {}): { ok: false } & ConfigRouteRefusal => ({
  ok: false,
  status,
  body: { error, code, ...detail },
});

/** A refusal of the write path, sent unchanged: its status is `http_status`, its body the whole refusal. */
const writeRefusal = (refused: ConfigChangeRefused): { ok: false } & ConfigRouteRefusal => ({ ok: false, status: refused.http_status, body: refused });

/** The answer of every route on a workspace whose config is in git. */
export function configVolumeOff(): ConfigRouteRefusal {
  return { status: 409, body: { error: 'This workspace keeps its config in git: push a branch and open a change request.', code: CONFIG_VOLUME_OFF_CODE } };
}

/** 404 for a version the config volume does not hold. */
const versionNotFound = (id: string) => refusal(404, CONFIG_VERSION_NOT_FOUND_CODE, `The config has no version "${id}".`, { version: id });

/** 400 for a version id that is not one; null for a well-formed id. */
export function versionIdRefusal(id: string): ConfigRouteRefusal | null {
  return VOLUME_VERSION_ID.test(id) ? null : refusal(400, CONFIG_VERSION_INVALID_CODE, `"${id.slice(0, 64)}" is not a config version id.`);
}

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
}

const writeOptions = (writer: ConfigWriter): ApplyConfigChangeOptions => ({ authType: writer.authType, sessionPrincipal: writer.sessionPrincipal });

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

/** The answer of a write: 200 with the version (`noop` when it is `base`), or the refusal unchanged. */
function answerOutcome(outcome: ConfigChangeOutcome, base: string): ConfigRouteAnswer<ConfigChangeResult> {
  if (outcome.status === 'applied') return { ok: true, body: { status: 'applied', version: outcome.version, noop: outcome.version.id === base } };
  if (outcome.status === 'refused') return writeRefusal(outcome);
  // `head_moved` comes from the git store only, which these routes never write.
  return refusal(409, 'config_conflict', 'Another write moved the config; nothing was saved. Read the config again and redo the change.');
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
 * Each version as a list names it: author and message from the path index,
 * else Platinum's; paths from the index, else Platinum's diff (none for a
 * version with no parent).
 */
async function entriesOf(cv: ConfigVolume, projectId: string, versions: Array<{ commit: VolumeCommit; parent: string | null }>): Promise<ConfigVersionEntry[]> {
  const ids = versions.map((v) => v.commit.id);
  const [records, lists] = await Promise.all([versionRecords(projectId, ids), versionPathLists(projectId, ids)]);
  return mapWithConcurrency(versions, DIFF_CONCURRENCY, async ({ commit, parent }) => {
    const record = records.get(commit.id);
    const said = commit.on_behalf_of;
    const author = record?.author ?? (said ? { kind: authorKindOf(said.kind), id: said.id, label: said.label } : { kind: 'system' as const, id: null, label: 'Kortix' });
    const paths = lists.get(commit.id) ?? (parent ? (await volumeCommitChangedPaths(cv.volume, commit.id)).sort(byteOrder) : []);
    return { id: commit.id, parent_id: parent, author, message: record?.message ?? commit.message ?? '', created_at: record?.createdAt ?? commit.created_at, paths };
  });
}

/**
 * `GET /config/versions`: newest first, `limit` per page, older than the
 * version `cursor` names. `visible` drops the paths the caller's agent and
 * skill scope hides.
 */
export async function listConfigVersionPage(
  cv: ConfigVolume,
  projectId: string,
  page: { limit: number; cursor?: string },
  visible?: (path: string) => boolean,
): Promise<ConfigRouteAnswer<ConfigVersionList>> {
  if (page.cursor !== undefined) {
    if (!VOLUME_VERSION_ID.test(page.cursor)) return refusal(400, CONFIG_VERSION_INVALID_CODE, 'The cursor is not a config version id.');
    if (!(await readVersion(cv, page.cursor))) return versionNotFound(page.cursor);
  }
  // One more than asked: it says whether more follow, and it is the last one's parent.
  const commits = await listVolumeCommits(cv.volume, page.limit + 1, page.cursor ? { before: page.cursor } : {});
  const shown = commits.slice(0, page.limit);
  const entries = await entriesOf(
    cv,
    projectId,
    shown.map((commit, i) => ({ commit, parent: commit.parent_id !== undefined ? commit.parent_id : (commits[i + 1]?.id ?? null) })),
  );
  return {
    ok: true,
    body: {
      versions: entries.map((e) => ({ ...e, paths: visible ? e.paths.filter(visible) : e.paths })),
      next_cursor: commits.length > page.limit ? (shown.at(-1)?.id ?? null) : null,
    },
  };
}

/** Files one version read fetches at once. */
const READ_CONCURRENCY = 8;
/** The time the text diffs of one version detail may take in all; a file the diff does not finish in it is `too_large`. */
const DETAIL_DIFF_BUDGET_MS = 2_000;

/** The bytes of each of `paths` at `at` that `tree` lists; a path it does not list is null. */
async function bytesAt(cv: ConfigVolume, at: string, tree: Map<string, ConfigTreeEntry>, paths: string[]): Promise<Map<string, Uint8Array | null>> {
  const read = await mapWithConcurrency(paths, READ_CONCURRENCY, async (path) => [path, tree.has(path) ? await readConfigFileBytes(cv, path, { at }) : null] as const);
  return new Map(read);
}

async function treeAt(cv: ConfigVolume, at: string): Promise<Map<string, ConfigTreeEntry>> {
  return new Map((await readConfigTree(cv, { at })).map((e) => [e.path, e]));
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

/**
 * `GET /config/versions/:id`: the version, every file it holds (sha256, size,
 * mode), and its diff against its parent for the paths it changed.
 */
export async function readConfigVersionDetail(
  cv: ConfigVolume,
  projectId: string,
  id: string,
  visible?: (path: string) => boolean,
): Promise<ConfigRouteAnswer<ConfigVersionDetail>> {
  const commit = await readVersion(cv, id);
  if (!commit) return versionNotFound(id);
  const parent = await parentOf(cv, commit);
  const [entry] = await entriesOf(cv, projectId, [{ commit, parent }]);
  const show = (path: string) => !visible || visible(path);
  const [tree, parentTree] = await Promise.all([treeAt(cv, id), parent ? treeAt(cv, parent) : Promise.resolve(new Map<string, ConfigTreeEntry>())]);
  const listed = [...tree.keys()].filter(show);
  const now = await bytesAt(cv, id, tree, listed);
  const files: ConfigVersionFile[] = listed.map((path) => {
    const bytes = now.get(path)!;
    return { path, sha256: sha256(bytes!), size: bytes!.byteLength, mode: tree.get(path)?.mode ?? null };
  });
  const changed = entry!.paths.filter(show);
  const before = parent ? await bytesAt(cv, parent, parentTree, changed) : new Map<string, Uint8Array | null>();
  const after = await bytesAt(cv, id, tree, changed.filter((path) => !now.has(path)));
  const deadline = performance.now() + DETAIL_DIFF_BUDGET_MS;
  const diff: ConfigVersionDiffFile[] = [];
  for (const path of changed) {
    const old = before.get(path) ?? null;
    const cur = now.get(path) ?? after.get(path) ?? null;
    const modes: [number | undefined, number | undefined] = [parentTree.get(path)?.mode, tree.get(path)?.mode];
    if (sameBytes(old, cur) && gitFileMode(modes[0]) === gitFileMode(modes[1])) continue;
    diff.push(diffFile(path, old, cur, modes, deadline));
  }
  return { ok: true, body: { version: { ...entry!, paths: changed }, files, diff } };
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

/** `POST /config/changes`: the write path's outcome, as it answers. */
export async function submitConfigChange(writer: ConfigWriter, project: ProjectRow, change: ConfigChange): Promise<ConfigRouteAnswer<ConfigChangeResult>> {
  return answerOutcome(await applyConfigChange(writer.actor, project, change, writeOptions(writer)), change.base);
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
function textChange(writes: Map<string, Uint8Array>, removes: string[], base: string, message: string): ConfigChange | ConfigRouteRefusal {
  const files: ConfigChange['files'] = [];
  const binary: string[] = [];
  for (const [path, bytes] of writes) {
    const content = textOf(bytes);
    if (content === null) binary.push(path);
    else files.push({ path, content });
  }
  if (binary.length) return refusal(422, 'config_file_not_text', 'These files are not UTF-8 text; a config change writes text only. Nothing was saved.', { paths: binary });
  return { files, removes, base, message };
}

/**
 * `POST /config/restore`: make the head equal to `version` for `paths` (every
 * path of either side when omitted) as ONE new version, `base` = the head this
 * read. A path at neither side: 400 `config_path_not_found`. More paths to
 * write or remove than one change names: the write path's bound refusal (400
 * `config_change_too_large`), counted before any file is read. Every path
 * already equal: 200 `noop`, nothing saved.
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
  let scope: string[] | null = null;
  if (request.paths) {
    const normalized = request.paths.map((path) => {
      try {
        return normalizeTreePath(path);
      } catch {
        return null;
      }
    });
    const bad = request.paths.filter((_, i) => !normalized[i]);
    if (bad.length) return refusal(400, 'config_path_invalid', 'A restore path names one file, relative to the config root.', { paths: bad });
    scope = [...new Set(normalized as string[])];
  }
  const [target, current] = await Promise.all([treeAt(cv, request.version), treeAt(cv, head)]);
  const paths = scope ?? [...new Set([...target.keys(), ...current.keys()])].sort(byteOrder);
  const missing = paths.filter((path) => !target.has(path) && !current.has(path));
  if (missing.length) return refusal(400, 'config_path_not_found', `Neither ${request.version} nor the head holds a file at these paths.`, { paths: missing });
  const removes = paths.filter((path) => !target.has(path));
  const added = paths.filter((path) => target.has(path) && !current.has(path));
  const both = paths.filter((path) => target.has(path) && current.has(path));
  // The bound, before any read: a path only one side holds is written or removed for certain.
  if (removes.length + added.length > CONFIG_CHANGE_MAX_PATHS) {
    return refusal(400, 'config_change_too_large', `A change names at most ${CONFIG_CHANGE_MAX_PATHS} paths; this restore names at least ${removes.length + added.length}. Nothing was saved.`);
  }
  const [then, nowBytes] = await Promise.all([bytesAt(cv, request.version, target, [...added, ...both]), bytesAt(cv, head, current, both)]);
  const writes = new Map<string, Uint8Array>();
  for (const path of [...added, ...both]) if (!sameBytes(then.get(path), nowBytes.get(path))) writes.set(path, then.get(path)!);
  if (writes.size === 0 && removes.length === 0) return headAnswer(cv, project.projectId, head);
  const label = scope ? scope.join(', ') : 'all';
  const first = `Restore ${Buffer.byteLength(label) > SCOPE_LABEL_MAX_BYTES ? `${scope!.length} paths` : label} to ${request.version}`;
  const change = textChange(writes, removes, head, withCallerMessage(first, request.message));
  if ('status' in change) return { ok: false, ...change };
  return answerOutcome(await applyConfigChange(writer.actor, project, change, writeOptions(writer)), head);
}

/**
 * `POST /config/versions/:id/revert`: undo version `id` on the head as ONE new
 * version, `base` = the head this read. Each path `id` changed goes back to
 * its parent's content (removed when `id` added it) when the head still holds
 * what `id` wrote; a path the head changed since: 409 `config_conflict` naming
 * it, nothing saved. A version with no parent: 400 `config_version_no_parent`.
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
  if (!parent) return refusal(400, 'config_version_no_parent', `${id} is the first version of this config: there is no version before it to go back to.`, { version: id });
  const head = cv.head!;
  const [entry] = await entriesOf(cv, project.projectId, [{ commit, parent }]);
  const changed = entry!.paths;
  const [atVersion, atParent, atHead] = await Promise.all([treeAt(cv, id), treeAt(cv, parent), treeAt(cv, head)]);
  const [wrote, was, now] = await Promise.all([bytesAt(cv, id, atVersion, changed), bytesAt(cv, parent, atParent, changed), bytesAt(cv, head, atHead, changed)]);
  const conflicts = changed.filter((path) => !sameBytes(now.get(path), wrote.get(path)));
  if (conflicts.length) {
    return writeRefusal({
      status: 'refused',
      http_status: 409,
      code: 'config_conflict',
      error: `The head changed ${conflicts.join(', ')} after ${id}; nothing was saved. Edit those files instead.`,
      files: conflicts,
    });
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
  if ('status' in change) return { ok: false, ...change };
  return answerOutcome(await applyConfigChange(writer.actor, project, change, writeOptions(writer)), head);
}

/** Thrown reads of an unknown version answer 404; anything else is the caller's to classify. */
export function versionReadRefusal(err: unknown): ConfigRouteRefusal | null {
  return err instanceof ConfigVersionInvalidError ? { status: 404, body: { error: `The config has no version "${err.version}".`, code: CONFIG_VERSION_NOT_FOUND_CODE } } : null;
}
