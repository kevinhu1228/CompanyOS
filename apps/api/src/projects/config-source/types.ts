/**
 * The seams between the API and the store that holds a workspace's config
 * (`kortix.yaml`, `agents/`, `skills/`, prompts, `workflows/`, `tools/` …).
 *
 * Two stores implement them: git, and the config volume (for a project with
 * the `config_volume` flag and a volume head: the rule is in ./index.ts; the
 * volume save is `applyConfigChange`, ./apply-change.ts). Code above the seam
 * reads and writes config without knowing which store is behind it. Get one
 * with `configSourceFor` / `configWriterFor` (./index.ts).
 *
 * A version id names one saved state of the whole config. Git: a commit
 * sha; the store checks only its format (40 lowercase hex), not that the
 * commit is on the default branch. Volume: the id of a config volume version.
 * Reads take an optional `at` version; without it they read the head.
 */
import type { ResolvedManifest } from '@kortix/manifest-schema';
import type { ConfigAuthor, ConfigChangeApplied, ConfigChangeFile, ConfigVersionId } from '@kortix/api-contract';
import type { GitBackedProject, ProjectFileEntry } from '../git/types';
import type { ParsedManifest } from '../trigger-types';

/**
 * One file of {@link ConfigSource.readTree}. `mode`: its permission bits
 * (`0o644`, `0o755`), when the store names them. The volume names them where
 * Platinum's listing does; git leaves them out (the git release reads modes
 * from its own tree listing).
 */
export interface ConfigTreeEntry extends ProjectFileEntry {
  mode?: number;
}

/**
 * Platinum's commit id: `vc_` and a 26-character Crockford ULID (`COMMIT_ID_RE`
 * in Platinum's `apps/api/src/vol/paths.ts`, made by `newCommitId`). Platinum
 * reads any other `at` as `head` or as a tag name, so the volume store refuses
 * it before any read.
 */
export const VOLUME_VERSION_ID = /^vc_[0-9A-HJKMNP-TV-Z]{26}$/;

/** A git store version id: a full commit sha, 40 lowercase hex. Never a branch name, and never empty (which would read the head). */
export const GIT_VERSION_ID = /^[0-9a-f]{40}$/;

/**
 * The head a config volume row (`config_volumes.head_version_id`) serves:
 * the head when it is a volume version id ({@link VOLUME_VERSION_ID}), else
 * null, as for a row with no head. The one check of a head: every reader that
 * decides whether a workspace is served from its config volume, and at which
 * version, asks it. So no reader hands Platinum an `at` it would read as
 * `head` or a tag.
 */
export function servableVolumeHead(head: string | null | undefined): string | null {
  return head && VOLUME_VERSION_ID.test(head) ? head : null;
}

/** Options of a file or tree read. */
export interface ConfigReadOptions {
  /** The version to read; the head when absent. */
  at?: ConfigVersionId;
  /**
   * Stops the read: the config volume store sends it with every provider
   * call, and a read that is waiting when it aborts fails. The git store does
   * not take it.
   */
  signal?: AbortSignal;
}

/** A version id that this store cannot name a version with. Both stores throw it before any read or write. */
export class ConfigVersionInvalidError extends Error {
  constructor(readonly version: string, reason: string) {
    super(`Invalid config version "${version}": ${reason}`);
    this.name = 'ConfigVersionInvalidError';
  }
}

/**
 * A path in a change that names no file (`''`, `'/'`, `'./'`), starts with
 * `/` or contains `..`. Both stores throw it before the write, so no part of
 * the change is saved.
 */
export class ConfigPathInvalidError extends Error {
  constructor(readonly path: string) {
    super(`Invalid config path "${path}": a change path names one file, relative to the config root`);
    this.name = 'ConfigPathInvalidError';
  }
}

/** How fresh a git store read must be. `true` fetches; `'tip-proof'` fetches only when the remote tip moved. */
export type ConfigGitRefresh = boolean | 'tip-proof';

/** Options of {@link ConfigSource.readManifest}: the ones call sites pass today. */
export interface ConfigManifestReadOptions {
  /**
   * Both stores: a read that fails throws instead of answering null, so an
   * authorization read never mistakes an unreadable store for a blank project.
   */
  rethrowReadErrors?: boolean;
  /** Git store only. The volume store ignores it: its head is in Postgres, never stale. Refresh the mirror before the read. */
  forceRefresh?: ConfigGitRefresh;
  /** Git store only. The volume store ignores it: a head read on a memo hit is one query. Reuse this replica's last read while one `ls-remote` shows the same tip. */
  reuseAtTip?: boolean;
}

/** Options of {@link ConfigSource.readManifestAt}: the ones call sites pass today. */
export interface ConfigManifestAtOptions {
  /** Both stores: a version that does not exist throws instead of answering null. */
  strictRef?: boolean;
  /** Both stores. Default true. False returns the root file alone, imports unresolved: only for a caller degrading after a `ManifestImportError`. */
  resolveImports?: boolean;
  /** Git store only. The volume store ignores it: a version never changes. Refresh the mirror before the read. */
  forceRefresh?: ConfigGitRefresh;
}

/** A manifest in a legacy format (`kortix_version` 1 or 2, or `kortix.toml`), read as the latest shape. */
export interface ConfigManifestLegacy {
  from: 1 | 2;
  /** Path → the text a reader uses for it. */
  overlay: Record<string, string>;
  /** What the latest shape has no place for. */
  dropped: string[];
  /** The legacy files the first write deletes. */
  deletes: string[];
  /** Set when the legacy file could not be read at all. */
  error?: string;
}

/**
 * The manifest file at one version. The names are the ones the callers of
 * the git read use today, so a call site moves without a rename.
 */
export interface ConfigManifestFile {
  /** The candidate path that exists (`kortix.yaml` before `kortix.yml`); a legacy manifest can answer `kortix.toml`. */
  path: string;
  /** The text: the merged document when the manifest declares `imports:`, else the file itself. */
  content: string;
  /** The id of the root file's content. Git: its blob id. */
  sha: string;
  /** The candidate paths, normalized, in priority order. */
  candidatePaths: string[];
  /** The version id the file was read at (git: the commit sha). Null when the git store could not resolve it. */
  commit: string | null;
  /** The root file's own text. Equals `content` without imports. */
  rootContent: string;
  /** Set only when the manifest declares `imports:`. */
  imports?: ResolvedManifest;
  /** Set when the file is in a legacy format; `content` is then its conversion. */
  legacy?: ConfigManifestLegacy;
}

/** Reads a project's config. */
export interface ConfigSource {
  /**
   * The id of the newest version. Read at this id for a consistent view
   * across several reads.
   * Git: the default-branch tip in this replica's mirror. It can lag the
   * remote by the mirror refresh interval (`KORTIX_GIT_REFRESH_INTERVAL_MS`,
   * default 60 s). In a request that called `allowStaleMirrorReads`, the
   * mirror can be up to `KORTIX_GIT_VIEW_MAX_STALE_MS` old (default 5 min)
   * for a push that bypassed Kortix. A write through this API is visible at
   * once on the replica that wrote it. Volume: the head id in Postgres.
   * Throws when the store has no version yet.
   */
  head(): Promise<ConfigVersionId>;

  /**
   * One file's text at `at` (default: head).
   * Throws `ConfigVersionInvalidError` for an `at` this store cannot name,
   * `RepoFileNotFoundError` when the file does not exist at that version, and
   * another error when the read itself failed.
   */
  readFile(path: string, opts?: ConfigReadOptions): Promise<string>;

  /**
   * One file's exact bytes at `at` (default: head): the read for a file that
   * is not UTF-8 text (an image, a PDF). `readFile` replaces bytes that are
   * not valid UTF-8. Throws as `readFile`.
   */
  readFileBytes(path: string, opts?: ConfigReadOptions): Promise<Uint8Array>;

  /** Best-effort batch warmup; subsequent reads remain authoritative. */
  prefetchFiles(paths: readonly string[], opts?: { at?: ConfigVersionId }): Promise<void>;

  /**
   * Every file (no directories) at `at` (default: head), as repo-relative
   * paths in byte order. `prefix` names a directory: `agents` and `agents/`
   * list everything under `agents/`; a partial name matches nothing (`agent`
   * lists nothing); a file (`agents/a.md`) lists that one file. An empty list
   * when nothing is there. `size`: git answers null for a blob its partial
   * store has not fetched; the volume answers the size. Throws `ConfigVersionInvalidError`
   * for an `at` this store cannot name. `mode`: the volume answers the
   * permission bits its listing names (Platinum writes 0o644 for a file saved
   * without one) and leaves `mode` out where the listing names none; git
   * leaves it out.
   */
  readTree(opts?: ConfigReadOptions & { prefix?: string }): Promise<ConfigTreeEntry[]>;

  /**
   * The parsed manifest at head, with imports resolved. Null when the config
   * has no manifest, or when the read failed and `rethrowReadErrors` is not
   * set. A manifest that does not parse reads as the newest earlier version
   * that does, marked `fallback`; with none it throws `ManifestSyntaxError`.
   * A broken import throws `ManifestImportError`.
   *
   * The volume store differs from git:
   * - It falls back for EVERY kind of invalid head: a syntax error, a broken
   *   import, and a file over the size bound. Git falls back only on a syntax
   *   error and throws `ManifestImportError` for a broken import. With no
   *   version to fall back to, the volume throws what git throws for the
   *   cause: `ManifestSyntaxError` (with line and column) for a syntax error,
   *   `ManifestImportError` for an import, and `ManifestSyntaxError` for a
   *   file over the bound (repair mode, never the blank manifest).
   * - It falls back to the newest version that was valid while it was the
   *   head (`config_volumes.last_valid_version_id`), not to the newest valid
   *   version in the history. So: version 1 has a manifest, version 2 deletes
   *   it, version 3 is broken, and version 2 was never compiled while it was
   *   the head. The volume serves version 1 with `fallback`, where git stops
   *   at version 2 and goes to repair mode. Plan task P4.1 closes it: every
   *   version is compiled before it becomes the head.
   * - A read that waits for compiles waits 30 s in all, then fails as a read.
   */
  readManifest(opts?: ConfigManifestReadOptions): Promise<ParsedManifest | null>;

  /**
   * The manifest file at version `at`. There is no head default: a missing
   * `at` throws `ConfigVersionInvalidError`, like an `at` this store cannot
   * name. Null when no manifest exists at that version, or (without
   * `strictRef`) when the version does not exist. A broken import throws
   * `ManifestImportError`.
   */
  readManifestAt(at: ConfigVersionId, opts?: ConfigManifestAtOptions): Promise<ConfigManifestFile | null>;
}

/** One child of a folder (`ConfigRefReader.listFolder`): a file, or a folder with no size. */
export interface ConfigFolderEntry {
  path: string;
  type: 'file' | 'directory';
  size?: number;
}

/**
 * The reads of one config version, for a reader that names a git ref (a
 * branch, a commit) where {@link ConfigSource} takes only a version id. Get
 * one with `configReaderAt` (./index.ts): it picks the store once, and every
 * read is then at {@link version}.
 */
export interface ConfigRefReader {
  readonly store: 'git' | 'volume';
  /**
   * The version every read is at. Volume: a version id. Git: the ref as the
   * caller named it (a branch or a commit); undefined reads the default branch.
   */
  readonly version: string | undefined;
  /** One file's text. Throws `RepoFileNotFoundError` when it does not exist. */
  readFile(path: string): Promise<string>;
  /** One file's exact bytes. Throws as `readFile`. */
  readFileBytes(path: string): Promise<Uint8Array>;
  /** Every file (no folders), under `prefix` when given: `ConfigSource.readTree`. */
  listFiles(prefix?: string | null): Promise<ProjectFileEntry[]>;
  /** The children of one folder (the root for null), at most `limit`. */
  listFolder(path: string | null, opts?: { limit?: number }): Promise<ConfigFolderEntry[]>;
  /** Best-effort batch warmup (git); the volume has no batch read. */
  prefetchFiles(paths: readonly string[]): Promise<void>;
  /** The manifest file at {@link version}: `ConfigSource.readManifestAt`. */
  readManifestFile(opts?: ConfigManifestAtOptions): Promise<ConfigManifestFile | null>;
  /** The parsed manifest the workspace runs now (the head, with its fallback): `ConfigSource.readManifest`. */
  readServedManifest(opts?: ConfigManifestReadOptions): Promise<ParsedManifest | null>;
  /**
   * Git store only: the project with the git credential this reader's reads
   * use, resolved at most once per reader. A caller that runs its own git step
   * on the same repository (a mirror refresh) takes it here, so the credential
   * is not resolved a second time. The volume store has none.
   */
  readonly gitProject?: () => Promise<GitBackedProject>;
}

/** One version to save. */
export interface ConfigWrite {
  /** Files to write, whole. Each path names one file: see {@link ConfigPathInvalidError}. */
  files: ConfigChangeFile[];
  /** Repo-relative paths to remove, with the same rule as `files`. */
  removes: string[];
  /**
   * The head the writer read. The write saves only while the head is still
   * this version, and answers `head_moved` otherwise, also when another write
   * wins the race to save first.
   * Omitted, git: the change saves on the default-branch tip the writer
   * fetches. A concurrent push between that fetch and the push:
   * - throws the git error (`GitOperationError`, no retry) when the manifest
   *   does not declare `config_validator`;
   * - answers `head_moved` when it does: a validated write pushes with a lease
   *   on the tip it validated.
   */
  base?: ConfigVersionId;
  /**
   * Git: only `label` reaches the commit, as author and committer name. A
   * label with no letter and no digit commits as `Kortix` (git refuses a name
   * such as `' '` or `'.'`); `version.author` keeps the label as given.
   */
  author: ConfigAuthor;
  message: string;
}

/**
 * `applied` with the new version, or `head_moved`: the head is no longer the
 * version the write was checked against, and nothing was saved. Git answers
 * `head_moved` for a write with a `base`, and for a write without one on a
 * project whose manifest declares `config_validator` (see `ConfigWrite.base`).
 * The known exceptions are on {@link ConfigWriter.applyChange}.
 * `merge_pending` (the volume store only): Platinum said a merge job is about
 * to move the head.
 */
export type ConfigWriteResult = ConfigChangeApplied | { status: 'head_moved'; merge_pending?: true };

/** Saves config. */
export interface ConfigWriter {
  /**
   * Save `files` and `removes` as ONE new version on `base`, with `author`
   * and `message`, or answer `head_moved` and save nothing. The whole change
   * becomes visible at once or not at all. Any other failure throws.
   *
   * Who owns the checks around the save:
   * - Git (today's behavior, inside this call): the workspace validator runs
   *   when the manifest declares `config_validator` (it needs a request
   *   context) and throws `ManifestWriteRefusedError` on a refusal; after the
   *   push the write schedules the config publish and notifies sessions that
   *   the base moved. `version.created_at` is the API's clock when the push
   *   returned: reading the commit's own date would cost another git call.
   * - Volume (later): validation and the notify run above this seam, in
   *   `applyConfigChange`; the writer only saves.
   *
   * Throws `ConfigVersionInvalidError` for a `base` this store cannot name and
   * `ConfigPathInvalidError` for a bad path, both before any write.
   *
   * Known limits of a leased git push (`pushCommitWithRaceRecovery`):
   * - A push lands, git reports a transient failure, and another party pushes
   *   before the writer reads the remote tip: the answer is `head_moved`
   *   although the commit is in the branch history, and this write does not
   *   notify.
   * - A remote that answers "failed to update ref" with its tip unchanged is
   *   also reported as `head_moved`. A caller that retries on `head_moved`
   *   must bound its retries.
   */
  applyChange(write: ConfigWrite): Promise<ConfigWriteResult>;
}
