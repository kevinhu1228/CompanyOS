/**
 * The config import (Config Volume Plan P3.2): the config paths at the
 * default-branch tip of a workspace's git repository become a version of its
 * config volume, by author `Import` with the message `Import from git <sha>`.
 *
 * The rule it holds: the volume never has less than a reader finds in git.
 * Every path a reader needs is either on the volume after the import, or the
 * import refuses with a stable code that names the path and writes nothing
 * ({@link ConfigImportRefusedError}; the git half's refusals are listed in
 * `config-source/git-import.ts`). The import also refuses:
 * - when the project stored `config_volume: true`, or the flag resolves on:
 *   the volume is the truth, and an import would write git's older state over
 *   it (`config_volume_on`, 409). The STORED value counts: under the kill
 *   switch `KORTIX_CONFIG_VOLUMES=off` the flag resolves off for every project;
 * - when a file on the volume head is not a config path in git any more
 *   (`config_import_removes_unsupported`, 409): removals arrive with Platinum
 *   task P2.3, and until then the workspace cannot be imported again;
 * - when the tree is over the caller's `limits` (`config_import_use_script`,
 *   413): the route's bound; the batch script has none;
 * - when git has no manifest at the tip (`config_import_no_manifest`, 409,
 *   also in a dry run): a volume version without `kortix.yaml` fails every
 *   compile and access reader closed (`ConfigVolumeNoManifestError`), so such
 *   a volume could never serve a session.
 *
 * Idempotent by comparing trees, never by a version's message: Platinum does
 * not store the message yet, and it answers a save of bytes equal to the head
 * with a new commit. The import builds `path, size, mode, sha256` for every
 * config file in git and on the volume head:
 * - equal lists: zero writes, `already_imported`;
 * - different: ONE version with only the new and changed files (bytes or
 *   mode), saved with the head it compared against as its `base`.
 *
 * A mode is compared only where the volume listing names one. An older
 * Platinum host lists no mode: such a file is compared by size and bytes
 * alone, the save still sends git's mode, and `modes_unconfirmed` counts the
 * files whose mode no listing confirmed. A known limit on such a host: a
 * change of mode alone (a `chmod +x` in git) is not detected. The workspace
 * imports again as `already_imported` with 0 writes, and only the total
 * `modes_unconfirmed` hints at it.
 *
 * After a save, the import lists the new version once (under the
 * `index_pending` wait of every read), reads every file back and compares
 * each with git's: path, size, bytes, and the mode where the listing names
 * one. It records one audit event per version it writes, and the paths the
 * version changed in the path index (`config_version_paths`, author `Import`,
 * its message): Platinum stores no author and no message yet, and the file
 * history reads the index. An `already_imported` head with no row in the
 * index (a workspace imported before the import recorded paths) gets one row
 * per config file, at the head's time. It writes nothing else in Postgres
 * beyond what `ensureConfigVolume` and `saveConfigVersionBytes` write, and it
 * never changes the `config_volume` flag.
 */
import { CONFIG_CHANGE_MAX_BYTES, CONFIG_CHANGE_MAX_PATHS } from '@kortix/api-contract';
import { createHash } from 'node:crypto';
import { DriveStorageError, getVolumeCommit, listVolumeFilesPage, type VolumeEntry } from '../../drives/volumes';
import { explicitOverride, resolveFeatureFlag } from '../../feature-flags/registry';
import { logger } from '../../lib/logger';
import { mapWithConcurrency } from '../../shared/map-with-concurrency';
import { recordAuditEvent } from '../../shared/audit';
import { errorSqlstate } from '../../shared/error-cause';
import { templateDockerfilePaths } from '../../snapshots/templates';
import {
  ConfigImportRefusedError,
  gitConfigImportReader,
  type ConfigClassCounts,
  type GitConfigImportReader,
  type GitConfigTip,
} from '../config-source';
import { isGitOperationError } from '../git/mirror';
import { loadProjectRow } from '../lib/project-access';
import { ensureConfigVolume, readConfigFileBytes, reconcileConfigHead, saveConfigVersionBytes, whileIndexPending, type ConfigVolume } from './index';
import { recordVersionPaths, versionRecords } from './paths';

export { CONFIG_SAVE_MAY_HAVE_LANDED, ConfigBaseUnsupportedError, ConfigFileTooLargeError, ConfigRemovesUnsupportedError } from './index';
export { DriveStorageError };
export {
  CONFIG_IMPORT_FILE_MAX_BYTES,
  CONFIG_IMPORT_TREE_MAX_BYTES,
  ConfigImportRefusedError,
  type ConfigImportParseError,
  type ConfigImportRefusal,
  type ConfigImportRefusalDetail,
} from '../config-source';

export const CONFIG_IMPORT_AUTHOR = { kind: 'system', id: 'import', label: 'Import' } as const;

/** The batch script for a tree the route refuses, as an operator runs it from `apps/api`. */
export const CONFIG_IMPORT_SCRIPT = 'src/scripts/config-volume-import.ts';

/** The audit action of an import that wrote a version; the route's own label (`audit-route-labels.ts`). */
export const CONFIG_IMPORT_AUDIT_ACTION = 'admin.project.config_volume.import';

export interface ConfigImportLimits {
  files: number;
  bytes: number;
}

/**
 * The bound of the synchronous route: 500 files and 25 MB in one request.
 * `/v1/admin` is exempt from the 25 s request deadline
 * (`middleware/request-deadline.ts`). What bounds the route first is
 * Cloudflare's 100 s proxy timeout (the same file names it for its 95 s
 * routes), before the load balancer's 300 s idle timeout; then the memory of
 * one web server (every file is held twice: git's bytes and the upload's).
 * On a synthetic test volume a first import of 300 new files took about 12 s
 * and of 600 files about 23 s. A larger tree goes through the batch script.
 * The same bounds cap one config change (`ConfigChangeRequestSchema`): a
 * change never holds more than an import may.
 */
export const CONFIG_IMPORT_ROUTE_LIMITS: ConfigImportLimits = { files: CONFIG_CHANGE_MAX_PATHS, bytes: CONFIG_CHANGE_MAX_BYTES };

/** Volume reads in flight per import. */
const READ_CONCURRENCY = 8;

/** The version saved, but its files read back differ from git. */
export class ConfigImportVerifyError extends Error {
  constructor(
    readonly versionId: string,
    readonly paths: string[],
  ) {
    super(`The config import saved version ${versionId}, but ${paths.length} file(s) read back differ from git: ${paths.slice(0, 5).join(', ')}`);
    this.name = 'ConfigImportVerifyError';
  }
}

/** One file of a tree, as the tree hash takes it. `mode` is null when the volume listing names none. */
export interface ConfigTreeEntry {
  path: string;
  size: number;
  mode: number | null;
  sha256: string;
}

export interface ConfigImportResult {
  project_id: string | null;
  git_sha: string;
  /** `would_import`: a dry run that passed every check without a Platinum call. */
  status: 'imported' | 'already_imported' | 'would_import';
  /** The volume version that holds git's config tree: the new version, or the head when nothing changed; null in a dry run. */
  version_id: string | null;
  /** Config files and their bytes in git (equal to the volume at `version_id`). */
  files: number;
  bytes: number;
  /** Files the import saved (new or changed); 0 when already imported or in a dry run. */
  changed_files: number;
  changed_bytes: number;
  /** sha256 over the sorted lines `path NUL size NUL mode NUL sha256(bytes)`; see {@link configTreeHash}. Empty in a dry run. */
  tree_sha256: string;
  /** The manifest file read at `git_sha`; null when the workspace has none. */
  manifest_path: string | null;
  /** Config files per class (`config-paths.ts`). */
  classes: ConfigClassCounts;
  /** Config symlinks saved as the bytes of the file they lead to. */
  links: number;
  /** Config symlinks whose file lies under `memory/` or `apps/<slug>/`: workspace content saved as config. */
  content_links: number;
  /** Files saved with mode 0o755. */
  executables: number;
  /** Files whose mode the volume listing did not name (an older Platinum host), so the import compared them by size and bytes alone; 0 in a dry run. */
  modes_unconfirmed: number;
  timings_ms: { git: number; volume_read: number; save: number; verify: number };
}

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const byPath = (a: { path: string }, b: { path: string }) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
const modeText = (mode: number | null) => (mode === null ? '-' : (mode & 0o777).toString(8));

/** sha256 (hex) over the entries sorted by path, one line `path NUL size NUL mode NUL sha256` each (mode in octal, `-` when unknown), every line ending in `\n`. */
export function configTreeHash(entries: readonly ConfigTreeEntry[]): string {
  const hash = createHash('sha256');
  for (const e of [...entries].sort(byPath)) hash.update(`${e.path}\0${e.size}\0${modeText(e.mode)}\0${e.sha256}\n`);
  return hash.digest('hex');
}

/**
 * Every file at `at`, with its size and the permission bits the listing
 * names (null when it names none): ONE listing, page by page, each page under
 * the `index_pending` wait of every config volume read. Every error throws.
 */
async function volumeListing(cv: ConfigVolume, at: string): Promise<Array<Omit<ConfigTreeEntry, 'sha256'>>> {
  const files: Array<Omit<ConfigTreeEntry, 'sha256'>> = [];
  let cursor: string | undefined;
  do {
    const page = await whileIndexPending(() => listVolumeFilesPage(cv.volume, '/', { recursive: true, cursor, at, signal: AbortSignal.timeout(60_000) }));
    for (const e of page.entries as Array<VolumeEntry & { mode?: unknown }>) {
      if (e.type === 'file') files.push({ path: e.path.replace(/^\/+/, ''), size: Number(e.size ?? 0), mode: Number.isInteger(e.mode) ? (e.mode as number) & 0o777 : null });
    }
    cursor = page.next_cursor ?? undefined;
  } while (cursor);
  return files;
}

/**
 * The volume's tree at `at` as entries; empty when `at` is null (no version
 * yet). `want` is git's tree: a file whose size differs from git's is not
 * read (it differs anyway) and keeps an empty `sha256`.
 */
async function volumeTree(cv: ConfigVolume, at: string | null, want: Map<string, ConfigTreeEntry>): Promise<ConfigTreeEntry[]> {
  if (!at) return [];
  return mapWithConcurrency(await volumeListing(cv, at), READ_CONCURRENCY, async (entry) => {
    if (want.get(entry.path)?.size !== entry.size) return { ...entry, sha256: '' };
    return { ...entry, sha256: sha256(await readConfigFileBytes(cv, entry.path, { at })) };
  });
}

/** Same size and bytes, and the same mode where the volume listing names one: an older host lists none, and the save still sent git's mode. */
const sameFile = (git: ConfigTreeEntry, held: ConfigTreeEntry | undefined) =>
  !!held && held.sha256 === git.sha256 && held.size === git.size && (held.mode === null || held.mode === git.mode);

/** Git's files whose mode `held` (the volume at one version) does not name. */
const unconfirmedModes = (git: Map<string, ConfigTreeEntry>, held: Map<string, ConfigTreeEntry>) => [...git.keys()].filter((path) => held.get(path)?.mode === null).length;

const since = (start: number) => Math.round(performance.now() - start);

const tipCounts = (tip: GitConfigTip) => ({
  files: tip.files.length,
  bytes: tip.bytes,
  manifest_path: tip.manifestPath,
  classes: tip.classes,
  links: tip.links,
  content_links: tip.contentLinks,
  executables: tip.executables,
});

/**
 * Import the pinned git tip into `cv`. The caller checked the flag and the
 * limits. Refuses (`config_import_removes_unsupported`) when the volume holds
 * a file git does not, and (`config_import_head_moved`) when another write
 * moved the head during the import.
 */
export async function importGitTipIntoVolume(cv: ConfigVolume, reader: GitConfigImportReader, tip: GitConfigTip): Promise<ConfigImportResult> {
  const timings = { git: 0, volume_read: 0, save: 0, verify: 0 };
  let start = performance.now();
  const gitFiles = await reader.read(tip);
  const git = new Map(gitFiles.map((f) => [f.path, { path: f.path, size: f.bytes.byteLength, mode: f.mode as number, sha256: sha256(f.bytes) }]));
  const tree = configTreeHash([...git.values()]);
  timings.git = since(start);

  start = performance.now();
  const head = await reconcileConfigHead(cv);
  const onVolume = await volumeTree(cv, head, git);
  timings.volume_read = since(start);

  const removes = onVolume.filter((e) => !git.has(e.path)).map((e) => e.path).sort();
  if (removes.length) {
    throw new ConfigImportRefusedError(
      'config_import_removes_unsupported',
      409,
      `The config volume holds ${removes.length} file(s) that are no config path in git at ${tip.sha} any more (${removes.slice(0, 5).join(', ')}). The import cannot remove files from the config volume yet, so this workspace cannot be imported again until it can.`,
      { git_sha: tip.sha, paths: removes.slice(0, 200) },
    );
  }
  const held = new Map(onVolume.map((e) => [e.path, e]));
  const changed = gitFiles.filter((f) => !sameFile(git.get(f.path)!, held.get(f.path)));
  const result = {
    project_id: cv.projectId,
    git_sha: tip.sha,
    ...tipCounts(tip),
    changed_files: changed.length,
    changed_bytes: changed.reduce((n, f) => n + f.bytes.byteLength, 0),
    tree_sha256: tree,
  };
  const message = `Import from git ${tip.sha}`;
  if (!changed.length) {
    if (head && cv.projectId) await recordUnindexedHead(cv, head, [...git.keys()], message);
    logger.info(`[config-import] ${cv.volume.name}: already imported at ${head} (git ${tip.sha}, ${gitFiles.length} files)`);
    return { ...result, status: 'already_imported', version_id: head, modes_unconfirmed: unconfirmedModes(git, held), timings_ms: timings };
  }

  start = performance.now();
  const saved = await saveConfigVersionBytes(cv, {
    files: changed,
    ...(head ? { base: head } : {}),
    author: CONFIG_IMPORT_AUTHOR,
    message,
  });
  timings.save = since(start);
  if (saved.status === 'head_moved') {
    throw new ConfigImportRefusedError('config_import_head_moved', 409, `Another write moved the config volume ${cv.volume.name} during the import; run the import again.`, { git_sha: tip.sha });
  }
  const version = saved.version.id;

  start = performance.now();
  const after = await volumeTree(cv, version, git);
  timings.verify = since(start);
  // A file git lacks differs; a mode the listing does not name is not compared (`sameFile`).
  const got = new Map(after.map((e) => [e.path, e]));
  const differ = [...new Set([...git.keys(), ...got.keys()])].filter((p) => !git.has(p) || !sameFile(git.get(p)!, got.get(p))).sort();
  if (differ.length) throw new ConfigImportVerifyError(version, differ);
  // A failure here fails the import with the version saved: the next run answers `already_imported` and records the head.
  if (cv.projectId) await recordVersionPaths(cv.projectId, version, changed.map((f) => f.path), CONFIG_IMPORT_AUTHOR, message, new Date(saved.version.created_at));
  logger.info(`[config-import] ${cv.volume.name}: imported git ${tip.sha} as ${version} (${changed.length} of ${gitFiles.length} files)`);
  return { ...result, status: 'imported', version_id: version, modes_unconfirmed: unconfirmedModes(git, got), timings_ms: timings };
}

/**
 * Record the head in the path index when the index has no row for it: every
 * config file, by `Import` with `message`, at the head's time from Platinum
 * (the API's clock when Platinum cannot say). Idempotent: the insert keeps
 * rows already there.
 */
async function recordUnindexedHead(cv: ConfigVolume, head: string, paths: string[], message: string): Promise<void> {
  const projectId = cv.projectId!;
  if ((await versionRecords(projectId, [head])).has(head)) return;
  const createdAt = await getVolumeCommit(cv.volume, head).then(
    (commit) => new Date(commit.created_at),
    () => new Date(),
  );
  await recordVersionPaths(projectId, head, paths, CONFIG_IMPORT_AUTHOR, message, createdAt);
}

/** Who asked for an import: an operator through the route, or the batch script. */
export interface ConfigImportActor {
  via: 'operator' | 'script';
  userId: string | null;
}

/**
 * Import the default-branch tip of a workspace's repository into its config
 * volume (created on first use). `limits` refuses a larger tree after the git
 * listing, before any Platinum call. `dryRun` classifies and sizes the tree
 * and answers `would_import` with no Platinum call and no write. `reader`
 * replaces the git reader (tests).
 */
export async function importWorkspaceConfigFromGit(
  projectId: string,
  opts: { limits?: ConfigImportLimits; reader?: GitConfigImportReader; actor?: ConfigImportActor; dryRun?: boolean } = {},
): Promise<ConfigImportResult> {
  const row = await loadProjectRow(projectId);
  if (!row) throw new ConfigImportRefusedError('project_not_found', 404, 'Project not found');
  if (!row.repoUrl) throw new ConfigImportRefusedError('config_import_no_repository', 409, 'The project has no git repository to import from');
  if (explicitOverride(row.metadata, 'config_volume') === true || resolveFeatureFlag(row.metadata, 'config_volume')) {
    throw new ConfigImportRefusedError(
      'config_volume_on',
      409,
      'The project reads its config from the config volume (flag config_volume is on, or stored on); an import would write the git state over it',
    );
  }
  const start = performance.now();
  const reader = opts.reader ?? gitConfigImportReader(row, { templateDockerfiles: await templateDockerfilePaths(projectId) });
  const tip = await reader.tip();
  if (tip.manifestPath === null) {
    throw new ConfigImportRefusedError(
      'config_import_no_manifest',
      409,
      `The repository has no manifest at ${tip.sha}. A config volume version without kortix.yaml fails every reader closed; add the manifest in git, then import again.`,
      { git_sha: tip.sha },
    );
  }
  const limits = opts.limits;
  if (limits && (tip.files.length > limits.files || tip.bytes > limits.bytes)) {
    throw new ConfigImportRefusedError(
      'config_import_use_script',
      413,
      `The config tree has ${tip.files.length} files and ${tip.bytes} bytes, over the ${limits.files} files and ${limits.bytes} bytes this route imports in one request. Run the batch script: bun run ${CONFIG_IMPORT_SCRIPT} ${projectId}`,
      { git_sha: tip.sha, limit_bytes: limits.bytes },
    );
  }
  const listed = since(start);
  if (opts.dryRun) {
    return {
      project_id: projectId,
      git_sha: tip.sha,
      status: 'would_import',
      version_id: null,
      ...tipCounts(tip),
      changed_files: 0,
      changed_bytes: 0,
      tree_sha256: '',
      modes_unconfirmed: 0,
      timings_ms: { git: listed, volume_read: 0, save: 0, verify: 0 },
    };
  }
  const cv = await ensureConfigVolume(projectId);
  const result = await importGitTipIntoVolume(cv, reader, tip);
  if (result.status === 'imported') await recordImport(row, result, opts.actor ?? { via: 'script', userId: null });
  return { ...result, timings_ms: { ...result.timings_ms, git: result.timings_ms.git + listed } };
}

/** One audit event for a version the import wrote. No file path: counts and bytes only. */
async function recordImport(row: { accountId: string; projectId: string }, result: ConfigImportResult, actor: ConfigImportActor): Promise<void> {
  await recordAuditEvent({
    accountId: row.accountId,
    projectId: row.projectId,
    actorUserId: actor.userId,
    actorType: actor.userId ? 'human' : 'system',
    action: CONFIG_IMPORT_AUDIT_ACTION,
    outcome: 'success',
    resourceType: 'project',
    resourceId: row.projectId,
    after: {
      git_sha: result.git_sha,
      version_id: result.version_id,
      files: result.files,
      bytes: result.bytes,
      changed_files: result.changed_files,
      changed_bytes: result.changed_bytes,
      classes: result.classes,
      links: result.links,
      content_links: result.content_links,
      executables: result.executables,
      modes_unconfirmed: result.modes_unconfirmed,
    },
    metadata: { via: actor.via },
  }).catch((err) => {
    // Audit is best-effort, as on the other admin writes; the version is saved.
    logger.warn(`[config-import] the audit event of project ${row.projectId} was not recorded`, { error: err instanceof Error ? err.message : String(err) });
  });
}

/**
 * A failure of the import that is no refusal, as the batch script records
 * it: the error's class and a stable code an operator acts on. Never a path,
 * a repository URL or the error's message.
 * - `config_import_verify_failed`: the read-back differs (the version saved);
 * - Platinum's own code, or `platinum_<status>`;
 * - `git_timeout`, `git_failed`, `git_busy`: a git command of the import;
 * - the first `code` along the error's cause chain when it is a plain token
 *   (a Postgres SQLSTATE such as `57014`, a system code such as `ENOENT`);
 * - else `unexpected`.
 */
export function configImportFailure(err: unknown): { error: string; code: string } {
  const error = err instanceof Error ? err.name : typeof err;
  if (err instanceof ConfigImportVerifyError) return { error, code: 'config_import_verify_failed' };
  if (err instanceof DriveStorageError) return { error, code: err.code ?? `platinum_${err.status}` };
  if (isGitOperationError(err)) return { error, code: `git_${err.kind}` };
  const code = errorSqlstate(err);
  return { error, code: code && /^[A-Za-z0-9_.-]{1,64}$/.test(code) ? code : 'unexpected' };
}
