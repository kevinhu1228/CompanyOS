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
 * The writer: every project keeps the git writer (the volume write path is
 * plan task P4.1). A workspace served from its config volume that is then
 * written through git diverges: the write lands in git, and reads keep
 * serving the volume. A known limit until the write path lands.
 */
import { featureFlagDef, resolveFeatureFlag } from '../../feature-flags/registry';
import { projectFeatureFlagEnabled } from '../../feature-flags/for-project';
import { logger } from '../../lib/logger';
import { type ConfigStoreProject, gitConfigSource, gitConfigWriter } from './git';
import { ConfigVersionInvalidError, type ConfigSource, type ConfigWriter } from './types';
import { NO_VOLUME_HEAD, type NoVolumeHead, VOLUME_VERSION_ID, volumeConfigReader } from './volume';

export type { ConfigStoreProject } from './git';
export {
  ConfigPathInvalidError,
  ConfigVersionInvalidError,
  type ConfigGitRefresh,
  type ConfigManifestAtOptions,
  type ConfigManifestFile,
  type ConfigManifestLegacy,
  type ConfigManifestReadOptions,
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

/** The reader of this project's config store: see the header for the rule. */
export function configSourceFor(project: ConfigStoreProject): ConfigSource {
  const git = gitConfigSource(project);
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
