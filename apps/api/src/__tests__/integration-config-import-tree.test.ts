/**
 * Integration test (real Postgres, real local git repositories, no Platinum
 * call): the tree checks of the config import's git half (Config Volume Plan
 * P3.2), each before any content read:
 * - a symlink to a file is read as that file; one to a folder, or a dangling
 *   one, is refused naming it;
 * - mode 100755 is kept as 0o755;
 * - a path the git store rejects (`..` in a name) is refused naming it;
 * - a failed fetch of the config blobs is refused with a code;
 * - a file over the per-file cap is refused with no content read;
 * - a tree over the tree cap is refused, also when the store holds every
 *   blob already (no fetch to stop).
 * The symlinks a reader opens by name are `integration-config-import-links.test.ts`.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';

const { gitConfigImportReader } = await import('../projects/config-source');
const { loadProjectRow } = await import('../projects/lib/project-access');
const { importWorkspaceConfigFromGit, CONFIG_IMPORT_FILE_MAX_BYTES } = await import('../projects/config-volume/import');
const { cleanupFixtures, installFakePlatinum, platinum, pushRaw, refusalOf, removeFakePlatinum, workspace } = await import('./helpers/config-import');

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only config-import-tree');
  installFakePlatinum();
});
afterAll(removeFakePlatinum);
afterEach(cleanupFixtures);

const tipOf = async (projectId: string) => gitConfigImportReader((await loadProjectRow(projectId))!).tip();

describe('config import: the tree at the tip', () => {
  test('a symlink to a folder and a dangling symlink are refused; a symlink to a file is read as the file', async () => {
    const { projectId, repo } = await workspace('config-paths-links', { 'agents/a.md': 'A.\n', 'guides/agents.md': 'The agents.\n', 'guides/more/x.md': 'X.\n' });
    pushRaw(repo, [['ln', '-s', 'guides/agents.md', 'AGENTS.md']]);
    const linked = await tipOf(projectId);
    expect(linked.files.find((f) => f.path === 'AGENTS.md')).toMatchObject({ link: true, size: 'The agents.\n'.length, class: 'convention' });
    expect(linked.links).toBe(1);

    pushRaw(repo, [['ln', '-s', '../guides/more', 'agents/more']]);
    expect(await refusalOf(tipOf(projectId))).toMatchObject({ code: 'config_import_symlink_unsupported', detail: { paths: ['agents/more'] } });

    pushRaw(repo, [['rm', 'agents/more'], ['ln', '-s', 'gone.md', 'agents/dangling.md']]);
    expect(await refusalOf(tipOf(projectId))).toMatchObject({ code: 'config_import_symlink_unsupported', detail: { paths: ['agents/dangling.md'] } });
  });

  test('an executable file keeps mode 0o755', async () => {
    const { projectId, repo } = await workspace('config-paths-mode', { 'tools/run.sh': '#!/bin/sh\necho hi\n', 'tools/plain.ts': 'export {};\n' });
    pushRaw(repo, [['chmod', '+x', 'tools/run.sh']]);
    const tip = await tipOf(projectId);
    expect(tip.files.map((f) => [f.path, f.mode.toString(8)])).toEqual([
      ['tools/plain.ts', '644'],
      ['tools/run.sh', '755'],
    ]);
    expect(tip.executables).toBe(1);
  });

  test('a config path the git store rejects is refused, naming it', async () => {
    const { projectId } = await workspace('config-paths-dots', { 'skills/notes/SKILL.md': 'Notes.\n', 'skills/notes/b..md': 'dots\n' });
    const refused = await refusalOf(importWorkspaceConfigFromGit(projectId, { dryRun: true }));
    expect(refused).toMatchObject({ code: 'config_import_path_rejected', status: 409, detail: { paths: ['skills/notes/b..md'] } });
  });

  test('a fetch of the config blobs that fails is refused with a code', async () => {
    const { projectId, repo } = await workspace('config-paths-fetch', { 'agents/a.md': 'A.\n' });
    // The upstream loses the blob of the tip (a small push stores loose objects): the trees arrive, the blob fetch fails.
    const blob = await repo.upstreamBlob('agents/a.md');
    await rm(join(repo.upstream, 'objects', blob.slice(0, 2), blob.slice(2)), { force: true });
    const refused = await refusalOf(importWorkspaceConfigFromGit(projectId, { dryRun: true }));
    expect(refused).toMatchObject({ code: 'config_import_fetch_failed', status: 502 });
  });

  test('a file over the per-file cap is refused before any content read', async () => {
    const { projectId } = await workspace('config-paths-cap', { 'skills/big/data.bin': Buffer.alloc(CONFIG_IMPORT_FILE_MAX_BYTES + 1, 7), 'agents/a.md': 'A.\n' });
    const row = (await loadProjectRow(projectId))!;
    const real = gitConfigImportReader(row);
    let reads = 0;
    const reader = { tip: () => real.tip(), read: (tip: Parameters<typeof real.read>[0]) => (reads++, real.read(tip)) };
    const refused = await refusalOf(importWorkspaceConfigFromGit(projectId, { reader }));
    expect(refused).toMatchObject({ code: 'config_import_file_too_large', status: 413, detail: { paths: ['skills/big/data.bin'], limit_bytes: CONFIG_IMPORT_FILE_MAX_BYTES } });
    expect(reads).toBe(0);
    expect(platinum.requests).toEqual([]);
  });

  test('a tree over the tree cap is refused, also when the store already holds every blob', async () => {
    const { projectId } = await workspace('config-paths-tree-cap', { 'agents/a.md': 'A'.repeat(600), 'agents/b.md': 'B'.repeat(600) });
    const row = (await loadProjectRow(projectId))!;
    // The first listing fetches the config blobs; after it no fetch runs, so only the sum of the sizes can refuse.
    expect((await gitConfigImportReader(row).tip()).bytes).toBe(1200);
    expect((await gitConfigImportReader(row, { treeMaxBytes: 1200 }).tip()).bytes).toBe(1200);
    const refused = await refusalOf(gitConfigImportReader(row, { treeMaxBytes: 1199 }).tip());
    expect(refused).toMatchObject({ code: 'config_import_tree_too_large', status: 413, detail: { limit_bytes: 1199 } });
    expect(refused!.message).toContain('hold 1200 bytes, over the 1199-byte limit');
  });
});
