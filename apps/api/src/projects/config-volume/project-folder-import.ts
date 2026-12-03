/**
 * The project folder import (Config Volume Plan P6.1): every path of the
 * workspace's repository that is no config path goes to the project folder of
 * its Files (`/Project`, drives/project-folder.ts), from one commit:
 *
 *   memory/<path>        → /Project/Memory/<path>
 *   apps/<name>/<path>   → /Project/Apps/<name>/<path>
 *   any other path       → /Project/<path>
 *
 * Config paths stay where the config import put them, on the config volume.
 * This import reads the config import's classification
 * (`gitConfigImportReader().tip()`) and changes none of it, so the two imports
 * hold every path of the commit in exactly one place.
 *
 * The commit: the default-branch tip. The config import records the commit it
 * read nowhere a reader can rely on (Platinum stores no version message yet,
 * and its audit event is best effort). So this import refuses
 * `409 config_import_stale` unless the tip's config files equal the config
 * volume head file for file: path, size, bytes, and the mode where the volume
 * listing names one. That is the config import's own `already_imported` rule:
 * when it holds, the head is the tree a config import of the tip saves.
 *
 * Refusals, before any write, each with a stable code
 * ({@link ProjectFolderImportRefusedError}):
 * - 404 `project_not_found`; 409 `config_import_no_repository`;
 * - 409 `config_volume_missing`: no config volume version yet (run the config import first);
 * - 409 `config_import_stale` (above), with the paths that differ;
 * - 409 `project_folder_taken`: `/Project` holds files or a folder grant that
 *   Kortix did not make; the import never takes over a person's folder;
 * - 409 `project_folder_collision`: paths that would merge into one Drive
 *   path, or into `Memory/` or `Apps/` (a root `Memory` or `Apps` in git).
 *   Platinum volumes are case-sensitive, so names that differ only in case
 *   are both kept and never collide;
 * - 413 `limits.code` when the files for the Drive are over the caller's limits;
 * - 502 `project_folder_fetch_failed`: the git store could not fetch the files;
 * - the config import's refusals of the tip (`ConfigImportRefusedError`).
 * A dry run lists the collisions as uncopyable instead of refusing.
 *
 * Idempotent, and no byte on the Drive is lost:
 * - a file the Drive holds with git's bytes is left (`unchanged`);
 * - a file the Drive holds with other bytes, a folder at its path, or a file
 *   at a folder on its way, is left as it is and listed (`skipped`);
 * - nothing on the Drive is deleted, and folders come with their files;
 * - files go up with `overwrite: false`, one commit per batch.
 * Bytes are git's, binary included. A `100755` file is written with mode
 * 0o755, every other one with 0o644 (Platinum keeps the mode).
 *
 * Not copied, and listed with the reason (`uncopyable`): a symlink, a
 * submodule, a file over the Drive's file limit (`driveLimitsFor`), a path the
 * Drive's path rule refuses (`normalizeDrivePath`), a path storage refuses to
 * write (`drivePathOverLimit`: over 4,096 bytes, or a name over 255), and in a
 * dry run a collision. So no path of the commit fails every run.
 *
 * `proof` reads listings taken after the writes: the config volume at its
 * head and the Drive's `/Project`. Each path of the commit counts once:
 * `volume`, `drive`, `both` or `neither`. An uncopyable or a skipped path
 * counts as `neither`, and `neither_paths` lists each with why. A dry run
 * writes nothing, so what a real run would copy counts as `neither` (`absent`).
 *
 * Memory: at most one write batch of git's bytes in flight (500 files, 64
 * MiB, or one larger file alone), in the writes and in the byte comparison.
 * The comparison takes one such group at a time, 8 files at once, and hashes
 * git's copy of a file before it reads the Drive's.
 *
 * A dry run reads git, the config volume and the Drive and writes nothing: no
 * drive row, no project metadata, no Platinum write, no audit event. A real
 * run records the project metadata `project_folder` before its first file
 * (from then on Kortix owns the folder: sessions mount it, nobody shares it)
 * and one audit event.
 */
import { createHash } from 'node:crypto';
import { PROJECT_FOLDER_APPS_DIR, PROJECT_FOLDER_DIR, PROJECT_FOLDER_MEMORY_DIR } from '@kortix/shared';
import { drivePathOverLimit, normalizeDrivePath } from '../../drives/access';
import { noteDriveWrite } from '../../drives/conflicts';
import { FOLDER_MARKER, pathWithinFolder } from '../../drives/folders';
import { assertDriveWriteFits, driveLimitsFor, forgetDriveUsage } from '../../drives/limits';
import { markProjectFolderMade, projectFolderMade } from '../../drives/project-folder';
import { type DriveRow, ensureProjectDrive, findProjectDrive, listFolderGrants, readDriveVolume, writeDriveVolume } from '../../drives/service';
import { DriveStorageError, type DriveVolume, listVolumeFilesPage, readVolumeFile, writeVolumeFiles } from '../../drives/volumes';
import { logger } from '../../lib/logger';
import { recordAuditEvent } from '../../shared/audit';
import { mapWithConcurrency } from '../../shared/map-with-concurrency';
import { isObjectFetchTooLarge } from '../../shared/over-limit-memo';
import { templateDockerfilePaths } from '../../snapshots/templates';
import { gitConfigImportReader, type GitConfigImportReader, type GitConfigTip } from '../config-source';
import { lazyGitProject } from '../config-source/git';
import { ensureCommitTrees, ensureStoreObjects, refreshMirror, runGitBuffer } from '../git/mirror';
import { blobSizes } from '../git/object-store';
import { withProjectGitAuth } from '../lib/git';
import { loadProjectRow } from '../lib/project-access';
import { configImportFailure, configTreeHash } from './import';
import { findConfigVolume, readConfigFileBytes, whileIndexPending, type ConfigVolume } from './index';

const ROOT = PROJECT_FOLDER_DIR;

/** The audit action of a real run; the route's own label (`audit-route-labels.ts`). */
export const PROJECT_FOLDER_IMPORT_AUDIT_ACTION = 'admin.project.project_folder.import';

/** The batch script, as an operator runs it from `apps/api`. */
export const PROJECT_FOLDER_IMPORT_SCRIPT = 'src/scripts/config-volume-import.ts --project-folder';

/** What one run may copy: the files and bytes for the Drive, the code of the 413 past them, and how long git may fetch them. */
export interface ProjectFolderImportLimits {
  files: number;
  bytes: number;
  code: 'project_folder_import_use_script' | 'project_folder_import_too_large';
  fetchTimeoutMs: number;
}

/**
 * The bound of the synchronous route: 500 files and 25 MB for the Drive, the
 * config import route's bound (`CONFIG_IMPORT_ROUTE_LIMITS`) for the same
 * reasons. Cloudflare's 100 s proxy timeout ends one request first, and one
 * web server holds a batch twice (git's bytes and the upload's). A larger
 * workspace goes through the batch script.
 */
export const PROJECT_FOLDER_IMPORT_ROUTE_LIMITS: ProjectFolderImportLimits = {
  files: 500,
  bytes: 25 * 1024 * 1024,
  code: 'project_folder_import_use_script',
  // The git store's default for one fetch.
  fetchTimeoutMs: 120_000,
};

/**
 * The bound of one workspace in the batch script: 100,000 files and 2 GiB.
 * One `git fetch` brings every file to the operator's disk first, and the
 * script holds one batch, or one file larger than a batch, in memory: no file
 * of a run is over 2 GiB. A workspace past this is split by hand.
 */
export const PROJECT_FOLDER_IMPORT_SCRIPT_LIMITS: ProjectFolderImportLimits = {
  files: 100_000,
  bytes: 2 * 1024 ** 3,
  code: 'project_folder_import_too_large',
  // 2 GiB at 2 MB/s takes 18 minutes; the default 2 minutes would fail a large workspace on a slow link.
  fetchTimeoutMs: 30 * 60_000,
};

/**
 * One write: at most 500 files and 64 MiB, one commit on a block volume.
 * Memory holds one batch at a time, and 500 files is what the config import
 * lands in one commit.
 */
const WRITE_BATCH = { files: 500, bytes: 64 * 1024 * 1024 };

/** Git blob and Drive file reads in flight, inside one write batch. */
const READ_CONCURRENCY = 8;

/** The tree listing of one commit at most: the config import's bound for the same `ls-tree`. */
const TREE_LISTING_MAX_BYTES = 256 * 1024 * 1024;

/** Paths one list of the answer, or of a refusal, names at most; its count says how many there are. */
export const PROJECT_FOLDER_ANSWER_PATHS = 200;

/** Paths one list of the audit event names at most. */
const AUDIT_PATHS = 50;

export type ProjectFolderImportRefusal =
  | 'project_not_found'
  | 'config_import_no_repository'
  | 'config_volume_missing'
  | 'config_import_stale'
  | 'project_folder_taken'
  | 'project_folder_collision'
  | 'project_folder_import_use_script'
  | 'project_folder_import_too_large'
  | 'project_folder_fetch_failed';

/** What a refusal names for the operator. */
export interface ProjectFolderImportRefusalDetail {
  git_sha?: string;
  /** The config volume version the tip was compared with. */
  config_version_id?: string;
  /** The paths the refusal is about, sorted, at most {@link PROJECT_FOLDER_ANSWER_PATHS}. */
  paths?: string[];
  /** How many paths the refusal is about. */
  total?: number;
  limit_bytes?: number;
  limit_files?: number;
}

/** The import refused before it wrote anything. `status` is the HTTP status the route answers. */
export class ProjectFolderImportRefusedError extends Error {
  constructor(
    readonly code: ProjectFolderImportRefusal,
    readonly status: 404 | 409 | 413 | 502,
    message: string,
    readonly detail: ProjectFolderImportRefusalDetail = {},
  ) {
    super(message);
    this.name = 'ProjectFolderImportRefusedError';
  }
}

/** Files written, but the Drive does not list them with git's sizes. */
export class ProjectFolderVerifyError extends Error {
  constructor(readonly paths: string[]) {
    super(`The project folder import wrote ${paths.length} file(s) that the Drive does not list with git's size: ${paths.slice(0, 5).join(', ')}`);
    this.name = 'ProjectFolderVerifyError';
  }
}

/** Why a git path is not copied. */
export type UncopyableReason = 'symlink' | 'submodule' | 'file_too_large' | 'path_rejected' | 'path_too_long' | 'name_too_long' | 'collision';
const UNCOPYABLE_REASONS: readonly UncopyableReason[] = ['symlink', 'submodule', 'file_too_large', 'path_rejected', 'path_too_long', 'name_too_long', 'collision'];

/** Why a path of the commit is in neither place after a run: not copied by rule, kept apart from other bytes, or not there. */
export type NeitherReason = 'uncopyable' | 'skipped' | 'absent';

/** Where every path of the commit is, from listings taken after the writes. */
export interface ProjectFolderProof {
  /** The config volume version listed: its head after the writes. */
  volume_version_id: string;
  git_paths: number;
  /** A file at the path on the config volume, with git's size. */
  volume: number;
  /** A file at the path's Drive path in `/Project`, with git's size. */
  drive: number;
  both: number;
  neither: number;
  /** The paths of `neither`, sorted, at most {@link PROJECT_FOLDER_ANSWER_PATHS}. */
  neither_paths: Array<{ path: string; why: NeitherReason }>;
}

/** The three parts of the project folder. */
export type ProjectFolderArea = 'memory' | 'apps' | 'other';

interface Count {
  files: number;
  bytes: number;
}

export interface ProjectFolderImportResult {
  project_id: string;
  /** The default-branch commit the import read, pinned once. */
  git_sha: string;
  /** `would_copy`: a dry run. `already_copied`: a real run that wrote no file. */
  status: 'copied' | 'already_copied' | 'would_copy';
  folder: string;
  /** The project drive; null in a dry run of a project that has none yet. */
  drive_id: string | null;
  /** The config volume version the tip's config files equal. */
  config_version_id: string;
  /** `configTreeHash` of the config files at `git_sha`: the config import's `tree_sha256`. */
  config_tree_sha256: string;
  /** Where every copyable path of the commit is: the config volume, or each part of the project folder. */
  census: { volume: Count; drive_memory: Count; drive_apps: Count; drive_other: Count };
  /** Written by this run; in a dry run, what a real run writes now. `paths`: git paths. */
  copied: Count & { paths: string[] };
  /** On the Drive with git's bytes already. */
  unchanged: Count;
  /** On the Drive with something else at the path: kept, never overwritten. */
  skipped: Count & { paths: Array<{ path: string; drive_path: string }> };
  /** Not copied, with the reason. `bytes`: of the files whose size is known. */
  uncopyable: Count & { reasons: Record<UncopyableReason, number>; paths: Array<{ path: string; reason: UncopyableReason }> };
  /** Files of `copied` with mode 0o755. */
  executables: number;
  /**
   * Every path of the commit, once, from listings taken after the writes
   * (the module comment holds the rule): `both` is 0, and every `neither`
   * path is uncopyable or skipped, when the run put each path in one place.
   */
  proof: ProjectFolderProof;
  timings_ms: { git: number; volume_read: number; drive_read: number; write: number };
}

/** A run's answer before its proof: what the audit event of a failed run records. */
type ProjectFolderImportSummary = Omit<ProjectFolderImportResult, 'proof'>;

/** Who asked for a run: an operator through the route, or the batch script. */
export interface ProjectFolderImportActor {
  via: 'operator' | 'script';
  userId: string | null;
}

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const since = (start: number) => Math.round(performance.now() - start);
const capped = <T>(items: T[]) => items.slice(0, PROJECT_FOLDER_ANSWER_PATHS);
const refused = (...args: ConstructorParameters<typeof ProjectFolderImportRefusedError>) => new ProjectFolderImportRefusedError(...args);
const sortedPaths = (paths: Iterable<string>) => [...paths].sort();

/** Where a git path lands in the project folder: its part and its Drive path. */
export function projectFolderPath(path: string): { area: ProjectFolderArea; drivePath: string } {
  const [first, ...rest] = path.split('/');
  if (first === 'memory' && rest.length >= 1) return { area: 'memory', drivePath: `${ROOT}/${PROJECT_FOLDER_MEMORY_DIR}/${rest.join('/')}` };
  // A file directly in `apps/` is no app's (config-paths.ts `isContentPath`): it keeps its path.
  if (first === 'apps' && rest.length >= 2) return { area: 'apps', drivePath: `${ROOT}/${PROJECT_FOLDER_APPS_DIR}/${rest.join('/')}` };
  return { area: 'other', drivePath: `${ROOT}/${path}` };
}

/** One path of the commit's tree: a file (`100644`, `100755`), a symlink (`120000`) or a submodule (`160000`). */
interface GitTreePath {
  path: string;
  mode: string;
  oid: string;
}

/** A file of the commit headed for the Drive. */
interface Placed extends GitTreePath {
  area: ProjectFolderArea;
  drivePath: string;
}

/** Every path of the tree of `sha`: blobs and submodules. */
async function commitPaths(repoPath: string, sha: string): Promise<GitTreePath[]> {
  await ensureCommitTrees(repoPath, [sha]);
  const { stdout } = await runGitBuffer(['ls-tree', '-r', '-z', '--full-tree', sha], repoPath, false, undefined, undefined, undefined, undefined, undefined, TREE_LISTING_MAX_BYTES);
  const paths: GitTreePath[] = [];
  for (const record of stdout.toString('utf8').split('\0')) {
    const match = /^(\d+) (blob|commit) ([0-9a-f]{40,64})\t([\s\S]+)$/.exec(record);
    if (match) paths.push({ mode: match[1]!, oid: match[3]!, path: match[4]! });
  }
  return paths;
}

/** The exact bytes of one blob the store holds. */
async function gitBlob(repoPath: string, oid: string, size: number): Promise<Uint8Array<ArrayBuffer>> {
  const { stdout } = await runGitBuffer(['cat-file', 'blob', oid], repoPath, false, undefined, undefined, undefined, undefined, undefined, size + 1);
  if (stdout.byteLength !== size) throw new Error(`git read ${stdout.byteLength} bytes of blob ${oid}, not the ${size} it listed`);
  return new Uint8Array(stdout);
}

/**
 * The paths that would merge on the Drive: two git paths on one Drive path,
 * and any path outside `memory/` and `apps/<name>/` that lands in `Memory`
 * or `Apps` (a root `Memory` or `Apps` file or folder in git).
 */
function collidingPaths(placed: readonly Placed[]): Set<string> {
  const byDrivePath = new Map<string, string[]>();
  for (const p of placed) byDrivePath.set(p.drivePath, [...(byDrivePath.get(p.drivePath) ?? []), p.path]);
  const out = new Set<string>();
  for (const paths of byDrivePath.values()) if (paths.length > 1) for (const path of paths) out.add(path);
  for (const p of placed) {
    const first = p.path.split('/')[0];
    if (p.area === 'other' && (first === PROJECT_FOLDER_MEMORY_DIR || first === PROJECT_FOLDER_APPS_DIR)) out.add(p.path);
  }
  return out;
}

/** One config file as the volume listing names it; `mode` null when the listing names none (an older Platinum host). */
interface VolumeFile {
  path: string;
  size: number;
  mode: number | null;
}

/** Every file of the config volume at `at`: one listing, page by page, under the `index_pending` wait. */
async function configVolumeFiles(cv: ConfigVolume, at: string): Promise<VolumeFile[]> {
  const files: VolumeFile[] = [];
  let cursor: string | undefined;
  do {
    const page = await whileIndexPending(() => listVolumeFilesPage(cv.volume, '/', { recursive: true, cursor, at, signal: AbortSignal.timeout(60_000) }));
    for (const e of page.entries as Array<{ path: string; type: string; size?: unknown; mode?: unknown }>) {
      if (e.type === 'file') files.push({ path: e.path.replace(/^\/+/, ''), size: Number(e.size ?? 0), mode: Number.isInteger(e.mode) ? (e.mode as number) & 0o777 : null });
    }
    cursor = page.next_cursor ?? undefined;
  } while (cursor);
  return files;
}

/**
 * Refuses `config_import_stale` unless the volume at `head` holds exactly the
 * tip's config files (path, size, mode where listed, then bytes); answers
 * their tree hash. Bytes are read only when every path, size and mode agrees.
 */
async function assertConfigImported(cv: ConfigVolume, head: string, reader: GitConfigImportReader, tip: GitConfigTip): Promise<string> {
  const held = new Map((await configVolumeFiles(cv, head)).map((f) => [f.path, f]));
  const git = new Map(tip.files.map((f) => [f.path, f]));
  const differ = new Set<string>();
  for (const path of new Set([...git.keys(), ...held.keys()])) {
    const g = git.get(path);
    const h = held.get(path);
    if (!g || !h || g.size !== h.size || (h.mode !== null && h.mode !== g.mode)) differ.add(path);
  }
  let tree = '';
  if (!differ.size) {
    const bytes = await reader.read(tip);
    const entries = bytes.map((f) => ({ path: f.path, size: f.bytes.byteLength, mode: f.mode as number, sha256: sha256(f.bytes) }));
    tree = configTreeHash(entries);
    const want = new Map(entries.map((e) => [e.path, e.sha256]));
    await mapWithConcurrency([...held.keys()], READ_CONCURRENCY, async (path) => {
      if (sha256(await readConfigFileBytes(cv, path, { at: head })) !== want.get(path)) differ.add(path);
    });
  }
  if (differ.size) {
    const paths = sortedPaths(differ);
    throw refused(
      'config_import_stale',
      409,
      `The config volume version ${head} does not hold the config files at the default-branch tip ${tip.sha}: ${paths.length} path(s) differ (${paths.slice(0, 5).join(', ')}). Run the config import of the tip first, then this import.`,
      { git_sha: tip.sha, config_version_id: head, paths: capped(paths), total: paths.length },
    );
  }
  return tree;
}

/** One entry of the project folder on the Drive. */
interface DriveEntry {
  type: string;
  size: number;
}

/** Every entry under `/Project` on the Drive, by path; empty when the drive, its volume or the folder does not exist yet. */
async function projectFolderEntries(drive: DriveRow | null): Promise<Map<string, DriveEntry>> {
  const out = new Map<string, DriveEntry>();
  if (!drive) return out;
  return readDriveVolume(
    drive,
    async (volume) => {
      let cursor: string | undefined;
      do {
        let page: Awaited<ReturnType<typeof listVolumeFilesPage>>;
        try {
          page = await whileIndexPending(() => listVolumeFilesPage(volume, ROOT, { recursive: true, cursor, signal: AbortSignal.timeout(60_000) }));
        } catch (err) {
          // No `/Project` yet. A missing volume is `readDriveVolume`'s.
          if (err instanceof DriveStorageError && err.status === 404 && err.code !== 'volume_not_found') return out;
          throw err;
        }
        for (const e of page.entries) {
          if (e.path !== ROOT && pathWithinFolder(e.path, ROOT)) out.set(e.path, { type: e.type, size: Number(e.size ?? 0) });
        }
        cursor = page.next_cursor ?? undefined;
      } while (cursor);
      return out;
    },
    () => out,
  );
}

/**
 * {@link ProjectFolderProof} from the listings after the writes: the config
 * volume at its head (read again here) and the Drive's `/Project` (`drive`,
 * the caller's listing after its writes). An uncopyable or a skipped path is
 * `neither`, whatever the listings hold.
 */
async function proofAfterWrites(input: {
  projectId: string;
  tree: readonly GitTreePath[];
  gitSizes: ReadonlyMap<string, number>;
  drive: ReadonlyMap<string, DriveEntry>;
  uncopyable: ReadonlySet<string>;
  skipped: ReadonlySet<string>;
}): Promise<ProjectFolderProof> {
  const cv = await findConfigVolume(input.projectId);
  if (!cv?.head) throw new Error(`project ${input.projectId} has no config volume version to prove the import against`);
  const volume = new Map((await configVolumeFiles(cv, cv.head)).map((f) => [f.path, f.size]));
  const proof: ProjectFolderProof = { volume_version_id: cv.head, git_paths: input.tree.length, volume: 0, drive: 0, both: 0, neither: 0, neither_paths: [] };
  const neither: Array<{ path: string; why: NeitherReason }> = [];
  for (const { path } of input.tree) {
    if (input.uncopyable.has(path) || input.skipped.has(path)) {
      neither.push({ path, why: input.uncopyable.has(path) ? 'uncopyable' : 'skipped' });
      continue;
    }
    const size = input.gitSizes.get(path);
    const onDrive = input.drive.get(projectFolderPath(path).drivePath);
    const inVolume = size !== undefined && volume.get(path) === size;
    const inDrive = size !== undefined && onDrive?.type === 'file' && onDrive.size === size;
    if (inVolume && inDrive) proof.both++;
    else if (inVolume) proof.volume++;
    else if (inDrive) proof.drive++;
    else neither.push({ path, why: 'absent' });
  }
  proof.neither = neither.length;
  proof.neither_paths = capped(neither.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)));
  return proof;
}

/** The Drive file's exact bytes. */
async function driveBytes(volume: DriveVolume, path: string): Promise<Uint8Array> {
  return new Uint8Array(await whileIndexPending(async () => (await readVolumeFile(volume, path)).arrayBuffer()));
}

/** A Drive path a git file cannot take: a folder at it, or a file at a folder on its way. */
function blockedOnDrive(drivePath: string, entries: ReadonlyMap<string, DriveEntry>): boolean {
  const at = entries.get(drivePath);
  if (at && at.type !== 'file') return true;
  for (let i = drivePath.lastIndexOf('/'); i > ROOT.length; i = drivePath.lastIndexOf('/', i - 1)) {
    if (entries.get(drivePath.slice(0, i))?.type === 'file') return true;
  }
  return false;
}

/** Batches of at most {@link WRITE_BATCH} files and bytes; a file larger than a batch is a batch of its own. */
function batches<T>(items: readonly T[], size: (item: T) => number): T[][] {
  const out: T[][] = [];
  let batch: T[] = [];
  let bytes = 0;
  for (const item of items) {
    if (batch.length && (batch.length >= WRITE_BATCH.files || bytes + size(item) > WRITE_BATCH.bytes)) {
      out.push(batch);
      batch = [];
      bytes = 0;
    }
    batch.push(item);
    bytes += size(item);
  }
  if (batch.length) out.push(batch);
  return out;
}

/**
 * Copy the repository content at the default-branch tip into the project
 * folder (the module comment holds the rule). `limits` bounds the files and
 * bytes for the Drive (413 `limits.code` past them, before any write).
 */
export async function importProjectFolderFromGit(
  projectId: string,
  opts: { limits: ProjectFolderImportLimits; actor?: ProjectFolderImportActor; dryRun?: boolean },
): Promise<ProjectFolderImportResult> {
  const timings = { git: 0, volume_read: 0, drive_read: 0, write: 0 };
  const { limits } = opts;
  const dryRun = opts.dryRun === true;
  let start = performance.now();
  const row = await loadProjectRow(projectId);
  if (!row) throw refused('project_not_found', 404, 'Project not found');
  if (!row.repoUrl) throw refused('config_import_no_repository', 409, 'The project has no git repository to import from');
  const cv = await findConfigVolume(projectId);
  if (!cv?.head) {
    throw refused(
      'config_volume_missing',
      409,
      `The workspace has no config volume version yet. Import its config first (POST /v1/admin/api/projects/${projectId}/config-volume/import), then its project folder.`,
    );
  }
  const head = cv.head;
  const reader = gitConfigImportReader(row, { templateDockerfiles: await templateDockerfilePaths(projectId) });
  const tip = await reader.tip();
  timings.git += since(start);

  start = performance.now();
  const configTree = await assertConfigImported(cv, head, reader, tip);
  timings.volume_read = since(start);

  // Read only: the drive row and its volume are made before the first write, after every refusal.
  start = performance.now();
  let drive = await findProjectDrive(projectId);
  const onDrive = await projectFolderEntries(drive);
  if (!projectFolderMade(row.metadata)) {
    // The Drive's own marker of an empty `/Project` holds nothing of anyone's.
    const held = [...onDrive.keys()].filter((path) => path !== `${ROOT}/${FOLDER_MARKER}` || onDrive.get(path)!.size !== 0);
    const grants = drive ? (await listFolderGrants(drive)).filter((g) => pathWithinFolder(g.path, ROOT)).map((g) => g.path) : [];
    if (held.length || grants.length) {
      const paths = sortedPaths(new Set([...held, ...grants]));
      throw refused(
        'project_folder_taken',
        409,
        `${ROOT} on the workspace's Files holds ${held.length} file(s) or folder(s) and ${grants.length} folder grant(s) that Kortix did not make (${paths.slice(0, 5).join(', ')}). Move them out of ${ROOT}, then import again.`,
        { git_sha: tip.sha, paths: capped(paths), total: paths.length },
      );
    }
  }
  timings.drive_read = since(start);

  start = performance.now();
  const repoPath = await refreshMirror(await lazyGitProject(row, withProjectGitAuth)(), false, { freshRef: tip.sha });
  const tree = await commitPaths(repoPath, tip.sha);
  const onVolume = new Set(tip.files.map((f) => f.path));
  const uncopyable = new Map<string, { reason: UncopyableReason; bytes: number }>();
  const candidates: Placed[] = [];
  for (const entry of tree) {
    if (onVolume.has(entry.path)) continue;
    if (entry.mode === '160000') uncopyable.set(entry.path, { reason: 'submodule', bytes: 0 });
    else if (entry.mode === '120000') uncopyable.set(entry.path, { reason: 'symlink', bytes: 0 });
    else {
      const place = projectFolderPath(entry.path);
      // Before any batch: a path storage refuses would fail its whole batch, on every run.
      const refusal = normalizeDrivePath(place.drivePath) !== place.drivePath ? 'path_rejected' : drivePathOverLimit(place.drivePath);
      if (refusal) uncopyable.set(entry.path, { reason: refusal, bytes: 0 });
      else candidates.push({ ...entry, ...place });
    }
  }
  const colliding = collidingPaths(candidates);
  if (colliding.size && !dryRun) {
    const paths = sortedPaths(colliding);
    throw refused(
      'project_folder_collision',
      409,
      `${paths.length} path(s) at ${tip.sha} would merge on the Drive: two on one path, or a root Memory or Apps beside memory/ and apps/ (${paths.slice(0, 5).join(', ')}). Rename them in git, then import again.`,
      { git_sha: tip.sha, paths: capped(paths), total: paths.length },
    );
  }
  for (const path of colliding) uncopyable.set(path, { reason: 'collision', bytes: 0 });
  let planned = candidates.filter((c) => !colliding.has(c.path));
  if (planned.length > limits.files) {
    throw refused(
      limits.code,
      413,
      `${planned.length} files at ${tip.sha} go to the project folder, over the ${limits.files} files one run copies.${limits.code === 'project_folder_import_use_script' ? ` Run the batch script: bun run ${PROJECT_FOLDER_IMPORT_SCRIPT} ${projectId}` : ' Split the workspace by hand.'}`,
      { git_sha: tip.sha, limit_files: limits.files },
    );
  }
  const oids = [...new Set(planned.map((p) => p.oid))];
  try {
    // The fetch stops past the bound; blobs the store already holds are counted below.
    await ensureStoreObjects(repoPath, oids, { maxBytes: limits.bytes, timeoutMs: limits.fetchTimeoutMs });
  } catch (err) {
    if (isObjectFetchTooLarge(err)) {
      throw refused(limits.code, 413, `The files at ${tip.sha} for the project folder are over the ${limits.bytes} bytes one run copies.`, { git_sha: tip.sha, limit_bytes: limits.bytes });
    }
    logger.warn(`[project-folder-import] fetching ${oids.length} blobs of project ${projectId} at ${tip.sha} failed`, { error: err instanceof Error ? err.message : String(err) });
    throw refused('project_folder_fetch_failed', 502, `The git store could not fetch the ${oids.length} files at ${tip.sha}; run the import again.`, { git_sha: tip.sha });
  }
  const sizes = await blobSizes(repoPath, oids);
  const unfetched = planned.filter((p) => !sizes.has(p.oid)).map((p) => p.path);
  if (unfetched.length) {
    throw refused('project_folder_fetch_failed', 502, `The git store holds no content for ${unfetched.length} file(s) at ${tip.sha} after the fetch; run the import again.`, {
      git_sha: tip.sha,
      paths: capped(sortedPaths(unfetched)),
      total: unfetched.length,
    });
  }
  const sizeOf = (p: Placed) => sizes.get(p.oid)!;
  const plannedBytes = planned.reduce((n, p) => n + sizeOf(p), 0);
  if (plannedBytes > limits.bytes) {
    throw refused(limits.code, 413, `The files at ${tip.sha} for the project folder hold ${plannedBytes} bytes, over the ${limits.bytes} bytes one run copies.`, {
      git_sha: tip.sha,
      limit_bytes: limits.bytes,
    });
  }
  const { fileBytes } = await driveLimitsFor(row.accountId);
  for (const p of planned) if (sizeOf(p) > fileBytes) uncopyable.set(p.path, { reason: 'file_too_large', bytes: sizeOf(p) });
  planned = planned.filter((p) => sizeOf(p) <= fileBytes).sort((a, b) => (a.drivePath < b.drivePath ? -1 : a.drivePath > b.drivePath ? 1 : 0));
  timings.git += since(start);

  start = performance.now();
  const unchanged: Placed[] = [];
  const skipped: Placed[] = [];
  const absent: Placed[] = [];
  const compare: Placed[] = [];
  for (const p of planned) {
    const at = onDrive.get(p.drivePath);
    if (blockedOnDrive(p.drivePath, onDrive) || (at && at.size !== sizeOf(p))) skipped.push(p);
    else if (at) compare.push(p);
    else absent.push(p);
  }
  if (compare.length && drive) {
    const current = drive;
    const sameBytes = async (volume: DriveVolume, p: Placed) => {
      const git = sha256(await gitBlob(repoPath, p.oid, sizeOf(p)));
      try {
        return git === sha256(await driveBytes(volume, p.drivePath));
      } catch (err) {
        // Deleted since the listing: left out of this run and listed; the next run copies it.
        if (err instanceof DriveStorageError && err.status === 404 && err.code !== 'volume_not_found') return false;
        throw err;
      }
    };
    // Same bytes: unchanged. Other bytes: kept as they are, and listed. One write batch at a time.
    const same = await readDriveVolume(
      current,
      async (volume) => {
        const out: boolean[] = [];
        for (const group of batches(compare, sizeOf)) out.push(...(await mapWithConcurrency(group, READ_CONCURRENCY, (p) => sameBytes(volume, p))));
        return out;
      },
      () => compare.map(() => false),
    );
    compare.forEach((p, i) => (same[i] ? unchanged : skipped).push(p));
  }
  if (absent.length) {
    // Read only: the refusal the Drive's own upload answers when the copy does not fit the project's or the account's Files.
    await assertDriveWriteFits(
      { accountId: row.accountId, platinumVolumeName: drive?.platinumVolumeName ?? '', platinumVolumeRegion: drive?.platinumVolumeRegion ?? null, platinumVolumeId: drive?.platinumVolumeId ?? null },
      { sizes: absent.map(sizeOf) },
    );
  }
  timings.drive_read += since(start);

  const copied: Placed[] = [];
  const exec = (p: Placed) => p.mode === '100755';
  const summary = (): ProjectFolderImportSummary => {
    const byArea = (area: ProjectFolderArea) => {
      const files = planned.filter((p) => p.area === area);
      return { files: files.length, bytes: files.reduce((n, p) => n + sizeOf(p), 0) };
    };
    const count = (list: Placed[]) => ({ files: list.length, bytes: list.reduce((n, p) => n + sizeOf(p), 0) });
    const unc = [...uncopyable].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const reasons = Object.fromEntries(UNCOPYABLE_REASONS.map((r) => [r, unc.filter(([, u]) => u.reason === r).length])) as Record<UncopyableReason, number>;
    return {
      project_id: projectId,
      git_sha: tip.sha,
      status: dryRun ? 'would_copy' : copied.length ? 'copied' : 'already_copied',
      folder: ROOT,
      drive_id: drive?.driveId ?? null,
      config_version_id: head,
      config_tree_sha256: configTree,
      census: { volume: { files: tip.files.length, bytes: tip.bytes }, drive_memory: byArea('memory'), drive_apps: byArea('apps'), drive_other: byArea('other') },
      copied: { ...count(copied), paths: capped(copied.map((p) => p.path)) },
      unchanged: count(unchanged),
      skipped: { ...count(skipped), paths: capped(sortedPaths(skipped.map((p) => p.path)).map((path) => ({ path, drive_path: projectFolderPath(path).drivePath }))) },
      uncopyable: {
        files: unc.length,
        bytes: unc.reduce((n, [, u]) => n + u.bytes, 0),
        reasons,
        paths: capped(unc.map(([path, u]) => ({ path, reason: u.reason }))),
      },
      executables: copied.filter(exec).length,
      timings_ms: timings,
    };
  };
  // Git's size of each path the proof can find in one place: the config files and the files for the Drive.
  const gitSizes = new Map<string, number>([...tip.files.map((f): [string, number] => [f.path, f.size]), ...planned.map((p): [string, number] => [p.path, sizeOf(p)])]);
  const proofFrom = (drive: ReadonlyMap<string, DriveEntry>) =>
    proofAfterWrites({ projectId, tree, gitSizes, drive, uncopyable: new Set(uncopyable.keys()), skipped: new Set(skipped.map((p) => p.path)) });

  if (dryRun) {
    copied.push(...absent);
    return { ...summary(), proof: await proofFrom(onDrive) };
  }
  start = performance.now();
  let proof: ProjectFolderProof;
  try {
    let after = onDrive;
    if (absent.length) {
      // Before the first file: from here the folder is Kortix's (sessions mount it, nobody shares it).
      await markProjectFolderMade(projectId, tip.sha);
      const target = (drive ??= await ensureProjectDrive(row.accountId, projectId));
      for (const batch of batches(absent, sizeOf)) {
        const files = await mapWithConcurrency(batch, READ_CONCURRENCY, async (p) => ({
          path: p.drivePath,
          bytes: await gitBlob(repoPath, p.oid, sizeOf(p)),
          mode: exec(p) ? 0o755 : 0o644,
        }));
        await writeDriveVolume(target, (volume) => writeVolumeFiles(volume, files, { overwrite: false }));
        copied.push(...batch);
      }
      noteDriveWrite(target.driveId);
      forgetDriveUsage(target.platinumVolumeName);
      after = await projectFolderEntries(target);
      const listed = after;
      const wrong = copied.filter((p) => listed.get(p.drivePath)?.type !== 'file' || listed.get(p.drivePath)!.size !== sizeOf(p)).map((p) => p.path);
      if (wrong.length) throw new ProjectFolderVerifyError(sortedPaths(wrong));
    }
    // A run that wrote nothing proves from the listing it started with.
    proof = await proofFrom(after);
  } catch (err) {
    timings.write = since(start);
    // What moved before the failure is recorded too.
    if (copied.length) await recordRun(row, summary(), opts.actor, 'failure');
    throw err;
  }
  timings.write = since(start);
  const done = { ...summary(), proof };
  await recordRun(row, done, opts.actor, 'success');
  logger.info(`[project-folder-import] project ${projectId}: ${done.status} at git ${tip.sha} (${done.copied.files} copied, ${done.unchanged.files} unchanged, ${done.skipped.files} skipped, ${done.uncopyable.files} uncopyable)`);
  return done;
}

/** One audit event per real run: the commit, the counts, and the skipped and uncopyable paths (capped). */
async function recordRun(
  row: { accountId: string; projectId: string },
  result: ProjectFolderImportSummary,
  actor: ProjectFolderImportActor = { via: 'script', userId: null },
  outcome: 'success' | 'failure',
): Promise<void> {
  await recordAuditEvent({
    accountId: row.accountId,
    projectId: row.projectId,
    actorUserId: actor.userId,
    actorType: actor.userId ? 'human' : 'system',
    action: PROJECT_FOLDER_IMPORT_AUDIT_ACTION,
    outcome,
    resourceType: 'project',
    resourceId: row.projectId,
    after: {
      git_sha: result.git_sha,
      config_version_id: result.config_version_id,
      drive_id: result.drive_id,
      folder: result.folder,
      census: result.census,
      copied_files: result.copied.files,
      copied_bytes: result.copied.bytes,
      unchanged_files: result.unchanged.files,
      skipped_files: result.skipped.files,
      skipped_paths: result.skipped.paths.slice(0, AUDIT_PATHS).map((p) => p.path),
      uncopyable_files: result.uncopyable.files,
      uncopyable_reasons: result.uncopyable.reasons,
      uncopyable_paths: result.uncopyable.paths.slice(0, AUDIT_PATHS),
      executables: result.executables,
    },
    metadata: { via: actor.via },
  }).catch((err) => {
    // Audit is best effort, as on the other admin writes; the files are written.
    logger.warn(`[project-folder-import] the audit event of project ${row.projectId} was not recorded`, { error: err instanceof Error ? err.message : String(err) });
  });
}

/**
 * A failure that is no refusal, as the batch script records it: the error's
 * class and a stable code (`project_folder_verify_failed`, else the config
 * import's codes: Platinum's, git's, a SQLSTATE, or `unexpected`).
 */
export function projectFolderImportFailure(err: unknown): { error: string; code: string } {
  if (err instanceof ProjectFolderVerifyError) return { error: err.name, code: 'project_folder_verify_failed' };
  return configImportFailure(err);
}

export { ConfigImportRefusedError } from '../config-source';
export { DriveStorageError };
