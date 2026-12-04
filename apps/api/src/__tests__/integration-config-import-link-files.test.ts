/**
 * Integration test (real Postgres, real local git repositories, Platinum
 * faked at `fetch`): a config symlink to a file, in the config import's git
 * half (Config Volume Plan P3.2). It is saved as the file it leads to:
 * - a chain of 8 symlinks resolves, a chain of 9 is refused;
 * - an absolute symlink is refused, also when the same path exists in the
 *   repository;
 * - a symlink to a file under `memory/` or `apps/<slug>/` is saved and
 *   counted (`content_links`) by the tip, the dry run and the import.
 * The symlinks a reader opens by name are `integration-config-import-links.test.ts`.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';

const { gitConfigImportReader } = await import('../projects/config-source');
const { loadProjectRow } = await import('../projects/lib/project-access');
const { configVolumeName } = await import('../projects/config-volume');
const { importWorkspaceConfigFromGit } = await import('../projects/config-volume/import');
const { cleanupFixtures, headOf, installFakePlatinum, platinum, pushRaw, refusalOf, removeFakePlatinum, workspace } = await import('./helpers/config-import');

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only config-import-link-files');
  installFakePlatinum();
});
afterAll(removeFakePlatinum);
afterEach(cleanupFixtures);

const tipOf = async (projectId: string) => gitConfigImportReader((await loadProjectRow(projectId))!).tip();

describe('config import: a config symlink to a file', () => {
  test('a chain of 8 symlinks resolves; a chain of 9 is refused', async () => {
    const { projectId, repo } = await workspace('config-links-hops', { 'kortix.yaml': 'kortix_version: 3\n', 'guides/agents.md': 'The agents.\n' });
    // chain/h1 -> ../guides/agents.md, chain/h<n> -> h<n-1>
    const chain = [['mkdir', '-p', 'chain'], ['ln', '-s', '../guides/agents.md', 'chain/h1'], ...Array.from({ length: 7 }, (_, i) => ['ln', '-s', `h${i + 1}`, `chain/h${i + 2}`])];
    // AGENTS.md -> h7 -> ... -> h1 -> the file: 8 symlinks.
    pushRaw(repo, [...chain, ['ln', '-s', 'chain/h7', 'AGENTS.md']]);
    expect((await tipOf(projectId)).files.find((f) => f.path === 'AGENTS.md')).toMatchObject({ link: true, size: 'The agents.\n'.length });
    // AGENTS.md -> h8 -> ... -> h1 -> the file: 9 symlinks.
    pushRaw(repo, [['ln', '-sfn', 'chain/h8', 'AGENTS.md']]);
    expect(await refusalOf(tipOf(projectId))).toMatchObject({ code: 'config_import_symlink_unsupported', status: 409, detail: { paths: ['AGENTS.md'] } });
  });

  test('an absolute symlink is refused, also when the same path exists in the repository', async () => {
    const { projectId, repo } = await workspace('config-links-absolute', { 'kortix.yaml': 'kortix_version: 3\n', 'guides/agents.md': 'The agents.\n' });
    pushRaw(repo, [['ln', '-s', '/guides/agents.md', 'AGENTS.md']]);
    expect(await refusalOf(tipOf(projectId))).toMatchObject({ code: 'config_import_symlink_unsupported', status: 409, detail: { paths: ['AGENTS.md'] } });
  });

  test('a config symlink to a file under memory/ or apps/<slug>/ is saved and counted as a content link', async () => {
    const { projectId, repo } = await workspace('config-links-content', {
      'kortix.yaml': 'kortix_version: 3\n',
      'memory/notes.md': 'Notes.\n',
      'apps/site/prompt.md': 'The site.\n',
      'guides/agents.md': 'The agents.\n',
    });
    pushRaw(repo, [
      ['ln', '-s', 'memory/notes.md', 'AGENTS.md'],
      ['mkdir', '-p', 'prompts'],
      ['ln', '-s', '../apps/site/prompt.md', 'prompts/site.md'],
      ['ln', '-s', '../guides/agents.md', 'prompts/agents.md'],
    ]);
    const tip = await tipOf(projectId);
    expect(tip).toMatchObject({ links: 3, contentLinks: 2 });

    const dry = await importWorkspaceConfigFromGit(projectId, { dryRun: true });
    expect(dry).toMatchObject({ status: 'would_import', links: 3, content_links: 2 });

    platinum.reset();
    const imported = await importWorkspaceConfigFromGit(projectId);
    expect(imported).toMatchObject({ status: 'imported', links: 3, content_links: 2 });
    const held = new Map([...headOf(platinum.volumes.get(configVolumeName(projectId))!).files].map(([path, file]) => [path.replace(/^\/+/, ''), Buffer.from(file.bytes).toString()]));
    expect(held.get('AGENTS.md')).toBe('Notes.\n');
    expect(held.get('prompts/site.md')).toBe('The site.\n');
    expect([...held.keys()].filter((path) => path.startsWith('memory/') || path.startsWith('apps/'))).toEqual([]);
  });
});
