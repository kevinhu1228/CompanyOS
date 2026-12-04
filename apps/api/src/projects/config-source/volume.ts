/**
 * The config volume store behind the read seam (Config Volume Plan P3.4). A
 * version id is a Platinum commit id of the workspace's config volume. The
 * head comes from Postgres (`config_volumes.head_version_id`); Platinum is
 * called only for content, and the manifest only on a compile (a cache miss
 * of `kortix.config_compiled`).
 *
 * Every method answers {@link NO_VOLUME_HEAD} when the workspace has no
 * config volume or the volume has no head. The selector (./index.ts) then
 * reads git for a read with no `at`, and refuses a volume version id. This
 * file checks no flag.
 *
 * What one read costs:
 * - `head()`: one query (the `config_volumes` row).
 * - `readFile`, `readFileBytes`: one query (the row) and one Platinum file
 *   read (plus up to ~7.75 s of `index_pending` retries). No memo.
 * - `readTree`: one query and one Platinum listing call per page. No memo. A
 *   `prefix` that names a file adds one listing call of its folder.
 * - `readFile`, `readFileBytes` and `readTree` stop at
 *   {@link CONFIG_READ_DEADLINE_MS}, as a manifest read does
 *   (`ConfigReadDeadlineError`).
 * - `readManifest`: on a memo hit one query (the pointers), no Platinum call;
 *   a replica that has not loaded the version adds one query. A miss compiles
 *   (see `compileConfigVersion`).
 * - `readManifestAt`: one query (the row), plus one for a version this
 *   replica has not loaded.
 * - `prefetchFiles`: nothing (the volume client has no batch read).
 */
import { ManifestImportError, ManifestSyntaxError } from '@kortix/manifest-schema';
import { compileConfigVersion, readCompiledConfig, type CompiledConfigRead, type ConfigCompileIssue } from '../config-volume/compiled';
import { DriveStorageError } from '../../drives/volumes';
import { findConfigVolume, readConfigFile, readConfigFileBytes, readConfigTree, type ConfigVolume } from '../config-volume/index';
import { dropLastValid, findConfigVolumeRow } from '../config-volume/rows';
import { parsedManifestFromFile } from '../manifest-io';
import type { ParsedManifest } from '../trigger-types';
import {
  ConfigVersionInvalidError,
  VOLUME_VERSION_ID,
  servableVolumeHead,
  type ConfigTreeEntry,
  type ConfigManifestAtOptions,
  type ConfigManifestFile,
  type ConfigManifestReadOptions,
  type ConfigReadOptions,
} from './types';

export { VOLUME_VERSION_ID, servableVolumeHead } from './types';

/** The answer of a volume read for a workspace with no config volume head: the selector reads git. */
export const NO_VOLUME_HEAD: unique symbol = Symbol('no config volume head');
export type NoVolumeHead = typeof NO_VOLUME_HEAD;

/** The longest a manifest read waits for its compiles, in all. */
export const CONFIG_READ_DEADLINE_MS = 30_000;

/** Compiles one manifest read may start: the head, then the last valid version, and one spare. */
const MAX_COMPILES = 3;

/** The code of the answer to a config volume outage: `503` with `Retry-After` ({@link ConfigVolumeUnavailableError}). */
export const CONFIG_VOLUME_UNAVAILABLE_CODE = 'config_volume_unavailable';

/**
 * A config volume read failed for a reason a retry can outlast: Platinum down
 * or busy (`503`, `429`; `drives/volumes.ts` reads a network failure, and a
 * `403` or `422` that is not a quota or size refusal, as `503`), a file index
 * still building after the read's waits (`409 index_pending`), the volume
 * gone (`404 volume_not_found`, `gone`), the read deadline passed
 * ({@link ConfigReadDeadlineError}), or a manifest read whose version is still
 * uncompiled after its compiles. This store throws it for every such read,
 * a manifest read without `rethrowReadErrors` included: an outage is never
 * "no manifest". Every route answers it with {@link configVolumeUnavailableBody}:
 * `503` and `Retry-After: 10` (http-errors.ts, the file routes), never a `500`.
 * A Drive route's read fails with the provider's own error, never this one.
 */
export class ConfigVolumeUnavailableError extends Error {
  /** The volume is gone (`404 volume_not_found`), not down. */
  readonly gone: boolean;
  constructor(readonly projectId: string, message: string, opts: { cause?: unknown; gone?: boolean } = {}) {
    super(message, opts.cause === undefined ? undefined : { cause: opts.cause });
    this.name = 'ConfigVolumeUnavailableError';
    this.gone = opts.gone === true;
  }
}

/**
 * A read waited {@link CONFIG_READ_DEADLINE_MS}: a manifest read for its
 * compiles (`compiled`), or a file or tree read (`read`). The work itself runs on.
 */
export class ConfigReadDeadlineError extends ConfigVolumeUnavailableError {
  constructor(projectId: string, readonly versionId: string | null, ms: number, what: 'compiled' | 'read' = 'compiled') {
    super(projectId, `The config of project ${projectId} was not ${what} within ${ms} ms${versionId ? ` (version ${versionId})` : ''}`);
    this.name = 'ConfigReadDeadlineError';
  }
}

/** The body of the `503` every route answers for {@link ConfigVolumeUnavailableError}. */
export function configVolumeUnavailableBody(error: ConfigVolumeUnavailableError): { error: string; code: typeof CONFIG_VOLUME_UNAVAILABLE_CODE } {
  return {
    error: error.gone ? "This workspace's config volume is not available." : 'The config volume is temporarily unavailable. Try again.',
    code: CONFIG_VOLUME_UNAVAILABLE_CODE,
  };
}

/**
 * `error` as a {@link ConfigVolumeUnavailableError} when it is a volume read
 * failure a retry can outlast, else null. A refusal the request caused (`400`
 * for a name Platinum's path rule refuses, any other `409`, a `413`) is not
 * one: a retry gets the same answer.
 */
export function volumeReadUnavailable(projectId: string, error: unknown): ConfigVolumeUnavailableError | null {
  if (error instanceof ConfigVolumeUnavailableError) return error;
  if (!(error instanceof DriveStorageError)) return null;
  const gone = error.status === 404 && error.code === 'volume_not_found';
  const down = error.status === 503 || error.status === 429 || (error.status === 409 && error.code === 'index_pending');
  if (!gone && !down) return null;
  const why = gone ? 'is gone' : `is unavailable (${error.status}${error.code ? ` ${error.code}` : ''})`;
  return new ConfigVolumeUnavailableError(projectId, `The config volume of project ${projectId} ${why}`, { cause: error, gone });
}

/**
 * Throws `error` when it is a config volume outage ({@link ConfigVolumeUnavailableError}).
 * A caller that answers its own fallback for a failed read calls it first, so
 * an outage reaches its `503` instead of the fallback.
 */
export function rethrowConfigVolumeUnavailable(error: unknown): void {
  if (error instanceof ConfigVolumeUnavailableError) throw error;
}

/** `work`, with a failure a retry can outlast thrown as {@link ConfigVolumeUnavailableError}. */
async function classified<T>(projectId: string, work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    throw volumeReadUnavailable(projectId, error) ?? error;
  }
}

/**
 * A config volume version holds no `kortix.yaml`. A reader that decides
 * access or governance fails closed on it: on git, no manifest is the blank
 * manifest (every tool, every secret, no permission rule), and a volume
 * version must never read as that.
 */
export class ConfigVolumeNoManifestError extends Error {
  constructor(readonly projectId: string, readonly versionId: string) {
    super(`The config volume of project ${projectId} has no kortix.yaml at version ${versionId}`);
    this.name = 'ConfigVolumeNoManifestError';
  }
}

/** A timer that resolves `expired` after `ms`; `cancel` stops it. Tests pass a fake one. */
export type DeadlineTimer = (ms: number) => { expired: Promise<void>; cancel: () => void };

const realTimer: DeadlineTimer = (ms) => {
  let handle: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<void>((resolve) => {
    handle = setTimeout(resolve, ms);
  });
  return { expired, cancel: () => clearTimeout(handle) };
};

let deadlineTimer: DeadlineTimer = realTimer;

/** For tests: the timer of the read deadline; no argument restores the real one. */
export function setConfigReadDeadlineTimer(timer?: DeadlineTimer): void {
  deadlineTimer = timer ?? realTimer;
}

/** One deadline over several waits. After it expires, every wait rejects at once. */
function startDeadline(projectId: string, what: 'compiled' | 'read' = 'compiled') {
  const { expired, cancel } = deadlineTimer(CONFIG_READ_DEADLINE_MS);
  return {
    cancel,
    within<T>(work: Promise<T>, versionId: string | null): Promise<T> {
      // The work may settle after the deadline: its outcome is nobody's then.
      work.catch(() => undefined);
      return new Promise<T>((resolve, reject) => {
        work.then(resolve, reject);
        void expired.then(() => reject(new ConfigReadDeadlineError(projectId, versionId, CONFIG_READ_DEADLINE_MS, what)));
      });
    },
  };
}

/**
 * `work` within {@link CONFIG_READ_DEADLINE_MS}, as a manifest read: a
 * provider file read alone waits up to 5 min (`FILE_TIMEOUT_MS`,
 * `drives/volumes.ts`). Past it: `ConfigReadDeadlineError`.
 */
async function withinReadDeadline<T>(projectId: string, versionId: string | null, work: Promise<T>): Promise<T> {
  const deadline = startDeadline(projectId, 'read');
  try {
    return await deadline.within(work, versionId);
  } finally {
    deadline.cancel();
  }
}

/** `at` names a version of a config volume: refused before any read when it cannot. */
function assertVolumeVersion(at: string): void {
  if (!VOLUME_VERSION_ID.test(at)) {
    throw new ConfigVersionInvalidError(at, 'a config volume version is a Platinum commit id (vc_ and 26 characters)');
  }
}

/**
 * The error a version that does not compile raises, as git raises it for the
 * same cause. `file_too_large` maps to `ManifestSyntaxError`: it fails closed
 * into repair mode (`loadProjectAgents`: every project agent off, My Kortix
 * on, so the file can be fixed). A `ManifestImportError` would also fail
 * closed, but every authorization read (`rethrowReadErrors`) rethrows it, so
 * no session could start, not even the one that fixes the file.
 */
function compileError(issue: ConfigCompileIssue | undefined): Error {
  if (!issue) return new ManifestSyntaxError('The config does not compile');
  if (issue.code === 'manifest_import') return new ManifestImportError(issue.message);
  return new ManifestSyntaxError(issue.message, issue.line, issue.column);
}

/** A served value is frozen in the compiled memo: every caller gets its own copy. */
function ownCopy(file: ConfigManifestFile): ConfigManifestFile {
  return structuredClone(file);
}

/**
 * The root file alone, imports unresolved: what the git read answers with
 * `resolveImports: false`. A file without imports is the file itself (a legacy
 * file keeps its conversion). One known difference: a legacy file that also
 * declares `imports:` answers the root's own text, where git converts the
 * root alone.
 */
function rootOnly(file: ConfigManifestFile): ConfigManifestFile {
  const copy = ownCopy(file);
  if (!copy.imports) return copy;
  const { imports: _imports, legacy: _legacy, ...rest } = copy;
  return { ...rest, content: rest.rootContent };
}

function parsedManifest(read: Extract<CompiledConfigRead, { status: 'compiled' }>): ParsedManifest | null {
  if (!read.manifest) return null;
  const manifest = parsedManifestFromFile(ownCopy(read.manifest));
  if (read.fallback) {
    const issue = read.fallback.issues[0];
    manifest.fallback = {
      error: issue?.message ?? 'The config does not compile',
      brokenCommit: read.fallback.brokenVersionId,
      commit: read.versionId,
      ...(issue?.line !== undefined ? { line: issue.line } : {}),
      ...(issue?.column !== undefined ? { column: issue.column } : {}),
    };
  }
  return manifest;
}

export interface VolumeConfigReader {
  head(): Promise<string | NoVolumeHead>;
  readFile(path: string, opts?: ConfigReadOptions): Promise<string | NoVolumeHead>;
  readFileBytes(path: string, opts?: ConfigReadOptions): Promise<Uint8Array | NoVolumeHead>;
  readTree(opts?: ConfigReadOptions & { prefix?: string }): Promise<ConfigTreeEntry[] | NoVolumeHead>;
  readManifest(opts?: ConfigManifestReadOptions): Promise<ParsedManifest | null | NoVolumeHead>;
  readManifestAt(at: string, opts?: ConfigManifestAtOptions): Promise<ConfigManifestFile | null | NoVolumeHead>;
}

/** The `signal` of `opts`, as the volume client takes it. */
const signalOf = (opts: ConfigReadOptions | undefined): { signal?: AbortSignal } => (opts?.signal ? { signal: opts.signal } : {});

/** Platinum's answer for a listing of a path that is a file. */
const isNotAFolder = (err: unknown) => err instanceof DriveStorageError && err.status === 409 && err.code === 'not_a_directory';

/**
 * The tree at `at` as the git store answers it (`listRepoFiles`): byte order
 * (from `readConfigTree`), and a `prefix` that names a file lists that one
 * file, where Platinum answers `409 not_a_directory`.
 */
async function treeAsGit(cv: ConfigVolume, at: string, prefix: string | undefined, signal: AbortSignal | undefined): Promise<ConfigTreeEntry[]> {
  const stop = signal ? { signal } : {};
  try {
    return await readConfigTree(cv, { at, ...(prefix !== undefined ? { prefix } : {}), ...stop });
  } catch (err) {
    if (!isNotAFolder(err)) throw err;
  }
  const segments = prefix!.split('/').filter((segment) => segment !== '' && segment !== '.');
  const file = segments.join('/');
  const folder = segments.slice(0, -1).join('/');
  const listed = await readConfigTree(cv, { at, recursive: false, ...(folder ? { prefix: folder } : {}), ...stop });
  return listed.filter((entry) => entry.path === file);
}

/**
 * The reads of the workspace's config volume. `manifestPath` is the
 * workspace's `manifest_path` (a memo hit needs it without a query).
 */
export function volumeConfigReader(project: { projectId: string; manifestPath: string | null }): VolumeConfigReader {
  const { projectId, manifestPath } = project;

  /** The volume at its Postgres head, or null when it has none it can serve ({@link servableVolumeHead}). One query. */
  async function volumeAtHead(): Promise<ConfigVolume | null> {
    const cv = await findConfigVolume(projectId);
    return cv && servableVolumeHead(cv.head) ? cv : null;
  }

  /**
   * Compile `versionId` within `deadline`. A version Platinum no longer
   * knows that the last-valid pointer names clears the pointer and returns:
   * the next read follows the rule for no last valid version. Any other
   * failure throws.
   */
  async function compile(cv: ConfigVolume, versionId: string, deadline: ReturnType<typeof startDeadline>): Promise<void> {
    try {
      await deadline.within(compileConfigVersion(cv, versionId, { manifestPath }), versionId);
    } catch (err) {
      if (err instanceof ConfigVersionInvalidError && (await deadline.within(dropLastValid(projectId, versionId), versionId))) return;
      throw err;
    }
  }

  /** The compiled read at `at` (head when absent), compiling on `uncompiled`; null when the workspace has no head. */
  async function compiledRead(at: string | undefined): Promise<Exclude<CompiledConfigRead, { status: 'uncompiled' }> | null> {
    const deadline = startDeadline(projectId);
    let cv: ConfigVolume | null | undefined;
    try {
      for (let compiles = 0; ; compiles++) {
        const read = await deadline.within(readCompiledConfig(projectId, { manifestPath, ...(at !== undefined ? { at } : {}) }), null);
        if (read === null || read.status !== 'uncompiled') return read;
        // A state a retry can outlast (the head moved on under each compile): 503, never a 400 or "no manifest".
        if (compiles === MAX_COMPILES) {
          throw new ConfigVolumeUnavailableError(projectId, `The config of project ${projectId} is still uncompiled after ${MAX_COMPILES} compiles (version ${read.versionId})`);
        }
        cv ??= await deadline.within(findConfigVolume(projectId), null);
        if (!cv) return null;
        await compile(cv, read.versionId, deadline);
      }
    } finally {
      deadline.cancel();
    }
  }

  return {
    async head() {
      return servableVolumeHead((await findConfigVolumeRow(projectId))?.headVersionId) ?? NO_VOLUME_HEAD;
    },

    async readFile(path, opts) {
      const cv = await volumeAtHead();
      if (!cv) return NO_VOLUME_HEAD;
      if (opts?.at !== undefined) assertVolumeVersion(opts.at);
      const at = opts?.at ?? cv.head!;
      return classified(projectId, withinReadDeadline(projectId, at, readConfigFile(cv, path, { at, ...signalOf(opts) })));
    },

    async readFileBytes(path, opts) {
      const cv = await volumeAtHead();
      if (!cv) return NO_VOLUME_HEAD;
      if (opts?.at !== undefined) assertVolumeVersion(opts.at);
      const at = opts?.at ?? cv.head!;
      return classified(projectId, withinReadDeadline(projectId, at, readConfigFileBytes(cv, path, { at, ...signalOf(opts) })));
    },

    async readTree(opts) {
      const cv = await volumeAtHead();
      if (!cv) return NO_VOLUME_HEAD;
      if (opts?.at !== undefined) assertVolumeVersion(opts.at);
      const at = opts?.at ?? cv.head!;
      return classified(projectId, withinReadDeadline(projectId, at, treeAsGit(cv, at, opts?.prefix, opts?.signal)));
    },

    async readManifest(opts) {
      let read: Awaited<ReturnType<typeof compiledRead>>;
      try {
        read = await compiledRead(undefined);
      } catch (err) {
        // An outage is never "no manifest", whatever `rethrowReadErrors` says.
        const unavailable = volumeReadUnavailable(projectId, err);
        if (unavailable) throw unavailable;
        // As the git read: a read that failed is never "no manifest" for an authorization read (see `readManifest`, manifest-io.ts).
        if (opts?.rethrowReadErrors) throw err;
        return null;
      }
      if (read === null) return NO_VOLUME_HEAD;
      if (read.status === 'invalid') throw compileError(read.issues[0]);
      return parsedManifest(read);
    },

    async readManifestAt(at, opts) {
      if (!servableVolumeHead((await findConfigVolumeRow(projectId))?.headVersionId)) return NO_VOLUME_HEAD;
      assertVolumeVersion(at);
      let read: Awaited<ReturnType<typeof compiledRead>>;
      try {
        read = await compiledRead(at);
      } catch (err) {
        // A version this volume does not know (another workspace's id too): absent, unless strictRef.
        if (err instanceof ConfigVersionInvalidError && !opts?.strictRef) return null;
        throw volumeReadUnavailable(projectId, err) ?? err;
      }
      if (read === null) return NO_VOLUME_HEAD;
      const resolveImports = opts?.resolveImports !== false;
      if (read.status === 'compiled') {
        if (!read.manifest) return null;
        return resolveImports ? ownCopy(read.manifest) : rootOnly(read.manifest);
      }
      const issue = read.issues[0];
      // As the git read: the root file alone with `resolveImports: false`, and for a root that is not YAML.
      if (read.manifest && (!resolveImports || issue?.code === 'manifest_syntax')) return rootOnly(read.manifest);
      throw compileError(issue);
    },
  };
}
