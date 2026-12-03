/**
 * Integration test (the real HTTP route and Postgres, a local git repository,
 * Platinum faked at `fetch`): which paths
 * `POST /v1/admin/api/projects/:id/project-folder/import` (Config Volume Plan
 * P6.1) copies into `/Project` on the project drive when a Drive file changed
 * after the import, and when storage refuses a path.
 *
 * - A Drive file changed after the import is kept and listed; a file new in
 *   git is copied.
 * - A path storage refuses (over 4,096 bytes, or a name over 255) is listed
 *   as uncopyable and fails nothing; a name with a newline is copied.
 * The route's first and dry runs are `integration-project-folder-import-http.test.ts`.
 */
import { describe, expect, test } from 'bun:test';

const { findProjectDrive } = await import('../drives/service');
const { platinum, putFakeFile, tipSha } = await import('./helpers/config-import');
const { CONFIG, UNCOPYABLE, commitIndexOnly, driveFiles, importedWorkspace, installProjectFolderImportSuite, postImport } = await import('./helpers/project-folder-import');

installProjectFolderImportSuite('project-folder-import-paths');

describe('POST /v1/admin/api/projects/:id/project-folder/import', () => {
  test('a Drive file changed after the import is kept and listed; a file new in git is copied', async () => {
    const { projectId, operator, repo } = await importedWorkspace('project-folder-changed');
    expect((await postImport(projectId, operator)).status).toBe(200);
    const drive = (await findProjectDrive(projectId))!;
    // Same size, other bytes: only the byte comparison tells them apart.
    const edited = Buffer.from('# GUIDE\n');
    putFakeFile(drive.platinumVolumeName, '/Project/docs/guide.md', edited);
    await repo.push({ 'docs/new.md': '# New\n' });
    platinum.reset();

    const res = await postImport(projectId, operator);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      status: 'copied',
      git_sha: tipSha(repo),
      copied: { files: 1, paths: ['docs/new.md'] },
      unchanged: { files: 6 },
      skipped: { files: 1, bytes: 8, paths: [{ path: 'docs/guide.md', drive_path: '/Project/docs/guide.md' }] },
      // The kept file is on the Drive with git's size, but not git's bytes: on neither.
      proof: {
        git_paths: 13,
        volume: 2,
        drive: 7,
        both: 0,
        neither: 4,
        neither_paths: [UNCOPYABLE[0], { path: 'docs/guide.md', why: 'skipped' }, ...UNCOPYABLE.slice(1)],
      },
    });
    const onDrive = await driveFiles(projectId);
    expect(Buffer.from(onDrive.get('/Project/docs/guide.md')!.bytes).equals(edited)).toBe(true);
    expect(Buffer.from(onDrive.get('/Project/docs/new.md')!.bytes).toString()).toBe('# New\n');
    expect(platinum.plans.flatMap((p) => p.files.map((f) => f.path))).toEqual(['/Project/docs/new.md']);
  });

  test('a path storage refuses is listed as uncopyable and fails nothing; a name with a newline is copied', async () => {
    const newline = 'docs/line\nbreak.md';
    const longName = `docs/${'n'.repeat(256)}.md`;
    // 4,089 bytes in git, every name under 255: over 4,096 once under /Project.
    const longPath = `docs/${Array.from({ length: 16 }, () => 'd'.repeat(254)).join('/')}/x.md`;
    const { projectId, operator } = await importedWorkspace('project-folder-names', { ...CONFIG, 'docs/ok.md': 'ok\n' }, false, (r) => {
      commitIndexOnly(r, newline, 'newline\n');
      commitIndexOnly(r, longName, 'long name\n');
      commitIndexOnly(r, longPath, 'long path\n');
    });
    platinum.reset();
    const res = await postImport(projectId, operator);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      status: 'copied',
      copied: { files: 2 },
      uncopyable: {
        files: 2,
        reasons: { path_too_long: 1, name_too_long: 1, path_rejected: 0 },
        paths: [
          { path: longPath, reason: 'path_too_long' },
          { path: longName, reason: 'name_too_long' },
        ],
      },
      proof: { both: 0, neither: 2 },
    });
    expect([...body.copied.paths].sort()).toEqual(['docs/line\nbreak.md', 'docs/ok.md']);
    // The plan Platinum received holds only paths its rule takes.
    expect(platinum.plans.flatMap((p) => p.files.map((f) => f.path)).sort()).toEqual(['/Project/docs/line\nbreak.md', '/Project/docs/ok.md']);
    expect(Buffer.from((await driveFiles(projectId)).get('/Project/docs/line\nbreak.md')!.bytes).toString()).toBe('newline\n');
  });
});
