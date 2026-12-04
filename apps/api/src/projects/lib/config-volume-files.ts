/**
 * The file routes (`routes/project-files.ts`) on a workspace's config volume
 * (Config Volume Plan P3.8): the same response shapes as on git, with config
 * volume version ids where git answers commit shas.
 *
 * Which store a request reads ({@link fileStoreFor}), by its `ref`:
 * - a volume version id (`vc_…`) reads the config volume at that version,
 *   whatever the flag; a workspace with no config volume head has none;
 * - a git commit id (7 to 40 hex digits, not the default branch's name:
 *   `namesGitCommit`) reads git, whatever the flag: links made before the
 *   flag keep working;
 * - no `ref`, or a branch name (the default branch, a session's branch): the
 *   config volume head when the workspace is served from its volume (the flag
 *   `config_volume` resolves on and the volume has a head), else git as
 *   before. A session branch on a served workspace means the head: until
 *   plan task P4 nobody writes a session's config there.
 *
 * Served from its volume, the routes serve the config volume ONLY: a path that
 * is not on it (memory, app source, any other workspace file) answers as a
 * missing path. Those files move to the Drive in plan task P6.
 *
 * History reads the path index (`config_version_paths`): Platinum stores no
 * author and no message yet. A version list reads Platinum's versions and
 * takes each one's author and message from the index. A diff reads the files
 * the index says changed, else every file (see {@link diffVersions}); git's
 * patch format comes from `fileChangePatch` (`git/commits.ts`). An archive
 * is a zip of a folder's files built in memory, a bounded number at once
 * until each is sent (P3.7, {@link archiveVolumeFolder}).
 */
import { DriveStorageError, getVolumeCommit, listVolumeCommits, type VolumeCommit } from '../../drives/volumes';
import { logger } from '../../lib/logger';
import { mapWithConcurrency } from '../../shared/map-with-concurrency';
import { ZIP_MAX_ENTRIES, zipArchive } from '../../shared/zip';
import { ConfigVersionInvalidError, configSourceFor, configVolumeFlag, namesGitCommit, type ConfigSource } from '../config-source';
import { VOLUME_VERSION_ID, servableVolumeHead } from '../config-source/volume';
import { authorKindOf, findConfigVolume, listConfigVersions, readConfigFileBytes, readConfigTree, type ConfigVolume } from '../config-volume';
import { listVersionsTouching, versionPaths, versionRecords, type ConfigPathChange } from '../config-volume/paths';
import type { ConfigTreeEntry } from '../config-source/types';
import { DIFF_BLOB_FETCH_MAX_BYTES, fileChangePatch, gitFileMode, looksBinary } from '../git/commits';
import { RepoContentTooLargeError, RepoFileNotFoundError } from '../git/files';
import { normalizeTreePath } from '../git/mirror';
import type { GitCommitDetail, GitCommitFile, GitLogEntry, ProjectFileEntry, RepoGrepMatch } from '../git/types';
import type { ProjectRow } from './serializers';

/** One request's view of the config volume: the volume, the version it reads, and the read seam. */
export interface VolumeFiles {
  cv: ConfigVolume;
  at: string;
  source: ConfigSource;
}

export type FileStore = { kind: 'git' } | { kind: 'volume'; files: VolumeFiles } | { kind: 'no_volume' };

/**
 * The workspace's config volume when the workspace is served from it (the
 * flag resolves on and the volume has a head); null otherwise. With the flag
 * off: no query (the row carries `metadata`).
 */
export async function servedConfigVolume(row: ProjectRow): Promise<ConfigVolume | null> {
  if (!(await configVolumeFlag(row))) return null;
  const cv = await findConfigVolume(row.projectId);
  return cv && servableVolumeHead(cv.head) ? cv : null;
}

/** The store a file route reads for `ref`: see the header. `no_volume`: a volume version id on a workspace with no config volume head. */
export async function fileStoreFor(row: ProjectRow, ref: string | null | undefined): Promise<FileStore> {
  if (ref && VOLUME_VERSION_ID.test(ref)) {
    const cv = await findConfigVolume(row.projectId);
    return cv && servableVolumeHead(cv.head) ? { kind: 'volume', files: { cv, at: ref, source: configSourceFor(row) } } : { kind: 'no_volume' };
  }
  if (ref && namesGitCommit(ref, row.defaultBranch)) return { kind: 'git' };
  const cv = await servedConfigVolume(row);
  return cv ? { kind: 'volume', files: { cv, at: cv.head!, source: configSourceFor(row) } } : { kind: 'git' };
}

/**
 * The store a response names as its `source` (P3.10 follow-up): the decision
 * {@link fileStoreFor} made, so a reader never infers it from the flag. With
 * the flag on and no volume head yet, git answers and the source is `git`.
 */
export function fileStoreSource(store: FileStore): 'config_volume' | 'git' {
  return store.kind === 'git' ? 'git' : 'config_volume';
}

/** A version Platinum does not know: `404 commit_not_found`, or a read point it no longer keeps. */
function unknownVersion(err: unknown, at: string): unknown {
  if (err instanceof DriveStorageError && (err.code === 'commit_not_found' || err.code === 'read_point_gone')) {
    return new ConfigVersionInvalidError(at, 'the config volume has no such version');
  }
  return err;
}

async function versionOf(cv: ConfigVolume, id: string): Promise<VolumeCommit> {
  try {
    return await getVolumeCommit(cv.volume, id);
  } catch (err) {
    throw unknownVersion(err, id);
  }
}

// ─── listings ────────────────────────────────────────────────────────────────

/** The key git orders a folder's entries by: a folder's path ends in `/`. */
const entryKey = (entry: { path: string; type: string }) => (entry.type === 'directory' ? `${entry.path}/` : entry.path);
const byteOrder = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));

/**
 * One folder level at the request's version, as `listRepoDirectory` answers
 * it: files with their size and folders, in git's byte order of keys, `limit`
 * of them after the key `after`. Built from the recursive listing of the
 * folder (one Platinum listing; a config folder is small).
 */
export async function listVolumeDirectory(
  files: VolumeFiles,
  path: string | null | undefined,
  opts: { limit: number; after?: string; visible?: (path: string) => boolean },
): Promise<{ entries: Array<{ path: string; type: 'file' | 'directory'; size?: number }>; truncated: boolean; commit: string; nextKey: string | null }> {
  const folder = normalizeTreePath(path ?? null);
  const base = folder ? `${folder}/` : '';
  const listed = await files.source.readTree({ at: files.at, ...(folder ? { prefix: folder } : {}) });
  const level = new Map<string, { path: string; type: 'file' | 'directory'; size?: number }>();
  for (const entry of listed) {
    // A `path` that names a file lists that file: git lists no children of it.
    if (!entry.path.startsWith(base)) continue;
    const [name, ...rest] = entry.path.slice(base.length).split('/');
    const child = `${base}${name}`;
    if (rest.length) level.set(`${child}/`, { path: child, type: 'directory' });
    // A size the listing does not name is left out, as git leaves out the size of a blob its store does not hold.
    else level.set(child, { path: child, type: 'file', ...(entry.size !== null && Number.isFinite(entry.size) ? { size: entry.size } : {}) });
  }
  let all = [...level.values()].sort((a, b) => byteOrder(entryKey(a), entryKey(b)));
  if (opts.visible) all = all.filter((entry) => opts.visible!(entry.path));
  if (opts.after !== undefined) all = all.filter((entry) => byteOrder(entryKey(entry), opts.after!) > 0);
  const entries = all.slice(0, opts.limit);
  const truncated = all.length > opts.limit;
  return { entries, truncated, commit: files.at, nextKey: truncated ? entryKey(entries.at(-1)!) : null };
}

/**
 * Every file under `path` (all files without one) at the request's version, as
 * `listRepoFiles` answers it, with sizes. Only git's fields: the `mode` a
 * volume listing names is left out.
 */
export async function listVolumeFiles(files: VolumeFiles, path: string | null | undefined): Promise<ProjectFileEntry[]> {
  const prefix = normalizeTreePath(path ?? null);
  const tree = await files.source.readTree({ at: files.at, ...(prefix ? { prefix } : {}) });
  return tree.map((entry) => ({ path: entry.path, type: entry.type, size: entry.size }));
}

// ─── archive ─────────────────────────────────────────────────────────────────

/** Files one archive reads at once: the import's read concurrency. */
export const ARCHIVE_READ_CONCURRENCY = 8;
/** The most bytes of files one archive reads: the archive is built in memory. A config folder is far smaller. */
export const VOLUME_ARCHIVE_MAX_BYTES = 64 * 1024 * 1024;
/**
 * The most volume archives one API process holds at once, one per workspace:
 * from the first read until the last byte of the zip is sent. Each holds up
 * to {@link VOLUME_ARCHIVE_MAX_BYTES} of files and its zip in memory.
 */
export const VOLUME_ARCHIVE_MAX_BUILDS = 2;
/**
 * The most of those one caller holds: one slot always stays open to other
 * callers. A workspace is one account, so a workspace's bound is its
 * account's.
 */
export const VOLUME_ARCHIVE_MAX_PER_CALLER = VOLUME_ARCHIVE_MAX_BUILDS - 1;
/**
 * How long one volume archive may hold its slot, from its first read to its
 * last byte sent. Past it the download fails and the slot is freed: a client
 * that stops reading holds a slot, and its zip, for at most this long.
 */
export const VOLUME_ARCHIVE_DEADLINE_MS = 5 * 60_000;
/** Bytes per chunk of an archive body. Each chunk is a copy: the zip is freed with the last one. */
const ARCHIVE_CHUNK_BYTES = 64 * 1024;
/** One archive's hold on its workspace's slot, for its caller. */
interface ArchiveSlot {
  callerId: string;
}
// replica-local: workspace → the slot of the volume archive THIS process builds or sends for it; the bounds are per process.
const archiveSlots = new Map<string, ArchiveSlot>();

/** Frees `slot` while it still holds its workspace: a later archive of the workspace keeps its own slot. */
function releaseSlot(projectId: string, slot: ArchiveSlot): void {
  if (archiveSlots.get(projectId) === slot) archiveSlots.delete(projectId);
}

/** Starts `run` after `ms`; returns the stop. */
type Schedule = (run: () => void, ms: number) => () => void;
const scheduleTimer: Schedule = (run, ms) => {
  const timer = setTimeout(run, ms);
  timer.unref?.();
  return () => clearTimeout(timer);
};
let scheduleDeadline: Schedule = scheduleTimer;

/** For tests: start each archive's deadline with `schedule` (the test fires it), or with a timer again. */
export function __setArchiveDeadlineForTests(schedule?: Schedule): void {
  scheduleDeadline = schedule ?? scheduleTimer;
}

/**
 * An archive was asked for while this process builds or sends one of the
 * same workspace, {@link VOLUME_ARCHIVE_MAX_PER_CALLER} of the same caller,
 * or {@link VOLUME_ARCHIVE_MAX_BUILDS} in all. Nothing was read: a retry can
 * outlast it.
 */
export class VolumeArchiveBusyError extends Error {
  constructor() {
    super('Another archive is being built. Try again in a few seconds.');
    this.name = 'VolumeArchiveBusyError';
  }
}

/**
 * The folder holds more files than one zip without ZIP64 names
 * ({@link ZIP_MAX_ENTRIES}). Thrown from the listing, before any file is read.
 */
export class VolumeArchiveTooManyFilesError extends Error {
  constructor(readonly files: number) {
    super(`The folder holds ${files} files, more than the ${ZIP_MAX_ENTRIES} one archive holds. Download a narrower folder instead.`);
    this.name = 'VolumeArchiveTooManyFilesError';
  }
}

/**
 * The files under the folder `path` (every file when empty) at the request's
 * version, as a zip with names relative to the folder, as `git archive
 * <ref>:<path>` answers, for a response body. Each entry carries the
 * version's time from the path index, else the time of the download. The
 * workspace's slot, held for `callerId`, is taken until the body is sent
 * ({@link archiveBody}).
 *
 * Throws before any slot or read for a `path` git's tree rule refuses (a
 * leading `/`, `..`: `normalizeTreePath`), and `VolumeArchiveBusyError` past a
 * bound ({@link VOLUME_ARCHIVE_MAX_BUILDS}). Throws from the listing, before
 * any file is read: `RepoFileNotFoundError` when no file is under `path`,
 * `VolumeArchiveTooManyFilesError` past {@link ZIP_MAX_ENTRIES} files, and
 * `RepoContentTooLargeError` past {@link VOLUME_ARCHIVE_MAX_BYTES} by the
 * listed sizes; else at the read that passes the byte cap.
 *
 * `signal` (the request's deadline, `requestDeadlineSignal`): when it aborts,
 * the slot is freed at once, the reads in flight stop, no other read starts,
 * and the build throws.
 */
export async function archiveVolumeFolder(
  files: VolumeFiles,
  projectId: string,
  callerId: string,
  path: string | null | undefined,
  opts: { signal?: AbortSignal } = {},
): Promise<ReadableStream<Uint8Array>> {
  const { signal } = opts;
  const folder = normalizeTreePath(path ?? null);
  signal?.throwIfAborted();
  const callerSlots = [...archiveSlots.values()].filter((held) => held.callerId === callerId).length;
  if (archiveSlots.has(projectId) || callerSlots >= VOLUME_ARCHIVE_MAX_PER_CALLER || archiveSlots.size >= VOLUME_ARCHIVE_MAX_BUILDS) {
    throw new VolumeArchiveBusyError();
  }
  const slot: ArchiveSlot = { callerId };
  archiveSlots.set(projectId, slot);
  // The deadline answered the request: nobody takes this archive, so the slot is free now.
  const onAbort = () => releaseSlot(projectId, slot);
  signal?.addEventListener('abort', onAbort, { once: true });
  const stop = signal ? { signal } : {};
  const startedAt = Date.now();
  let zip: Buffer<ArrayBuffer>;
  try {
    const base = folder ? `${folder}/` : '';
    const listed = (await files.source.readTree({ at: files.at, ...(folder ? { prefix: folder } : {}), ...stop })).filter((entry) => entry.path.startsWith(base));
    if (listed.length === 0) throw new RepoFileNotFoundError(folder ?? '', files.at);
    if (listed.length > ZIP_MAX_ENTRIES) throw new VolumeArchiveTooManyFilesError(listed.length);
    if (listed.reduce((sum, entry) => sum + (entry.size ?? 0), 0) > VOLUME_ARCHIVE_MAX_BYTES) throw new RepoContentTooLargeError(VOLUME_ARCHIVE_MAX_BYTES);
    const indexed = (await versionRecords(projectId, [files.at])).get(files.at)?.createdAt;
    const modified = indexed ? new Date(indexed) : new Date();
    let read = 0;
    const entries = await mapWithConcurrency(listed, ARCHIVE_READ_CONCURRENCY, async (entry) => {
      signal?.throwIfAborted();
      const bytes = await files.source.readFileBytes(entry.path, { at: files.at, ...stop });
      // A listing without sizes still stops at the cap.
      read += bytes.byteLength;
      if (read > VOLUME_ARCHIVE_MAX_BYTES) throw new RepoContentTooLargeError(VOLUME_ARCHIVE_MAX_BYTES);
      return { path: entry.path.slice(base.length), bytes, mode: gitFileMode(entry.mode) === '100755' ? 0o100755 : 0o100644, modified };
    });
    zip = await zipArchive(entries);
    signal?.throwIfAborted();
  } catch (error) {
    releaseSlot(projectId, slot);
    throw error;
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
  return archiveBody(zip, projectId, slot, Math.max(0, VOLUME_ARCHIVE_DEADLINE_MS - (Date.now() - startedAt)));
}

/**
 * `zip` as a response body: a chunk copy each time the client reads, nothing
 * read ahead. The workspace's slot is freed once: when the client takes the
 * last chunk, when it hangs up (cancel), or at the archive's deadline, `ms`
 * from now ({@link VOLUME_ARCHIVE_DEADLINE_MS}), where the body fails.
 */
function archiveBody(zip: Buffer<ArrayBuffer>, projectId: string, slot: ArchiveSlot, ms: number): ReadableStream<Uint8Array> {
  let rest: Buffer<ArrayBuffer> | null = zip;
  let sent = 0;
  let stopDeadline = () => {};
  const free = () => {
    if (!rest) return;
    rest = null;
    stopDeadline();
    releaseSlot(projectId, slot);
  };
  return new ReadableStream<Uint8Array>(
    {
      start(controller) {
        stopDeadline = scheduleDeadline(() => {
          if (!rest) return;
          logger.warn('[projects] config volume archive deadline passed', { projectId, sent, bytes: rest.byteLength });
          free();
          controller.error(new Error('The archive took too long to download.'));
        }, ms);
      },
      pull(controller) {
        if (!rest) return;
        const end = Math.min(sent + ARCHIVE_CHUNK_BYTES, rest.byteLength);
        controller.enqueue(new Uint8Array(rest.subarray(sent, end)));
        sent = end;
        if (sent < rest.byteLength) return;
        free();
        controller.close();
      },
      cancel() {
        free();
      },
    },
    { highWaterMark: 0 },
  );
}

// ─── search ──────────────────────────────────────────────────────────────────

/** Files one content search reads at once. The provider serves one file per call; 8 is the import's read concurrency. */
const SEARCH_READ_CONCURRENCY = 8;
/** Files one content search reads at most: a request stays a few seconds of provider reads. The files after it are not searched (logged). */
export const SEARCH_MAX_FILES = 500;
/** Bytes one content search reads at most, in all: 16 MiB stays within one web server's request budget. The files after it are not searched (logged). */
export const SEARCH_MAX_BYTES = 16 * 1024 * 1024;
/** A file over 1 MiB is not searched (logged): config text is far smaller, and git's search reads only files its store holds. */
export const SEARCH_FILE_MAX_BYTES = 1024 * 1024;
/** Matches one file contributes at most, as `git grep -m 10`. */
const SEARCH_MATCHES_PER_FILE = 10;
/** Characters of a matched line in the answer, as the git search cuts it. */
const SEARCH_LINE_MAX_CHARS = 400;

/**
 * Content search at the request's version, with the git route's rule: a
 * fixed string, case-insensitive, binary files skipped, at most 10 matches per
 * file, files in byte order, `limit` matches in all. Bounded by
 * {@link SEARCH_MAX_FILES}, {@link SEARCH_MAX_BYTES} and
 * {@link SEARCH_FILE_MAX_BYTES}; the files it skips are counted in one log
 * line (the git answer has no field for them). A file the listing names no
 * size for is skipped as over budget: its read could not be counted.
 */
export async function grepVolumeFiles(files: VolumeFiles, projectId: string, pattern: string, limit: number): Promise<RepoGrepMatch[]> {
  const q = pattern.trim().toLowerCase();
  if (!q) return [];
  const tree = await files.source.readTree({ at: files.at });
  const skipped = { binary: 0, too_large: 0, over_budget: 0 };
  const searched: ProjectFileEntry[] = [];
  let budget = SEARCH_MAX_BYTES;
  for (const entry of tree) {
    const size = entry.size ?? Number.NaN;
    if (!Number.isFinite(size)) skipped.over_budget += 1;
    else if (size > SEARCH_FILE_MAX_BYTES) skipped.too_large += 1;
    else if (searched.length >= SEARCH_MAX_FILES || size > budget) skipped.over_budget += 1;
    else {
      searched.push(entry);
      budget -= size;
    }
  }
  const matches: RepoGrepMatch[] = [];
  for (let i = 0; i < searched.length && matches.length < limit; i += SEARCH_READ_CONCURRENCY) {
    const batch = await mapWithConcurrency(searched.slice(i, i + SEARCH_READ_CONCURRENCY), SEARCH_READ_CONCURRENCY, async (entry) => ({
      path: entry.path,
      bytes: await readConfigFileBytes(files.cv, entry.path, { at: files.at }),
    }));
    for (const { path, bytes } of batch) {
      if (looksBinary(bytes)) {
        skipped.binary += 1;
        continue;
      }
      const lines = new TextDecoder().decode(bytes).split('\n');
      let inFile = 0;
      for (let n = 0; n < lines.length && inFile < SEARCH_MATCHES_PER_FILE && matches.length < limit; n += 1) {
        if (!lines[n]!.toLowerCase().includes(q)) continue;
        matches.push({ path, line_number: n + 1, line_text: lines[n]!.slice(0, SEARCH_LINE_MAX_CHARS) });
        inFile += 1;
      }
    }
  }
  if (skipped.binary + skipped.too_large + skipped.over_budget > 0) {
    logger.info(`[projects] config volume content search of project ${projectId} at ${files.at} skipped files`, skipped);
  }
  return matches;
}

// ─── history ─────────────────────────────────────────────────────────────────

/**
 * Who made a version and why, as a git log entry: the version id where git has
 * the sha, the author's label as name, no email. One field git has not:
 * `author_kind`, so a reader tells a person's version from an agent's. A
 * version that names no author is Kortix's (`system`); so is a kind the
 * entry does not know.
 */
function logEntry(
  id: string,
  author: { kind: string; label: string } | null | undefined,
  message: string,
  at: string,
  parents: string[] = [],
): GitLogEntry & { author_kind: ConfigPathChange['author']['kind'] } {
  const [subject = '', ...body] = message.split('\n');
  const name = author?.label ?? 'Kortix';
  return {
    hash: id,
    // A version id starts with its save time, so two versions saved close
    // together share a prefix (seen live: `vc_` + 7 equal chars). The short
    // form is `vc_` and the last 7 chars, which are random.
    short_hash: `vc_${id.slice(-7)}`,
    parents,
    author_name: name,
    author_email: '',
    authored_at: at,
    committer_name: name,
    committer_email: '',
    committed_at: at,
    subject,
    // As git's `%b`: the lines after the subject, without the blank line between.
    body: body.join('\n').replace(/^\n+/, '').replace(/\s+$/, ''),
    author_kind: authorKindOf(author?.kind),
  };
}

const entryOfChange = (change: ConfigPathChange) => logEntry(change.versionId, change.author, change.message, change.createdAt);

/** The version's time in the index, else Platinum's. */
async function versionTime(files: VolumeFiles, projectId: string): Promise<string> {
  return (await versionRecords(projectId, [files.at])).get(files.at)?.createdAt ?? (await versionOf(files.cv, files.at)).created_at;
}

/**
 * The versions that changed `path` (a file, or any file under a folder),
 * newest first, at or before the request's version: the path index. A
 * version the index does not hold (saved before the import recorded paths,
 * or by a writer that records none) is not listed.
 */
export async function volumePathHistory(
  files: VolumeFiles,
  projectId: string,
  path: string,
  opts: { limit: number; skip: number },
): Promise<{ commits: GitLogEntry[]; hasMore: boolean }> {
  const limit = Math.min(Math.max(Number.isFinite(opts.limit) ? opts.limit : 50, 1), 200);
  const skip = Math.max(Number.isFinite(opts.skip) ? opts.skip : 0, 0);
  const through = files.at === files.cv.head ? undefined : { createdAt: await versionTime(files, projectId), versionId: files.at };
  // One more than asked: the extra row says whether more follow.
  const rows = await listVersionsTouching(projectId, path, { limit: Math.min(limit + 1, 200), skip, ...(through ? { through } : {}) });
  const hasMore = rows.length > limit;
  return { commits: (hasMore ? rows.slice(0, limit) : rows).map(entryOfChange), hasMore };
}

/** Platinum versions per listing call while a version list walks back. */
const VERSION_PAGE = 100;
/** The deepest a version list walks (`skip` + `limit`): 10 listing calls. A request past it is refused with 400. */
export const VERSION_WALK_MAX = 1000;

/** A version list asked past {@link VERSION_WALK_MAX}. */
export class VersionWalkTooDeepError extends Error {
  constructor() {
    super(`A config volume version list reads at most ${VERSION_WALK_MAX} versions back: send a smaller skip`);
    this.name = 'VersionWalkTooDeepError';
  }
}

/**
 * Every version of the config volume, newest first, at or before the
 * request's version: Platinum's version list, each version's author and
 * message from the path index (Platinum's own when the index has none; the
 * volume's creation is `Kortix` with no message).
 */
export async function listVolumeVersions(
  files: VolumeFiles,
  projectId: string,
  opts: { limit: number; skip: number },
): Promise<{ commits: GitLogEntry[]; hasMore: boolean }> {
  const limit = Math.min(Math.max(Number.isFinite(opts.limit) ? opts.limit : 50, 1), 200);
  const skip = Math.max(Number.isFinite(opts.skip) ? opts.skip : 0, 0);
  const want = skip + limit + 1;
  if (want > VERSION_WALK_MAX + 1) throw new VersionWalkTooDeepError();
  const listed: Array<{ id: string; created_at: string; author: { kind: string; label: string } | null; message: string | null }> = [];
  if (files.at !== files.cv.head) {
    const first = await versionOf(files.cv, files.at);
    listed.push({ id: first.id, created_at: first.created_at, author: first.on_behalf_of ?? null, message: first.message ?? null });
  }
  let before = files.at === files.cv.head ? undefined : files.at;
  while (listed.length < want) {
    const page = await listConfigVersions(files.cv, { limit: VERSION_PAGE, ...(before ? { before } : {}) });
    listed.push(...page);
    if (page.length < VERSION_PAGE) break;
    before = page.at(-1)!.id;
  }
  const window = listed.slice(skip, skip + limit + 1);
  const records = await versionRecords(projectId, window.map((v) => v.id));
  const commits = window.map((v) => {
    const record = records.get(v.id);
    return record ? logEntry(v.id, record.author, record.message, record.createdAt) : logEntry(v.id, v.author, v.message ?? '', v.created_at);
  });
  const hasMore = commits.length > limit;
  return { commits: hasMore ? commits.slice(0, limit) : commits, hasMore };
}

// ─── diffs ───────────────────────────────────────────────────────────────────

/** A diff that would read more than {@link DIFF_BLOB_FETCH_MAX_BYTES} of file content: git's bound, so both stores refuse the same change. */
export class VolumeDiffTooLargeError extends Error {
  constructor(readonly versionId: string) {
    super(`Version ${versionId} changes more than ${DIFF_BLOB_FETCH_MAX_BYTES / 1024 / 1024} MB of file content. Its patch is not available.`);
    this.name = 'VolumeDiffTooLargeError';
  }
}

/** Volume file reads in flight per diff, as the import's. */
const DIFF_READ_CONCURRENCY = 8;

/**
 * Milliseconds of line diffing one diff spends at most, over all its files.
 * The line diff is quadratic in the changed lines and blocks the event loop
 * (one fully changed file of 391 KiB a side took 14.7 s); a file it does not
 * finish in the time left takes git's binary form.
 */
export const DIFF_LINE_BUDGET_MS = 250;
/** A file whose two sides hold more than 1 MiB together is not line diffed: git's binary form. */
export const DIFF_TEXT_MAX_BYTES = 1024 * 1024;
const monotonicNow = () => performance.now();
let diffLineBudget = { ms: DIFF_LINE_BUDGET_MS, now: monotonicNow };

/** For tests: another line diff budget in milliseconds and clock, or the defaults. */
export function __setDiffLineBudgetForTests(ms?: number, now?: () => number): void {
  diffLineBudget = { ms: ms ?? DIFF_LINE_BUDGET_MS, now: now ?? monotonicNow };
}

interface VolumeDiff {
  files: GitCommitFile[];
  additions: number;
  deletions: number;
  patch: string;
}

/** Which files one diff reads, and what it answers. */
interface DiffScope {
  /** Only this file, or the files under this folder. */
  path?: string | null;
  /** Only these paths: the path index's record of every version after `from` up to `to`. Null: every file of both trees. */
  changed?: string[] | null;
  /** A path it answers false for is left out before any read: the caller's agent and skill scope. */
  visible?: (path: string) => boolean;
  /** false: the changed files and their counts, with no patch text (`patch` is ''). */
  patch?: boolean;
}

/**
 * The change from version `from` (null: an empty tree) to `to`, limited by
 * `scope`. Both trees are listed (sizes and modes, no content), then files
 * are read:
 * - `scope.changed` given: only those paths;
 * - else every file of both trees. A listing cannot tell an unchanged file:
 *   a save can keep a file's size, and two saves inside one time tick, or a
 *   writer that sets the time itself, keep its listed time.
 * A read file whose bytes and mode are equal on both sides is left out. Files
 * in byte order, each diffed as git does (`fileChangePatch`), under one
 * {@link DIFF_LINE_BUDGET_MS} budget and the {@link DIFF_TEXT_MAX_BYTES} cap.
 * Throws {@link VolumeDiffTooLargeError}, before any content read, when the
 * files to read hold more than {@link DIFF_BLOB_FETCH_MAX_BYTES} (a file of
 * unknown size counts as over it).
 */
async function diffVersions(cv: ConfigVolume, from: string | null, to: string, scope: DiffScope = {}): Promise<VolumeDiff> {
  const { path, visible } = scope;
  const within = (p: string) => (!path || p === path || p.startsWith(`${path}/`)) && (!visible || visible(p));
  const tree = async (at: string | null) => {
    if (!at) return new Map<string, ConfigTreeEntry>();
    try {
      return new Map((await readConfigTree(cv, { at })).filter((e) => within(e.path)).map((e) => [e.path, e]));
    } catch (err) {
      throw unknownVersion(err, at);
    }
  };
  const [before, after] = await Promise.all([tree(from), tree(to)]);
  const named = scope.changed ?? [...before.keys(), ...after.keys()];
  const paths = [...new Set(named)].filter((p) => before.has(p) || after.has(p)).sort(byteOrder);
  const sizeOf = (entry: ProjectFileEntry | undefined) => (entry ? (entry.size !== null && Number.isFinite(entry.size) ? entry.size : Number.POSITIVE_INFINITY) : 0);
  const bytes = paths.reduce((n, p) => n + sizeOf(before.get(p)) + sizeOf(after.get(p)), 0);
  if (bytes > DIFF_BLOB_FETCH_MAX_BYTES) throw new VolumeDiffTooLargeError(to);
  const read = (p: string, at: string | null, entries: Map<string, ConfigTreeEntry>) => (at && entries.has(p) ? readConfigFileBytes(cv, p, { at }) : Promise.resolve(null));
  const pairs = await mapWithConcurrency(paths, DIFF_READ_CONCURRENCY, async (p) => ({ path: p, old: await read(p, from, before), new: await read(p, to, after) }));
  const out: VolumeDiff = { files: [], additions: 0, deletions: 0, patch: '' };
  const { ms, now } = diffLineBudget;
  const deadline = now() + ms;
  for (const pair of pairs) {
    const oldMode = gitFileMode(before.get(pair.path)?.mode);
    const newMode = gitFileMode(after.get(pair.path)?.mode);
    if (pair.old && pair.new && oldMode === newMode && Buffer.compare(pair.old, pair.new) === 0) continue;
    const change = fileChangePatch(pair.path, pair.old, pair.new, {
      oldMode,
      newMode,
      patch: scope.patch ?? true,
      maxTextBytes: DIFF_TEXT_MAX_BYTES,
      timeoutMs: deadline - now(),
    });
    out.files.push({ path: pair.path, old_path: null, status: change.status, additions: change.additions, deletions: change.deletions });
    out.additions += change.additions;
    out.deletions += change.deletions;
    out.patch += change.patch;
  }
  return out;
}

/** A version and the version before it (Platinum's `parent_id`, else the next older version in its list). */
async function withParent(cv: ConfigVolume, id: string): Promise<{ version: VolumeCommit; parent: string | null }> {
  const version = await versionOf(cv, id);
  if (version.parent_id !== undefined) return { version, parent: version.parent_id };
  const [older] = await listVolumeCommits(cv.volume, 1, { before: id });
  return { version, parent: older?.id ?? null };
}

/** The version before version `id`, as `GET commits/:sha` compares it: null for the first version. */
export async function volumeVersionParent(cv: ConfigVolume, id: string): Promise<string | null> {
  return (await withParent(cv, id)).parent;
}

/** What a diff route lets the caller see: a path `visible` answers false for is left out before any read. */
interface DiffView {
  visible?: (path: string) => boolean;
}

/**
 * One version as `GET commits/:sha` answers a git commit: its log entry and
 * the files it changed against the version before it, with their counts. No
 * patch text is built.
 */
export async function volumeCommitDetail(cv: ConfigVolume, projectId: string, id: string, view: DiffView = {}): Promise<GitCommitDetail> {
  const { version, parent } = await withParent(cv, id);
  const record = (await versionRecords(projectId, [id])).get(id);
  const entry = record
    ? logEntry(id, record.author, record.message, record.createdAt, parent ? [parent] : [])
    : logEntry(id, version.on_behalf_of, version.message ?? '', version.created_at, parent ? [parent] : []);
  const diff = await diffVersions(cv, parent, id, { changed: await versionPaths(projectId, [id]), visible: view.visible, patch: false }).catch((err: unknown) => {
    if (err instanceof VolumeDiffTooLargeError) return null;
    throw err;
  });
  // Over the byte bound, git lists the files without counts; the volume cannot name them without reading, so it lists none.
  return { ...entry, files: diff?.files ?? [] };
}

/** One version's patch against the version before it, as `GET commits/:sha/diff` answers: git's first line names the commit. */
export async function volumeCommitDiff(
  cv: ConfigVolume,
  projectId: string,
  id: string,
  path: string | null,
  view: DiffView = {},
): Promise<{ hash: string; parent: string | null; patch: string }> {
  const { parent } = await withParent(cv, id);
  const diff = await diffVersions(cv, parent, id, { path, changed: await versionPaths(projectId, [id]), visible: view.visible });
  return { hash: id, parent, patch: `${id}\n${diff.patch}` };
}

/**
 * The versions after `older` up to and including `newer`, newest first, as
 * Platinum lists the volume's line of versions: the versions whose changes a
 * diff between the two holds. Null when `older` is not in the one page
 * ({@link VERSION_PAGE}) of versions listed before `newer`.
 */
async function versionsAfter(cv: ConfigVolume, older: string, newer: string): Promise<string[] | null> {
  let listed: Array<{ id: string }>;
  try {
    listed = await listConfigVersions(cv, { limit: VERSION_PAGE, before: newer });
  } catch (err) {
    throw unknownVersion(err, newer);
  }
  const end = listed.findIndex((v) => v.id === older);
  return end < 0 ? null : [newer, ...listed.slice(0, end).map((v) => v.id)];
}

/**
 * The change from version `into` to version `from`, as the `version-diff`
 * summary counts it (no patch text is built). It reads the paths the index
 * recorded for every version between the two when each has rows; otherwise
 * every file of both.
 */
export async function volumeVersionDiff(
  cv: ConfigVolume,
  projectId: string,
  into: string,
  from: string,
  view: DiffView = {},
): Promise<{ files_changed: number; additions: number; deletions: number }> {
  // Either one may be the older. `into` first: a change is newer than the base it goes into.
  const range = (await versionsAfter(cv, into, from)) ?? (await versionsAfter(cv, from, into));
  const diff = await diffVersions(cv, into, from, { changed: range ? await versionPaths(projectId, range) : null, visible: view.visible, patch: false });
  return { files_changed: diff.files.length, additions: diff.additions, deletions: diff.deletions };
}
