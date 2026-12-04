/**
 * The one place that picks a project's config store; the `config_volume`
 * flag switch lands here and nowhere else. The factories are synchronous and
 * do no I/O: the store resolves what it needs on its first method call.
 *
 * The reader. A read with a version id (`at`) goes to the store that made
 * the id, whatever the flag says:
 * - a Platinum commit id (`VOLUME_VERSION_ID`, `vc_…`) reads the config
 *   volume. A flag turned off again keeps every session and release pinned
 *   to a volume version working. A workspace with no config volume head
 *   refuses it (`ConfigVersionInvalidError`; `readManifestAt` answers null
 *   unless `strictRef`), never git.
 * - any other id (a 40-hex commit sha; the git store refuses a branch or tag
 *   name) reads git. Every pin made before the flag (sessions, releases,
 *   eval tasks, file route refs) is a git sha and keeps reading git when the
 *   flag turns on.
 * This rule holds while git exists, until plan task P9 removes it.
 *
 * A read with no `at` (and `head()`, `readManifest`) is served from the
 * config volume when BOTH hold:
 * - the flag `config_volume` resolves on for it;
 * - the workspace has a `config_volumes` row with a head.
 * Otherwise git serves, exactly as before. The second condition exists for
 * the switch `KORTIX_CONFIG_VOLUMES=on`: it turns the flag on for every
 * workspace, and a workspace that was not imported yet keeps reading git
 * (with one warning per workspace per replica).
 *
 * `prefetchFiles` runs the git warmup when the reads it warms go to git (a
 * git `at`; no `at` and the flag off; no `at`, the flag on and no volume
 * head), and nothing when they go to the volume (no batch read there).
 *
 * A reader that names a git ref (a branch, a short sha) gets `configReaderAt`:
 * the same rule, decided once per reader, with a branch name read as no `at`.
 *
 * The flag is decided on the first read with no `at` and kept for the store's
 * lifetime (a store is made for one request):
 * - a project that carries `metadata` (a `ProjectRow`): `resolveFeatureFlag`,
 *   no query, so a flag-off row runs the same SQL as the git store alone;
 * - any other form (a bare `GitBackedProject`, a row without `metadata`): one
 *   query (`projectFeatureFlagEnabled`), once per store, and none while the
 *   flag is unavailable (no Platinum key, or the kill switch `off`).
 * The volume head is read per call, never pinned: a caller that wants one
 * view reads `head()` and passes `at`.
 *
 * The flag comes from the project row a request read at its start. A flag
 * flip inside one request is not seen: its save can land in the store that
 * stopped serving. Flips are operator-only, so this is accepted.
 *
 * The writer: `configWriterFor` is the git writer for every project. The one
 * write path is `applyConfigChange` (./apply-change.ts): it picks the store by
 * the read rule above, runs the merge's checks on either store, and saves a
 * volume version or a git commit.
 * The API config writers save through it on a workspace served from its
 * config volume (P4.2, `projects/lib/config-save.ts`). A write through
 * `configWriterFor` there is refused (409 `served_from_config_volume`):
 * it would land in git, where no read looks.
 */
import { featureFlagDef, resolveFeatureFlag } from '../../feature-flags/registry';
import { projectFeatureFlagEnabled } from '../../feature-flags/for-project';
import { logger } from '../../lib/logger';
import type { GitBackedProject } from '../git/types';
import { withProjectGitAuth } from '../lib/git';
import type { ProjectRow } from '../lib/serializers';
import { type ConfigStoreProject, gitConfigSource, gitConfigWriter, gitRefReader, lazyGitProject } from './git';
import {
  ConfigVersionInvalidError,
  type ConfigFolderEntry,
  type ConfigRefReader,
  type ConfigSource,
  type ConfigTreeEntry,
  type ConfigWriter,
} from './types';
import { NO_VOLUME_HEAD, type NoVolumeHead, VOLUME_VERSION_ID, servableVolumeHead, volumeConfigReader } from './volume';
import { readConfigHead } from '../config-volume/index';

export type { ConfigStoreProject } from './git';
export {
  CONFIG_VOLUME_UNAVAILABLE_CODE,
  ConfigVolumeUnavailableError,
  configVolumeUnavailableBody,
  rethrowConfigVolumeUnavailable,
  volumeReadUnavailable,
} from './volume';
export {
  ConfigPathInvalidError,
  ConfigVersionInvalidError,
  type ConfigFolderEntry,
  type ConfigGitRefresh,
  type ConfigManifestAtOptions,
  type ConfigRefReader,
  type ConfigManifestFile,
  type ConfigManifestLegacy,
  type ConfigManifestReadOptions,
  type ConfigReadOptions,
  type ConfigSource,
  type ConfigWrite,
  type ConfigWriteResult,
  type ConfigWriter,
} from './types';

/**
 * Whether the `config_volume` flag is on for `project`: see the header for the
 * cost of each project form. The one rule: the selector and the agent config
 * compile (`compile-agent-config.ts`) both call it.
 */
export async function configVolumeFlag(project: ConfigStoreProject): Promise<boolean> {
  if ('metadata' in project) return resolveFeatureFlag(project.metadata, 'config_volume');
  if (!featureFlagDef('config_volume').available()) return false;
  return projectFeatureFlagEnabled(project.projectId, 'config_volume');
}

const NO_HEAD_WARNED_MAX = 10_000;
// replica-local: workspaces this replica warned about (flag on, no config
// volume head), so each is logged once. Cleared when it reaches 10,000.
const noHeadWarned = new Set<string>();

function warnNoVolumeHead(projectId: string): void {
  if (noHeadWarned.has(projectId)) return;
  if (noHeadWarned.size >= NO_HEAD_WARNED_MAX) noHeadWarned.clear();
  noHeadWarned.add(projectId);
  logger.warn(`[config-source] the config_volume flag is on for project ${projectId}, but its config volume has no head: reading git`);
}

/** For tests: forget the workspaces this replica warned about. */
export function resetConfigSourceWarnings(): void {
  noHeadWarned.clear();
}

/** Git reads with the project as given: the git store resolves the credential itself (`ensureMirrorAccess`). */
const readAsGiven = async (row: ProjectRow): Promise<GitBackedProject> => row as unknown as GitBackedProject;

/**
 * The reader of this project's config store: see the header for the rule.
 * `gitAuth` for a row without a git credential when git serves: `lazy`
 * (default) resolves it (`withProjectGitAuth`) on the first read; `none` reads
 * with the project as given, as a caller that passed it to the git readers.
 */
export function configSourceFor(project: ConfigStoreProject, opts: { gitAuth?: 'lazy' | 'none' } = {}): ConfigSource {
  const git = gitConfigSource(project, opts.gitAuth === 'none' ? readAsGiven : withProjectGitAuth);
  const volume = volumeConfigReader({ projectId: project.projectId, manifestPath: project.manifestPath ?? null });
  let flag: Promise<boolean> | undefined;
  /** The flag, decided once per store. A failed lookup is not kept: the next call asks again. */
  const flagOn = () => {
    flag ??= configVolumeFlag(project).catch((err: unknown) => {
      flag = undefined;
      throw err;
    });
    return flag;
  };
  /** The volume's answer, or git's when the workspace has no config volume head. */
  async function served<T>(on: boolean, viaVolume: () => Promise<T | NoVolumeHead>, viaGit: () => Promise<T>): Promise<T> {
    if (!on) return viaGit();
    const got = await viaVolume();
    if (got !== NO_VOLUME_HEAD) return got;
    warnNoVolumeHead(project.projectId);
    return viaGit();
  }
  /** A read with no config volume head behind a volume version id: refused, never sent to git. */
  const noVolume = (at: string): never => {
    throw new ConfigVersionInvalidError(at, 'this workspace has no config volume');
  };
  /** A read at `at`: the store the id names; with no `at`, the flag and the head decide. */
  async function routed<T>(
    at: string | undefined,
    viaVolume: () => Promise<T | NoVolumeHead>,
    viaGit: () => Promise<T>,
    absent: (at: string) => T = noVolume,
  ): Promise<T> {
    if (at === undefined) return served(await flagOn(), viaVolume, viaGit);
    if (!VOLUME_VERSION_ID.test(at)) return viaGit();
    const got = await viaVolume();
    return got === NO_VOLUME_HEAD ? absent(at) : got;
  }
  return {
    head: async () => served(await flagOn(), () => volume.head(), () => git.head()),
    readFile: async (path, opts) => routed(opts?.at, () => volume.readFile(path, opts), () => git.readFile(path, opts)),
    readFileBytes: async (path, opts) => routed(opts?.at, () => volume.readFileBytes(path, opts), () => git.readFileBytes(path, opts)),
    readTree: async (opts) => routed(opts?.at, () => volume.readTree(opts), () => git.readTree(opts)),
    /** The git warmup when the reads it warms go to git (see the header). Never fails for the flag or the head lookup. */
    prefetchFiles: async (paths, opts) => {
      const at = opts?.at;
      if (at !== undefined) {
        if (!VOLUME_VERSION_ID.test(at)) await git.prefetchFiles(paths, opts);
        return;
      }
      const on = await flagOn().catch(() => null);
      if (on === null) return;
      if (on && (await volume.head().catch(() => null)) !== NO_VOLUME_HEAD) return;
      await git.prefetchFiles(paths, opts);
    },
    readManifest: async (opts) => {
      let on: boolean;
      try {
        on = await flagOn();
      } catch (err) {
        // A flag lookup that failed is a read that failed: the git read's rule (manifest-io.ts).
        if (opts?.rethrowReadErrors) throw err;
        return null;
      }
      return served(on, () => volume.readManifest(opts), () => git.readManifest(opts));
    },
    readManifestAt: async (at, opts) => {
      // Neither store reads a manifest at no version: refused before any I/O.
      if (at === undefined) throw new ConfigVersionInvalidError('', 'readManifestAt needs a version');
      // An unknown version is absent unless strictRef, as on both stores.
      const absent = (version: string) => (opts?.strictRef ? noVolume(version) : null);
      return routed(at, () => volume.readManifestAt(at, opts), () => git.readManifestAt(at, opts), absent);
    },
  };
}

/**
 * The config volume head that serves `project` (the rule of a read with no
 * `at` above), or null when git serves it. No git call: the flag, then, flag
 * on, the `config_volumes` row (one query, `readConfigHead`). A head that is
 * no volume version id serves nothing (`servableVolumeHead`).
 */
async function servedVolumeHead(project: ConfigStoreProject): Promise<string | null> {
  if (!(await configVolumeFlag(project))) return null;
  const head = servableVolumeHead(await readConfigHead(project.projectId));
  if (head) return head;
  warnNoVolumeHead(project.projectId);
  return null;
}

/**
 * Whether a read at `ref` names a git commit: 7 to 40 lowercase hex that is
 * not the default branch. A default branch named like a commit id is a
 * branch, so a read at it follows the store rule of a branch, as a read with
 * no ref does. The file routes (`fileStoreFor`) use the same rule.
 */
export function namesGitCommit(ref: string, defaultBranch: string | null | undefined): boolean {
  return ref !== defaultBranch && /^[0-9a-f]{7,40}$/.test(ref);
}

/** The reads of `source` at volume version `at`. */
function volumeRefReader(source: ConfigSource, at: string): ConfigRefReader {
  const asFiles = (entries: ConfigTreeEntry[]) => entries.map(({ path, size }) => ({ path, type: 'file' as const, size }));
  return {
    store: 'volume',
    version: at,
    readFile: (path) => source.readFile(path, { at }),
    readFileBytes: (path) => source.readFileBytes(path, { at }),
    listFiles: async (prefix) => asFiles(await source.readTree({ at, ...(prefix ? { prefix } : {}) })),
    listFolder: async (path, opts) => {
      const folder = (path ?? '').replace(/^\/+|\/+$/g, '');
      const tree = await source.readTree({ at, ...(folder ? { prefix: folder } : {}) });
      const children = new Map<string, ConfigFolderEntry>();
      for (const entry of tree) {
        const rest = folder ? entry.path.slice(folder.length + 1) : entry.path;
        const slash = rest.indexOf('/');
        const child = slash < 0 ? entry.path : `${folder ? `${folder}/` : ''}${rest.slice(0, slash)}`;
        if (children.has(child)) continue;
        children.set(child, slash < 0 ? { path: child, type: 'file', ...(entry.size !== null ? { size: entry.size } : {}) } : { path: child, type: 'directory' });
      }
      return [...children.values()].slice(0, opts?.limit ?? children.size);
    },
    prefetchFiles: async () => {},
    readManifestFile: (opts) => source.readManifestAt(at, opts),
    readServedManifest: (opts) => source.readManifest(opts),
  };
}

/**
 * The reader of one config version for a read at a git ref. The store is
 * picked once, by the rule of {@link configSourceFor}:
 * - a volume version id (`vc_…`): the config volume at it;
 * - a git commit id (7 to 40 hex, {@link namesGitCommit}): git at it;
 * - no `ref`, or a branch name (the default branch too, whatever its name):
 *   the config volume head when the workspace is served from its config
 *   volume, else git at `ref`. A branch of a workspace served from its
 *   volume reads the volume head: its sessions and its default branch both
 *   start from it.
 * Git reads pass `ref` unchanged (undefined stays undefined), so a workspace
 * that git serves runs the same git processes as the git functions.
 *
 * `gitAuth`, for a row without a git credential when git is picked:
 * - `lazy` (default): the first git read resolves it, as `configSourceFor`;
 * - `eager`: resolve it now (`withProjectGitAuth`), so its error (a
 *   disconnected repository) throws here, where the caller resolved it before;
 * - `none`: read with the project as given: the git store resolves the
 *   credential itself (`ensureMirrorAccess`), as for a caller that passed the
 *   project to the git readers.
 */
export async function configReaderAt(
  project: ConfigStoreProject,
  ref?: string | null,
  opts: { gitAuth?: 'lazy' | 'eager' | 'none' } = {},
): Promise<ConfigRefReader> {
  const at = ref ?? undefined;
  if (at !== undefined && VOLUME_VERSION_ID.test(at)) return volumeRefReader(configSourceFor(project), at);
  if (at === undefined || !namesGitCommit(at, project.defaultBranch)) {
    const head = await servedVolumeHead(project);
    if (head) return volumeRefReader(configSourceFor(project), head);
  }
  if (opts.gitAuth === 'none') return gitRefReader(project, at, readAsGiven);
  return gitRefReader(opts.gitAuth === 'eager' ? await lazyGitProject(project, withProjectGitAuth)() : project, at);
}

/** The writer of this project's config store. */
export function configWriterFor(project: ConfigStoreProject): ConfigWriter {
  return gitConfigWriter(project);
}
export {
  CONFIG_PATH_CLASSES,
  NO_CONFIG_REFERENCES,
  configPathClass,
  configReferences,
  isConfigPath,
  isContentPath,
  type ConfigPathClass,
  type ConfigPathRules,
  type ConfigReferences,
} from './config-paths';
export {
  CONFIG_IMPORT_FILE_MAX_BYTES,
  CONFIG_IMPORT_TREE_MAX_BYTES,
  ConfigImportRefusedError,
  gitConfigImportReader,
  type ConfigClassCounts,
  type ConfigImportParseError,
  type ConfigImportRefusal,
  type ConfigImportRefusalDetail,
  type GitConfigFile,
  type GitConfigImportOptions,
  type GitConfigImportReader,
  type GitConfigTip,
} from './git-import';
