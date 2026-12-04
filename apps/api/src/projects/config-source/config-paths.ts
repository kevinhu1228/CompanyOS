/**
 * What a config path is (Config Volume Plan P3.2): the files of a workspace
 * repository that move to its config volume. Every other file is workspace
 * content, which plan task P6.1 moves to the Drive.
 *
 * The rule: a path a config reader needs is a config path. Each path has one
 * class ({@link ConfigPathClass}), matched case-sensitively from the
 * repository root (git paths are case-sensitive, and so is every reader):
 *
 * - `manifest`: the manifest names of the `manifest_path` stem (`.yaml`,
 *   `.yml`, legacy `.toml`), and the root `kortix.yaml` / `kortix.yml`, which
 *   the eval reader reads by name (`evals/config.ts` `readManifestEvals`).
 * - `convention`: the root `AGENTS.md` and `CLAUDE.md`, and every file under
 *   the fixed folders `agents/`, `skills/`, `workflows/`, `tools/`, `evals/`,
 *   `prompts/`, `commands/`, `connectors/`, `triggers/` and the legacy harness
 *   folders `harnesses/opencode/` and `.kortix/opencode/`.
 * - `reference`: a file, or every file under a folder, that the manifest or
 *   a row of the workspace names ({@link ConfigReferences}). The git half of
 *   the import (`git-import.ts`) collects them with each reader's own
 *   resolver: the merged manifest (imports, `prompt_file`, skill folders,
 *   tool modules, environment `dockerfile`, connector `spec`), the eval
 *   suites (`resolveSuite`), the legacy conversion (`config_dir`, the files
 *   it reads), a Postman `spec` (`resolvePostmanSource`) and the sandbox
 *   template rows (`dockerfile_path`).
 * - `closure`: a file the release builder lists for an agent of the manifest
 *   (`agentReleaseFiles`, `repo-agent` scope, every agent): a tool module's
 *   imports, the module-resolution files from its folder up to the root, a
 *   local pi package, and every path a skill's text files link to.
 *
 * `memory/` (agent memory) and `apps/<slug>/` (app source) are content. A
 * path there that has a class above is not dropped: {@link isContentPath}
 * names it, and the import refuses the workspace.
 */
const CONFIG_FOLDERS = [
  'agents/',
  'skills/',
  'workflows/',
  'tools/',
  'evals/',
  'prompts/',
  'commands/',
  'connectors/',
  'triggers/',
  'harnesses/opencode/',
  '.kortix/opencode/',
];

const ROOT_FILES = new Set(['AGENTS.md', 'CLAUDE.md']);

/** Why a path is config. */
export type ConfigPathClass = 'manifest' | 'convention' | 'reference' | 'closure';

export const CONFIG_PATH_CLASSES: readonly ConfigPathClass[] = ['manifest', 'convention', 'reference', 'closure'];

/** Files and folders the manifest (or a row of the workspace) names, as repository-relative paths. */
export interface ConfigReferences {
  files: ReadonlySet<string>;
  /** Folder paths with no trailing slash: every file under one is config. */
  folders: readonly string[];
}

export const NO_CONFIG_REFERENCES: ConfigReferences = { files: new Set(), folders: [] };

export interface ConfigPathRules {
  /** The project's `manifest_path` (default `kortix.yaml`). */
  manifestPath?: string | null;
  references?: ConfigReferences;
  /** The files the release builder lists for any agent (`agentReleaseFiles`). */
  closure?: ReadonlySet<string>;
}

/**
 * The repository-relative form of `path`: leading `/` and `./` removed.
 * Null for a path that names no file (`''`, `'/'`) or climbs (`..`).
 */
function relative(path: string): string | null {
  const trimmed = path.replace(/^(?:\.?\/)+/, '');
  if (!trimmed || trimmed.endsWith('/')) return null;
  if (trimmed.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')) return null;
  return trimmed;
}

/** The manifest names: `<stem>.yaml`, `<stem>.yml`, `<stem>.toml` of `manifestPath`, and the root `kortix.yaml` / `kortix.yml`. */
function manifestNames(manifestPath: string | null | undefined): string[] {
  const stem = (relative(manifestPath?.trim() || 'kortix.yaml') ?? 'kortix.yaml').replace(/\.(toml|ya?ml)$/i, '');
  return [`${stem}.yaml`, `${stem}.yml`, `${stem}.toml`, 'kortix.yaml', 'kortix.yml'];
}

/**
 * The paths a reader opens by name whatever the manifest says: the manifest
 * names and the fixed folders (no trailing slash). With the files and folders
 * the manifest references, these are the paths a symlink must not stand in
 * for (`git-import.ts`).
 */
export function fixedConfigPaths(manifestPath: string | null | undefined): string[] {
  return [...new Set([...manifestNames(manifestPath), ...CONFIG_FOLDERS.map((folder) => folder.slice(0, -1))])];
}

/**
 * True for workspace content that a config reader must never need: anything
 * under `memory/`, and anything under `apps/<slug>/` (a file directly in
 * `apps/` is no app's).
 */
export function isContentPath(path: string): boolean {
  const p = relative(path);
  if (!p) return false;
  return p.startsWith('memory/') || (p.startsWith('apps/') && p.split('/').length >= 3);
}

/**
 * The class of `path` under `rules`, or null when no reader needs it. It does
 * not look at {@link isContentPath}: the caller decides what a content path
 * with a class means.
 */
export function configPathClass(path: string, rules: ConfigPathRules = {}): ConfigPathClass | null {
  const p = relative(path);
  if (!p) return null;
  if (manifestNames(rules.manifestPath).includes(p)) return 'manifest';
  if (ROOT_FILES.has(p) || CONFIG_FOLDERS.some((folder) => p.startsWith(folder))) return 'convention';
  const refs = rules.references ?? NO_CONFIG_REFERENCES;
  if (refs.files.has(p) || refs.folders.some((folder) => p.startsWith(`${folder}/`))) return 'reference';
  if (rules.closure?.has(p)) return 'closure';
  return null;
}

/** True when `path` is a config path: it has a class and is not content. */
export function isConfigPath(path: string, rules: ConfigPathRules = {}): boolean {
  return !isContentPath(path) && configPathClass(path, rules) !== null;
}

function table(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** The values of a map (`agents`, `skills`, `tools` …); nothing for any other shape. */
const values = (value: unknown): unknown[] => Object.values(table(value) ?? {});
/** The entries of a list (`connectors`); nothing for any other shape. */
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/** A repository path as a reference, `./` removed; null for a URL, an absolute path, `..`, or a path that names nothing. */
export function referencePath(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const path = value.trim().replace(/\/+$/, '');
  if (/^[a-z][a-z0-9+.-]*:/i.test(path) || path.startsWith('/')) return null;
  return relative(path);
}

/** A connector `spec` that is a repository path (not a URL), with its provider. */
export function repositorySpecs(raw: Record<string, unknown>): Array<{ provider: string | null; spec: string }> {
  return list(raw.connectors).flatMap((entry) => {
    const t = table(entry);
    const spec = referencePath(t?.spec);
    return spec ? [{ provider: typeof t?.provider === 'string' ? t.provider : null, spec }] : [];
  });
}

/**
 * The files and folders a merged manifest document names (`raw`, imports
 * resolved), plus the imported files themselves (`importFiles`): `prompt_file`
 * of agents and commands, skill folders, tool modules, environment
 * `dockerfile`s, and connector `spec`s that are repository paths. A value
 * that is not a repository path (a URL, `..`) names nothing. The eval suites,
 * the legacy conversion, Postman specs and template rows are added by the
 * git half of the import with their readers' own resolvers.
 */
export function configReferences(raw: Record<string, unknown>, importFiles: readonly string[] = []): { files: Set<string>; folders: Set<string> } {
  const files = new Set<string>();
  const folders = new Set<string>();
  const file = (value: unknown) => {
    const path = referencePath(value);
    if (path) files.add(path);
  };
  for (const path of importFiles) file(path);
  for (const key of ['agents', 'commands']) for (const entry of values(raw[key])) file(table(entry)?.prompt_file);
  for (const value of values(raw.skills)) {
    const path = referencePath(value);
    if (path) folders.add(path);
  }
  for (const value of values(raw.tools)) file(value);
  for (const entry of values(raw.environments)) file(table(entry)?.dockerfile);
  for (const { spec } of repositorySpecs(raw)) file(spec);
  return { files, folders };
}
