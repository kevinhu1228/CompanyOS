/**
 * The git export of config volumes (Config Volume Plan P7.1): every version
 * of a workspace's config volume becomes one commit in its git repository,
 * with the version's author and message. Git turns into an optional one-way
 * export: a workspace that turns `config_volume` off again finds its latest
 * config there.
 *
 * Which projects: flag `config_volume` on, a servable volume head, and a git
 * remote. Target: a managed repository's default branch; the account's own
 * repository's branch `kortix` (created from the default branch). One commit
 * per version, oldest unexported first, at most {@link VERSIONS_PER_PROJECT}
 * per project per tick, pushed together with one lease on the tip read.
 *
 * What a commit holds: the version's config files as exact bytes, and the
 * removal of config paths the version no longer holds. A version whose parent
 * is the last exported version writes only the paths the volume says it
 * changed (Platinum's diff). Any other version (the first export, a gap)
 * writes every file it holds and removes each path of the parent commit that
 * is config by the manifest and convention rules (`config-paths.ts`) and is
 * not in the version. A path that is not config is never touched: app source
 * and memory (`isContentPath`) are never written or removed.
 *
 * What was exported is read from git itself: the newest commit with a
 * `Kortix-Config-Version` trailer. `kortix.config_git_exports` is the status
 * and the retry schedule, so a lost row never exports a version twice.
 *
 * Retries: a failed run waits 1, 2, 4, … minutes, at most 60, and turns
 * `failed` after 24 h of failures; a new volume head retries a failed
 * project. A tip that moved under the push (someone pushed meanwhile) is
 * tried again at the next tick, on the new tip. One project's failure never
 * stops another's.
 */
import type { ConfigAuthor } from '@kortix/api-contract';
import { configGitExports, configVolumes } from '@kortix/db';
import { and, asc, eq, isNotNull, isNull, lte, or, sql } from 'drizzle-orm';
import { DriveStorageError, listVolumeCommits, volumeCommitChangedPaths, type VolumeCommit } from '../../drives/volumes';
import { logger } from '../../lib/logger';
import { db } from '../../shared/db';
import { errorSqlstate } from '../../shared/error-cause';
import { mapWithConcurrency } from '../../shared/map-with-concurrency';
import { projectsView } from '../../workspaces/rows';
import { isConfigPath, isContentPath } from '../config-source/config-paths';
import { configVolumeFlag } from '../config-source';
import { gitAuthorName } from '../config-source/git';
import { servableVolumeHead } from '../config-source/volume';
import { authorKindOf, findConfigVolume, readConfigFileBytes, readConfigTree, statConfigFileMode, type ConfigVolume } from '../config-volume';
import { versionRecords, type ConfigPathChange } from '../config-volume/paths';
import { RepoFileNotFoundError } from '../git/files';
import { getProjectGitConnection, getProjectGitRemote, withProjectGitAuth } from '../lib/git';
import type { ProjectRow } from '../lib/serializers';
import {
  CONFIG_VERSION_TRAILER,
  ConfigExportError,
  buildExportCommit,
  openExportTarget,
  pushExport,
  treePaths,
  type ConfigExportErrorCode,
  type ExportFile,
  type ExportTarget,
} from './writer';

/** Projects one tick looks at, at most. */
export const PROJECTS_PER_TICK = 10;
/** Projects exported at once within a tick. */
const PROJECT_CONCURRENCY = 2;
/** Versions one project exports per tick, at most. */
export const VERSIONS_PER_PROJECT = 20;
/** Volume files read at once for one version. */
const FILE_CONCURRENCY = 4;
/** The version walk back to the last exported version: pages of 50, newest first, at most 4 pages (200 versions). */
const WALK_PAGE = 50;
const WALK_PAGES = 4;
/** The branch an account's own repository receives the export on. */
export const OWN_REPO_BRANCH = 'kortix';

const MINUTE_MS = 60_000;
/** A skipped project (flag off, no head, no remote) is looked at again after this. */
const SKIP_RECHECK_MS = MINUTE_MS;
/** The longest wait between two retries. */
const BACKOFF_CAP_MINUTES = 60;
/** Failing this long turns the status `failed`. */
const FAILED_AFTER_MS = 24 * 60 * MINUTE_MS;

export type ConfigExportStatus = 'ok' | 'retrying' | 'failed' | 'skipped';
export type ConfigExportSkip = 'flag_off' | 'no_head' | 'no_remote';

/** The wait after the `attempt`-th failure in a row: 1, 2, 4, … minutes, at most 60. */
export function backoffMs(attempt: number): number {
  return Math.min(2 ** Math.max(0, attempt - 1), BACKOFF_CAP_MINUTES) * MINUTE_MS;
}

/** How long a project has been failing at its `attempts`-th failure in a row: the waits before it. */
export function failingForMs(attempts: number): number {
  let total = 0;
  for (let attempt = 1; attempt < attempts; attempt++) total += backoffMs(attempt);
  return total;
}

interface Candidate {
  projectId: string;
  head: string;
  attempts: number;
}

/**
 * The projects with a volume head the export has not covered, whose retry
 * time has come; a `failed` one only when its head moved since it failed.
 * One query, at most `limit` rows, the longest waiting first.
 */
async function selectCandidates(now: Date, limit: number): Promise<Candidate[]> {
  const e = configGitExports;
  const v = configVolumes;
  const rows = await db
    .select({ projectId: v.projectId, head: v.headVersionId, attempts: e.attempts })
    .from(v)
    .leftJoin(e, eq(e.projectId, v.projectId))
    .where(
      and(
        isNotNull(v.headVersionId),
        sql`${v.headVersionId} IS DISTINCT FROM ${e.lastVersionId}`,
        or(isNull(e.nextAttemptAt), lte(e.nextAttemptAt, now)),
        sql`(${e.status} IS DISTINCT FROM 'failed' OR ${v.headVersionId} IS DISTINCT FROM ${e.failedHeadVersionId})`,
      ),
    )
    .orderBy(sql`${e.nextAttemptAt} ASC NULLS FIRST`, asc(v.projectId))
    .limit(limit);
  return rows.map((row) => ({ projectId: row.projectId, head: row.head!, attempts: row.attempts ?? 0 }));
}

type StatusWrite = Partial<Omit<typeof configGitExports.$inferInsert, 'projectId' | 'updatedAt'>> & { status: ConfigExportStatus };

/** Insert or update the project's status row. A project deleted meanwhile (`23503`) writes nothing. */
async function writeStatus(projectId: string, set: StatusWrite, now: Date): Promise<void> {
  try {
    await db
      .insert(configGitExports)
      .values({ projectId, ...set, updatedAt: now })
      .onConflictDoUpdate({ target: configGitExports.projectId, set: { ...set, updatedAt: now } });
  } catch (err) {
    if (errorSqlstate(err) === '23503') return;
    throw err;
  }
}

/** The versions after the last exported one, oldest first; the volume's creation commit (no parent, no file) is never one. */
async function unexportedVersions(cv: ConfigVolume, exported: string | null): Promise<{ pending: VolumeCommit[]; anchored: boolean }> {
  const newer: VolumeCommit[] = [];
  let anchored = false;
  let before: string | undefined;
  for (let page = 0; page < WALK_PAGES && !anchored; page++) {
    const listed = await listVolumeCommits(cv.volume, WALK_PAGE, before ? { before } : {});
    for (const commit of listed) {
      if (commit.id === exported) {
        anchored = true;
        break;
      }
      newer.push(commit);
    }
    if (listed.length < WALK_PAGE) break;
    before = listed.at(-1)!.id;
  }
  return { pending: newer.reverse().filter((commit) => commit.parent_id), anchored };
}

const gitMode = (bits: number | null | undefined): ExportFile['mode'] => ((bits ?? 0) & 0o111 ? '100755' : '100644');

/** One config file of version `at`, with its mode (the listing's, else Platinum's stat); null when the version does not hold it. */
async function readExportFile(cv: ConfigVolume, path: string, at: string, listedMode?: number): Promise<ExportFile | null> {
  let bytes: Uint8Array;
  try {
    bytes = await readConfigFileBytes(cv, path, { at });
  } catch (err) {
    if (err instanceof RepoFileNotFoundError) return null;
    throw err;
  }
  const mode = listedMode ?? (await statConfigFileMode(cv, path, at));
  return { path, bytes, mode: gitMode(mode) };
}

/** A version whose parent was exported: the paths Platinum says it changed, read at it; a path it no longer holds is removed. */
async function changedSinceParent(cv: ConfigVolume, at: string): Promise<{ writes: ExportFile[]; deletes: string[] }> {
  const paths = (await volumeCommitChangedPaths(cv.volume, at)).filter((path) => !isContentPath(path));
  const read = await mapWithConcurrency(paths, FILE_CONCURRENCY, (path) => readExportFile(cv, path, at));
  return {
    writes: read.filter((file): file is ExportFile => file !== null),
    deletes: paths.filter((_, i) => read[i] === null),
  };
}

/**
 * Any other version: every file it holds; and every path of the parent
 * commit that is config by the manifest and convention rules and that the
 * version does not hold is removed.
 */
async function wholeVersion(
  cv: ConfigVolume,
  at: string,
  target: ExportTarget,
  parent: string | null,
  manifestPath: string | null,
): Promise<{ writes: ExportFile[]; deletes: string[] }> {
  const tree = (await readConfigTree(cv, { at })).filter((entry) => !isContentPath(entry.path));
  const read = await mapWithConcurrency(tree, FILE_CONCURRENCY, (entry) => readExportFile(cv, entry.path, at, entry.mode));
  const writes = read.filter((file): file is ExportFile => file !== null);
  const held = new Set(writes.map((file) => file.path));
  const deletes = (await treePaths(target, parent)).filter((path) => !held.has(path) && isConfigPath(path, { manifestPath }));
  return { writes, deletes };
}

/** Who made the version: the path index first (production Platinum stores no author), then Platinum's own, then Kortix. */
function versionAuthor(commit: VolumeCommit, record: ConfigPathChange | undefined): ConfigAuthor {
  if (record) return record.author;
  const said = commit.on_behalf_of;
  return said ? { kind: authorKindOf(said.kind), id: said.id, label: said.label } : { kind: 'system', id: null, label: 'Kortix' };
}

/**
 * The commit message: the version's message, then the trailer that names the
 * version, and the `Kortix-Actor` / `Kortix-Session` trailers
 * `configCommitMessage` writes, from the version's author (a person's user
 * id; an agent's session id).
 */
export function exportMessage(versionId: string, author: ConfigAuthor, message: string): string {
  const body = message.trim() || `Config version ${versionId}`;
  const actor = author.kind === 'person' ? author.id || 'none' : 'none';
  const session = author.kind === 'agent' ? author.id || 'none' : 'none';
  return `${body}\n\n${CONFIG_VERSION_TRAILER}: ${versionId}\nKortix-Actor: ${actor}\nKortix-Session: ${session}`;
}

/** The error code of a failure: an export error's own; a volume read's `volume_unavailable`; anything else `git_failed`. */
function errorCode(err: unknown): ConfigExportErrorCode {
  if (err instanceof ConfigExportError) return err.code;
  if (err instanceof DriveStorageError) return 'volume_unavailable';
  return 'git_failed';
}

interface ExportRun {
  /** Versions pushed. */
  exported: number;
  /** The newest version git holds and its commit, after the run. */
  last: { versionId: string; commit: string } | null;
  /** Why the run stopped before it exported every pending version. */
  failure: ConfigExportErrorCode | null;
}

/** Export the pending versions of one project to `branch`. Throws {@link ConfigExportError} when nothing could be pushed. */
async function exportVersions(project: ProjectRow, cv: ConfigVolume, branch: string, authed: Awaited<ReturnType<typeof withProjectGitAuth>>): Promise<ExportRun> {
  const target = await openExportTarget(authed, branch);
  const { pending, anchored } = await unexportedVersions(cv, target.exported?.versionId ?? null);
  if (target.exported && !anchored) {
    logger.warn(`[config-git-export] project ${project.projectId}: the last exported version is not among the newest ${WALK_PAGE * WALK_PAGES}; exporting from there`);
  }
  if (pending.length === 0) return { exported: 0, last: target.exported, failure: null };
  const batch = pending.slice(0, VERSIONS_PER_PROJECT);
  const records = await versionRecords(project.projectId, batch.map((commit) => commit.id));
  const built: Array<{ versionId: string; commit: string }> = [];
  let parent = target.parent;
  let previous = anchored ? target.exported!.versionId : null;
  let failure: ConfigExportErrorCode | null = null;
  for (const commit of batch) {
    try {
      const change =
        previous !== null && commit.parent_id === previous
          ? await changedSinceParent(cv, commit.id)
          : await wholeVersion(cv, commit.id, target, parent, project.manifestPath);
      const record = records.get(commit.id);
      const author = versionAuthor(commit, record);
      const sha = await buildExportCommit(target, parent, {
        versionId: commit.id,
        ...change,
        authorName: gitAuthorName(author.label),
        authoredAt: record?.createdAt ?? commit.created_at,
        message: exportMessage(commit.id, author, record?.message ?? commit.message ?? ''),
      });
      built.push({ versionId: commit.id, commit: sha });
      parent = sha;
      previous = commit.id;
    } catch (err) {
      failure = errorCode(err);
      logger.warn(`[config-git-export] project ${project.projectId}: building the commit of version ${commit.id} failed (${failure})`, {
        error: err instanceof Error ? err.name : typeof err,
      });
      break;
    }
  }
  if (built.length === 0) throw new ConfigExportError(failure ?? 'git_failed', 'No version could be exported');
  await pushExport(target, built.at(-1)!.commit);
  return { exported: built.length, last: built.at(-1)!, failure };
}

/** The status after a failed run: back off, or `failed` after 24 h of failures. A moved tip is tried again at the next tick. */
function failureStatus(candidate: Candidate, code: ConfigExportErrorCode, now: Date): StatusWrite {
  if (code === 'tip_moved') return { status: 'retrying', lastErrorCode: code, nextAttemptAt: now, failedHeadVersionId: null };
  const attempts = candidate.attempts + 1;
  const failed = failingForMs(attempts) >= FAILED_AFTER_MS;
  return {
    status: failed ? 'failed' : 'retrying',
    attempts,
    lastErrorCode: code,
    nextAttemptAt: failed ? null : new Date(now.getTime() + backoffMs(attempts)),
    failedHeadVersionId: failed ? candidate.head : null,
  };
}

async function skip(candidate: Candidate, reason: ConfigExportSkip, now: Date): Promise<number> {
  await writeStatus(
    candidate.projectId,
    { status: 'skipped', attempts: 0, lastErrorCode: reason, nextAttemptAt: new Date(now.getTime() + SKIP_RECHECK_MS), failedHeadVersionId: null },
    now,
  );
  return 0;
}

/** One project: export what is pending and record the status. Answers the versions exported. */
async function exportProject(candidate: Candidate, now: Date): Promise<number> {
  const [project] = await db.select().from(projectsView).where(eq(projectsView.projectId, candidate.projectId)).limit(1);
  if (!project || project.status === 'archived') return 0;
  if (!(await configVolumeFlag(project))) return skip(candidate, 'flag_off', now);
  const cv = servableVolumeHead(candidate.head) ? await findConfigVolume(project.projectId) : null;
  if (!cv) return skip(candidate, 'no_head', now);
  if (!project.repoUrl) return skip(candidate, 'no_remote', now);
  let run: ExportRun;
  try {
    let authed: Awaited<ReturnType<typeof withProjectGitAuth>>;
    try {
      authed = await withProjectGitAuth(project);
    } catch (err) {
      throw new ConfigExportError('git_auth_failed', 'Resolving the repository credential failed', { cause: err });
    }
    const managed = getProjectGitRemote(project, await getProjectGitConnection(project.projectId)).managed;
    run = await exportVersions(project, cv, managed ? authed.defaultBranch : OWN_REPO_BRANCH, authed);
  } catch (err) {
    const code = errorCode(err);
    logger.warn(`[config-git-export] project ${project.projectId}: export failed (${code})`, { error: err instanceof Error ? err.name : typeof err });
    await writeStatus(project.projectId, failureStatus(candidate, code, now), now);
    return 0;
  }
  const progress = run.last ? { lastVersionId: run.last.versionId, lastCommitSha: run.last.commit } : {};
  if (run.failure) {
    await writeStatus(project.projectId, { ...progress, ...failureStatus(candidate, run.failure, now) }, now);
  } else {
    // Nothing pending and nothing ever exported (a volume with only its creation commit): the head is covered.
    const covered = run.last ? progress : { lastVersionId: candidate.head };
    await writeStatus(project.projectId, { status: 'ok', attempts: 0, lastErrorCode: null, nextAttemptAt: null, failedHeadVersionId: null, ...covered }, now);
  }
  if (run.exported > 0) logger.info(`[config-git-export] project ${project.projectId}: exported ${run.exported} version(s)`);
  return run.exported;
}

/**
 * One tick of the export job: at most {@link PROJECTS_PER_TICK} projects, two
 * at a time. Answers the versions exported. A project that throws is logged
 * and never stops the others.
 */
export async function runConfigGitExportTick(now: Date = new Date()): Promise<number> {
  const candidates = await selectCandidates(now, PROJECTS_PER_TICK);
  const exported = await mapWithConcurrency(candidates, PROJECT_CONCURRENCY, (candidate) =>
    exportProject(candidate, now).catch((err: unknown) => {
      logger.error(`[config-git-export] project ${candidate.projectId}: the export run threw`, { error: err instanceof Error ? err.name : typeof err });
      return 0;
    }),
  );
  return exported.reduce((sum, n) => sum + n, 0);
}
