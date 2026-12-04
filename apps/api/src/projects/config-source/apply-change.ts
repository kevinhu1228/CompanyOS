/**
 * The one write path of workspace config (Config Volume Plan P4.1): every
 * config writer saves a change through `applyConfigChange`.
 *
 * A change names the files it writes (whole), the paths it removes, the
 * version the writer read (`base`) and a message. It carries only the files
 * it changed, so it never writes back an old copy of another file.
 *
 * The store is the one reads use (./index.ts): the config volume when the
 * flag `config_volume` is on and the workspace has a volume head, else git.
 *
 * What the caller owns, before it calls: loading the project with read
 * access (`loadProjectForUser(..., 'read')`), the agent-session workspace
 * check (`assertAgentSessionWorkspaceAllowsRepository`), and the right to
 * land the change: `project.gitops.push` for a direct write, the merge rules
 * for a change-request merge, `project.config.automerge` for an automerge.
 * An automerge caller never passes `allowSecrets`.
 *
 * Both stores run the same checks, in the same order, on what they read
 * through the store that will be written; only the save differs. One change
 * by one actor has the same outcome on both stores: a flag flip never changes
 * who may write what.
 *
 * First, once, before any storage call: the change itself (a path that names
 * no file, holds a control character (C0, DEL, C1), holds what git reads as
 * a pathspec (a segment that starts with `:`, a leading `-`) or is named
 * twice, a file over the size bound: 400; more than `CONFIG_CHANGE_MAX_PATHS`
 * paths or `CONFIG_CHANGE_MAX_BYTES` bytes of files, the bounds of one config
 * import, or a message over `CONFIG_CHANGE_MAX_MESSAGE_BYTES`: 400
 * `config_change_too_large`). Then `base`: no version id of the store
 * (`config_base_invalid`), or one the store does not know
 * (`config_base_unknown`): 400; a remove of a path `base` does not hold: 400.
 *
 * Git: the checks below run once, on the repo at `base`. Then the git writer
 * commits on `base` as today (`configWriterFor(project).applyChange`): the
 * commit, the answers (`applied`, `head_moved`) and the SQL are today's. The
 * commit author is `Kortix`, as today's server-side config writes commit.
 *
 * Volume: the checks run on every save attempt, against the head that
 * attempt saves on (attempt 1: `base`). Both stores: before = the config at
 * that version, after = that version plus the change. In this order (the
 * merge's checks, `change-request-merge.ts`):
 * 1. Config paths: a path that is workspace content (`memory/`,
 *    `apps/<slug>/`), or that is no config path (`isConfigPath`, with the
 *    manifest names and the references of before and after): 400
 *    `config_path_invalid`. Git checks every path of the change (the repo
 *    holds app source and CI too); the volume checks a path new to it (the
 *    import put only config paths there).
 * 2. Write rights per path, as the direct routes assert them: `agents/` needs
 *    `project.agent.write` (the agent config route); `skills/` needs
 *    `project.skill.write`, and a remove there also `project.agent.write`
 *    (the skills route); every other path `project.file.write` (the files
 *    route). The manifest (at either side) and a file it imports both before
 *    and after the change need no path right: they take only the section
 *    actions of check 3, as the agent config route edits `kortix.yaml` with
 *    `project.agent.write` alone. A change never exempts a file by importing
 *    it: a file it adds to the import set (present at `base` or not) and a
 *    file it drops from it take their path right. 403 naming the action,
 *    with the route's code.
 * 3. Section permissions: each `kortix.yaml` section the change moves needs
 *    the action its direct route asserts (`requiredManifestActions`); a change
 *    after which an agent newly holds `project.config.automerge` needs a
 *    writer who holds it (`grantNewlyHolds`; My Kortix is not counted: it acts
 *    as the person who starts each of its sessions). 403 naming the action.
 * 4. Grant ceiling: a governed agent grants only what it holds, to an agent
 *    or to the `default` session (`default_agent`), and leaves no governed
 *    manifest ungoverned (`assertNoGrantEscalationBy`). A side that does not
 *    compile is governed, its default session denied. 403
 *    `agent_grant_escalation`.
 * 5. Secret scan of the lines each file adds over its text at `base`, once,
 *    each file on its own (the per-file check below proves the changed paths
 *    hold the same bytes and mode at every head a retry saves on). 422 `config_secret_detected`;
 *    only a person with their full identity, no session principal, and
 *    `allowSecrets` saves past it (any other caller that asks: 403
 *    `config_secret_override_refused`). The diff of all files shares one
 *    2-second budget; after it, every line of the remaining files is scanned.
 * 6. Validation of the tree the save makes, compiled through the P3.3 compile
 *    function: 422 `MANIFEST_INVALID` with issues.
 * Then the save with `base_id` and each file's mode: its mode at `base`
 * (from the listing, or from Platinum's stat when the listing names none;
 * any execute bit keeps 0o755), 0o644 for a new file. On `head_moved`: read
 * the new head; when no path of the change differs between `base` and it
 * (bytes, mode, or presence; a mode a listing does not name on either side
 * is read from the stat of both sides), run checks 1 to 4 and 6 again on it
 * and save on it; else 409 `config_conflict` naming the paths. At most {@link MAX_SAVES}
 * saves, then 503 `config_busy`. A `head_moved` with `merge_pending` (a merge
 * job is about to move the head) first waits for the head to change,
 * without spending a save: a head read after 250 ms, doubling, all the waits
 * of one call at most {@link MERGE_WAIT_MS}. A `merge_pending` after those
 * are spent answers 503 `config_busy`.
 *
 * After the save: store the compile record of the new version, record the
 * path index (the writer's author and message replace what a path-index fill
 * recorded first), then `notifyConfigVersionSaved`. A failure here is logged
 * and never undoes the save. A `noop` answer (the change equals the head) writes
 * nothing; the outcome says so (`noop: true`).
 *
 * `guardPaths` (volume only): paths the change relies on without naming them
 * (a restore's paths that already match). A retry after `head_moved` compares
 * them with the change's own paths, so a write that moved one answers 409
 * `config_conflict`. Their states at `base` are read on the first retry only.
 *
 * Platinum reads (the volume client; Postgres reads are not counted):
 * - the first attempt: per distinct folder of the changed paths, one listing
 *   at `base` (for the mode); per written file present at `base`, one file
 *   read, and one stat when the listing names no mode; plus the compile of
 *   `base` (listings and the manifest and its imports). The file reads and the compile reads are skipped when `base`'s
 *   stored compile record holds them;
 * - each save: one head read (the reconcile), one plan, the missing blocks,
 *   one commit;
 * - each wait for a pending merge: one head read per wait;
 * - each retry after `head_moved`: one head read, then per distinct folder one
 *   listing and per present changed path one file read at the new head, plus
 *   what the new head's compile needs beyond its stored record (none when a
 *   write through here saved it); per changed path with the same bytes whose
 *   mode a listing does not name, one stat at the new head (and one at `base`
 *   when the first attempt did not stat it).
 *
 * Git reads: one fetch when the mirror does not hold `base` yet, one
 * `ls-tree` of `base`, one read per changed file present at `base`, and the
 * files the compile of `base` reads; then the git writer's own.
 *
 * A save that throws a `CONFIG_SAVE_MAY_HAVE_LANDED` code is never sent
 * again here: it throws to the caller, which answers it as the volume client
 * does (503 or 409 with that code). The caller learns the outcome from the
 * head: the next read of the versions (or the next write, which reconciles).
 */
import {
  CONFIG_CHANGE_MAX_BYTES,
  CONFIG_CHANGE_MAX_MESSAGE_BYTES,
  CONFIG_CHANGE_MAX_PATHS,
  CONFIG_PATH_CONTROL_CHARACTER,
  CONFIG_PATH_PATHSPEC,
  type ConfigAuthor,
  type ConfigChangeApplied,
  type ConfigChangeFile,
  type ConfigChangeRefused,
  type ConfigVersionId,
} from '@kortix/api-contract';
import { parseManifestText, validateManifest, type ManifestIssue } from '@kortix/manifest-schema';
import { structuredPatch } from 'diff';
import { createHash } from 'node:crypto';
import { HTTPException } from 'hono/http-exception';
import { DriveStorageError } from '../../drives/volumes';
import { PROJECT_ACTIONS } from '../../iam/actions';
import type { Actor } from '../../iam/actor';
import { assertNoGrantEscalationBy } from '../../iam/agent-grant-ceiling';
import { authorize } from '../../iam/authorize';
import { buildDenialError } from '../../iam/denial-message';
import { actsAsFullIdentity } from '../../iam/person-credential';
import { logger } from '../../lib/logger';
import { boundedIssues } from '../../openapi';
import { grantNewlyHolds } from '../agents/automerge-grant';
import { grantsOfManifestText, unreadManifestGrants } from '../agents/grants';
import { requiredManifestActions } from '../change-request-policy';
import {
  CONFIG_FILE_MAX_BYTES,
  findConfigVolume,
  readConfigTree,
  readLiveConfigHead,
  reconcileConfigHead,
  saveConfigVersionBytes,
  statConfigFileMode,
  type ConfigFileMode,
  type ConfigVolume,
} from '../config-volume/index';
import { storeCompiledVersion, versionReaderOf } from '../config-volume/compiled';
import { CONFIG_PATH_MAX_BYTES, recordVersionPaths } from '../config-volume/paths';
import { compileFromReader, emptyRecord, listKey, recordedFile, type CompileRecord, type CompiledVersion, type VersionReader } from '../config-volume/record';
import { normalizeTreePath } from '../git/mirror';
import type { GitBackedProject } from '../git/types';
import { withProjectGitAuth } from '../lib/git';
import { notifyConfigVersionSaved } from '../lib/config-convergence-triggers';
import { resolveUserIdentities } from '../lib/user-identity';
import { scanFilePatches, type SecretScan } from '../secret-scan';
import { configReferences, isConfigPath, isContentPath } from './config-paths';
import { gitCommitFiles, gitRefReader, lazyGitProject } from './git';
import { configVolumeFlag, configWriterFor, type ConfigStoreProject } from './index';
import { ConfigVersionInvalidError, GIT_VERSION_ID, VOLUME_VERSION_ID, servableVolumeHead, type ConfigWriteResult } from './types';

/** The most saves one change sends: the first, and two after a `head_moved` with no conflict. */
export const MAX_SAVES = 3;

/** The time the secret scan's diffs of one change may take in all; after it, every line of the remaining files is scanned. */
const SCAN_DIFF_BUDGET_MS = 2_000;

/** The waits for a pending merge of one change, in all. */
export const MERGE_WAIT_MS = 5_000;
/** The first wait for a pending merge; each next one doubles. */
const MERGE_POLL_FIRST_MS = 250;

/** A change to save as one version. */
export interface ConfigChange {
  files: ConfigChangeFile[];
  removes: string[];
  /** The version the writer read. */
  base: ConfigVersionId;
  message: string;
  /** A person who checked a secret finding saves anyway: only with their full identity, never as a session principal. An automerge never passes it. */
  allowSecrets?: boolean;
}

/**
 * What the caller knows about the request beyond the actor. A caller that
 * passes `authType` passes `sessionPrincipal` too: the type requires it, so
 * no request can be taken for the person by leaving it out.
 */
export type ApplyConfigChangeOptions = {
  /** Kortix itself writes (a migration, a scheduled job): the author is `system`. */
  system?: boolean;
  /** The clock of the stored compile record (tests). */
  now?: Date;
  /**
   * Volume only: paths the change does not name but relies on (a restore's
   * paths that already match the version it restores). A retry after
   * `head_moved` compares them as it compares the change's own paths: one that
   * moved since `base` answers 409 `config_conflict` naming it, nothing saved.
   */
  guardPaths?: string[];
} & (
  | {
      /** `c.get('authType')`: with the actor, decides whether the caller is the person (`actsAsFullIdentity`). */
      authType: string;
      /** The request acts as a session principal (`isProjectSessionPrincipal`): never the person, as the merge rules it. */
      sessionPrincipal: boolean;
    }
  | { authType?: undefined; sessionPrincipal?: undefined }
);

/**
 * `applied` with the new version, or `refused` with its status, code and
 * detail. `head_moved` comes only from the git store (its writer's answer,
 * unchanged); the volume store answers a moved head itself.
 */
export type ConfigChangeOutcome = ConfigChangeAppliedOutcome | ConfigChangeRefused | Extract<ConfigWriteResult, { status: 'head_moved' }>;

/** `applied`; on the volume, `noop` says whether the change equaled the head it saved on (no new version). */
export type ConfigChangeAppliedOutcome = ConfigChangeApplied & { noop?: boolean };

type RefusalDetail = Omit<ConfigChangeRefused, 'status' | 'http_status' | 'code' | 'error'>;

function refused(httpStatus: ConfigChangeRefused['http_status'], code: string, error: string, detail: RefusalDetail = {}): ConfigChangeRefused {
  return { status: 'refused', http_status: httpStatus, code, error, ...detail };
}

/** A file's text, the sha256 of its bytes, and its mode (null when the listing names none). */
type FileState = [text: string, sha: string, mode: number | null];

/** One normalized change, with each written file's bytes. */
interface PlannedChange {
  files: Array<{ path: string; content: string; bytes: Uint8Array; sha: string }>;
  removes: string[];
}

/**
 * Save `change` as one version of `project`'s config, for `actor`. See the
 * header for the store rule, what the caller owns, the checks and their order.
 */
export async function applyConfigChange(
  actor: Actor,
  project: ConfigStoreProject,
  change: ConfigChange,
  opts: ApplyConfigChangeOptions = {},
): Promise<ConfigChangeOutcome> {
  const planned = planChange(change);
  if ('status' in planned) return planned;
  const cv = await servingVolume(project);
  try {
    if (!cv) return await applyToGit(actor, project, change, planned, opts);
    if (!VOLUME_VERSION_ID.test(change.base)) return refused(400, 'config_base_invalid', `"${change.base}" is not a config version id.`, { base: change.base });
    return await applyToVolume(actor, project, cv, change, planned, opts);
  } catch (err) {
    if (err instanceof ConfigVersionInvalidError && err.version === change.base) {
      return refused(400, 'config_base_unknown', `The config has no version "${change.base}".`, { base: change.base });
    }
    throw err;
  }
}

/** The config volume that serves `project` (flag on, a servable head), or null: git serves it. No query for a flag-off `ProjectRow`. */
async function servingVolume(project: ConfigStoreProject): Promise<ConfigVolume | null> {
  if (!(await configVolumeFlag(project))) return null;
  const cv = await findConfigVolume(project.projectId);
  return cv && servableVolumeHead(cv.head) ? cv : null;
}

/**
 * Paths normalized and checked, before any storage call; a refusal names
 * every bad path. A change names at most {@link CONFIG_CHANGE_MAX_PATHS} paths
 * and {@link CONFIG_CHANGE_MAX_BYTES} bytes of files (the bounds of one config
 * import request), a message of at most {@link CONFIG_CHANGE_MAX_MESSAGE_BYTES}
 * bytes (it is recorded for every path), and no path holds a control
 * character or what git reads as a pathspec.
 */
function planChange(change: ConfigChange): PlannedChange | ConfigChangeRefused {
  const normalize = (path: string): string | null => {
    try {
      const normalized = normalizeTreePath(path);
      return normalized && Buffer.byteLength(normalized, 'utf8') <= CONFIG_PATH_MAX_BYTES ? normalized : null;
    } catch {
      return null;
    }
  };
  const all = [...change.files.map((f) => f.path), ...change.removes];
  if (all.length === 0) return refused(400, 'config_change_empty', 'A change writes or removes at least one file.');
  if (all.length > CONFIG_CHANGE_MAX_PATHS) {
    return refused(400, 'config_change_too_large', `A change names at most ${CONFIG_CHANGE_MAX_PATHS} paths; this one names ${all.length}.`);
  }
  const messageBytes = Buffer.byteLength(change.message, 'utf8');
  if (messageBytes > CONFIG_CHANGE_MAX_MESSAGE_BYTES) {
    return refused(400, 'config_change_too_large', `The message of a change holds at most ${CONFIG_CHANGE_MAX_MESSAGE_BYTES} bytes; this one holds ${messageBytes}.`);
  }
  const control = all.filter((path) => CONFIG_PATH_CONTROL_CHARACTER.test(path));
  if (control.length) return refused(400, 'config_path_invalid', 'A change path holds no control character.', { paths: control });
  const bad = all.filter((path) => normalize(path) === null);
  if (bad.length) return refused(400, 'config_path_invalid', 'A change path names one file, relative to the config root.', { paths: bad });
  const pathspec = all.filter((path) => CONFIG_PATH_PATHSPEC.test(path) || CONFIG_PATH_PATHSPEC.test(normalize(path)!));
  if (pathspec.length) {
    return refused(400, 'config_path_invalid', 'No segment of a change path starts with ":", and no change path starts with "-": git reads such a path as a pathspec.', {
      paths: pathspec,
    });
  }
  const seen = new Set<string>();
  const twice = all.map((path) => normalize(path)!).filter((path) => (seen.has(path) ? true : (seen.add(path), false)));
  if (twice.length) return refused(400, 'config_path_invalid', 'A change names each path once.', { paths: [...new Set(twice)] });
  const encoder = new TextEncoder();
  const files = change.files.map((f) => {
    const bytes = encoder.encode(f.content);
    return { path: normalize(f.path)!, content: f.content, bytes, sha: createHash('sha256').update(bytes).digest('hex') };
  });
  const total = files.reduce((sum, f) => sum + f.bytes.byteLength, 0);
  if (total > CONFIG_CHANGE_MAX_BYTES) {
    return refused(400, 'config_change_too_large', `The files of a change hold at most ${CONFIG_CHANGE_MAX_BYTES} bytes in all; these hold ${total}.`);
  }
  const large = files.filter((f) => f.bytes.byteLength > CONFIG_FILE_MAX_BYTES).map((f) => f.path);
  if (large.length) return refused(400, 'config_file_too_large', `A config file holds at most ${CONFIG_FILE_MAX_BYTES} bytes.`, { paths: large });
  return { files, removes: change.removes.map((path) => normalize(path)!) };
}

/**
 * One version of the store the change is written to, as the checks read it:
 * the compile reader (with the record it fills), and the files of one folder
 * with their modes.
 */
interface VersionView {
  id: string;
  reader: VersionReader;
  record: CompileRecord;
  /** The files directly in `folder` (`''` = root), each with its mode (null when the store names none). */
  folder(folder: string): Promise<Map<string, number | null>>;
  /** Check 1 applies to every changed path (git: the repo holds more than config), not only to a path new to the store. */
  everyPathChecked: boolean;
}

/**
 * Checks 1 to 6 of the header against version `on` (the base, or the head a
 * retry saves on): null when the change may be saved there, with the compile
 * record of the tree the save makes. The secret scan runs only when `scan`.
 */
async function checkAt(
  actor: Actor,
  project: ConfigStoreProject,
  change: ConfigChange,
  planned: PlannedChange,
  atBase: Map<string, FileState | null>,
  on: VersionView,
  opts: ApplyConfigChangeOptions,
  scan: boolean,
): Promise<{ denied: ConfigChangeRefused | null; record: CompileRecord }> {
  const manifestPath = project.manifestPath ?? null;
  const before = await compileFromReader(on.reader, on.id, manifestPath);
  const after = overlay(on.reader, on.record, planned);
  const compiled = await compileFromReader(after.reader, on.id, manifestPath);
  const denied =
    configPathRefusal(planned, atBase, before, compiled, manifestPath, on.everyPathChecked) ??
    (await checkChange(actor, project.projectId, before, compiled, planned)) ??
    (scan ? secretRefusal(scanChange(planned, atBase), !opts.sessionPrincipal && actsAsFullIdentity(opts.authType, actor), change.allowSecrets === true) : null) ??
    validationRefusal(compiled);
  return { denied, record: after.record };
}

/** 400 `config_path_not_found` naming each removed path `base` does not hold, or null. */
function missingRemoves(planned: PlannedChange, atBase: Map<string, FileState | null>, base: string): ConfigChangeRefused | null {
  const missing = planned.removes.filter((path) => atBase.get(path) === null);
  return missing.length ? refused(400, 'config_path_not_found', `The config at ${base} holds no file at these paths.`, { paths: missing }) : null;
}

/**
 * The git store: the checks read the repo at `base` (the commit the git
 * writer saves on, or answers `head_moved`), then the git writer commits the
 * change as today. A `base` that is no commit sha: 400 `config_base_invalid`;
 * one that is no commit of the repo: 400 `config_base_unknown`.
 */
async function applyToGit(
  actor: Actor,
  project: ConfigStoreProject,
  change: ConfigChange,
  planned: PlannedChange,
  opts: ApplyConfigChangeOptions,
): Promise<ConfigChangeOutcome> {
  if (!GIT_VERSION_ID.test(change.base)) return refused(400, 'config_base_invalid', `"${change.base}" is not a commit sha.`, { base: change.base });
  const git = await lazyGitProject(project, withProjectGitAuth)();
  const base = await gitVersionView(git, change.base);
  if (!base) return refused(400, 'config_base_unknown', `The config has no version "${change.base}".`, { base: change.base });
  const atBase = await statesAt(base, changedPaths(planned));
  const denied = missingRemoves(planned, atBase, change.base) ?? (await checkAt(actor, project, change, planned, atBase, base, opts, true)).denied;
  if (denied) return denied;
  return configWriterFor(git).applyChange({
    files: planned.files.map(({ path, content }) => ({ path, content })),
    removes: planned.removes,
    base: change.base,
    author: { ...gitAuthorKind(actor, opts), label: 'Kortix' },
    message: change.message,
  });
}

/**
 * Commit `at` of the repo as a {@link VersionView}, or null when `at` is no
 * commit of it: one `ls-tree` of the commit, then one read per file the
 * checks read. Git names no mode here (the git writer keeps each file's mode
 * itself) and no size (the read is bounded by the git read's own limit).
 */
export async function gitVersionView(project: GitBackedProject, at: string): Promise<VersionView | null> {
  const paths = await gitCommitFiles(project, at);
  if (!paths) return null;
  paths.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const files = gitRefReader(project, at);
  const reader: VersionReader = {
    async list(folder, recursive) {
      const under = folder ? `${folder}/` : '';
      return paths.filter((path) => path.startsWith(under) && (recursive || !path.slice(under.length).includes('/'))).map((path): [string, number] => [path, 0]);
    },
    async read(path) {
      const bytes = await files.readFileBytes(path);
      return [new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes), createHash('sha256').update(bytes).digest('hex')];
    },
  };
  return {
    id: at,
    reader,
    record: emptyRecord(),
    folder: async (folder) => new Map(paths.filter((path) => parentOf(path) === folder).map((path) => [path, null])),
    everyPathChecked: true,
  };
}

/** A listing of a name that is a file (`409 not_a_directory`): the folder holds nothing. */
const isNotADirectory = (err: unknown) => err instanceof DriveStorageError && err.status === 409 && err.code === 'not_a_directory';

/** Version `at` of the config volume as a {@link VersionView}: its stored compile record first, then Platinum; one listing per folder. */
async function volumeVersionView(cv: ConfigVolume, at: string): Promise<VersionView> {
  return {
    id: at,
    ...(await versionReaderOf(cv, at)),
    everyPathChecked: false,
    async folder(folder) {
      const entries = await readConfigTree(cv, { at, ...(folder ? { prefix: folder } : {}), recursive: false }).catch((err: unknown) => {
        if (isNotADirectory(err)) return [];
        throw err;
      });
      // `readConfigTree` keeps only the permission bits of a listing's mode (0o100755 reads 0o755).
      return new Map(entries.map((e) => [e.path, e.mode ?? null]));
    },
  };
}

/** The volume path: the checks on each attempt's head, the save loop, the after-save steps. */
async function applyToVolume(
  actor: Actor,
  project: ConfigStoreProject,
  cv: ConfigVolume,
  change: ConfigChange,
  planned: PlannedChange,
  opts: ApplyConfigChangeOptions,
): Promise<ConfigChangeOutcome> {
  const manifestPath = project.manifestPath ?? null;
  const base = await volumeVersionView(cv, change.base);
  const atBase = await statesAt(base, changedPaths(planned));
  const missing = missingRemoves(planned, atBase, change.base);
  if (missing) return missing;
  // A mode the listing at `base` does not name is read once, from Platinum's stat.
  const statAtBase = new Map<string, Promise<number | null>>();
  const baseMode = (path: string) => {
    if (!statAtBase.has(path)) statAtBase.set(path, statConfigFileMode(cv, path, change.base));
    return statAtBase.get(path)!;
  };
  // The mode each written file keeps: its mode at `base` (the stat's when the listing names none), 0o644 for a new file (Platinum's default, and git's).
  const modes = new Map<string, ConfigFileMode | undefined>();
  for (const f of planned.files) {
    const state = atBase.get(f.path) ?? null;
    modes.set(f.path, modeToSend(state, state !== null && state[2] === null ? await baseMode(f.path) : null));
  }

  const author = await authorOf(actor, opts);
  let on: VersionView = base;
  let mergeWaitLeft = MERGE_WAIT_MS;
  for (let save = 1; ; save++) {
    // The secret scan reads only the changed files, which hold the same bytes at every head a retry saves on.
    const { denied, record } = await checkAt(actor, project, change, planned, atBase, on, opts, save === 1);
    if (denied) return denied;
    const result = await saveConfigVersionBytes(cv, {
      files: planned.files.map((f) => {
        const mode = modes.get(f.path);
        return { path: f.path, bytes: f.bytes, ...(mode !== undefined ? { mode } : {}) };
      }),
      removes: planned.removes,
      base: on.id,
      author,
      message: change.message,
    });
    if (result.status === 'applied') {
      // `noop`: Platinum kept the head, which equals the change; nothing new to record.
      if (result.version.id !== on.id) await afterSave(cv, result, record, planned, manifestPath, opts);
      return { ...result, noop: result.version.id === on.id };
    }
    if (save >= MAX_SAVES) {
      return refused(503, 'config_busy', `Other writes kept moving the config; nothing was saved after ${MAX_SAVES} tries. Try again.`, { retryable: true });
    }
    if (result.merge_pending) {
      if (mergeWaitLeft <= 0) {
        return refused(503, 'config_busy', `A merge kept the config busy for ${MERGE_WAIT_MS / 1000} s; nothing was saved. Try again.`, { retryable: true });
      }
      // The wait spends no save: the next attempt runs on whatever head the merge left.
      mergeWaitLeft -= await waitForHeadChange(cv, on.id, mergeWaitLeft);
    }
    const head = await reconcileConfigHead(cv);
    if (!head) throw new Error(`The config volume ${cv.volume.name} has no head after a head_moved answer`);
    const next = await volumeVersionView(cv, head);
    const watched = [...changedPaths(planned), ...guardsOf(planned, opts)];
    // The guard paths' states at `base` are read once, on the first retry: a change with no race reads none.
    const unread = guardsOf(planned, opts).filter((path) => !atBase.has(path));
    if (unread.length) for (const [path, state] of await statesAt(base, unread)) atBase.set(path, state);
    const atHead = await statesAt(next, watched);
    const changed: string[] = [];
    for (const path of watched) {
      let [was, now] = [atBase.get(path) ?? null, atHead.get(path) ?? null];
      // A listing that names no mode on either side cannot show a mode change: the stat of both sides does.
      if (was !== null && now !== null && was[1] === now[1] && (was[2] === null || now[2] === null)) {
        was = [was[0], was[1], await baseMode(path)];
        now = [now[0], now[1], await statConfigFileMode(cv, path, head)];
      }
      if (!sameState(was, now)) changed.push(path);
    }
    if (changed.length) {
      return refused(409, 'config_conflict', `Another write changed ${changed.join(', ')} since ${change.base}; nothing was saved. Read the config again and redo the change.`, {
        files: changed,
      });
    }
    // No path of the change moved: the change is checked again and saves on the new head.
    on = next;
  }
}

const changedPaths = (planned: PlannedChange) => [...planned.files.map((f) => f.path), ...planned.removes];
/** The guard paths of `opts` the change does not name itself. */
const guardsOf = (planned: PlannedChange, opts: ApplyConfigChangeOptions) => {
  const own = new Set(changedPaths(planned));
  return [...new Set(opts.guardPaths ?? [])].filter((path) => !own.has(path));
};
const parentOf = (path: string) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '');
const sameState = (a: FileState | null, b: FileState | null) => (a === null || b === null ? a === b : a[1] === b[1] && a[2] === b[2]);

/**
 * The mode a written file is saved with: 0o755 when its mode now (the
 * listing's, else `statMode`) has an execute bit, else 0o644; 0o644 when it is
 * new; none (Platinum's default) when neither the listing nor the stat names one.
 */
function modeToSend(state: FileState | null, statMode: number | null): ConfigFileMode | undefined {
  if (state === null) return 0o644;
  const mode = state[2] ?? statMode;
  if (mode === null) return undefined;
  return (mode & 0o111) !== 0 ? 0o755 : 0o644;
}

/**
 * Wait for the head to move off `from` (a pending merge lands): a head read
 * after 250 ms, then after each doubled wait, until it differs or `budgetMs`
 * is spent. Answers the time waited.
 */
async function waitForHeadChange(cv: ConfigVolume, from: string, budgetMs: number): Promise<number> {
  let waited = 0;
  for (let wait = MERGE_POLL_FIRST_MS; waited < budgetMs; wait *= 2) {
    const ms = Math.min(wait, budgetMs - waited);
    await Bun.sleep(ms);
    waited += ms;
    if ((await readLiveConfigHead(cv)) !== from) break;
  }
  return waited;
}

/**
 * Each path's text, sha and mode at version `view`; null when absent. One
 * folder listing per distinct parent folder (it names the mode), one read per
 * present file (through the view's reader, which a stored compile record may
 * serve).
 */
async function statesAt(view: VersionView, paths: string[]): Promise<Map<string, FileState | null>> {
  const listed = new Map<string, Map<string, number | null>>();
  for (const folder of new Set(paths.map(parentOf))) listed.set(folder, await view.folder(folder));
  const states = new Map<string, FileState | null>();
  for (const path of paths) {
    const inFolder = listed.get(parentOf(path))!;
    if (!inFolder.has(path)) {
      states.set(path, null);
      continue;
    }
    const [text, sha] = await view.reader.read(path);
    states.set(path, [text, sha, inFolder.get(path)!]);
  }
  return states;
}

/**
 * A reader of `base` with the change laid over it: a listing drops the
 * removed and written paths and adds the written ones; a read of a written
 * file answers the change. Every answer is recorded in `record`, which is
 * then the compile record of the version the save makes.
 */
function overlay(base: VersionReader, baseRecord: CompileRecord, planned: PlannedChange): { reader: VersionReader; record: CompileRecord } {
  const record = emptyRecord();
  const written = new Map(planned.files.map((f) => [f.path, f]));
  const removed = new Set(planned.removes);
  const reader: VersionReader = {
    async list(folder, recursive) {
      const under = folder ? `${folder}/` : '';
      const inside = (path: string) => path.startsWith(under) && (recursive || !path.slice(under.length).includes('/'));
      const entries = (await base.list(folder, recursive)).filter(([path]) => !removed.has(path) && !written.has(path));
      for (const f of written.values()) if (inside(f.path)) entries.push([f.path, f.bytes.byteLength]);
      entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      record.lists[listKey(folder, recursive)] = entries;
      return entries;
    },
    async read(path) {
      const file = written.get(path);
      if (file) return (record.files[path] = [file.content, file.sha]);
      if (removed.has(path)) throw new Error(`The compile read ${path}, which the change removes`);
      try {
        return (record.files[path] = await base.read(path));
      } catch (err) {
        // A path the volume refuses is recorded as such, as the compile records it.
        if (recordedFile(baseRecord, path) === null) record.files[path] = null;
        throw err;
      }
    },
  };
  return { reader, record };
}

/** The files and folders the compiled manifest names, imports included; none for a manifest that does not parse. */
function referencesOf(compiled: CompiledVersion): { files: Set<string>; folders: Set<string> } {
  const manifest = compiled.manifest;
  if (!manifest || !compiled.valid) return { files: new Set(), folders: new Set() };
  try {
    const raw = parseManifestText(manifest.content) as Record<string, unknown> | null;
    return configReferences(raw ?? {}, manifest.imports?.files.map((f) => f.path) ?? []);
  } catch {
    return { files: new Set(), folders: new Set() };
  }
}

/**
 * Check 1 of the header: workspace content is never config, and a checked
 * path must be a config path under the manifest of the head or of the
 * change. With `everyPath` (git) every changed path is checked: the repo
 * holds app source and CI too. Else (the volume) only a path new to the
 * store: a path the volume holds is config already (the import put only
 * config paths there).
 */
function configPathRefusal(
  planned: PlannedChange,
  atBase: Map<string, FileState | null>,
  before: CompiledVersion,
  after: CompiledVersion,
  manifestPath: string | null,
  everyPath: boolean,
): ConfigChangeRefused | null {
  const [b, a] = [referencesOf(before), referencesOf(after)];
  const references = { files: new Set([...b.files, ...a.files]), folders: [...new Set([...b.folders, ...a.folders])] };
  const checked = (path: string) => everyPath || (atBase.get(path) ?? null) === null;
  const bad = changedPaths(planned).filter((path) => isContentPath(path) || (checked(path) && !isConfigPath(path, { manifestPath, references })));
  if (!bad.length) return null;
  return refused(400, 'config_path_invalid', 'A config change writes config paths only: the manifest, the config folders, and the files the manifest names.', { paths: bad });
}

/**
 * The files that take only the section actions (check 3): the manifest root
 * at either side, and a file the manifest imports both before and after the
 * change. A change never exempts a file by importing it: a file it adds to
 * the import set takes its path right, present at `base` or not, as the
 * direct route that writes that path asserts. A file the change drops from
 * the import set (directly, or as a nested import of a file it edits) is not
 * in the merged document after the change, so it takes its path right too.
 * A side that does not compile imports nothing here.
 */
function manifestFiles(before: CompiledVersion, after: CompiledVersion): Set<string> {
  const files = new Set<string>();
  for (const c of [before, after]) if (c.manifest) files.add(c.manifest.path);
  const importedBefore = new Set((before.manifest?.imports?.files ?? []).map((f) => f.path));
  for (const f of after.manifest?.imports?.files ?? []) if (importedBefore.has(f.path)) files.add(f.path);
  return files;
}

/** The actions the direct routes assert for the paths of the change (check 2), in the order they assert them; none for `manifest` paths. */
function pathActions(planned: PlannedChange, manifest: Set<string>): string[] {
  const actions: string[] = [];
  const need = (...more: string[]) => {
    for (const action of more) if (!actions.includes(action)) actions.push(action);
  };
  const of = (path: string, remove: boolean) => {
    if (manifest.has(path)) return;
    if (path.startsWith('agents/')) return need(PROJECT_ACTIONS.PROJECT_AGENT_WRITE);
    if (path.startsWith('skills/')) return need(PROJECT_ACTIONS.PROJECT_SKILL_WRITE, ...(remove ? [PROJECT_ACTIONS.PROJECT_AGENT_WRITE] : []));
    return need(PROJECT_ACTIONS.PROJECT_FILE_WRITE);
  };
  for (const f of planned.files) of(f.path, false);
  for (const path of planned.removes) of(path, true);
  return actions;
}

/** Checks 2 to 4 of the header, against one head; null when the change may be saved there. */
async function checkChange(actor: Actor, projectId: string, before: CompiledVersion, after: CompiledVersion, planned: PlannedChange): Promise<ConfigChangeRefused | null> {
  const beforeText = before.manifest?.content ?? null;
  const afterText = after.manifest?.content ?? null;
  const grantsBefore = grantsOf(before);
  const grantsAfter = grantsOf(after);
  const required = [...pathActions(planned, manifestFiles(before, after)), ...requiredManifestActions(beforeText, afterText)];
  if (grantNewlyHolds(grantsBefore, grantsAfter, PROJECT_ACTIONS.PROJECT_CONFIG_AUTOMERGE)) required.push(PROJECT_ACTIONS.PROJECT_CONFIG_AUTOMERGE);
  for (const action of new Set(required)) {
    const verdict = await authorize(actor, action, { type: 'project', id: projectId });
    if (!verdict.allowed) return refused(403, verdict.reason ?? 'forbidden', buildDenialError(action, verdict.reason).message, { action });
  }
  const credential = actor.credential;
  const governed = credential.kind === 'agent_session' && credential.agentPrincipal === true && credential.agentGrant ? { actor, grant: credential.agentGrant } : null;
  try {
    await assertNoGrantEscalationBy(governed, projectId, grantsBefore, grantsAfter);
  } catch (err) {
    if (err instanceof HTTPException && err.status === 403) {
      const body = (await err.getResponse().json().catch(() => ({}))) as { action?: unknown };
      return refused(403, 'agent_grant_escalation', err.message, typeof body.action === 'string' ? { action: body.action } : {});
    }
    throw err;
  }
  return null;
}

/** The agent grants of one side: its manifest's; governed with the default session denied when it does not compile (an import that does not resolve). */
function grantsOf(compiled: CompiledVersion) {
  const grants = grantsOfManifestText(compiled.manifest?.content ?? null);
  return compiled.valid ? grants : unreadManifestGrants(grants);
}

/**
 * The lines each written file adds over its text at `base`, each file
 * scanned on its own (`scanFilePatches`: no path is written into a patch). A
 * remove adds nothing. The diffs share one time budget.
 */
function scanChange(planned: PlannedChange, atBase: Map<string, FileState | null>): SecretScan {
  const deadline = performance.now() + SCAN_DIFF_BUDGET_MS;
  return scanFilePatches(planned.files.map((f) => ({ path: f.path, lines: addedLines(atBase.get(f.path)?.[0] ?? '', f.content, deadline - performance.now()) })));
}

/** The `-U0` hunks of one file (each `@@` header and its lines), as `scanFilePatches` reads them. With no time left, or a diff over it, every line of the new text counts as added. */
function addedLines(before: string, after: string, timeoutMs: number): string[] {
  const diff = timeoutMs >= 1 ? structuredPatch('a', 'b', before, after, '', '', { context: 0, timeout: Math.floor(timeoutMs) }) : undefined;
  const lines = after.split('\n');
  const hunks = diff?.hunks ?? [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: lines.length, lines: lines.map((line) => `+${line}`) }];
  return hunks.flatMap((h) => [`@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@`, ...h.lines]);
}

function secretRefusal(scan: SecretScan, actorIsPerson: boolean, allowSecrets: boolean): ConfigChangeRefused | null {
  if (scan.total === 0) return null;
  if (actorIsPerson && allowSecrets) return null;
  const where = scan.findings.slice(0, 5).map((f) => `${f.file}:${f.line} (${f.label})`).join(', ');
  const detail = { findings: scan.findings.map(({ file, line, rule, label }) => ({ file, line, rule, label })), findings_total: scan.total };
  if (allowSecrets) {
    return refused(403, 'config_secret_override_refused', `The change adds what looks like a secret: ${where}. Only a person saves past the secret check. Nothing was saved.`, detail);
  }
  return refused(
    422,
    'config_secret_detected',
    `The change adds what looks like a secret: ${where}. Store the value as a Kortix secret and read it from the environment. Nothing was saved.`,
    detail,
  );
}

/** 422 `MANIFEST_INVALID` when the tree the save makes does not compile or its manifest does not validate; the merge's code and issues shape. */
function validationRefusal(compiled: CompiledVersion): ConfigChangeRefused | null {
  const invalid = (issues: Array<Partial<ManifestIssue> & { path: string; message: string }>) =>
    refused(422, 'MANIFEST_INVALID', 'Manifest validation failed — nothing was saved.', boundedIssues(issues));
  if (!compiled.valid) {
    const issues = compiled.issues.flatMap((issue) => {
      if (issue.code === 'manifest_syntax' && compiled.manifest) return validateManifest(compiled.manifest.rootContent).issues;
      return [{ path: issue.code === 'manifest_import' ? 'imports' : issue.file, message: issue.message, severity: 'error' as const }];
    });
    return invalid(issues.length ? issues : [{ path: compiled.manifest?.path ?? 'kortix.yaml', message: 'The manifest does not read.', severity: 'error' }]);
  }
  const manifest = compiled.manifest;
  if (!manifest?.content.trim()) return null;
  const verdict = validateManifest(manifest.imports ? manifest.imports.raw : manifest.content);
  return verdict.valid ? null : invalid(verdict.issues);
}

/** The after-save steps: the compile record, the path index, the notify. Each failure is logged; none undoes the save. */
async function afterSave(
  cv: ConfigVolume,
  result: ConfigChangeApplied,
  record: CompileRecord,
  planned: PlannedChange,
  manifestPath: string | null,
  opts: ApplyConfigChangeOptions,
): Promise<void> {
  const projectId = cv.projectId!;
  const version = result.version;
  const log = (step: string) => (err: unknown) =>
    logger.warn(`[config-change] ${step} after saving config version ${version.id} of project ${projectId} failed`, {
      error: err instanceof Error ? err.name : typeof err,
      code: (err as { code?: unknown } | null)?.code ?? null,
    });
  await storeCompiledVersion(cv, version.id, record, { manifestPath, ...(opts.now ? { now: opts.now } : {}) }).catch(log('storing the compile record'));
  // A failed write here is filled by the next reconcile (`reconcileConfigHead`).
  // The writer's author and message replace what a fill recorded from Platinum first (production Platinum names neither).
  await recordVersionPaths(projectId, version.id, changedPaths(planned), version.author, version.message, new Date(version.created_at), { replaceAttribution: true }).catch(
    log('recording the path index'),
  );
  notifyConfigVersionSaved(projectId, version.id, 'config-change');
}

/** The author kind and id of `actor`, with no query: the git store's commit author is `Kortix` whatever they are. */
function gitAuthorKind(actor: Actor, opts: ApplyConfigChangeOptions): Pick<ConfigAuthor, 'kind' | 'id'> {
  const c = actor.credential;
  if (opts.system || c.kind === 'sandbox') return { kind: 'system', id: null };
  if (c.kind === 'agent_session') return { kind: 'agent', id: c.sessionId ?? c.serviceAccountId };
  if (c.kind === 'service_account') return { kind: 'agent', id: c.serviceAccountId };
  return { kind: 'person', id: actor.userId };
}

/**
 * Who the version is for: a person (their user id and display name, else
 * their email's local part), an agent session (its `session_id` and the
 * agent's name), Kortix itself (`system`). Platinum's character rules are
 * applied by the save (`configAttribution`).
 */
async function authorOf(actor: Actor, opts: ApplyConfigChangeOptions): Promise<ConfigAuthor> {
  const { kind, id } = gitAuthorKind(actor, opts);
  const c = actor.credential;
  if (kind === 'system') return { kind, id: null, label: 'Kortix' };
  if (c.kind === 'agent_session') return { kind, id, label: c.agentGrant?.agent ?? 'Agent' };
  if (c.kind === 'service_account') return { kind, id, label: 'Service account' };
  const identity = (await resolveUserIdentities([actor.userId])).get(actor.userId);
  const name = identity?.displayName?.trim();
  const label = name && !name.includes('@') ? name : (identity?.email ?? '').split('@')[0]!.trim();
  return { kind, id, label: label || actor.userId };
}
