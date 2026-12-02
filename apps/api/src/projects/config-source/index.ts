/**
 * The one place that picks a project's config store. Every project uses git
 * today; the `config_volume` flag switch lands here and nowhere else. The
 * factories are synchronous and do no I/O: the store resolves what it needs
 * (git auth) on its first method call.
 */
import { type ConfigStoreProject, gitConfigSource, gitConfigWriter } from './git';
import type { ConfigSource, ConfigWriter } from './types';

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

/** The reader of this project's config store. */
export function configSourceFor(project: ConfigStoreProject): ConfigSource {
  return gitConfigSource(project);
}

/** The writer of this project's config store. */
export function configWriterFor(project: ConfigStoreProject): ConfigWriter {
  return gitConfigWriter(project);
}
