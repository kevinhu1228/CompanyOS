/**
 * Integration test (real Postgres, real local git repositories, no Platinum):
 * the git half of the config import of Config Volume Plan P3.2.
 *
 * Every path a reader needs at the tip is a config path with its class, or
 * the import refuses with a stable code that names it, before any content
 * read and before any Platinum call:
 * - one workspace exercises each reader: the release closure (tool imports,
 *   the tool folder, resolution files, a local pi package, a skill link), the
 *   eval suite's `config:` file and its task folder, a sandbox template row's
 *   Dockerfile, the files a repository Postman spec lists; a root yaml, a
 *   docker-compose file and a Dockerfile nothing names are content;
 * - a legacy manifest's `opencode.config_dir`;
 * - a path a reader needs under `apps/<slug>/` or `memory/` is refused;
 * - a manifest that is not YAML, or whose imports do not resolve, is
 *   refused; a workspace with no manifest is imported; a git failure
 *   propagates as itself.
 * The tree checks (symlinks, modes, rejected paths, the fetch, the caps) are
 * `integration-config-import-tree.test.ts`.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';

const { sandboxTemplates } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { gitConfigImportReader } = await import('../projects/config-source');
const { loadProjectRow } = await import('../projects/lib/project-access');
const { templateDockerfilePaths } = await import('../snapshots/templates');
const { importWorkspaceConfigFromGit } = await import('../projects/config-volume/import');
const { cleanupFixtures, installFakePlatinum, platinum, refusalOf, removeFakePlatinum, tipSha, workspace } = await import('./helpers/config-import');

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only config-import-paths');
  // No test here may reach Platinum: the fake records every call.
  installFakePlatinum();
});
afterAll(removeFakePlatinum);
afterEach(cleanupFixtures);

async function tipOf(projectId: string) {
  const row = (await loadProjectRow(projectId))!;
  return gitConfigImportReader(row, { templateDockerfiles: await templateDockerfilePaths(projectId) }).tip();
}

const classesOf = (tip: Awaited<ReturnType<typeof tipOf>>) => Object.fromEntries(tip.files.map((f) => [f.path, f.class]));

const MANIFEST = `kortix_version: 3
imports:
  - config/team.yaml
agents:
  writer:
    prompt_file: guides/prompts/writer.md
    tools: "*"
    skills: "*"
    extensions: "*"
skills:
  review: library/review
tools:
  lookup: src/tools/lookup.ts
extensions:
  audit:
    pi: ext/audit
environments:
  gpu:
    dockerfile: docker/gpu.dockerfile
connectors:
  - slug: pm
    provider: postman
    spec: .postman/api
evals:
  bench:
    config: qa/bench.yaml
`;

const READERS: Record<string, string> = {
  'kortix.yaml': MANIFEST,
  'config/team.yaml': 'agents:\n  helper:\n    prompt_file: guides/prompts/helper.md\n',
  'guides/prompts/writer.md': 'You write.\n',
  'guides/prompts/helper.md': 'You help.\n',
  'AGENTS.md': '# Agents\n',
  'library/review/SKILL.md': '---\nname: review\ndescription: Review.\n---\nRead [the guide](../../guides/guide.md).\n',
  'guides/guide.md': 'The guide.\n',
  'src/tools/lookup.ts': "import { get } from '../lib/http';\nexport default { get };\n",
  'src/tools/util.ts': 'export const util = 1;\n',
  'src/lib/http.ts': 'export const get = () => 1;\n',
  'src/lib/unused.ts': 'export const unused = 1;\n',
  'package.json': '{"name":"workspace"}\n',
  'ext/audit/index.ts': 'export default function audit() {}\n',
  'ext/audit/package.json': '{"name":"audit"}\n',
  'docker/gpu.dockerfile': 'FROM ubuntu:24.04\n',
  'infra/sandbox.Dockerfile': 'FROM ubuntu:24.04\n',
  '.postman/api': 'apis[] = {"apiId":"a1"}\n',
  '.postman/api_a1': '[config.relations.apiDefinition.metaData]\ntype = openapi:3\nrootFiles[] = specs/pm.yaml\n',
  'specs/pm.yaml': "openapi: 3.0.0\ninfo:\n  title: PM\n  version: '1'\npaths: {}\n",
  'qa/bench.yaml': 'tasks:\n  - path: qa/tasks\ndatasets:\n  - repo: https://github.com/example/tasks.git\n    path: data\n',
  'qa/tasks/t1/task.toml': 'version = "1.0"\n',
  'qa/tasks/t1/instruction.md': 'Do it.\n',
  // Nothing names these.
  'team.yaml': 'not imported\n',
  'docker-compose.yml': 'services: {}\n',
  'services/api/Dockerfile': 'FROM node:22\n',
  'README.md': '# Workspace\n',
  'data/report.csv': 'a,b\n',
};

describe('config import: what the readers need', () => {
  test('each reader\'s files are config with their class; files nothing names are content', async () => {
    const { projectId } = await workspace('config-paths-readers', READERS);
    await db.insert(sandboxTemplates).values({ projectId, slug: 'gpu', name: 'gpu', dockerfilePath: 'infra/sandbox.Dockerfile' });
    const tip = await tipOf(projectId);
    expect(classesOf(tip)).toEqual({
      '.postman/api': 'reference',
      '.postman/api_a1': 'reference',
      'AGENTS.md': 'convention',
      'config/team.yaml': 'reference',
      'docker/gpu.dockerfile': 'reference',
      'guides/guide.md': 'closure',
      'guides/prompts/helper.md': 'reference',
      'guides/prompts/writer.md': 'reference',
      'ext/audit/index.ts': 'closure',
      'ext/audit/package.json': 'closure',
      'infra/sandbox.Dockerfile': 'reference',
      'kortix.yaml': 'manifest',
      'library/review/SKILL.md': 'reference',
      'package.json': 'closure',
      'qa/bench.yaml': 'reference',
      'qa/tasks/t1/instruction.md': 'reference',
      'qa/tasks/t1/task.toml': 'reference',
      'specs/pm.yaml': 'reference',
      'src/lib/http.ts': 'closure',
      // The release builder's folders scope takes every file under the folder of a module a tool imports.
      'src/lib/unused.ts': 'closure',
      'src/tools/lookup.ts': 'reference',
      'src/tools/util.ts': 'closure',
    });
    expect(tip.classes).toEqual({ manifest: 1, convention: 1, reference: 13, closure: 7 });
    expect(tip.manifestPath).toBe('kortix.yaml');

    // The dry run answers the same counts, and calls no Platinum and creates no volume.
    const dry = await importWorkspaceConfigFromGit(projectId, { dryRun: true });
    expect(dry).toMatchObject({ status: 'would_import', version_id: null, files: 22, classes: tip.classes, git_sha: tip.sha });
    expect(platinum.requests).toEqual([]);
  });

  test("a legacy manifest's opencode.config_dir folder is config", async () => {
    const { projectId } = await workspace('config-paths-legacy', {
      'kortix.yaml': 'kortix_version: 2\nopencode:\n  config_dir: oc\n',
      'oc/agents/legacy.md': '---\ndescription: Legacy.\n---\nYou are legacy.\n',
      'oc/opencode.json': '{}\n',
      'oc/commands/deploy.md': 'Deploy.\n',
      'oc/notes.txt': 'read by the conversion as part of the folder\n',
      'README.md': '# Workspace\n',
    });
    const tip = await tipOf(projectId);
    expect(classesOf(tip)).toEqual({
      'kortix.yaml': 'manifest',
      'oc/agents/legacy.md': 'reference',
      'oc/opencode.json': 'reference',
      'oc/commands/deploy.md': 'reference',
      'oc/notes.txt': 'reference',
    });
  });

  test('a workspace with no manifest is imported with its fixed folders', async () => {
    const { projectId } = await workspace('config-paths-none', { 'agents/a.md': 'A.\n', 'README.md': '# Workspace\n' });
    const tip = await tipOf(projectId);
    expect(tip.manifestPath).toBeNull();
    expect(classesOf(tip)).toEqual({ 'agents/a.md': 'convention' });
  });
});

describe('config import: refusals before any content read', () => {
  test('a prompt file under apps/<slug>/ and a skill under memory/ are refused, naming the paths', async () => {
    const { projectId } = await workspace('config-paths-content', {
      'kortix.yaml': 'kortix_version: 3\nagents:\n  helper:\n    prompt_file: apps/site/prompts/helper.md\nskills:\n  recall: memory/skills/recall\n',
      'apps/site/prompts/helper.md': 'You help.\n',
      'memory/skills/recall/SKILL.md': '---\nname: recall\ndescription: Recall.\n---\nRecall.\n',
      'memory/notes.md': 'remember\n',
    });
    const refused = await refusalOf(importWorkspaceConfigFromGit(projectId, { dryRun: true }));
    expect(refused).toMatchObject({ code: 'config_import_content_conflict', status: 409 });
    expect(refused!.detail!.paths).toEqual(['apps/site/prompts/helper.md', 'memory/skills/recall/SKILL.md']);
  });

  test('a manifest under apps/<slug>/ is refused', async () => {
    const { projectId } = await workspace('config-paths-app-manifest', { 'apps/site/kortix.yaml': 'kortix_version: 3\n', 'agents/a.md': 'A.\n' }, { manifestPath: 'apps/site/kortix.yaml' });
    const refused = await refusalOf(importWorkspaceConfigFromGit(projectId, { dryRun: true }));
    expect(refused).toMatchObject({ code: 'config_import_content_conflict', detail: { paths: ['apps/site/kortix.yaml'] } });
  });

  test('a manifest whose import is missing is refused with the git sha', async () => {
    const { projectId, repo } = await workspace('config-paths-missing-import', {
      'kortix.yaml': 'kortix_version: 3\nimports:\n  - config/agents.yaml\n  - config/missing.yaml\n',
      'config/agents.yaml': 'agents:\n  helper:\n    prompt_file: guides/helper.md\n',
      'guides/helper.md': 'You help.\n',
    });
    const sha = tipSha(repo);
    const refused = await refusalOf(importWorkspaceConfigFromGit(projectId, { dryRun: true }));
    expect(refused).toMatchObject({ code: 'config_import_manifest_imports_unresolved', status: 409, detail: { git_sha: sha } });
  });

  test('a manifest that is not YAML is refused with the last commit whose manifest parses', async () => {
    const { projectId, repo } = await workspace('config-paths-syntax', { 'kortix.yaml': 'kortix_version: 3\nagents:\n  writer:\n    prompt_file: guides/w.md\n', 'guides/w.md': 'W.\n' });
    const good = tipSha(repo);
    const bad = await repo.push({ 'kortix.yaml': 'kortix_version: 3\nagents:\n  writer:\n    prompt_file: guides/w.md\n  writer:\n    prompt_file: guides/x.md\n' });
    const refused = await refusalOf(importWorkspaceConfigFromGit(projectId, { dryRun: true }));
    expect(refused).toMatchObject({ code: 'config_import_manifest_invalid', status: 409, detail: { git_sha: bad, last_good_commit: good, paths: ['kortix.yaml'] } });
  });

  test('a git failure while reading the manifest propagates as itself, not as a refusal', async () => {
    const { projectId, repo } = await workspace('config-paths-git-error', {
      'kortix.yaml': 'kortix_version: 3\nimports:\n  - config/agents.yaml\n',
      'config/agents.yaml': 'agents:\n  helper:\n    prompt: Help.\n',
    });
    // The upstream loses the manifest's blob (a small push stores loose objects): the tree is listed, the manifest read fails in git.
    const blob = await repo.upstreamBlob('kortix.yaml');
    await rm(join(repo.upstream, 'objects', blob.slice(0, 2), blob.slice(2)), { force: true });
    const err = await refusalOf(importWorkspaceConfigFromGit(projectId, { dryRun: true }));
    expect(err).not.toBeNull();
    expect(err!.name).not.toBe('ConfigImportRefusedError');
    expect(err!.code).toBeUndefined();
  });

});
