/**
 * Integration test (the real HTTP route and Postgres, a local git repository,
 * Platinum faked at `fetch`): the refusals of
 * `POST /v1/admin/api/projects/:id/project-folder/import` (Config Volume Plan
 * P6.1). Each one comes before any Drive write, with its status, `code` and
 * the paths it is about:
 *
 * - 409 `config_import_stale`: the tip's config files differ from the config volume head;
 * - 409 `project_folder_collision`: paths that would merge on the Drive (a
 *   case variant of `memory/`, a root `Apps`); a dry run lists them as uncopyable;
 * - 413 `project_folder_import_use_script`: over 500 files for the Drive.
 * A refusal leaves the project metadata without its `project_folder` record.
 * 409 `project_folder_taken` is `integration-project-folder-import-taken.test.ts`.
 */
import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';

const { findProjectDrive } = await import('../drives/service');
const { platinum, tipSha } = await import('./helpers/config-import');
const { CONFIG, commitIndexOnly, importedWorkspace, installProjectFolderImportSuite, postImport, projectMetadata } = await import('./helpers/project-folder-import');

installProjectFolderImportSuite('project-folder-import-refusals');

describe('POST /v1/admin/api/projects/:id/project-folder/import refuses before any Drive write', () => {
  test('a tip whose config differs from the config volume head: 409 config_import_stale with the paths', async () => {
    const { projectId, operator, repo } = await importedWorkspace('project-folder-stale');
    await repo.push({ 'agents/helper.md': 'You help more.\n' });
    platinum.reset();
    const res = await postImport(projectId, operator);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'config_import_stale', git_sha: tipSha(repo), paths: ['agents/helper.md'], total: 1 });
    expect(platinum.writes()).toEqual([]);
    expect(await findProjectDrive(projectId)).toBeNull();
  });

  test('paths that would merge on the Drive: 409 project_folder_collision with the paths; a dry run lists them as uncopyable', async () => {
    const files = { ...CONFIG, 'memory/a.md': 'lower\n', 'Apps/x.md': 'x\n', 'docs/ok.md': 'ok\n' };
    const { projectId, operator, repo } = await importedWorkspace('project-folder-collision', files, false, (r) => commitIndexOnly(r, 'Memory/a.md', 'upper\n'));
    expect(execFileSync('git', ['ls-tree', '-r', '--name-only', tipSha(repo)], { cwd: repo.upstream }).toString()).toContain('Memory/a.md\n');
    platinum.reset();
    const res = await postImport(projectId, operator);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'project_folder_collision', paths: ['Apps/x.md', 'Memory/a.md', 'memory/a.md'], total: 3 });
    expect(platinum.writes()).toEqual([]);
    expect(await projectMetadata(projectId)).not.toHaveProperty('project_folder');

    const dry = await postImport(projectId, operator, true);
    expect(dry.status).toBe(200);
    const body = await dry.json();
    expect(body).toMatchObject({
      status: 'would_copy',
      copied: { files: 1, paths: ['docs/ok.md'] },
      uncopyable: { files: 3, reasons: { collision: 3 } },
    });
    expect(body.proof).toEqual({
      volume_version_id: body.config_version_id,
      git_paths: 6,
      volume: 2,
      drive: 0,
      both: 0,
      neither: 4,
      neither_paths: [
        { path: 'Apps/x.md', why: 'uncopyable' },
        { path: 'Memory/a.md', why: 'uncopyable' },
        { path: 'docs/ok.md', why: 'absent' },
        { path: 'memory/a.md', why: 'uncopyable' },
      ],
    });
    expect(await projectMetadata(projectId)).not.toHaveProperty('project_folder');
  });

  test('over 500 files for the Drive: 413 project_folder_import_use_script naming the batch script', async () => {
    const many = Object.fromEntries(Array.from({ length: 501 }, (_, i) => [`docs/page-${i}.md`, `Page ${i}.\n`]));
    const { projectId, operator } = await importedWorkspace('project-folder-large', { ...CONFIG, ...many }, false);
    platinum.reset();
    const res = await postImport(projectId, operator);
    expect(res.status).toBe(413);
    const body = await res.json();
    expect(body).toMatchObject({ code: 'project_folder_import_use_script', limit_files: 500 });
    expect(body.error).toContain('src/scripts/config-volume-import.ts --project-folder');
    expect(platinum.writes()).toEqual([]);
  });
});
