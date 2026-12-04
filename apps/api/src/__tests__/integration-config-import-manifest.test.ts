/**
 * Integration test (real Postgres, real local git repositories, no Platinum
 * call): the manifest and the eval file the config import's git half reads
 * (Config Volume Plan P3.2).
 *
 * - The eval reader's file (the first of `manifest_path`, `kortix.yaml`,
 *   `kortix.yml` that exists) is read also when the manifest reader finds no
 *   manifest: its suites' files are config. When it does not parse, the
 *   import refuses with `config_import_manifest_invalid`.
 * - A `.toml` manifest is read as TOML by both readers: one that is not YAML
 *   imports.
 * - A refusal names a file that does not parse with its parser's error kind,
 *   line and column and the newest earlier commit where it parses, and holds
 *   no text of the file: YAML and TOML. A reason of the imports reader keeps
 *   its paths and masks the values it quotes.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';

const { gitConfigImportReader } = await import('../projects/config-source');
const { loadProjectRow } = await import('../projects/lib/project-access');
const { importWorkspaceConfigFromGit } = await import('../projects/config-volume/import');
const { cleanupFixtures, installFakePlatinum, platinum, refusalOf, removeFakePlatinum, tipSha, workspace } = await import('./helpers/config-import');

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only config-import-manifest');
  // No test here may reach Platinum: the fake records every call.
  installFakePlatinum();
});
afterAll(removeFakePlatinum);
afterEach(cleanupFixtures);

/** A value only the broken line holds: no refusal field may hold it. */
const TOKEN = 'SYNTHETIC_TOKEN_3f9c2a71';

const tipOf = async (projectId: string) => gitConfigImportReader((await loadProjectRow(projectId))!).tip();
const classesOf = (tip: Awaited<ReturnType<typeof tipOf>>) => Object.fromEntries(tip.files.map((f) => [f.path, f.class]));

/** The refusal holds no text of the file: not in its message, not in any detail field. */
const expectNoFileText = (refused: { message: string; detail?: unknown } | null) => {
  expect(refused).not.toBeNull();
  expect(refused!.message).not.toContain(TOKEN);
  expect(JSON.stringify(refused!.detail)).not.toContain(TOKEN);
};

describe('config import: the eval file', () => {
  test('an eval file that does not parse is refused as manifest_invalid, also when the manifest is another file', async () => {
    const { projectId, repo } = await workspace(
      'config-manifest-evals-invalid',
      {
        // The manifest reader reads config/kortix.yml; the eval reader reads the first of config/kortix.yaml, kortix.yaml, kortix.yml.
        'config/kortix.yml': 'kortix_version: 3\nagents:\n  writer:\n    prompt: Write.\n',
        'kortix.yaml': 'evals:\n  smoke:\n    tasks:\n      - path: bench/smoke\n',
        'bench/smoke/t1/task.toml': 'version = "1.0"\n',
      },
      { manifestPath: 'config/kortix.yaml' },
    );
    const good = tipSha(repo);
    const bad = await repo.push({ 'kortix.yaml': `evals:\n  smoke: * ${TOKEN}\n` });
    const refused = await refusalOf(importWorkspaceConfigFromGit(projectId));
    expect(refused).toMatchObject({
      code: 'config_import_manifest_invalid',
      status: 409,
      detail: { git_sha: bad, last_good_commit: good, paths: ['kortix.yaml'], parse_error: { format: 'yaml', kind: 'BAD_ALIAS', line: 2, column: 10 } },
    });
    expect(refused!.message).toBe(`kortix.yaml at ${bad} does not parse as YAML (BAD_ALIAS at line 2, column 10). It last parsed at ${good}; fix the file in git, then import again.`);
    expectNoFileText(refused);
    expect(platinum.requests).toEqual([]);
  });

  test('the root kortix.yaml the eval reader reads is config, and so are its suites\' files, also with no manifest at manifest_path', async () => {
    const { projectId } = await workspace(
      'config-manifest-evals-root',
      {
        'kortix.yaml': 'evals:\n  smoke:\n    tasks:\n      - path: bench/smoke\n',
        'bench/smoke/t1/task.toml': 'version = "1.0"\n',
        'bench/smoke/t1/instruction.md': 'Do it.\n',
        'agents/a.md': 'A.\n',
      },
      { manifestPath: 'config/kortix.yaml' },
    );
    const tip = await tipOf(projectId);
    expect(tip.manifestPath).toBeNull();
    expect(classesOf(tip)).toEqual({
      'agents/a.md': 'convention',
      'bench/smoke/t1/instruction.md': 'reference',
      'bench/smoke/t1/task.toml': 'reference',
      'kortix.yaml': 'manifest',
    });
  });

  test('a kortix.toml manifest that is not YAML imports: both readers read it as TOML', async () => {
    const { projectId } = await workspace(
      'config-manifest-toml',
      // The comment line ends the plain scalar YAML would read: YAML refuses the `[[agents]]` after it.
      { 'kortix.toml': 'kortix_version = 1\n# The legacy agents.\n[[agents]]\nname = "old"\n', '.kortix/opencode/agents/old.md': '---\ndescription: Old.\n---\nOld.\n' },
      { manifestPath: 'kortix.toml' },
    );
    const dry = await importWorkspaceConfigFromGit(projectId, { dryRun: true });
    expect(dry).toMatchObject({ status: 'would_import', manifest_path: 'kortix.toml', files: 2, classes: { manifest: 1, convention: 1, reference: 0, closure: 0 } });
  });
});

describe('config import: a refusal holds no text of the file', () => {
  test('a YAML manifest: the parse error kind, line and column, and the last commit where it parses', async () => {
    const { projectId, repo } = await workspace('config-manifest-yaml', { 'kortix.yaml': 'kortix_version: 3\nagents:\n  writer:\n    prompt: Write.\n' });
    const good = tipSha(repo);
    // A bare `*` makes the manifest reader quote the line back in its message.
    const bad = await repo.push({ 'kortix.yaml': `kortix_version: 3\nagents:\n  writer:\n    prompt: Write.\n    tools: * ${TOKEN}\n` });
    const refused = await refusalOf(importWorkspaceConfigFromGit(projectId, { dryRun: true }));
    expect(refused).toMatchObject({
      code: 'config_import_manifest_invalid',
      status: 409,
      detail: { git_sha: bad, last_good_commit: good, paths: ['kortix.yaml'], parse_error: { format: 'yaml', kind: 'BAD_ALIAS', line: 5, column: 12 } },
    });
    expectNoFileText(refused);
  });

  test('a TOML manifest: the parser\'s description, line and column', async () => {
    const { projectId, repo } = await workspace(
      'config-manifest-toml-bad',
      { 'kortix.toml': 'kortix_version = 1\n[[agents]]\nname = "old"\n', '.kortix/opencode/agents/old.md': 'Old.\n' },
      { manifestPath: 'kortix.toml' },
    );
    const good = tipSha(repo);
    // smol-toml prints the lines around the error in its message.
    const bad = await repo.push({ 'kortix.toml': `kortix_version = 1\n[[agents]]\nname = "${TOKEN}\n` });
    const refused = await refusalOf(importWorkspaceConfigFromGit(projectId, { dryRun: true }));
    expect(refused).toMatchObject({
      code: 'config_import_manifest_invalid',
      status: 409,
      detail: {
        git_sha: bad,
        last_good_commit: good,
        paths: ['kortix.toml'],
        parse_error: { format: 'toml', kind: 'control characters are not allowed in strings', line: 3, column: 33 },
      },
    });
    expectNoFileText(refused);
  });

  test('an import that does not resolve: the reason keeps its file and masks the value it quotes', async () => {
    const { projectId } = await workspace('config-manifest-imports', { 'kortix.yaml': `kortix_version: 3\nimports:\n  - shared/${TOKEN}.yaml\n` });
    const refused = await refusalOf(importWorkspaceConfigFromGit(projectId, { dryRun: true }));
    expect(refused).toMatchObject({ code: 'config_import_manifest_imports_unresolved', status: 409 });
    expect(refused!.message).toContain('kortix.yaml: import … matches no .yaml or .yml file');
    expectNoFileText(refused);
  });
});
