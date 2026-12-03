/**
 * Integration test (the real HTTP route and Postgres, a local git repository,
 * Platinum faked at `fetch`): `POST /v1/admin/api/projects/:id/project-folder/import`
 * (Config Volume Plan P6.1) refuses a `/Project` it did not make, before any
 * Drive write: 409 `project_folder_taken` with the paths, when `/Project`
 * holds files or folder grants Kortix did not make. They stay, and the project
 * metadata stays without its `project_folder` record. The other refusals are
 * `integration-project-folder-import-refusals.test.ts`.
 */
import { describe, expect, test } from 'bun:test';

const { ensureProjectDrive, listFolderGrants, openVolumeFor, setFolderGrant } = await import('../drives/service');
const { ensureAgentServiceAccount } = await import('../repositories/service-accounts');
const { platinum, putFakeFile } = await import('./helpers/config-import');
const { driveFiles, importedWorkspace, installProjectFolderImportSuite, postImport, projectMetadata } = await import('./helpers/project-folder-import');

installProjectFolderImportSuite('project-folder-import-taken');

describe('POST /v1/admin/api/projects/:id/project-folder/import refuses before any Drive write', () => {
  test('a /Project that holds files Kortix did not make: 409 project_folder_taken, and they stay', async () => {
    const { projectId, accountId, operator } = await importedWorkspace('project-folder-taken');
    const drive = await ensureProjectDrive(accountId, projectId);
    await openVolumeFor(drive);
    putFakeFile(drive.platinumVolumeName, '/Project/plan.md', Buffer.from('mine\n'));
    platinum.reset();
    const res = await postImport(projectId, operator);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'project_folder_taken', paths: ['/Project/plan.md'], total: 1 });
    expect(platinum.writes()).toEqual([]);
    expect([...(await driveFiles(projectId)).keys()]).toEqual(['/Project/plan.md']);
    expect(await projectMetadata(projectId)).not.toHaveProperty('project_folder');
  });

  test('a /Project that holds only a folder grant Kortix did not make: 409 project_folder_taken, and the grant stays', async () => {
    const { projectId, accountId, operator } = await importedWorkspace('project-folder-taken-grant');
    const drive = await ensureProjectDrive(accountId, projectId);
    await openVolumeFor(drive);
    // A folder shared with an agent: a grant that reaches someone (listFolderGrants), on a folder with no file yet.
    const helper = await ensureAgentServiceAccount({ accountId, projectId, agentName: 'helper' });
    await setFolderGrant({ drive, path: '/Project/shared', principal: { type: 'agent', id: helper }, level: 'read', grantedBy: null });
    platinum.reset();
    const res = await postImport(projectId, operator);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'project_folder_taken', paths: ['/Project/shared'], total: 1 });
    expect(platinum.writes()).toEqual([]);
    expect([...(await driveFiles(projectId)).keys()]).toEqual([]);
    expect((await listFolderGrants(drive)).map((g) => g.path)).toContain('/Project/shared');
    expect(await projectMetadata(projectId)).not.toHaveProperty('project_folder');
  });
});
