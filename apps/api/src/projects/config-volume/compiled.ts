/**
 * The compiled config of a config volume version, served from Postgres
 * (`kortix.config_compiled`), and the last-valid rule (Config Volume Plan
 * P3.3).
 *
 * Config is read on every prompt and every connector call. A read here makes
 * no Platinum call (Platinum can answer `409 index_pending` for seconds after
 * a save): an explicit version costs one Postgres query, none on a memo hit;
 * a head read costs one query for the pointers, plus one for versions this
 * replica has not loaded.
 *
 * The row stores what a compile READ, never what it computed. A version of a
 * volume never changes, so its bytes are the one thing that cannot go stale.
 * `source` (a `CompileRecord`, record.ts) holds every listing and every file
 * one compile asked for at that version. The compiled config is derived from
 * it by the code that runs when a replica loads the row: one function
 * (`compileFromReader`), run over a reader that calls Platinum and records
 * each read, or over a reader that answers from the record. A derive that
 * asks for something the record does not hold (a changed `manifest_path`, or
 * newer code that reads another file) is a record miss: the read answers
 * `uncompiled`, and the next compile reads what is missing and stores the
 * union. So a parser change, a schema change and a `manifest_path` change
 * each take effect on the next load, with no cache version to bump.
 *
 * The derive uses the functions the git read uses (`readManifestFromRepo` in
 * projects/git/files.ts): `manifestCandidatePaths`, `resolveManifestImports`,
 * `convertLegacyManifestAsync`, `parseManifestText`. Only the reader differs.
 * A name the volume cannot hold (a file used as a folder, a `..` segment, a
 * name Platinum's path rule refuses) lists as empty, as `git ls-tree` lists
 * nothing for it, so the import reports it as git does, and the record
 * stores that once. A listed file whose path has a `..` segment is an import issue:
 * the volume module reads no such path.
 *
 * The rule (the volume twin of `readLastGoodManifest` in
 * projects/manifest-io.ts): a version is valid when its manifest reads, that
 * is, the file (or the merged `imports:` document) parses and every import
 * resolves. Validation errors do not make a version invalid: a running
 * project applies the file without the broken part (`runtimeManifest`), as
 * on git. A head that is not valid serves the last valid version
 * (`config_volumes.last_valid_version_id`), marked `fallback` with the head's
 * issues. Two accepted differences from git:
 * - A version whose import does not resolve is not valid here, so it falls
 *   back too. Git throws `ManifestImportError` for it and falls back only on
 *   a syntax error; plan task P3.4 maps the issue code to the seam's contract.
 * - The pointer names the newest version that was valid while it was the
 *   head, not the newest valid version in the history.
 *
 * The pointer is a hint: a replica wrote it with the code it ran then. It
 * moves only to the version that is the head at that moment, and only when
 * that version's stored record derives valid. Three writes move it:
 * - a compile of the head, after it stores the record;
 * - a head move (`moveConfigVolumeHead`, rows.ts) to a version whose stored
 *   record derives valid: the same UPDATE sets the head and the pointer. When
 *   that version has no usable record at the move, the mover looks again once
 *   after the move, so a compile that stored the record meanwhile still moves
 *   the pointer;
 * - a head read that finds the head valid (read repair, the same guard,
 *   best effort: a row another transaction holds is skipped, never waited
 *   for; `repairLastValid`, rows.ts).
 * So "compile, then publish" and "publish, then compile" both move it. A
 * version compiled only after a newer version became the head never moves
 * it. A head that is not valid falls back to the pointer's version, except:
 * a pointer whose row is gone answers `uncompiled` naming that version; a
 * pointer whose version derives not valid under the running code, or has no
 * manifest, answers `invalid` (git's walk stops at a commit without the
 * manifest, and a missing manifest becomes the blank manifest, which grants
 * every secret). Nothing searches further back.
 *
 * A pointer whose version Platinum no longer knows (its row pruned, the
 * version gone) is cleared by the reader that tries to compile it
 * (`dropLastValid`, rows.ts), so the head read answers `invalid` from then on
 * instead of `uncompiled` forever.
 *
 * A stored record of another shape (`isCompileRecord`, record.ts) counts as
 * no record: the read answers `uncompiled`, and the compile replaces it.
 *
 * A compile prunes, in the same transaction, the workspace's rows older than
 * 7 days that are neither the head nor the last valid version, skipping rows
 * another transaction holds. A reader of a pruned version gets `uncompiled`
 * and compiles again. A version read by an explicit `at` keeps no row alive:
 * keeping it would put a write on every pinned read, and a pinned read of a
 * pruned version costs one compile (its listings and files at that version).
 *
 * The volume `ConfigSource` (config-source/volume.ts) reads through this and
 * compiles on `uncompiled`; P4.1 compiles in the write path. It checks no flag.
 */
import { configCompiled, configVolumes } from '@kortix/db';
import { createHash } from 'node:crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { DriveStorageError } from '../../drives/volumes';
import { db } from '../../shared/db';
import { errorSqlstate } from '../../shared/error-cause';
import { ConfigPathInvalidError, servableVolumeHead, type ConfigManifestFile } from '../config-source/types';
import { RepoFileNotFoundError } from '../git/files';
import type { ProjectFileEntry } from '../git/types';
import { readConfigFileBytes, readConfigTree, type ConfigVolume } from './index';
import {
  compileFromReader,
  deriveFromRecord,
  emptyRecord,
  isCompileRecord,
  listKey,
  recordedFile,
  recordedListing,
  unreadableFile,
  type CompileRecord,
  type CompiledVersion,
  type ConfigCompileIssue,
  type VersionReader,
} from './record';
import { moveLastValid, repairLastValid } from './rows';

export { CONFIG_FILE_MAX_BYTES, type CompileRecord, type CompiledVersion, type ConfigCompileIssue } from './record';

/**
 * A read:
 * - `compiled`: the manifest to serve, of `versionId`. A head read that fell
 *   back sets `fallback`: the head (`brokenVersionId`) does not compile, and
 *   why. A fallback always serves a manifest: a last valid version with no
 *   manifest answers `invalid` instead.
 * - `invalid`: the version does not compile and no valid version stands in
 *   (git: `readManifest` throws the `ManifestSyntaxError`). `manifest` is the
 *   broken root file, as {@link CompiledVersion} gives it.
 * - `uncompiled`: no usable row for `versionId`. The caller compiles that
 *   version ({@link compileConfigVersion}) and reads again.
 */
export type CompiledConfigRead =
  | { status: 'compiled'; versionId: string; manifest: ConfigManifestFile | null; fallback: null }
  | { status: 'compiled'; versionId: string; manifest: ConfigManifestFile; fallback: { brokenVersionId: string; issues: ConfigCompileIssue[] } }
  | { status: 'invalid'; versionId: string; issues: ConfigCompileIssue[]; manifest: ConfigManifestFile | null }
  | { status: 'uncompiled'; versionId: string };

/** How long a stored record outlives its last store, unless it is the head or the last valid version. */
const PRUNE_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

/* ─── The Platinum reader ───────────────────────────────────────────────── */

/** Platinum's path rule: it answers `400 bad_request` for a path over 4,096 bytes or a name over 255 bytes. */
const PLATINUM_PATH_MAX_BYTES = 4096;
const PLATINUM_NAME_MAX_BYTES = 255;

/**
 * Whether Platinum's path rule refuses `folder` (an import name or the
 * manifest's folder): a NUL byte, a path over 4,096 bytes, a name over 255
 * bytes. Checked before the call, because Platinum answers a cursor fault
 * with the same `400`, and that one must never be stored as an empty folder.
 */
function platinumRefuses(folder: string): boolean {
  return (
    folder.includes('\0') ||
    Buffer.byteLength(`/${folder}`) > PLATINUM_PATH_MAX_BYTES ||
    folder.split('/').some((name) => Buffer.byteLength(name) > PLATINUM_NAME_MAX_BYTES)
  );
}

/** Platinum's answer for a listing of a path that is a file. */
const isNotAFolder = (err: unknown) => err instanceof DriveStorageError && err.status === 409 && err.code === 'not_a_directory';

/**
 * A reader that answers from `known` first and reads the rest from Platinum
 * at `at`, adding each read to `known`. A version never changes, so a recorded
 * read is as good as a new one.
 * - A listing is empty for a folder that is not there (Platinum's
 *   `path_not_found`) and for a name the volume cannot hold: one Platinum's
 *   path rule refuses (no call), one with a `..` segment (`ConfigPathInvalidError`,
 *   no call), one that is a file (`409 not_a_directory`).
 * - A listed file whose path has a `..` segment is recorded as null and is an import
 *   issue. A listed file that reads as missing throws.
 * - Every other failure throws, and the compile stores nothing.
 */
function volumeReader(cv: ConfigVolume, at: string, known: CompileRecord): VersionReader {
  return {
    async list(folder, recursive) {
      const hit = recordedListing(known, folder, recursive);
      if (hit) return hit;
      let tree: ProjectFileEntry[] = [];
      if (!platinumRefuses(folder)) {
        try {
          tree = await readConfigTree(cv, { at, prefix: folder, recursive });
        } catch (err) {
          if (!(err instanceof ConfigPathInvalidError || isNotAFolder(err))) throw err;
        }
      }
      const entries = tree.map((f): [string, number] => [f.path, f.size ?? 0]).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      known.lists[listKey(folder, recursive)] = entries;
      return entries;
    },
    async read(path) {
      const hit = recordedFile(known, path);
      if (hit === null) throw unreadableFile(path);
      if (hit) return hit;
      let bytes: Uint8Array;
      try {
        bytes = await readConfigFileBytes(cv, path, { at });
      } catch (err) {
        if (err instanceof ConfigPathInvalidError) {
          known.files[path] = null;
          throw unreadableFile(path);
        }
        // The listing of this version showed the file: an answer of "absent" is a fault, not a fact.
        if (err instanceof RepoFileNotFoundError) throw new Error(`Platinum listed ${path} at ${at} but answered path_not_found when it was read`);
        throw err;
      }
      const file: [string, string] = [new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes), createHash('sha256').update(bytes).digest('hex')];
      known.files[path] = file;
      return file;
    },
  };
}

/* ─── Memo ──────────────────────────────────────────────────────────────── */

const MEMO_DEFAULTS = { entries: 1_000, chars: 64 * 1024 * 1024 };
let memoBounds = { ...MEMO_DEFAULTS };

// replica-local: derived versions by `<projectId>:<versionId>:<manifestPath>`,
// least recently read first. A version never changes and the key holds what
// the derive depended on, so an entry never goes stale within one process
// (new code means a new process). Bounded by memoBounds (1,000 entries, 64 M
// JSON characters). Entries are frozen: a reader copies before it edits.
const memo = new Map<string, { row: CompiledVersion; chars: number }>();
let memoChars = 0;

const memoKey = (projectId: string, versionId: string, manifestPath: string | null) => `${projectId}:${versionId}:${manifestPath ?? ''}`;

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

function memoGet(key: string): CompiledVersion | null {
  const hit = memo.get(key);
  if (!hit) return null;
  // Least recently read leaves first: a hit moves to the end.
  memo.delete(key);
  memo.set(key, hit);
  return hit.row;
}

function memoSet(key: string, row: CompiledVersion): CompiledVersion {
  const frozen = deepFreeze(row);
  const chars = JSON.stringify(frozen).length;
  const old = memo.get(key);
  if (old) {
    memo.delete(key);
    memoChars -= old.chars;
  }
  // A row larger than the whole bound is served, never kept.
  if (chars > memoBounds.chars) return frozen;
  memo.set(key, { row: frozen, chars });
  memoChars += chars;
  while (memo.size > memoBounds.entries || memoChars > memoBounds.chars) {
    const [oldest, entry] = memo.entries().next().value!;
    memo.delete(oldest);
    memoChars -= entry.chars;
  }
  return frozen;
}

/** For tests: empty this replica's memo, optionally with other bounds. */
export function resetCompiledMemo(bounds: Partial<typeof MEMO_DEFAULTS> = {}): void {
  memo.clear();
  memoChars = 0;
  memoBounds = { ...MEMO_DEFAULTS, ...bounds };
}

/* ─── Rows ──────────────────────────────────────────────────────────────── */

/** The stored records of `versionIds`, in one query, unchecked: {@link deriveFromRecord} and {@link isCompileRecord} check the shape. */
async function loadRecords(projectId: string, versionIds: string[]): Promise<Map<string, unknown>> {
  if (versionIds.length === 0) return new Map();
  const rows = await db
    .select({ versionId: configCompiled.versionId, source: configCompiled.source })
    .from(configCompiled)
    .where(and(eq(configCompiled.projectId, projectId), inArray(configCompiled.versionId, versionIds)));
  return new Map(rows.map((r) => [r.versionId, r.source as unknown]));
}

/** The derived versions of `versionIds`: memo hits, then one query for the rest. A version with no row or a record miss is absent. */
async function loadVersions(projectId: string, versionIds: string[], manifestPath: string | null): Promise<Map<string, CompiledVersion>> {
  const out = new Map<string, CompiledVersion>();
  const missing: string[] = [];
  for (const id of new Set(versionIds)) {
    const hit = memoGet(memoKey(projectId, id, manifestPath));
    if (hit) out.set(id, hit);
    else missing.push(id);
  }
  for (const [id, record] of await loadRecords(projectId, missing)) {
    const row = await deriveFromRecord(record, id, manifestPath);
    if (row) out.set(id, memoSet(memoKey(projectId, id, manifestPath), row));
  }
  return out;
}

/**
 * Store the record (an upsert: a second compile of one version stores the
 * union it read) and prune the workspace's old rows, in one transaction. The
 * prune locks the rows it deletes with SKIP LOCKED: a row another transaction
 * holds (a compile that stores it again, or another prune) is left to that
 * transaction. So a prune never waits, and a store and a prune in one
 * workspace never deadlock. A failure throws an error that carries the
 * SQLSTATE and none of the record: a database error's message holds every
 * parameter, the manifest text with it.
 */
async function storeRecord(projectId: string, versionId: string, record: CompileRecord, now: Date): Promise<void> {
  const source = record as unknown as Record<string, unknown>;
  const cutoff = new Date(now.getTime() - PRUNE_AFTER_MS);
  try {
    await db.transaction(async (tx) => {
      await tx
        .insert(configCompiled)
        .values({ projectId, versionId, source, createdAt: now })
        .onConflictDoUpdate({ target: [configCompiled.projectId, configCompiled.versionId], set: { source, createdAt: now } });
      await tx.execute(sql`
        delete from ${configCompiled}
         where ${configCompiled.projectId} = ${projectId}
           and ${configCompiled.versionId} in (
             select old.version_id from ${configCompiled} old
              where old.project_id = ${projectId}
                and old.created_at < ${cutoff.toISOString()}::timestamptz
                and not exists (
                  select 1 from ${configVolumes} v
                   where v.project_id = old.project_id
                     and old.version_id in (v.head_version_id, v.last_valid_version_id))
              for update skip locked)`);
    });
  } catch (err) {
    const sqlstate = errorSqlstate(err);
    throw Object.assign(new Error(`Storing the compile record of config version ${versionId} of project ${projectId} failed (SQLSTATE ${sqlstate ?? 'unknown'})`), {
      name: 'ConfigCompileStoreError',
      code: sqlstate,
    });
  }
}

/* ─── Compile ───────────────────────────────────────────────────────────── */

// replica-local: one in-flight compile per `<projectId>:<versionId>:<manifestPath>`:
// concurrent callers share it. An entry lives only while its compile runs, so
// the map holds at most one entry per compile in flight.
const inFlight = new Map<string, Promise<CompiledVersion>>();

/**
 * Compile version `versionId` of the workspace's config volume, store its
 * record, and answer the row derived from the stored record. `manifestPath`
 * is the workspace's `manifest_path` (pass the same value to
 * {@link readCompiledConfig}). `now` is the clock of the stored time and the
 * prune (tests pass one).
 *
 * - A version whose record derives with no miss is not read again.
 * - Concurrent compiles of one version on a replica share one compile; two
 *   replicas store one row (the upsert). A failed compile is not kept: the
 *   next call compiles again.
 * - A valid version moves the last-valid pointer when it is the head at the
 *   update; an invalid version never moves it. A valid version compiled
 *   before it is the head moves it when the head moves to it.
 * - Each Platinum read is bounded by the volume module (a file read 5 min,
 *   a listing page 60 s, each plus up to ~7.75 s of `index_pending`
 *   retries). The volume `ConfigSource` bounds its caller's wait to 30 s in
 *   all; the compile itself runs on and stores its row.
 * - Two compiles of one version with two manifest paths (two memo keys) can
 *   race. Each stores the union of the stored record and its own reads, so
 *   the later store drops the reads only the earlier one made. The next
 *   compile under that path reads them again and stores the union: the
 *   record converges, at the cost of one more compile. A workspace has one
 *   `manifest_path`, so this needs a change of it while compiles run.
 *
 * Throws `ConfigVersionInvalidError` for a version the volume does not know,
 * and the read error when Platinum fails: nothing is stored then.
 */
export function compileConfigVersion(
  cv: ConfigVolume,
  versionId: string,
  opts: { manifestPath: string | null; now?: Date },
): Promise<CompiledVersion> {
  const projectId = cv.projectId;
  if (!projectId) return Promise.reject(new Error(`The config volume ${cv.volume.name} belongs to no workspace: a compile record is stored per workspace`));
  const key = memoKey(projectId, versionId, opts.manifestPath);
  const running = inFlight.get(key);
  if (running) return running;
  const compile = compileOnce(cv, projectId, versionId, opts.manifestPath, opts.now ?? new Date()).finally(() => inFlight.delete(key));
  inFlight.set(key, compile);
  return compile;
}

async function compileOnce(cv: ConfigVolume, projectId: string, versionId: string, manifestPath: string | null, now: Date): Promise<CompiledVersion> {
  const key = memoKey(projectId, versionId, manifestPath);
  let row = memoGet(key) ?? undefined;
  // One query for the stored record: it answers the derive and, on a record miss, seeds the compile.
  const stored = row ? undefined : (await loadRecords(projectId, [versionId])).get(versionId);
  const usable = isCompileRecord(stored) ? stored : null;
  if (!row && usable) {
    const derived = await deriveFromRecord(usable, versionId, manifestPath);
    if (derived) row = memoSet(key, derived);
  }
  if (!row) {
    // A record of another shape is replaced: deriving it would throw on every read.
    const record: CompileRecord = usable ?? emptyRecord();
    // The compile reads what the stored record lacks; the record grows to the union.
    await compileFromReader(volumeReader(cv, versionId, record), versionId, manifestPath);
    await storeRecord(projectId, versionId, record, now);
    // Derived from the record as stored (a json round trip), exactly as every other replica derives it.
    const derived = await deriveFromRecord(JSON.parse(JSON.stringify(record)) as CompileRecord, versionId, manifestPath);
    if (!derived) throw new Error(`The compile record of config version ${versionId} does not answer its own compile`);
    row = memoSet(key, derived);
  }
  if (row.valid) await moveLastValid(projectId, versionId);
  return row;
}

/* ─── The write path (P4.1) ─────────────────────────────────────────────── */

/**
 * A reader of version `at` of the workspace's config volume, for the write
 * path: it answers from the version's stored compile record first (one
 * query, no Platinum call for what the record holds) and reads the rest from
 * Platinum, adding each read to `record`. Throws `ConfigVersionInvalidError`
 * on the first read of a version the volume does not know.
 */
export async function versionReaderOf(cv: ConfigVolume, at: string): Promise<{ reader: VersionReader; record: CompileRecord }> {
  const stored = cv.projectId ? (await loadRecords(cv.projectId, [at])).get(at) : undefined;
  const record: CompileRecord = isCompileRecord(stored) ? (JSON.parse(JSON.stringify(stored)) as CompileRecord) : emptyRecord();
  return { reader: volumeReader(cv, at, record), record };
}

/**
 * Store `record` as the compile record of `versionId`: what a write read
 * when it compiled the tree it then saved as that version. Answers the
 * version derived from the stored record; a valid version moves the
 * last-valid pointer when it is the head (the rule of {@link compileConfigVersion}).
 */
export async function storeCompiledVersion(
  cv: ConfigVolume,
  versionId: string,
  record: CompileRecord,
  opts: { manifestPath: string | null; now?: Date },
): Promise<CompiledVersion> {
  const projectId = cv.projectId;
  if (!projectId) throw new Error(`The config volume ${cv.volume.name} belongs to no workspace: a compile record is stored per workspace`);
  await storeRecord(projectId, versionId, record, opts.now ?? new Date());
  const derived = await deriveFromRecord(JSON.parse(JSON.stringify(record)) as CompileRecord, versionId, opts.manifestPath);
  if (!derived) throw new Error(`The compile record of config version ${versionId} does not answer its own compile`);
  const row = memoSet(memoKey(projectId, versionId, opts.manifestPath), derived);
  if (row.valid) await moveLastValid(projectId, versionId);
  return row;
}

/* ─── Read ──────────────────────────────────────────────────────────────── */

/**
 * The compiled config of the workspace's config volume. No Platinum call.
 * `manifestPath` is the workspace's `manifest_path`, from the caller (so a
 * memo hit costs no query).
 *
 * - `at`: that version as stored (no fallback: an explicit version is what
 *   the caller asked for, and a version with no manifest answers `compiled`
 *   with a null manifest, as the git read of that commit does). One query,
 *   none on a memo hit.
 * - No `at`: the head (`config_volumes.head_version_id`). A valid head is
 *   served (a null manifest for a head with no manifest, as on git), and the
 *   last-valid pointer is moved to it when it names another version (read
 *   repair). A head that is not valid serves the last valid version with
 *   `fallback`; see the header for the cases. One query for the pointers,
 *   one for the versions this replica has not loaded.
 *
 * Null when the workspace has no config volume, or its head is none it can
 * serve (no head, or one that is no volume version id: `servableVolumeHead`).
 */
export async function readCompiledConfig(projectId: string, opts: { manifestPath: string | null; at?: string }): Promise<CompiledConfigRead | null> {
  const { manifestPath } = opts;
  if (opts.at !== undefined) {
    const row = (await loadVersions(projectId, [opts.at], manifestPath)).get(opts.at);
    if (!row) return { status: 'uncompiled', versionId: opts.at };
    return row.valid
      ? { status: 'compiled', versionId: row.versionId, manifest: row.manifest, fallback: null }
      : { status: 'invalid', versionId: row.versionId, issues: row.issues, manifest: row.manifest };
  }
  const [pointers] = await db
    .select({ head: configVolumes.headVersionId, lastValid: configVolumes.lastValidVersionId })
    .from(configVolumes)
    .where(eq(configVolumes.projectId, projectId))
    .limit(1);
  const head = servableVolumeHead(pointers?.head);
  if (!head) return null;
  const lastValidId = pointers.lastValid && pointers.lastValid !== head ? pointers.lastValid : null;
  // The last valid version is loaded with the head: one query covers the fallback.
  const known = memoGet(memoKey(projectId, head, manifestPath));
  const rows = known?.valid ? new Map([[head, known]]) : await loadVersions(projectId, lastValidId ? [head, lastValidId] : [head], manifestPath);
  const headRow = rows.get(head);
  if (!headRow) return { status: 'uncompiled', versionId: head };
  if (headRow.valid) {
    // Best effort: a row another transaction holds is skipped, never waited for.
    if (pointers.lastValid !== head) await repairLastValid(projectId, head);
    return { status: 'compiled', versionId: head, manifest: headRow.manifest, fallback: null };
  }
  const invalid: CompiledConfigRead = { status: 'invalid', versionId: head, issues: headRow.issues, manifest: headRow.manifest };
  if (!lastValidId) return invalid;
  const lastValid = rows.get(lastValidId);
  if (!lastValid) return { status: 'uncompiled', versionId: lastValidId };
  // A last valid version with no manifest never stands in: git's walk stops there, and the blank manifest grants every secret.
  if (!lastValid.valid || lastValid.manifest === null) return invalid;
  return { status: 'compiled', versionId: lastValidId, manifest: lastValid.manifest, fallback: { brokenVersionId: head, issues: headRow.issues } };
}
