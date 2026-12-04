/**
 * The agents and skills one version of a project's config declares, for the
 * agent and skill scope of a read at that version (`resourceDenierAtRef`).
 *
 * It reads the manifest alone, never a SKILL.md: the scope keys on agent names,
 * prompt files and skill folders, and a description is not one of them. It
 * reads a version as the head config is read (`loadProjectConfig`,
 * `readManifest`): a root that is not YAML reads as the newest earlier version
 * whose root is, and every Kortix skill the version does not name is listed. A
 * root whose imports fail declares its own entries, and those of the newest
 * earlier version whose imports resolve.
 */
import { isManifestSyntaxError, ManifestImportError } from '@kortix/manifest-schema';
import type { GitBackedProject } from '../git';
import { resolveCommitSha } from '../git';
import { declaredPromptFile, declaredSkillFiles, kortixSkillsBesides } from '../git/config';
import { extractAgents } from '../agents';
import { configSourceFor, type ConfigManifestFile, type ConfigSource } from '../config-source';
import { VOLUME_VERSION_ID } from '../config-source/volume';
import { findConfigVolume, listConfigVersions } from '../config-volume';
import { lastGoodManifestCommit, lastResolvedManifestCommit, parsedManifestFromFile, parsesAsYaml } from '../manifest-io';
import { sessionReadRef } from './session-read-ref';

/** What the scope reads from a config: each agent's name and prompt file, each skill's name and SKILL.md. */
export type DeclaredResources = {
  agents?: ReadonlyArray<{ name: string; path?: string | null }>;
  skills?: ReadonlyArray<{ name: string; path: string }>;
};

/** How many earlier config volume versions one walk reads at most: the git walk reads at most 20 versions of the file (`findLastGoodManifestCommit`). */
const LAST_GOOD_VOLUME_VERSIONS = 20;

/** How one config store finds the newest version before `at` that a broken version reads as, or null. */
interface EarlierVersions {
  /** The newest version whose root manifest (at `path`) is YAML. */
  yamlRoot(at: string, path: string): Promise<string | null>;
  /** The newest version whose root manifest (at `path`) is YAML and whose imports resolve. */
  resolved(at: string, path: string): Promise<string | null>;
}

/** A manifest read at one version. `resolved` is false when its imports failed and `found` is the root file alone. */
interface ManifestAt {
  found: ConfigManifestFile;
  resolved: boolean;
}

/**
 * The resources the manifest at `ref` declares, with their files, and the
 * Kortix skills it does not name (`withKortixSkills`). A config volume
 * version (`vc_…`) reads that version. Any other ref is a git ref, resolved
 * to its commit first: a session id reads its branch, or its base when the
 * branch is not pushed yet. `git` resolves the project's git access once for
 * every ref of one request.
 */
export async function declaredResourcesAt(
  row: Parameters<typeof configSourceFor>[0],
  ref: string,
  git: () => Promise<GitBackedProject>,
): Promise<DeclaredResources> {
  let declared: DeclaredResources;
  if (VOLUME_VERSION_ID.test(ref)) {
    const source = configSourceFor(row);
    declared = await resourcesAt(source, ref, {
      yamlRoot: (at) =>
        lastVolumeVersion(row.projectId, at, async (version) => {
          const root = await source.readManifestAt(version, { strictRef: true, resolveImports: false });
          return root && parsesAsYaml(root.content);
        }),
      resolved: (at) => lastVolumeVersion(row.projectId, at, (version) => volumeReadsWhole(source, version)),
    });
  } else {
    const authed = await git();
    const sha = await resolveCommitSha(authed, await sessionReadRef(authed, ref));
    declared = await resourcesAt(configSourceFor(authed), sha, {
      yamlRoot: (at, path) => lastGoodManifestCommit(authed, path, at),
      resolved: (at, path) => lastResolvedManifestCommit(authed, path, at),
    });
  }
  const skills = declared.skills ?? [];
  return { agents: declared.agents ?? [], skills: [...skills, ...kortixSkillsBesides(skills)] };
}

/**
 * The resources the manifest at version `at` declares. A root that is not
 * YAML reads as the newest earlier version whose root is (`earlier.yamlRoot`),
 * as `readManifest` reads a head that is not YAML. With no such version, or
 * when that read fails, the version declares nothing.
 */
async function resourcesAt(source: ConfigSource, at: string, earlier: EarlierVersions): Promise<DeclaredResources> {
  const read = await manifestAt(source, at);
  if (!read) return {};
  const declared = manifestResources(read.found);
  if (declared) return withImports(source, at, read, declared, earlier);
  const good = await earlier.yamlRoot(at, read.found.path).catch(() => null);
  if (!good) return {};
  const goodRead = await manifestAt(source, good).catch(() => null);
  const goodDeclared = goodRead && manifestResources(goodRead.found);
  return goodRead && goodDeclared ? withImports(source, good, goodRead, goodDeclared, earlier) : {};
}

/**
 * `declared`, read at `at`. When the imports at `at` fail, the root names only
 * its own agents and skills: the version also declares those of the newest
 * earlier version whose imports resolve (`earlier.resolved`), so the files of
 * an imported agent or skill stay in the scope there.
 */
async function withImports(
  source: ConfigSource,
  at: string,
  read: ManifestAt,
  declared: DeclaredResources,
  earlier: EarlierVersions,
): Promise<DeclaredResources> {
  if (read.resolved) return declared;
  const good = await earlier.resolved(at, read.found.path).catch(() => null);
  const goodRead = good ? await manifestAt(source, good).catch(() => null) : null;
  const resolved = goodRead?.resolved ? manifestResources(goodRead.found) : null;
  if (!resolved) return declared;
  return {
    agents: [...(declared.agents ?? []), ...(resolved.agents ?? [])],
    skills: [...(declared.skills ?? []), ...(resolved.skills ?? [])],
  };
}

/**
 * The manifest file at version `at`. A version whose `imports:` do not
 * resolve (a missing file, a file that is not YAML) reads its root file
 * alone, as the head config does (`readProjectManifest`). Any other failure
 * throws.
 */
async function manifestAt(source: ConfigSource, at: string): Promise<ManifestAt | null> {
  try {
    const found = await source.readManifestAt(at, { strictRef: true });
    return found && { found, resolved: true };
  } catch (err) {
    if (!(err instanceof ManifestImportError)) throw err;
    const found = await source.readManifestAt(at, { strictRef: true, resolveImports: false });
    return found && { found, resolved: false };
  }
}

/**
 * The newest config volume version before `at` that passes `isGood`, as the
 * git walk finds a commit (`findLastGoodManifestCommit`): it stops at a
 * version with no manifest (`isGood` answers null), and reads at most
 * {@link LAST_GOOD_VOLUME_VERSIONS} versions.
 */
async function lastVolumeVersion(
  projectId: string,
  at: string,
  isGood: (version: string) => Promise<boolean | null>,
): Promise<string | null> {
  const cv = await findConfigVolume(projectId);
  if (!cv) return null;
  for (const version of await listConfigVersions(cv, { before: at, limit: LAST_GOOD_VOLUME_VERSIONS })) {
    const good = await isGood(version.id);
    if (good === null) return null;
    if (good) return version.id;
  }
  return null;
}

/** Whether the manifest at config volume version `at` reads whole: a YAML root with its imports resolved. Null when the version has none. */
async function volumeReadsWhole(source: ConfigSource, at: string): Promise<boolean | null> {
  try {
    const found = await source.readManifestAt(at, { strictRef: true });
    return found && parsesAsYaml(found.content);
  } catch (err) {
    // A version that does not compile: its imports fail, or its root does not parse.
    if (err instanceof ManifestImportError || isManifestSyntaxError(err)) return false;
    throw err;
  }
}

/** The agents and skills one manifest file declares, or null for a root that is not YAML. */
function manifestResources(found: ConfigManifestFile): DeclaredResources | null {
  let parsed: ReturnType<typeof parsedManifestFromFile>;
  try {
    parsed = parsedManifestFromFile(found);
  } catch (err) {
    if (!isManifestSyntaxError(err)) throw err;
    return null;
  }
  // The merged document when the root declares `imports:`, as the head config reads it.
  const raw = found.imports?.raw ?? parsed.raw;
  return {
    agents: extractAgents({ ...parsed, raw }).specs.map((spec) => ({ name: spec.name, path: declaredPromptFile(raw, spec.name) ?? spec.path })),
    skills: declaredSkillFiles(raw),
  };
}
