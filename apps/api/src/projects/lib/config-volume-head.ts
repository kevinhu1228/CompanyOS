import type { ParsedManifest } from '../trigger-types';
import { configSourceFor, configVolumeFlag, type ConfigStoreProject } from '../config-source';
import { readConfigHead } from '../config-volume';
import type { ConfigManifestReadOptions } from '../config-source/types';
import { ConfigVolumeNoManifestError, VOLUME_VERSION_ID } from '../config-source/volume';
import { configReferences, isConfigPath, isContentPath, type ConfigPathRules } from '../config-source/config-paths';
import { ConfigServedFromVolumeError } from '../manifest-io';

/**
 * The config volume head version id (`vc_…`) when the workspace is served
 * from its config volume, else null (git serves it). The one decision: the
 * write refusal (`volumeServedWriteRule`), the session pin, the config
 * releases (publish, the desired release, the new-version trigger) and the
 * box env all ask it, so they never disagree.
 *
 * Served from the volume: the flag `config_volume` resolves on AND the
 * workspace's `config_volumes` row holds a head that is a version id. A head
 * row that is not one (`VOLUME_VERSION_ID`) is not served: no reader is
 * handed an id the volume cannot read.
 *
 * Cost: the flag from the row's `metadata` (no query; a project without
 * `metadata` costs one flag query while the flag is available). Flag on: one
 * indexed read of the `config_volumes` row. Never a git call, never a
 * Platinum call.
 */
export async function servedConfigVolumeHead(project: Pick<ConfigStoreProject, 'projectId'> & { metadata?: unknown }): Promise<string | null> {
  if (!(await configVolumeFlag(project as ConfigStoreProject))) return null;
  const head = await readConfigHead(project.projectId);
  return head && VOLUME_VERSION_ID.test(head) ? head : null;
}

/**
 * The current manifest for a reader that decides access or governance (the
 * agent roster and grants, the triggers). On git, null is "no manifest", the
 * blank manifest, as before. A config volume version without a manifest
 * throws `ConfigVolumeNoManifestError`: the blank manifest grants every
 * secret, and a volume version must never read as it.
 *
 * Costs nothing more while the manifest is there. With none, the flag (no
 * query for a project that carries `metadata`) and, flag on, the store's
 * `head()` tell the two apart; flag off adds no git call. A volume read that
 * failed throws its own error, never this one.
 */
export async function readAccessManifest(
  project: ConfigStoreProject,
  opts?: ConfigManifestReadOptions,
): Promise<ParsedManifest | null> {
  const source = configSourceFor(project);
  const manifest = await source.readManifest(opts);
  if (manifest || !(await configVolumeFlag(project))) return manifest;
  const head = await source.head();
  if (!VOLUME_VERSION_ID.test(head)) return null;
  // Without `rethrowReadErrors` a failed read also answers null. Read again
  // strictly: a failure throws as itself, and only a version that holds no
  // manifest is reported as one.
  const strict = opts?.rethrowReadErrors ? null : await source.readManifest({ ...opts, rethrowReadErrors: true });
  if (strict) return strict;
  throw new ConfigVolumeNoManifestError(project.projectId, head);
}

/** Which paths of a write a workspace served from its config volume refuses. */
export interface VolumeServedWriteRule {
  projectId: string;
  /** The rules of the served manifest; null when it could not be read: then every path that is not content is config. */
  rules: ConfigPathRules | null;
}

/**
 * The rule for a write to `branch`, or null when the write lands whatever it
 * touches: `branch` is not the default branch, or git serves the workspace
 * (flag `config_volume` off, or no volume head). Until plan task P4 writes to
 * the volume, a config write to the default branch of a workspace served from
 * its volume would land in git while every reader serves the volume.
 *
 * Flag off costs the flag decision only: no query for a project that carries
 * `metadata`, one indexed read for one that does not, and no git call. Flag on
 * reads the volume head and the served manifest (for the paths it references).
 */
export async function volumeServedWriteRule(
  project: ConfigStoreProject,
  branch: string,
): Promise<VolumeServedWriteRule | null> {
  if (branch !== project.defaultBranch) return null;
  if (!(await servedConfigVolumeHead(project))) return null;
  const source = configSourceFor(project);
  const manifest = await source.readManifest({ rethrowReadErrors: true }).then(
    (read) => read,
    () => undefined,
  );
  if (manifest === undefined) return { projectId: project.projectId, rules: null };
  const references = manifest ? configReferences(manifest.raw, manifest.imports?.files.map((f) => f.path) ?? []) : null;
  return {
    projectId: project.projectId,
    rules: {
      manifestPath: project.manifestPath,
      ...(references ? { references: { files: references.files, folders: [...references.folders] } } : {}),
    },
  };
}

/** The paths of `paths` that `rule` refuses; none without a rule. */
export function refusedServedConfigPaths(rule: VolumeServedWriteRule | null, paths: readonly string[]): string[] {
  if (!rule) return [];
  return paths.filter((path) => (rule.rules ? isConfigPath(path, rule.rules) : !isContentPath(path)));
}

/** Throw `ConfigServedFromVolumeError` when `rule` refuses any of `paths`. */
export function assertNoServedConfigPaths(rule: VolumeServedWriteRule | null, paths: readonly string[]): void {
  const refused = refusedServedConfigPaths(rule, paths);
  if (rule && refused.length > 0) throw new ConfigServedFromVolumeError(rule.projectId, refused);
}

/**
 * Refuse a config write to the default branch of a workspace served from its
 * config volume (`ConfigServedFromVolumeError`, 409
 * `served_from_config_volume`). Session branches and paths that are not config
 * are unchanged.
 */
export async function assertConfigWriteAllowed(
  project: ConfigStoreProject,
  branch: string,
  paths: readonly string[],
): Promise<void> {
  if (paths.length === 0) return;
  assertNoServedConfigPaths(await volumeServedWriteRule(project, branch), paths);
}
