/**
 * Integration test (real Postgres, a real local git repository, Platinum
 * faked at `fetch`): the comparison and the read-back of the config import's
 * volume half (Config Volume Plan P3.2).
 *
 * - A host whose listing names no mode: the save sends git's executable bit,
 *   the read-back compares size and bytes, and a second run writes nothing;
 *   the result counts the files whose mode no listing confirmed.
 * - An `index_pending` answer right after the save is waited out, and the
 *   read-back lists the new version once.
 * - A file the new version holds and git lacks fails the read-back, naming it.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';

const { configVolumeName } = await import('../projects/config-volume');
const { importWorkspaceConfigFromGit, ConfigImportVerifyError } = await import('../projects/config-volume/import');
const { cleanupFixtures, installFakePlatinum, platinum, pushRaw, refusalOf, removeFakePlatinum, workspace } = await import('./helpers/config-import');

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only config-import-readback');
  installFakePlatinum();
});
afterAll(removeFakePlatinum);
afterEach(async () => {
  platinum.reset();
  await cleanupFixtures();
});

/** The import refuses a workspace with no manifest (`config_import_no_manifest`). */
const MANIFEST = 'kortix_version: 3\n';

describe('config import: the comparison and the read-back', () => {
  test('a listing without modes: the executable is saved with 0o755 once, and the second run writes nothing', async () => {
    const { projectId, repo } = await workspace('config-readback-nomode', { 'kortix.yaml': MANIFEST, 'agents/a.md': 'A.\n', 'tools/run.sh': '#!/bin/sh\n' });
    pushRaw(repo, [['chmod', '+x', 'tools/run.sh']]);
    platinum.reset();
    platinum.listModes = false;
    const first = await importWorkspaceConfigFromGit(projectId);
    expect(first).toMatchObject({ status: 'imported', files: 3, changed_files: 3, executables: 1, modes_unconfirmed: 3 });
    expect(platinum.plans).toHaveLength(1);
    expect(platinum.plans[0]!.files.map((f) => [f.path, f.mode])).toEqual([
      ['/agents/a.md', 0o644],
      ['/kortix.yaml', 0o644],
      ['/tools/run.sh', 0o755],
    ]);

    platinum.reset();
    platinum.listModes = false;
    const second = await importWorkspaceConfigFromGit(projectId);
    expect(second).toMatchObject({ status: 'already_imported', version_id: first.version_id, changed_files: 0, modes_unconfirmed: 3 });
    expect(platinum.writes()).toEqual([]);
    // The volume holds its first (empty) version and the import's.
    expect(platinum.volumes.get(configVolumeName(projectId))!.commits).toHaveLength(2);
  });

  test('an index_pending answer after the save is waited out; the read-back lists the new version once', async () => {
    const { projectId } = await workspace('config-readback-pending', { 'kortix.yaml': MANIFEST, 'agents/a.md': 'A.\n', 'skills/s/SKILL.md': 'S.\n' });
    const sleep = spyOn(Bun, 'sleep').mockImplementation(async () => {});
    try {
      platinum.reset();
      platinum.pendingAfterCommit = 1;
      const result = await importWorkspaceConfigFromGit(projectId);
      // At the new version: one 409, a wait of 250 ms, then ONE listing.
      expect(platinum.listings.filter((l) => l.at === result.version_id)).toEqual([
        { at: result.version_id, status: 409 },
        { at: result.version_id, status: 200 },
      ]);
      expect(sleep.mock.calls).toEqual([[250]]);
      // Before the save, one listing of the head.
      expect(platinum.listings).toHaveLength(3);
      expect(result).toMatchObject({ status: 'imported', changed_files: 3, modes_unconfirmed: 0 });
    } finally {
      sleep.mockRestore();
    }
  });

  test('a file the new version holds and git lacks fails the read-back, naming it', async () => {
    const { projectId } = await workspace('config-readback-extra', { 'kortix.yaml': MANIFEST, 'agents/a.md': 'A.\n' });
    platinum.reset();
    platinum.extraOnCommit = '/agents/stray.md';
    const err = await refusalOf(importWorkspaceConfigFromGit(projectId));
    expect(err).toBeInstanceOf(ConfigImportVerifyError);
    expect(err!.paths).toEqual(['agents/stray.md']);
  });
});
