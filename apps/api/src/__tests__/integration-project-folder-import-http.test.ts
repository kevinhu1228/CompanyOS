/**
 * Integration test (the real HTTP route and Postgres, a local git repository,
 * Platinum faked at `fetch`): `POST /v1/admin/api/projects/:id/project-folder/import`
 * of Config Volume Plan P6.1, which copies every non-config path of the
 * default-branch tip into `/Project` on the project drive.
 *
 * - No config volume version yet: 409 `config_volume_missing`; a member who
 *   is no operator: 403. Platinum sees no request.
 * - A dry run answers the census per place, the uncopyable paths with their
 *   reason and the proof, and writes nothing: no drive, no metadata, no event.
 * - A real run copies memory/ to `/Project/Memory/`, apps/<name>/ to
 *   `/Project/Apps/<name>/` and any other path under `/Project/`, with git's
 *   bytes (binary included) and mode, in one commit; every path of the commit
 *   is then on the config volume, on the Drive or uncopyable, exactly once.
 *   The proof says so from listings taken after the writes: `both` 0, and each
 *   `neither` path uncopyable or skipped. One audit event names the commit and
 *   the counts. A re-run writes nothing.
 * A changed Drive file, a new git file and the paths storage refuses are
 * `integration-project-folder-import-paths.test.ts`; the refusals are
 * `integration-project-folder-import-refusals.test.ts` and
 * `integration-project-folder-import-taken.test.ts`.
 */
import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';

const { configVolumeName } = await import('../projects/config-volume');
const { findProjectDrive } = await import('../drives/service');
const { headOf, platinum, tipSha, workspace } = await import('./helpers/config-import');
const { CONFIG, CONTENT, ON_DRIVE, UNCOPYABLE, bytesOf, driveFiles, importEvents, importedWorkspace, installProjectFolderImportSuite, postImport, projectMetadata, sum, tokensFor } =
  await import('./helpers/project-folder-import');

installProjectFolderImportSuite('project-folder-import-http');

const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

describe('POST /v1/admin/api/projects/:id/project-folder/import', () => {
  test('before the config import: 409 config_volume_missing; a member who is no operator: 403; Platinum sees no request', async () => {
    const ws = await workspace('project-folder-no-volume', { ...CONFIG, ...CONTENT });
    const { member, operator } = await tokensFor(ws.accountId);
    platinum.reset();

    expect((await postImport(ws.projectId, member)).status).toBe(403);
    const res = await postImport(ws.projectId, operator);
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.code).toBe('config_volume_missing');
    expect(body.error).toContain(`/v1/admin/api/projects/${ws.projectId}/config-volume/import`);
    expect(platinum.requests).toEqual([]);
    expect(await findProjectDrive(ws.projectId)).toBeNull();
  });

  test('a dry run answers the census, the uncopyable paths and the proof, and writes nothing', async () => {
    const { projectId, operator, repo } = await importedWorkspace('project-folder-dry-run');
    platinum.reset();
    const res = await postImport(projectId, operator, true);
    expect(res.status).toBe(200);
    const body = await res.json();
    const memory = ['memory/notes.md', 'memory/people/ana.md'];
    const apps = ['apps/site/index.html', 'apps/site/logo.png', 'apps/site/build.sh'];
    const other = ['docs/guide.md', 'docs/faq.md'];
    expect(body).toMatchObject({
      project_id: projectId,
      git_sha: tipSha(repo),
      status: 'would_copy',
      folder: '/Project',
      drive_id: null,
      census: {
        volume: { files: 2, bytes: sum(Object.keys(CONFIG)) },
        drive_memory: { files: 2, bytes: sum(memory) },
        drive_apps: { files: 3, bytes: sum(apps) },
        drive_other: { files: 2, bytes: sum(other) },
      },
      copied: { files: 7, bytes: sum([...memory, ...apps, ...other]) },
      unchanged: { files: 0, bytes: 0 },
      skipped: { files: 0, bytes: 0, paths: [] },
      uncopyable: {
        files: 3,
        bytes: 5000,
        reasons: { symlink: 1, submodule: 1, file_too_large: 1, path_rejected: 0, path_too_long: 0, name_too_long: 0, collision: 0 },
        paths: [
          { path: 'data/big.bin', reason: 'file_too_large' },
          { path: 'docs/latest.md', reason: 'symlink' },
          { path: 'vendor/lib', reason: 'submodule' },
        ],
      },
      executables: 1,
    });
    expect([...body.copied.paths].sort()).toEqual([...memory, ...apps, ...other].sort());
    // A dry run writes nothing: what a real run copies is on neither place yet.
    expect(body.proof).toEqual({
      volume_version_id: body.config_version_id,
      git_paths: 12,
      volume: 2,
      drive: 0,
      both: 0,
      neither: 10,
      neither_paths: [
        ...[...memory, ...apps, ...other].map((path) => ({ path, why: 'absent' })),
        ...UNCOPYABLE,
      ].sort((a, b) => (a.path < b.path ? -1 : 1)),
    });
    // Nothing written: no Platinum write, no drive row, no folder record, no audit event of a run.
    expect(platinum.writes()).toEqual([]);
    expect(await findProjectDrive(projectId)).toBeNull();
    expect(await projectMetadata(projectId)).not.toHaveProperty('project_folder');
    expect(await importEvents(projectId)).toEqual([]);
  });

  test("a real run copies each file with git's bytes and mode, once; every path of the commit is in one place; a re-run writes nothing", async () => {
    const { projectId, accountId, operator, repo } = await importedWorkspace('project-folder-real');
    const tip = tipSha(repo);
    platinum.reset();
    const res = await postImport(projectId, operator);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ status: 'copied', git_sha: tip, copied: { files: 7 }, unchanged: { files: 0 }, skipped: { files: 0 }, executables: 1 });
    // From the listings after the writes: each path once, and only the uncopyable ones on neither.
    const proof = { volume_version_id: body.config_version_id, git_paths: 12, volume: 2, drive: 7, both: 0, neither: 3, neither_paths: UNCOPYABLE };
    expect(body.proof).toEqual(proof);
    const drive = (await findProjectDrive(projectId))!;
    expect(body.drive_id).toBe(drive.driveId);
    // One commit with the seven files; the executable bit rides in the plan.
    expect(platinum.plans).toHaveLength(1);
    expect(platinum.plans[0]!.files.filter((f) => f.mode === 0o755).map((f) => f.path)).toEqual(['/Project/Apps/site/build.sh']);
    const onDrive = await driveFiles(projectId);
    expect([...onDrive.keys()].sort()).toEqual(Object.values(ON_DRIVE).sort());
    for (const [path, drivePath] of Object.entries(ON_DRIVE)) {
      expect(sha256(onDrive.get(drivePath)!.bytes)).toBe(sha256(bytesOf(CONTENT[path]!)));
      expect(onDrive.get(drivePath)!.mode).toBe(path === 'apps/site/build.sh' ? 0o755 : 0o644);
    }
    // Every path of the commit: on the config volume, on the Drive, or named uncopyable; never two, never none.
    const gitPaths = execFileSync('git', ['ls-tree', '-r', '-z', '--name-only', tip], { cwd: repo.upstream }).toString().split('\0').filter(Boolean);
    const onVolume = new Set([...headOf(platinum.volumes.get(configVolumeName(projectId))!).files.keys()].map((p) => p.replace(/^\/+/, '')));
    const uncopyable = new Set((body.uncopyable.paths as Array<{ path: string }>).map((p) => p.path));
    const places = gitPaths.map((path) => [path, Number(onVolume.has(path)) + Number(onDrive.has(ON_DRIVE[path] ?? '')) + Number(uncopyable.has(path))]);
    expect(gitPaths).toHaveLength(12);
    expect(places.filter(([, n]) => n !== 1)).toEqual([]);
    // Kortix owns the folder from the first write, and one audit event names the run.
    expect((await projectMetadata(projectId)).project_folder).toMatchObject({ git_sha: tip });
    const events = await importEvents(projectId);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      accountId,
      outcome: 'success',
      resourceId: projectId,
      after: { git_sha: tip, drive_id: drive.driveId, copied_files: 7, unchanged_files: 0, skipped_files: 0, uncopyable_files: 3, skipped_paths: [], executables: 1 },
    });

    platinum.reset();
    const again = await postImport(projectId, operator);
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({ status: 'already_copied', copied: { files: 0, paths: [] }, unchanged: { files: 7 }, skipped: { files: 0 }, proof });
    expect(platinum.writes()).toEqual([]);
    expect(await importEvents(projectId)).toHaveLength(2);
  });
});
