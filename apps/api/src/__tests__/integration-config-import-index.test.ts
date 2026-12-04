/**
 * Integration test (real Postgres, a real local git repository, Platinum
 * faked at `fetch`): the import and the path index, and the no-manifest
 * refusal (Config Volume Plan P3.8).
 *
 * - An `already_imported` head the path index lacks (a workspace imported
 *   before the import recorded paths) is recorded once, with every config
 *   file, by `Import` with the import's message.
 * - A workspace with no manifest is refused (`config_import_no_manifest`,
 *   409), in a dry run too, with no Platinum call and no row written.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';

const { eq } = await import('drizzle-orm');
const { configVersionPaths, configVolumes } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { importWorkspaceConfigFromGit } = await import('../projects/config-volume/import');
const { cleanupFixtures, installFakePlatinum, platinum, refusalOf, removeFakePlatinum, tipSha, workspace } = await import('./helpers/config-import');

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only config-import-index');
  installFakePlatinum();
});
afterAll(removeFakePlatinum);
afterEach(cleanupFixtures);

const CONFIG_FILES = { 'kortix.yaml': 'kortix_version: 3\n', 'agents/a.md': 'A.\n', 'skills/s/SKILL.md': 'S.\n' };

const indexOf = (projectId: string) =>
  db.select().from(configVersionPaths).where(eq(configVersionPaths.projectId, projectId)).orderBy(configVersionPaths.versionId, configVersionPaths.path);

describe('config import: the path index and the manifest', () => {
  test('an already imported head the path index lacks is recorded once, with every config file', async () => {
    const { projectId } = await workspace('config-import-index-head', { ...CONFIG_FILES });
    const first = await importWorkspaceConfigFromGit(projectId);
    // A workspace imported before the import recorded paths.
    await db.delete(configVersionPaths).where(eq(configVersionPaths.projectId, projectId));
    platinum.reset();
    const again = await importWorkspaceConfigFromGit(projectId);
    expect(again).toMatchObject({ status: 'already_imported', version_id: first.version_id });
    expect(platinum.writes()).toEqual([]);
    const indexed = await indexOf(projectId);
    expect(indexed.map((r) => r.path).sort()).toEqual(Object.keys(CONFIG_FILES).sort());
    expect(new Set(indexed.map((r) => `${r.versionId} ${r.authorLabel} ${r.message}`))).toEqual(new Set([`${first.version_id} Import Import from git ${first.git_sha}`]));
    // Idempotent: the next run finds the head recorded and adds nothing.
    await importWorkspaceConfigFromGit(projectId);
    expect(await indexOf(projectId)).toEqual(indexed);
  });

  test('a workspace with no manifest is refused, in a dry run too, and nothing is written', async () => {
    const { projectId, repo } = await workspace('config-import-no-manifest', { 'agents/a.md': 'A.\n', 'skills/s/SKILL.md': 'S.\n' });
    platinum.reset();
    for (const dryRun of [true, false]) {
      const refused = await refusalOf(importWorkspaceConfigFromGit(projectId, { dryRun }));
      expect(refused).toMatchObject({ code: 'config_import_no_manifest', status: 409, detail: { git_sha: tipSha(repo) } });
    }
    expect(platinum.requests).toEqual([]);
    expect(await db.select().from(configVolumes).where(eq(configVolumes.projectId, projectId))).toEqual([]);
    expect(await indexOf(projectId)).toEqual([]);
  });

});
