/**
 * The git half of the config import (Config Volume Plan P3.2): the config
 * paths at the default-branch tip, pinned to ONE commit, classified, checked
 * and sized before any content is read. The volume half is
 * `config-volume/import.ts`.
 *
 * `tip()` fetches the default branch once and pins its commit. It reads the
 * tree with modes and blob ids, resolves what every config reader needs
 * (`config-paths.ts`), and refuses ({@link ConfigImportRefusedError}) before
 * any content read when:
 * - a path a reader opens by name is a symlink or lies under one: a manifest
 *   name, a fixed folder, or a file or folder the manifest or a row of the
 *   workspace references. Git does not follow the symlink, a session's
 *   checkout does, so the import would drop what the session reads;
 * - the manifest, or the file the eval reader reads, does not parse, or the
 *   manifest's imports do not resolve;
 * - a path a reader needs lies under `memory/` or `apps/<slug>/`;
 * - the git store rejects a config path (`normalizeTreePath`);
 * - a config symlink does not lead to a regular file of the same commit;
 * - the release closure is over the release builder's bounds, or the agent
 *   set does not compile;
 * - the fetch of the config blobs fails, or a file or the tree is over the
 *   caps of plan decision D4 (sizes from one `git cat-file --batch-check`).
 *
 * No refusal holds file content. A file that does not parse is named with
 * its parser's error kind, line and column; a reader's reason keeps the files
 * it names and masks every quoted value.
 *
 * `read()` reads each file by the blob id `tip()` listed: a push after
 * `tip()` cannot change what it reads. A symlink to a file, inside a fixed
 * or referenced folder or as a root file, is read as that file's bytes and
 * mode.
 */
import { posix } from 'node:path';
import {
  legacyOpencodeConfigDir,
  manifestCandidatePaths,
  ManifestImportError,
  ManifestSyntaxError,
  parseLegacyToml,
  parseManifestText,
  parseYamlDocument,
  parseYamlText,
  readEvalSuites,
  YAML_TEXT_MAX_CHARS,
  type EvalSuiteDeclaration,
} from '@kortix/manifest-schema';
import { logger } from '../../lib/logger';
import { isObjectFetchTooLarge } from '../../shared/over-limit-memo';
import { mapWithConcurrency } from '../../shared/map-with-concurrency';
import { resolvePostmanSource } from '../../connectors/postman-source';
import { manifestEvalCandidates, resolveSuite } from '../evals/config';
import { isRepoFileNotFoundError, readManifestFromRepo, readRepoFile, resolveCommitSha } from '../git';
import { findLastGoodManifestCommit } from '../git/files';
import { ensureCommitTrees, ensureStoreObjects, isGitOperationError, normalizeTreePath, refreshMirror, runGitBuffer } from '../git/mirror';
import { blobSizes } from '../git/object-store';
import type { GitBackedProject } from '../git/types';
import { CompileAgentConfigError } from '../lib/compile-agent-config';
import { withProjectGitAuth } from '../lib/git';
import { parsesAsYaml } from '../manifest-io';
import {
  CONFIG_PATH_CLASSES,
  configPathClass,
  configReferences,
  fixedConfigPaths,
  isContentPath,
  referencePath,
  repositorySpecs,
  type ConfigPathClass,
} from './config-paths';
import { lazyGitProject, type AuthResolver, type ConfigStoreProject } from './git';

/** One config file's bytes at most (plan decision D4); equal to the store's own cap (`CONFIG_FILE_MAX_BYTES`). */
export const CONFIG_IMPORT_FILE_MAX_BYTES = 5 * 1024 * 1024;
/** One config tree's bytes at most (plan decision D4). */
export const CONFIG_IMPORT_TREE_MAX_BYTES = 100 * 1024 * 1024;
/** Links one symlink chain follows at most. */
const MAX_LINK_HOPS = 8;
/** Git file reads in flight per import. */
const READ_CONCURRENCY = 8;
/** Paths a refusal carries at most. */
const MAX_REFUSAL_PATHS = 200;

export type ConfigImportRefusal =
  | 'project_not_found'
  | 'config_import_no_repository'
  | 'config_volume_on'
  | 'config_import_use_script'
  | 'config_import_head_moved'
  | 'config_import_removes_unsupported'
  /** Refused by `importWorkspaceConfigFromGit` after `tip()`: the tip has no manifest (`tip().manifestPath` null). */
  | 'config_import_no_manifest'
  | 'config_import_manifest_invalid'
  | 'config_import_manifest_imports_unresolved'
  | 'config_import_agents_invalid'
  | 'config_import_content_conflict'
  | 'config_import_path_rejected'
  | 'config_import_symlink_unsupported'
  | 'config_import_closure_too_large'
  | 'config_import_busy'
  | 'config_import_fetch_failed'
  | 'config_import_file_too_large'
  | 'config_import_tree_too_large';

/** What a parser says about a file that does not parse: never text of the file. */
export interface ConfigImportParseError {
  format: 'yaml' | 'toml';
  /**
   * YAML: the `yaml` library's error code (`MISSING_CHAR`, `DUPLICATE_KEY`,
   * …), or `limit` for a file past a size or collection bound. TOML: the
   * parser's fixed description (`unfinished string`, …), `too_large`, or
   * `syntax`.
   */
  kind: string;
  line: number | null;
  column: number | null;
}

/** What a refusal names for the operator. No refusal holds file content. */
export interface ConfigImportRefusalDetail {
  /** The pinned commit, when the refusal came after `tip()` pinned it. */
  git_sha?: string;
  /** The newest earlier commit where the file that does not parse parses (`findLastGoodManifestCommit`); null when none exists. */
  last_good_commit?: string | null;
  /** The paths the refusal is about, sorted, at most {@link MAX_REFUSAL_PATHS}. */
  paths?: string[];
  /** The cap a size refusal names, in bytes. */
  limit_bytes?: number;
  /** Where and why a file does not parse (`config_import_manifest_invalid`). */
  parse_error?: ConfigImportParseError;
}

/** The import refused before it wrote anything. `status` is the HTTP status the route answers. */
export class ConfigImportRefusedError extends Error {
  constructor(
    readonly code: ConfigImportRefusal,
    readonly status: 404 | 409 | 413 | 502 | 503,
    message: string,
    readonly detail: ConfigImportRefusalDetail = {},
  ) {
    super(message);
    this.name = 'ConfigImportRefusedError';
  }
}

const refusalPaths = (paths: Iterable<string>) => [...paths].sort().slice(0, MAX_REFUSAL_PATHS);

/** One config file at the pinned commit, as `tip()` found it. */
export interface GitConfigFile {
  path: string;
  /** The blob read for it: its own, or for a symlink the blob of the file it leads to. */
  oid: string;
  size: number;
  mode: 0o644 | 0o755;
  class: ConfigPathClass;
  /** True when the path is a symlink to a file. */
  link: boolean;
}

export type ConfigClassCounts = Record<ConfigPathClass, number>;

export interface GitConfigTip {
  /** The pinned commit: the default-branch tip when `tip()` ran. */
  sha: string;
  /** Every config file at `sha`, sorted by path. */
  files: GitConfigFile[];
  /** The manifest file read at `sha`; null when the workspace has none. */
  manifestPath: string | null;
  bytes: number;
  classes: ConfigClassCounts;
  links: number;
  /** Config symlinks whose file lies under `memory/` or `apps/<slug>/`: workspace content saved as config (plan task P6.1 moves that content). */
  contentLinks: number;
  executables: number;
}

export interface GitConfigImportReader {
  tip(): Promise<GitConfigTip>;
  /** The exact bytes of every file of `tip`, in its order. */
  read(tip: GitConfigTip): Promise<Array<{ path: string; bytes: Uint8Array; mode: 0o644 | 0o755 }>>;
}

export interface GitConfigImportOptions {
  /** The `dockerfile_path` of each sandbox template row of the workspace. */
  templateDockerfiles?: readonly string[];
  resolveAuth?: AuthResolver;
  /** The tree cap in bytes; default {@link CONFIG_IMPORT_TREE_MAX_BYTES}. Tests lower it. */
  treeMaxBytes?: number;
}

/** One blob entry of a tree: its git mode (`100644`, `100755`, `120000`) and id. */
interface TreeEntry {
  mode: string;
  oid: string;
}

/** Every blob of the tree of `sha`, by path. A submodule (type `commit`) is not a file. */
async function treeEntries(repoPath: string, sha: string): Promise<Map<string, TreeEntry>> {
  await ensureCommitTrees(repoPath, [sha]);
  const { stdout } = await runGitBuffer(['ls-tree', '-r', '-z', '--full-tree', sha], repoPath, false, undefined, undefined, undefined, undefined, undefined, 256 * 1024 * 1024);
  const entries = new Map<string, TreeEntry>();
  for (const record of stdout.toString('utf8').split('\0')) {
    const match = /^(\d+) (\w+) ([0-9a-f]{40})\t([\s\S]+)$/.exec(record);
    if (match && match[2] === 'blob') entries.set(match[4]!, { mode: match[1]!, oid: match[3]! });
  }
  return entries;
}

/** A reader's reason, first line only, with every quoted or backticked value replaced by `…`: it keeps the files it names, never a value of one. */
function maskedReason(message: string): string {
  return (message.split('\n', 1)[0] ?? '').replace(/"(?:[^"\\]|\\.)*"|`[^`]*`/g, '…');
}

const succeeds = (parse: (text: string) => unknown) => (text: string) => {
  try {
    parse(text);
    return true;
  } catch {
    return false;
  }
};

/** A fixed description of smol-toml (`unfinished string`, `invalid escape: …`): lowercase words, no value. */
const TOML_DESCRIPTION = /^[a-z][a-z ,.:-]{0,99}$/;

/**
 * Why `text` does not parse, read as the format `path` names, as kind, line
 * and column: never text of the file. `aliases` as the YAML reader that
 * refused it (`parseManifestText` refuses an alias, `parseYamlText` does not).
 */
function parseErrorOf(path: string, text: string, aliases: boolean): ConfigImportParseError {
  if (path.endsWith('.toml')) {
    try {
      parseLegacyToml(text);
    } catch (err) {
      const { message, line, column } = err as { message?: unknown; line?: unknown; column?: unknown };
      // `parseLegacyToml` throws smol-toml's TomlError ("Invalid TOML document: <description>", then the lines
      // around the error), or a plain Error for text past the size bound of every manifest read.
      if (typeof line !== 'number' || typeof column !== 'number') return { format: 'toml', kind: 'too_large', line: null, column: null };
      const description = String(message).split('\n', 1)[0]!.replace(/^Invalid TOML document: /, '');
      return { format: 'toml', kind: TOML_DESCRIPTION.test(description) ? description : 'syntax', line, column };
    }
    return { format: 'toml', kind: 'syntax', line: null, column: null };
  }
  if (text.length > YAML_TEXT_MAX_CHARS) return { format: 'yaml', kind: 'limit', line: null, column: null };
  const [first] = parseYamlDocument(text, { aliases }).errors;
  const at = first?.linePos?.[0];
  // No document error: the reader refused the value past a size or collection bound.
  return { format: 'yaml', kind: first?.code ?? 'limit', line: at?.line ?? null, column: at?.col ?? null };
}

/** The refusal of a file a reader reads as the manifest and cannot parse: its path, its parse error, and the newest earlier commit where it parses (`parses`). */
async function manifestInvalid(
  project: GitBackedProject,
  sha: string,
  path: string,
  parseError: ConfigImportParseError,
  parses: (text: string) => boolean,
): Promise<ConfigImportRefusedError> {
  const lastGood = await findLastGoodManifestCommit(project, path, sha, parses);
  const where = parseError.line === null ? '' : ` at line ${parseError.line}, column ${parseError.column}`;
  return new ConfigImportRefusedError(
    'config_import_manifest_invalid',
    409,
    `${path} at ${sha} does not parse as ${parseError.format.toUpperCase()} (${parseError.kind}${where}). ${lastGood ? `It last parsed at ${lastGood}` : 'No earlier commit of it parses'}; fix the file in git, then import again.`,
    { git_sha: sha, last_good_commit: lastGood, paths: [path], parse_error: parseError },
  );
}

/** What the manifest at `sha` is: its path and merged document, or null when the workspace has none. Refuses one that does not read. */
async function manifestAt(project: GitBackedProject, sha: string) {
  const candidates = manifestCandidatePaths(project.manifestPath);
  let found: Awaited<ReturnType<typeof readManifestFromRepo>>;
  try {
    found = await readManifestFromRepo(project, candidates, sha, { strictRef: true });
  } catch (err) {
    if (!(err instanceof ManifestImportError)) throw err;
    throw new ConfigImportRefusedError(
      'config_import_manifest_imports_unresolved',
      409,
      `The manifest's imports do not resolve at ${sha} (${maskedReason(err.message)}). Fix the imports in git, then import again.`,
      { git_sha: sha },
    );
  }
  if (!found) return null;
  // A legacy root that does not parse (`kortix.toml`, or a `kortix_version` 1 or 2 YAML file): the conversion kept only the reason.
  if (found.legacy?.error) {
    const toml = found.path.endsWith('.toml');
    throw await manifestInvalid(project, sha, found.path, parseErrorOf(found.path, found.rootContent, false), toml ? succeeds(parseLegacyToml) : parsesAsYaml);
  }
  try {
    return { found, raw: parseManifestText(found.content) };
  } catch (err) {
    if (!(err instanceof ManifestSyntaxError)) throw err;
    throw await manifestInvalid(project, sha, found.path, parseErrorOf(found.path, found.content, false), parsesAsYaml);
  }
}

/**
 * The eval suites at `sha` as the eval reader declares them: the first of its
 * candidate files that exists (`manifestEvalCandidates`; the root
 * `kortix.yaml` by name, also when the manifest reader finds no manifest),
 * read with the parser its name matches. The eval reader reads a `.toml`
 * manifest as YAML; read as TOML it names the same files or more. Refuses a
 * candidate that does not parse.
 */
async function evalSuitesAt(project: GitBackedProject, sha: string): Promise<EvalSuiteDeclaration[]> {
  for (const path of manifestEvalCandidates(project)) {
    let text: string;
    try {
      text = await readRepoFile(project, path, sha);
    } catch (err) {
      if (isRepoFileNotFoundError(err)) continue;
      throw err;
    }
    const parse = path.endsWith('.toml') ? parseLegacyToml : parseYamlText;
    let parsed: unknown;
    try {
      parsed = parse(text);
    } catch {
      throw await manifestInvalid(project, sha, path, parseErrorOf(path, text, true), succeeds(parse));
    }
    return readEvalSuites((parsed as { evals?: unknown } | null | undefined)?.evals);
  }
  return [];
}

/** The files and folders the readers of the manifest and of the workspace's rows name at `sha`. */
async function referencesAt(
  project: GitBackedProject,
  sha: string,
  manifest: Awaited<ReturnType<typeof manifestAt>>,
  templateDockerfiles: readonly string[],
): Promise<{ files: Set<string>; folders: string[] }> {
  const { files, folders } = manifest
    ? configReferences(manifest.raw, manifest.found.imports?.files.map((f) => f.path) ?? [])
    : { files: new Set<string>(), folders: new Set<string>() };
  const file = (value: unknown) => {
    const path = referencePath(value);
    if (path) files.add(path);
  };
  const folder = (value: unknown) => {
    const path = referencePath(value);
    if (path) folders.add(path);
  };
  for (const path of templateDockerfiles) file(path);
  if (manifest?.found.legacy) {
    // The legacy conversion reads the OpenCode folder the root file names, and the files it lists as replaced.
    const root = manifest.found.path.endsWith('.toml') ? parseLegacyToml(manifest.found.rootContent) : parseYamlText(manifest.found.rootContent);
    folder(legacyOpencodeConfigDir(root));
    for (const path of manifest.found.legacy.deletes) file(path);
  }
  // The eval reader: each suite as the job planner resolves it (its `config:` file, then its repository task sources).
  for (const suite of await evalSuitesAt(project, sha)) {
    const resolved = await resolveSuite(project, sha, suite);
    file(resolved.configPath);
    for (const source of [...(resolved.config?.tasks ?? []), ...(resolved.config?.datasets ?? [])]) {
      if (!source.git_url) folder(source.path);
    }
  }
  if (manifest) {
    // A repository Postman spec: every file the Postman reader loads for it.
    for (const { provider, spec } of repositorySpecs(manifest.raw)) {
      if (provider === 'postman') for (const path of await postmanFiles(project, sha, spec)) file(path);
    }
  }
  return { files, folders: [...folders] };
}

/** The repository files `resolvePostmanSource` loads for `spec` at `sha`. A git failure other than "not found" propagates. */
async function postmanFiles(project: GitBackedProject, sha: string, spec: string): Promise<string[]> {
  const loaded: string[] = [];
  let failure: unknown = null;
  const load = async (source: string): Promise<string> => {
    const path = referencePath(source);
    if (!path) throw new Error(`${source} is not a repository path`);
    try {
      const text = await readRepoFile(project, path, sha);
      loaded.push(path);
      return text;
    } catch (err) {
      if (!isRepoFileNotFoundError(err)) failure ??= err;
      throw err;
    }
  };
  try {
    await resolvePostmanSource(spec, load);
  } catch {
    // A spec the Postman reader cannot use fails there the same way; the files it loaded are still kept.
  }
  if (failure) throw failure;
  return loaded;
}

/** The files the release builder lists for any agent at `sha`. Refuses past its bounds and for an agent set that does not compile. */
async function closureAt(project: GitBackedProject, repoPath: string, sha: string): Promise<Set<string>> {
  // Loaded on use: the builder pulls in the release machinery (tree threads, the archive store).
  const { agentReleaseClosure, ConfigArchiveTooLargeError, TreeJobBusyError, TreeJobTimeoutError } = await import('../../config-releases/builder');
  try {
    return new Set(await agentReleaseClosure(project, repoPath, sha));
  } catch (err) {
    if (err instanceof ConfigArchiveTooLargeError || isObjectFetchTooLarge(err)) {
      throw new ConfigImportRefusedError('config_import_closure_too_large', 413, `The files an agent release needs at ${sha} are over the release builder's bounds.`, { git_sha: sha });
    }
    if (err instanceof TreeJobBusyError || err instanceof TreeJobTimeoutError) {
      throw new ConfigImportRefusedError('config_import_busy', 503, `The release builder is busy; run the import again.`, { git_sha: sha });
    }
    if (err instanceof CompileAgentConfigError) {
      throw new ConfigImportRefusedError('config_import_agents_invalid', 409, `The agents of the manifest at ${sha} do not compile (${maskedReason(err.message)}).`, { git_sha: sha });
    }
    throw err;
  }
}

/** True when the git store and the volume accept `path` as it is (`normalizeTreePath`, the rule both use). */
function storePathOk(path: string): boolean {
  try {
    return normalizeTreePath(path) === path;
  } catch {
    return false;
  }
}

/** The text of each blob of `oids` (link targets: a few bytes each). */
async function readSmallBlobs(repoPath: string, oids: readonly string[]): Promise<Map<string, string>> {
  await ensureStoreObjects(repoPath, oids, { maxBytes: 1024 * 1024 });
  const out = new Map<string, string>();
  await mapWithConcurrency([...new Set(oids)], READ_CONCURRENCY, async (oid) => {
    const { stdout } = await runGitBuffer(['cat-file', 'blob', oid], repoPath, false, undefined, undefined, undefined, undefined, undefined, 64 * 1024);
    out.set(oid, stdout.toString('utf8'));
  });
  return out;
}

/** The first symlink on `path` (an ancestor folder, or the path itself) in `entries`; null when none is. */
function linkOnPath(entries: ReadonlyMap<string, TreeEntry>, path: string): string | null {
  const segments = path.split('/');
  for (let i = 1; i <= segments.length; i++) {
    const at = segments.slice(0, i).join('/');
    if (entries.get(at)?.mode === '120000') return at;
  }
  return null;
}

/**
 * Refuses when a path of `paths` (paths a reader opens by name) is a symlink
 * or lies under one. Git paths do not go through a symlink, so the tree holds
 * nothing under it; a session's checkout follows it (kortixd hands the path
 * to pi). The import would drop what the session reads.
 */
function refuseLinkedPaths(sha: string, entries: ReadonlyMap<string, TreeEntry>, paths: Iterable<string>): void {
  const through = new Map<string, string>();
  for (const path of paths) {
    const link = linkOnPath(entries, path);
    if (link) through.set(path, link);
  }
  if (!through.size) return;
  const named = refusalPaths(through.keys());
  const shown = named.slice(0, 5).map((path) => (through.get(path) === path ? `${path} (a symlink)` : `${path} (under the symlink ${through.get(path)})`));
  throw new ConfigImportRefusedError(
    'config_import_symlink_unsupported',
    409,
    `${through.size} path(s) a config reader opens by name at ${sha} are a symlink or lie under one, which git does not follow and a session's checkout does: ${shown.join(', ')}. Replace the symlink with the files in git, then import again.`,
    { git_sha: sha, paths: named },
  );
}

/** The file a config symlink leads to: its path and tree entry. */
interface LinkTarget {
  path: string;
  entry: TreeEntry;
}

/**
 * The regular file each symlink of `links` leads to, following a chain of at
 * most {@link MAX_LINK_HOPS} links; refuses a link to a folder, a dangling
 * link, a link out of the repository, and a loop.
 */
async function resolveLinks(repoPath: string, sha: string, entries: Map<string, TreeEntry>, links: readonly string[]): Promise<Map<string, LinkTarget>> {
  const targets = new Map<string, string>();
  const resolved = new Map<string, LinkTarget>();
  const bad: string[] = [];
  let pending = links.map((link) => ({ link, at: link, hops: 0 }));
  while (pending.length) {
    const unread = pending.map((p) => entries.get(p.at)!.oid).filter((oid) => !targets.has(oid));
    for (const [oid, text] of await readSmallBlobs(repoPath, unread)) targets.set(oid, text);
    const next: typeof pending = [];
    for (const p of pending) {
      const text = targets.get(entries.get(p.at)!.oid) ?? '';
      const to = posix.normalize(posix.join(posix.dirname(p.at), text));
      const target = entries.get(to);
      if (!text || text.startsWith('/') || to === '..' || to.startsWith('../') || to === '.' || !target || p.hops >= MAX_LINK_HOPS) bad.push(p.link);
      else if (target.mode === '120000') next.push({ link: p.link, at: to, hops: p.hops + 1 });
      else resolved.set(p.link, { path: to, entry: target });
    }
    pending = next;
  }
  if (bad.length) {
    throw new ConfigImportRefusedError(
      'config_import_symlink_unsupported',
      409,
      `${bad.length} config symlink(s) at ${sha} do not lead to a file of the same commit (a folder, a missing path, a path out of the repository, or a loop): ${refusalPaths(bad).slice(0, 5).join(', ')}`,
      { git_sha: sha, paths: refusalPaths(bad) },
    );
  }
  return resolved;
}

const emptyCounts = (): ConfigClassCounts => Object.fromEntries(CONFIG_PATH_CLASSES.map((c) => [c, 0])) as ConfigClassCounts;

export function gitConfigImportReader(project: ConfigStoreProject, opts: GitConfigImportOptions = {}): GitConfigImportReader {
  const git = lazyGitProject(project, opts.resolveAuth ?? withProjectGitAuth);
  return {
    async tip() {
      const authed = await git();
      // A forced refresh: the import copies the remote's tip, not this replica's last fetch.
      const sha = await resolveCommitSha(authed, undefined, true);
      const repoPath = await refreshMirror(authed, false, { freshRef: sha });
      const entries = await treeEntries(repoPath, sha);
      // Before the manifest read: a manifest under a symlinked folder reads as "no manifest" in git.
      refuseLinkedPaths(sha, entries, fixedConfigPaths(authed.manifestPath));
      const manifest = await manifestAt(authed, sha);
      const references = await referencesAt(authed, sha, manifest, opts.templateDockerfiles ?? []);
      refuseLinkedPaths(sha, entries, [...references.files, ...references.folders]);
      const closure = await closureAt(authed, repoPath, sha);
      const rules = { manifestPath: authed.manifestPath, references, closure };

      const picked: Array<{ path: string; entry: TreeEntry; class: ConfigPathClass }> = [];
      const conflicts: string[] = [];
      const rejected: string[] = [];
      for (const [path, entry] of entries) {
        const cls = configPathClass(path, rules);
        if (!cls) continue;
        if (isContentPath(path)) conflicts.push(path);
        else if (!storePathOk(path)) rejected.push(path);
        else picked.push({ path, entry, class: cls });
      }
      if (conflicts.length) {
        throw new ConfigImportRefusedError(
          'config_import_content_conflict',
          409,
          `${conflicts.length} file(s) a config reader needs at ${sha} lie under memory/ or apps/<slug>/, which stay workspace content: ${refusalPaths(conflicts).slice(0, 5).join(', ')}. Move them in git, then import again.`,
          { git_sha: sha, paths: refusalPaths(conflicts) },
        );
      }
      if (rejected.length) {
        throw new ConfigImportRefusedError(
          'config_import_path_rejected',
          409,
          `${rejected.length} config path(s) at ${sha} are not paths the config volume accepts (a ".." in a name): ${refusalPaths(rejected).slice(0, 5).join(', ')}. Rename them in git, then import again.`,
          { git_sha: sha, paths: refusalPaths(rejected) },
        );
      }
      const linked = await resolveLinks(repoPath, sha, entries, picked.filter((p) => p.entry.mode === '120000').map((p) => p.path));

      const sources = picked.map((p) => ({ ...p, source: linked.get(p.path)?.entry ?? p.entry }));
      const oids = [...new Set(sources.map((s) => s.source.oid))];
      const treeMax = opts.treeMaxBytes ?? CONFIG_IMPORT_TREE_MAX_BYTES;
      try {
        // The fetch stops past the cap; blobs the store already holds are counted below.
        await ensureStoreObjects(repoPath, oids, { maxBytes: treeMax });
      } catch (err) {
        if (isObjectFetchTooLarge(err)) {
          throw new ConfigImportRefusedError('config_import_tree_too_large', 413, `The config files at ${sha} are over the ${treeMax}-byte limit of one config tree.`, {
            git_sha: sha,
            limit_bytes: treeMax,
          });
        }
        logger.warn(`[config-import] fetching ${oids.length} config blobs of project ${authed.projectId} at ${sha} failed`, { error: err instanceof Error ? err.message : String(err) });
        throw new ConfigImportRefusedError('config_import_fetch_failed', 502, `The git store could not fetch the ${oids.length} config files at ${sha}; run the import again.`, { git_sha: sha });
      }
      const sizes = await blobSizes(repoPath, oids);
      const missing = sources.filter((s) => !sizes.has(s.source.oid)).map((s) => s.path);
      if (missing.length) {
        throw new ConfigImportRefusedError('config_import_fetch_failed', 502, `The git store holds no content for ${missing.length} config file(s) at ${sha} after the fetch; run the import again.`, {
          git_sha: sha,
          paths: refusalPaths(missing),
        });
      }
      const over = sources.filter((s) => sizes.get(s.source.oid)! > CONFIG_IMPORT_FILE_MAX_BYTES).map((s) => s.path);
      if (over.length) {
        throw new ConfigImportRefusedError(
          'config_import_file_too_large',
          413,
          `${over.length} config file(s) at ${sha} are over the ${CONFIG_IMPORT_FILE_MAX_BYTES}-byte limit of one config file: ${refusalPaths(over).slice(0, 5).join(', ')}`,
          { git_sha: sha, paths: refusalPaths(over), limit_bytes: CONFIG_IMPORT_FILE_MAX_BYTES },
        );
      }
      const bytes = sources.reduce((n, s) => n + sizes.get(s.source.oid)!, 0);
      if (bytes > treeMax) {
        throw new ConfigImportRefusedError('config_import_tree_too_large', 413, `The config files at ${sha} hold ${bytes} bytes, over the ${treeMax}-byte limit of one config tree.`, {
          git_sha: sha,
          limit_bytes: treeMax,
        });
      }

      const files: GitConfigFile[] = sources
        .map((s) => ({
          path: s.path,
          oid: s.source.oid,
          size: sizes.get(s.source.oid)!,
          mode: s.source.mode === '100755' ? (0o755 as const) : (0o644 as const),
          class: s.class,
          link: linked.has(s.path),
        }))
        .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
      const classes = emptyCounts();
      for (const f of files) classes[f.class] += 1;
      return {
        sha,
        files,
        manifestPath: manifest?.found.path ?? null,
        bytes,
        classes,
        links: files.filter((f) => f.link).length,
        contentLinks: [...linked.values()].filter((target) => isContentPath(target.path)).length,
        executables: files.filter((f) => f.mode === 0o755).length,
      };
    },
    async read(tip) {
      const authed = await git();
      const repoPath = await refreshMirror(authed, false, { freshRef: tip.sha });
      return mapWithConcurrency(tip.files, READ_CONCURRENCY, async (file) => {
        try {
          const { stdout } = await runGitBuffer(['cat-file', 'blob', file.oid], repoPath, false, undefined, undefined, undefined, undefined, undefined, CONFIG_IMPORT_FILE_MAX_BYTES + 1);
          if (stdout.byteLength !== file.size) throw new Error(`git read ${stdout.byteLength} bytes for ${file.path} at ${tip.sha}, not the ${file.size} it listed`);
          return { path: file.path, bytes: new Uint8Array(stdout), mode: file.mode };
        } catch (err) {
          if (isGitOperationError(err) && err.outputTooLarge) throw new Error(`The config file ${file.path} at ${tip.sha} is over ${CONFIG_IMPORT_FILE_MAX_BYTES} bytes`);
          throw err;
        }
      });
    },
  };
}
