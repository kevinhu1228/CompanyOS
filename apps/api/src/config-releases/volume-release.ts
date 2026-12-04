/**
 * The release tree of one config volume version (Config Volume Plan P3.6).
 *
 * A workspace served from its config volume gets releases built from one
 * volume version, never from git. Everything here reads that version of the
 * project's own volume (`readConfigTree` and `readConfigFileBytes` with `at`,
 * the calls under the config seam's `readTree` and `readFileBytes`), never
 * the head, and never the text read: it replaces bytes that are not UTF-8, so
 * a binary file would get a wrong blob id.
 *
 * The ids of a volume release:
 * - A file's blob id is its SHA-256 git blob id (`sha256("blob <n>\0" + bytes)`,
 *   64 hex). kortixd verifies a file by the hash its id length names.
 * - `config_tree_id` is {@link volumeTreeId}: SHA-256 over the sorted file
 *   list. It is the archive's store key. Git's trees are 40 hex, so a volume
 *   archive never shares a key with a git archive (their tar bytes differ).
 * - `release_id` of a release with files is {@link volumeReleaseId}: it names
 *   the version, so every new version is a new release, also when its bytes
 *   equal the previous one. A release with no file (`mykortix`, `none`, an
 *   agent that ships no file) is governance only: its id is
 *   `configReleaseId(null, etag)`, which names no version and equals the git
 *   id of the same governance (same content, so nothing converges).
 * - `source_version` is the version id. `source_commit` is the version id
 *   inside the API (the ledger and `config_release_heads` store it, and a
 *   rebuild reads it back), and {@link volumeSourceCommit} on the wire.
 *
 * Left out, as git's release leaves them out: the leftover OpenCode config
 * files. A known difference: `.gitattributes` is not a config path, so the
 * volume holds none and no file is `export-ignore`d.
 *
 * Reads: the `project` release reads every file of the version
 * ({@link readVolumeTree}). A one-agent release lists the version (paths,
 * sizes, modes: no content), selects its files, and reads only those
 * ({@link readVolumeAgentFiles}), as git's agent release reads only the blobs
 * its list needs.
 *
 * Bounds: at most {@link MAX_CONFIG_TAR_BYTES} of the files a build reads and
 * ships (from the listing's sizes, before any content read) and 8 content
 * reads at a time.
 * The archive is over the cap past {@link MAX_CONFIG_ARCHIVE_BYTES}: no
 * release, {@link VolumeReleaseTooLargeError}. A volume release has no other
 * source (no project snapshot, no git), so it never ships without its archive.
 * At most {@link MAX_VOLUME_BUILDS} reads of a version and archive builds run
 * at once in one process, one per project ({@link withVolumeBuildSlot}); past
 * its wait bounds a build fails with `TreeJobBusyError`, as a git build does
 * when the tree threads are busy. The gzip runs on the libuv thread pool.
 */
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { logger } from '../lib/logger';
import {
  ConfigVersionInvalidError,
  findConfigVolume,
  readConfigFileBytes,
  readConfigTree,
  volumeReadUnavailable,
  type ConfigStoreProject,
} from '../projects/surface';
import { mapWithConcurrency } from '../shared/map-with-concurrency';
import { TreeJobBusyError } from './tree-jobs';
import {
  agentReleaseFilesFrom,
  LEFTOVER_OPENCODE_CONFIGS,
  ListBudget,
  MAX_CONFIG_ARCHIVE_BYTES,
  MAX_CONFIG_TAR_BYTES,
  type AgentFileListInput,
  type ConfigReleaseFile,
  type ReleaseTreeMemo,
  type ReleaseTreeView,
} from './release-tree';

/** Content reads of one version at a time. */
export const VOLUME_READ_CONCURRENCY = 8;

/**
 * The bounds of volume builds in one process: the git build's tree-thread
 * rules (`tree-jobs.ts`), because a build holds the same kind of load: up to
 * {@link MAX_CONFIG_TAR_BYTES} of files and their archive in memory, and a
 * gzip on the thread pool.
 * - `builds`: at most 2 at once (git runs 2 tree threads).
 * - One build per project runs at a time, and a free slot goes to the waiting
 *   project served least recently: one project cannot hold every slot.
 * - A build waits at most `maxWaitMillis`; at most `maxWaitingPerProject`
 *   builds of one project and `maxWaiting` in all wait. Past any of them:
 *   `TreeJobBusyError`, and nothing is cached.
 */
export const MAX_VOLUME_BUILDS = 2;
const VOLUME_BUILD_DEFAULTS = { builds: MAX_VOLUME_BUILDS, maxWaitMillis: 30_000, maxWaitingPerProject: 8, maxWaiting: 64 };
/** Projects whose last service the fair share remembers. A forgotten one counts as never served. */
const MAX_SERVED_VOLUME_PROJECTS = 1_000;
let volumeBuildBounds = { ...VOLUME_BUILD_DEFAULTS };
// replica-local: the projects with a volume build running in THIS process; the bound is per process.
const runningVolumeProjects = new Set<string>();
// replica-local: when each project's last volume build started here, for the fair share.
const servedVolumeProjects = new Map<string, number>();
let lastVolumeServed = 0;
// replica-local: the builds waiting for a slot in THIS process.
const waitingVolumeBuilds: Array<{ projectId: string; start: () => void }> = [];

/** For tests: other bounds (omitted fields keep the defaults), or the defaults. */
export function __setVolumeBuildBoundsForTests(bounds?: Partial<typeof VOLUME_BUILD_DEFAULTS>): void {
  volumeBuildBounds = { ...VOLUME_BUILD_DEFAULTS, ...bounds };
}

function startVolumeBuild(projectId: string): void {
  runningVolumeProjects.add(projectId);
  servedVolumeProjects.delete(projectId);
  servedVolumeProjects.set(projectId, (lastVolumeServed += 1));
  if (servedVolumeProjects.size > MAX_SERVED_VOLUME_PROJECTS) servedVolumeProjects.delete(servedVolumeProjects.keys().next().value!);
}

/** Start waiting builds while a slot is free: of a project with none running, the one served least recently; first come first within it. */
function pumpVolumeBuilds(): void {
  while (runningVolumeProjects.size < volumeBuildBounds.builds) {
    let best = -1;
    let bestServed = Infinity;
    for (let at = 0; at < waitingVolumeBuilds.length; at += 1) {
      const { projectId } = waitingVolumeBuilds[at]!;
      if (runningVolumeProjects.has(projectId)) continue;
      const served = servedVolumeProjects.get(projectId) ?? -1;
      if (served < bestServed) {
        best = at;
        bestServed = served;
      }
    }
    if (best < 0) return;
    const [job] = waitingVolumeBuilds.splice(best, 1);
    startVolumeBuild(job!.projectId);
    job!.start();
  }
}

/** Run `work` (a read of a version, an archive build) in one of the process's volume build slots. */
export async function withVolumeBuildSlot<T>(projectId: string, work: () => Promise<T>): Promise<T> {
  if (!runningVolumeProjects.has(projectId) && runningVolumeProjects.size < volumeBuildBounds.builds) {
    startVolumeBuild(projectId);
  } else {
    const ofProject = waitingVolumeBuilds.filter((job) => job.projectId === projectId).length;
    if (ofProject >= volumeBuildBounds.maxWaitingPerProject || waitingVolumeBuilds.length >= volumeBuildBounds.maxWaiting) {
      throw new TreeJobBusyError(projectId);
    }
    await new Promise<void>((resolve, reject) => {
      const job = { projectId, start: () => {} };
      const timer = setTimeout(() => {
        const at = waitingVolumeBuilds.indexOf(job);
        if (at >= 0) waitingVolumeBuilds.splice(at, 1);
        reject(new TreeJobBusyError(projectId));
      }, volumeBuildBounds.maxWaitMillis);
      job.start = () => {
        clearTimeout(timer);
        resolve();
      };
      waitingVolumeBuilds.push(job);
    });
  }
  try {
    return await work();
  } finally {
    runningVolumeProjects.delete(projectId);
    pumpVolumeBuilds();
  }
}

/** The files of a volume version, or one release's archive, exceed a cap. The release is not built. */
export class VolumeReleaseTooLargeError extends Error {
  constructor(
    readonly version: string,
    readonly limit: number,
    readonly actualBytes: number,
    what: 'files' | 'archive',
  ) {
    super(`The ${what} of config volume version ${version} take ${actualBytes} bytes, over the ${limit}-byte config archive limit`);
    this.name = 'VolumeReleaseTooLargeError';
  }
}

const sha256 = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');

/**
 * `source_commit` on the wire for a volume release. Not a git object. kortixd
 * of today requires a hex object id there and uses it only for its git
 * fallback and its logs. P3.9 keeps it for daemons that predate
 * `source_version`; plan task P9 removes it.
 */
export function volumeSourceCommit(version: string): string {
  return sha256(`config-volume-version:${version}`);
}

/** The release id of a volume release: `sha256(tree + ":" + etag + ":" + version)`, hex. */
export function volumeReleaseId(configTreeId: string, compiledGovernanceEtag: string | null, version: string): string {
  return sha256(`${configTreeId}:${compiledGovernanceEtag ?? ''}:${version}`);
}

/** A file's SHA-256 git blob id. */
export function volumeBlobId(bytes: Uint8Array): string {
  return createHash('sha256').update(`blob ${bytes.byteLength}\0`).update(bytes).digest('hex');
}

/** SHA-256 over the file list sorted by path, one record `mode SP blob TAB path NUL` per file. */
export function volumeTreeId(files: readonly ConfigReleaseFile[]): string {
  const hash = createHash('sha256');
  for (const [path, mode, blob] of [...files].sort(([a], [b]) => Buffer.compare(Buffer.from(a), Buffer.from(b)))) {
    hash.update(`${mode} ${blob}\t${path}\0`);
  }
  return hash.digest('hex');
}

/** One version's files, by path in byte order, with their bytes. */
export interface VolumeTree {
  version: string;
  files: Map<string, { file: ConfigReleaseFile; bytes: Buffer }>;
}

const MAX_MEMO_TREES = 8;
/** A tree that retains more than this is read again on its next build rather than kept. */
const MAX_MEMO_TREE_BYTES = 16 * 1024 * 1024;
let memoTreeBudget = MAX_MEMO_TREE_BYTES;
/**
 * What one file retains past its content: the map entry, the path, the blob
 * id, the tuple and the Buffer (measured: about 455 bytes for a one-byte file
 * in Bun 1.4.3), charged at about twice that. With it the budget also caps
 * the files of a kept tree at 16,384, and 8 kept trees at 128 MiB in all.
 */
const MEMO_FILE_CHARGE = 1024;

/** The bytes `tree` keeps in memory: its contents plus {@link MEMO_FILE_CHARGE} per file. */
function volumeTreeMemoCharge(tree: VolumeTree): number {
  let charge = 0;
  for (const { bytes } of tree.files.values()) charge += bytes.length + MEMO_FILE_CHARGE;
  return charge;
}

/** For tests: another memo budget, or the default. */
export function __setVolumeTreeMemoBudgetForTests(bytes?: number): void {
  memoTreeBudget = bytes ?? MAX_MEMO_TREE_BYTES;
}
// replica-local: the trees of the last versions this process read; a version never changes, so a miss only reads it again.
const trees = new Map<string, Promise<VolumeTree>>();

/** For tests: forget every tree and listing this process read. */
export function __clearVolumeTreesForTests(): void {
  trees.clear();
  listings.clear();
}

/** The git mode of a listed file: `100755` when any execute bit is set. */
const fileMode = (mode: number | undefined) => (mode !== undefined && (mode & 0o111) !== 0 ? '100755' : '100644');

type ListedFile = Awaited<ReturnType<typeof readConfigTree>>[number];

/**
 * `read`, with a failure a retry can outlast (Platinum down or busy, the volume
 * gone) thrown as `ConfigVolumeUnavailableError`: the archive route answers it
 * `503 config_volume_unavailable` with `Retry-After`, as every config read does,
 * never a 500. An unknown version stays `ConfigVersionInvalidError` (a 404).
 */
async function classified<T>(projectId: string, read: Promise<T>): Promise<T> {
  try {
    return await read;
  } catch (error) {
    throw volumeReadUnavailable(projectId, error) ?? error;
  }
}

/** Versions whose listing a process keeps. */
const MAX_MEMO_LISTINGS = 16;
/** A listing of more files than this is listed again on its next build rather than kept (about 2 MB at ~100 bytes a file). */
const MAX_MEMO_LISTING_FILES = 20_000;
let memoListingFiles = MAX_MEMO_LISTING_FILES;
// replica-local: the listings of the last versions this process listed, per (project, version); a version never changes, so a miss only lists it again.
const listings = new Map<string, Promise<ListedFile[]>>();

/** For tests: another bound on the files of a kept listing, or the default. */
export function __setVolumeListingMemoFilesForTests(files?: number): void {
  memoListingFiles = files ?? MAX_MEMO_LISTING_FILES;
}

/**
 * The files `version` lists in THIS project's volume, without the leftover
 * OpenCode configs: path, size and mode, in path byte order. One row read
 * (the volume of this project, every call) and the listing, kept per
 * `(project, version)`: the agent variants and archive rebuilds of one
 * version share it. No content read.
 */
async function listVersion(project: ConfigStoreProject, version: string) {
  const cv = await findConfigVolume(project.projectId);
  if (!cv) throw new ConfigVersionInvalidError(version, 'this workspace has no config volume');
  const key = `${project.projectId}\0${version}`;
  let listed = listings.get(key);
  if (!listed) {
    const leftover = new Set(LEFTOVER_OPENCODE_CONFIGS);
    listed = classified(project.projectId, readConfigTree(cv, { at: version })).then((entries) => entries.filter((entry) => !leftover.has(entry.path)));
    listings.set(key, listed);
    while (listings.size > MAX_MEMO_LISTINGS) listings.delete(listings.keys().next().value!);
    listed.then(
      (entries) => {
        if (entries.length > memoListingFiles && listings.get(key) === listed) listings.delete(key);
      },
      () => {
        if (listings.get(key) === listed) listings.delete(key);
      },
    );
  }
  return { cv, entries: await listed };
}

/** {@link MAX_CONFIG_TAR_BYTES} over the listed sizes of what a build reads, checked before any content read. */
function checkListedSize(version: string, entries: ReadonlyArray<{ size?: number | null }>): void {
  const listed = entries.reduce((sum, entry) => sum + (entry.size ?? 0), 0);
  if (listed > MAX_CONFIG_TAR_BYTES) throw new VolumeReleaseTooLargeError(version, MAX_CONFIG_TAR_BYTES, listed, 'files');
}

/** Read every file of `version` (exact bytes and mode) from the project's config volume. */
async function readTree(project: ConfigStoreProject, version: string): Promise<VolumeTree> {
  const { cv, entries } = await listVersion(project, version);
  checkListedSize(version, entries);
  const read = await mapWithConcurrency(entries, VOLUME_READ_CONCURRENCY, async (entry) => {
    const bytes = Buffer.from(await classified(project.projectId, readConfigFileBytes(cv, entry.path, { at: version })));
    return { file: [entry.path, fileMode(entry.mode), volumeBlobId(bytes)] as ConfigReleaseFile, bytes };
  });
  const files = new Map<string, { file: ConfigReleaseFile; bytes: Buffer }>();
  for (const item of read.sort((a, b) => Buffer.compare(Buffer.from(a.file[0]), Buffer.from(b.file[0])))) files.set(item.file[0], item);
  return { version, files };
}

/**
 * The tree of `version` in the project's config volume. Throws
 * `ConfigVersionInvalidError` for a version this workspace's volume does not
 * hold (also another workspace's), and {@link VolumeReleaseTooLargeError}.
 */
export function readVolumeTree(project: ConfigStoreProject, version: string): Promise<VolumeTree> {
  const key = `${project.projectId}\0${version}`;
  const known = trees.get(key);
  if (known) return known;
  const pending = readTree(project, version).then(
    (tree) => {
      if (volumeTreeMemoCharge(tree) > memoTreeBudget) trees.delete(key);
      return tree;
    },
    (error: unknown) => {
      trees.delete(key);
      throw error;
    },
  );
  trees.set(key, pending);
  while (trees.size > MAX_MEMO_TREES) trees.delete(trees.keys().next().value!);
  return pending;
}

/**
 * The key a listed file stands under while its bytes are unknown, in place of
 * its blob id: one per `(project, version, path)`. A version never changes, so
 * the key names one content, as a blob id does. Platinum's listing carries no
 * content digest, so the key never matches across versions: its import and
 * link memos are this module's own ({@link volumeMemo}), never the shared git
 * memos of `release-tree.ts`.
 */
function listedFileKey(projectId: string, version: string, path: string): string {
  return sha256(`config-volume-file\0${projectId}\0${version}\0${path}`);
}

// replica-local: the import and link memos of volume file lists; bounded per map by `release-tree.ts` (bumpBounded); a miss only parses again.
const volumeMemo: ReleaseTreeMemo = { imports: new Map(), references: new Map() };

/**
 * The files of one agent's release at `version` (`agentReleaseFilesFrom` over
 * `input`), with exact bytes, mode and blob id, in path byte order. It lists
 * the version (paths, sizes, modes), selects over a view that reads a file's
 * bytes only when the selection needs them (a tool module it parses, a skill
 * text it scans), then reads the selected files it has not read yet. Nothing
 * else of the version is read. The bounds apply to what it reads and ships,
 * as on git: `budget` (the selection's reads, its work and wall time), then
 * {@link MAX_CONFIG_TAR_BYTES} over the selected files' listed sizes before
 * their read. Throws `ConfigVersionInvalidError` for a version this volume
 * does not hold, {@link VolumeReleaseTooLargeError}, and the budget's
 * `ConfigArchiveTooLargeError` (its `ConfigListTimeoutError` past the wall time).
 * The wall time counts the selection's own work: the listing and the content
 * reads run in `budget.outside`.
 */
export async function readVolumeAgentFiles(
  project: ConfigStoreProject,
  version: string,
  input: AgentFileListInput,
  budget = new ListBudget(),
): Promise<Array<{ file: ConfigReleaseFile; bytes: Buffer }>> {
  const { cv, entries } = await budget.outside(() => listVersion(project, version));
  const byKey = new Map<string, (typeof entries)[number]>();
  const listed = new Map<string, ConfigReleaseFile>();
  for (const entry of entries) {
    const key = listedFileKey(project.projectId, version, entry.path);
    byKey.set(key, entry);
    listed.set(entry.path, [entry.path, fileMode(entry.mode), key]);
  }
  const bytesOf = new Map<string, Buffer>();
  const read = (paths: readonly string[]) =>
    mapWithConcurrency(
      paths.filter((path) => !bytesOf.has(path)),
      VOLUME_READ_CONCURRENCY,
      async (path) => void bytesOf.set(path, Buffer.from(await classified(project.projectId, readConfigFileBytes(cv, path, { at: version })))),
    );
  const view: ReleaseTreeView = {
    memo: volumeMemo,
    files: async () => listed,
    read: async (keys, maxBlobBytes, readBudget) => {
      const wanted = [...new Set(keys)].flatMap((key) => {
        const entry = byKey.get(key);
        return entry && (entry.size ?? 0) <= maxBlobBytes ? [{ key, entry }] : [];
      });
      // Charged at the listed size before the read: the budget stops a selection before it reads past it.
      for (const { entry } of wanted) if (!bytesOf.has(entry.path)) readBudget.spend('readBytes', entry.size ?? 0);
      await readBudget.outside(() => read(wanted.map(({ entry }) => entry.path)));
      const out = new Map<string, Buffer>();
      for (const { key, entry } of wanted) {
        const bytes = bytesOf.get(entry.path)!;
        if (bytes.length <= maxBlobBytes) out.set(key, bytes);
      }
      return out;
    },
  };
  const selected = await agentReleaseFilesFrom(view, input, budget);
  checkListedSize(version, selected.map(([, , key]) => byKey.get(key)!));
  await read(selected.map(([path]) => path));
  return selected.map(([path, mode]) => {
    const bytes = bytesOf.get(path)!;
    return { file: [path, mode, volumeBlobId(bytes)] as ConfigReleaseFile, bytes };
  });
}

// ── The archive ────────────────────────────────────────────────────────────

const BLOCK = 512;
const ENCODER = new TextEncoder();

/** `value` as a NUL-terminated octal field of `width` bytes. */
function octal(header: Buffer, offset: number, width: number, value: number): void {
  header.write(`${value.toString(8).padStart(width - 1, '0')}\0`, offset, width, 'ascii');
}

/** One ustar header: a regular file (`0`) or a pax extended header (`x`). */
function ustarHeader(name: string, mode: number, size: number, type: '0' | 'x'): Buffer {
  const header = Buffer.alloc(BLOCK);
  header.write(name, 0, 100, 'utf8');
  octal(header, 100, 8, mode);
  octal(header, 108, 8, 0);
  octal(header, 116, 8, 0);
  octal(header, 124, 12, size);
  octal(header, 136, 12, 0);
  header.write('        ', 148, 8, 'ascii');
  header.write(type, 156, 1, 'ascii');
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return header;
}

/** A pax record `<length> path=<path>\n`, where `<length>` counts the whole record. */
function paxPathRecord(path: string): Buffer {
  const body = `path=${path}\n`;
  const bodyBytes = ENCODER.encode(body).length;
  let length = bodyBytes + 2;
  while (String(length).length + 1 + bodyBytes !== length) length = String(length).length + 1 + bodyBytes;
  return Buffer.from(`${length} ${body}`, 'utf8');
}

const pad = (size: number) => Buffer.alloc((BLOCK - (size % BLOCK)) % BLOCK);
/** zlib's gzip on the libuv thread pool: the same bytes as `gzipSync` with the same options. */
const gzipAsync = promisify(gzip);

/**
 * The release archive of `files`: a `tar.gz` that kortixd reads like a
 * `git archive` (regular files with their mode, paths at the repository
 * root). Deterministic: entries in path byte order, uid, gid and mtime 0, no
 * owner names, gzip with mtime 0 and the OS byte fixed, so one file list
 * gives the same bytes on every replica. A path over 100 bytes or not ASCII
 * rides in a pax `path` record. Throws {@link VolumeReleaseTooLargeError}
 * past `limit` compressed or {@link MAX_CONFIG_TAR_BYTES} uncompressed.
 */
export async function buildVolumeArchive(
  version: string,
  files: ReadonlyArray<{ file: ConfigReleaseFile; bytes: Buffer }>,
  limit = MAX_CONFIG_ARCHIVE_BYTES,
): Promise<Buffer> {
  const parts: Buffer[] = [];
  let tarBytes = 0;
  const push = (part: Buffer) => {
    parts.push(part);
    tarBytes += part.length;
    if (tarBytes > MAX_CONFIG_TAR_BYTES) throw new VolumeReleaseTooLargeError(version, MAX_CONFIG_TAR_BYTES, tarBytes, 'archive');
  };
  const sorted = [...files].sort((a, b) => Buffer.compare(Buffer.from(a.file[0]), Buffer.from(b.file[0])));
  for (const { file, bytes } of sorted) {
    const [path, mode] = file;
    const plain = /^[\x20-\x7e]*$/.test(path) && Buffer.byteLength(path) <= 100;
    if (!plain) {
      const record = paxPathRecord(path);
      push(ustarHeader('PaxHeader', 0o644, record.length, 'x'));
      push(record);
      push(pad(record.length));
    }
    push(ustarHeader(plain ? path : path.replace(/[^\x20-\x7e]/g, '_').slice(0, 100), mode === '100755' ? 0o755 : 0o644, bytes.length, '0'));
    push(bytes);
    push(pad(bytes.length));
  }
  push(Buffer.alloc(BLOCK * 2));
  const gz = await gzipAsync(Buffer.concat(parts), { level: 6 });
  // The gzip header's OS byte depends on the platform zlib was built for: fix it to "unknown".
  gz[9] = 0xff;
  if (gz.length > limit) {
    logger.warn('[config-releases] a config volume release is over the archive limit', { version, bytes: gz.length, limit });
    throw new VolumeReleaseTooLargeError(version, limit, gz.length, 'archive');
  }
  return gz;
}
