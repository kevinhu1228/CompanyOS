import { beforeEach, expect, mock, test } from 'bun:test';
import type { ArtifactRow } from './service';
import type { DriveVolume, VolumeEntry, VolumeFileStat } from '../drives/volumes';

// Keep the real volume adapter (including internal-path filtering); only the
// Drive lookup/read boundary and its HTTP transport are fixtures.
const volume: DriveVolume = { name: 'artifact-files-test', region: null };
const drive = { driveId: 'drive-test' };
const requests: URL[] = [];
let entries: VolumeEntry[];
let stat: VolumeFileStat;
let cssVersion: string;
let activeStats = 0;
let peakStats = 0;
let storageFailure: { endpoint: string; status: number; code?: string } | undefined;
mock.module('../shared/db', () => ({ db: {} }));
mock.module('../drives/limits', () => ({ assertDriveFilesFit() {}, assertDriveWriteFits() {}, driveLimitsFor() {}, forgetDriveUsage() {} }));
mock.module('../drives/service', () => ({
  getDrive: async (id: string) => { expect(id).toBe(drive.driveId); return drive; },
  readDriveVolume: async (row: unknown, read: (v: DriveVolume) => unknown) => { expect(row).toBe(drive); return read(volume); },
  driveVolume: () => volume,
  ensurePersonalFolder() {}, ensureProjectDrive() {}, listFolderGrants() {},
  onlyVisiblePrivateGrants() {}, projectFolderGrantFor() {}, projectPrivateChannelFolders() {}, readOnlyOutside() {}, writeDriveVolume() {},
  // Names other importers of the drive service link against; inert in this suite.
  enforceDriveMounts() {}, findProjectDrive() {}, followAccessChange() {}, followPendingMountPass() {}, withinPromptFollowBudget() {}, followRepositoryAccess() {}, queueProjectFolderRecheck() {},
  recordBootedBox() {}, widenSessionReach() {},
}));
mock.module('../drives/project-folder', () => ({
  projectDriveState() {}, projectFolderOwnsPath() {},
  // drives/routes.ts, drives/service.ts and the project folder import read these; inert in this suite.
  PROJECT_FOLDER_DIR: '/Project', PROJECT_FOLDER_MOUNT_PRIORITY: -1, PROJECT_FOLDER_STRUCTURE: ['/Project', '/Project/Memory', '/Project/Apps'],
  markProjectFolderMade() {}, personProjectFolderLevel() {}, projectFolderGrant() {}, projectFolderLive() {}, projectFolderMade() {},
  sessionProjectFolderLevel() {},
}));
mock.module('../shared/platinum', () => ({
  isPlatinumConfigured: () => true,
  platinumRegionControlPlane: () => null,
  platinumFetch: async (path: string) => {
    const url = new URL(path, 'https://storage.example.test');
    requests.push(url);
    if (storageFailure && url.pathname.endsWith(storageFailure.endpoint)
      && url.searchParams.get('path') === '/site/style.css')
      return Response.json({ error: 'Synthetic storage failure', code: storageFailure.code }, { status: storageFailure.status });
    if (url.pathname.endsWith('/files/stat')) {
      activeStats++;
      peakStats = Math.max(peakStats, activeStats);
      await Promise.resolve();
      activeStats--;
      const path = url.searchParams.get('path');
      const entry = entries.find((entry) => entry.path === path);
      return Response.json(path === '/site/index.html' ? stat : { ...entry, version: cssVersion });
    }
    if (url.pathname.endsWith('/files/content')) return new Response('synthetic bytes');
    if (url.pathname.endsWith('/files')) return Response.json({ entries });
    throw new Error(`Unexpected storage request: ${url.pathname}`);
  },
}));
const { listFiles } = await import('./service');
const artifact = (root = '/site', folder = true): ArtifactRow => ({
  artifactId: 'synthetic-artifact', projectId: 'synthetic-project', accountId: 'synthetic-account',
  driveId: drive.driveId, root, entry: 'index.html', folder, title: 'Synthetic page',
  description: null, type: 'html', kind: null, visibility: 'project', sharedWithUserIds: [],
  pinnedByUserIds: [], createdByUserId: 'synthetic-user', createdBySessionId: null, space: null,
  agent: null, galleryFolderId: null, createdAt: new Date(0), updatedAt: new Date(0),
});
const file = (path: string, size = 20, mtime = 1000): VolumeEntry => ({ path, type: 'file', size, mtime });

beforeEach(() => {
  requests.length = 0;
  storageFailure = undefined;
  activeStats = peakStats = 0;
  entries = [file('/site/index.html'), file('/site/style.css')];
  stat = { ...file('/site/index.html'), version: 'entry-v1' };
  cssVersion = 'css-v1';
});

test('a same-size CSS-only edit changes its revision without changing the entry revision', async () => {
  const before = await listFiles(artifact());
  // Same size AND preserved mtime (e.g. rsync -t); only the storage ETag changes.
  cssVersion = 'css-v2';
  const after = await listFiles(artifact());
  expect(after[1]?.revision).not.toBe(before[1]?.revision);
  expect(before).toEqual([
    { path: 'index.html', size: 20, content_type: 'text/html; charset=utf-8', revision: 'entry-v1' },
    { path: 'style.css', size: 20, content_type: 'text/css; charset=utf-8', revision: 'css-v1' },
  ]);
  expect(after[0]).toEqual(before[0]);
  expect(after[1]).toEqual({ ...before[1], revision: 'css-v2' });
});

test('historical folder listing forwards the exact commit, recursively, and uses that snapshot metadata', async () => {
  entries = [file('/site/style.css', 20, 500)];
  expect(await listFiles(artifact(), 'commit-fixed')).toEqual([
    { path: 'style.css', size: 20, content_type: 'text/css; charset=utf-8', revision: 'css-v1' },
  ]);
  expect(requests).toHaveLength(2);
  expect(requests.every((url) => url.searchParams.get('at') === 'commit-fixed')).toBe(true);
  expect(requests[1]?.searchParams.get('path')).toBe('/site/style.css');
  expect(requests[0]?.searchParams.get('path')).toBe('/site');
  expect(requests[0]?.searchParams.get('recursive')).toBe('true');
});

test('root listing sorts relative files and hides directories, symlinks and Kortix bookkeeping', async () => {
  entries = [file('/z.css'), file('/.kortix-uploads/staged'),
    { ...file('/directory'), type: 'dir' }, file('/a/index.html'),
    { ...file('/link.css'), type: 'symlink' }, file('/.kortix-folded')];
  expect((await listFiles(artifact('/'))).map(({ path }) => path)).toEqual(['a/index.html', 'z.css']);
});

test('single-file listing prefers the storage version and forwards historical stat commit', async () => {
  expect(await listFiles(artifact('/site', false), 'commit-entry')).toEqual([
    { path: 'index.html', size: 20, content_type: 'text/html; charset=utf-8', revision: 'entry-v1' },
  ]);
  expect(requests).toHaveLength(1);
  expect(requests[0]?.pathname).toEndWith('/files/stat');
  expect(requests[0]?.searchParams.get('path')).toBe('/site/index.html');
  expect(requests[0]?.searchParams.get('at')).toBe('commit-entry');
});

test('single-file listing hashes bytes when storage has no version, even with preserved mtime', async () => {
  stat = { ...stat, version: null, mtime: 0 };
  expect((await listFiles(artifact('/site', false)))[0]?.revision).toBe(require('node:crypto').createHash('sha256').update('synthetic bytes').digest('hex'));
  expect(requests[1]?.pathname).toEndWith('/files/content');
  expect(requests[0]?.searchParams.has('at')).toBe(false);
});

test('a file removed between listing and stat does not hide the remaining artifact files', async () => {
  storageFailure = { endpoint: '/files/stat', status: 404 };
  expect((await listFiles(artifact())).map(file => file.path)).toEqual(['index.html']);
});

test('a versionless file removed between stat and read does not hide the remaining artifact files', async () => {
  cssVersion = '';
  storageFailure = { endpoint: '/files/content', status: 404 };
  expect((await listFiles(artifact())).map(file => file.path)).toEqual(['index.html']);
});

test('a missing volume or expired snapshot remains an authoritative listing failure', async () => {
  for (const code of ['volume_not_found', 'read_point_gone']) {
    storageFailure = { endpoint: '/files/stat', status: code === 'read_point_gone' ? 409 : 404, code };
    await expect(listFiles(artifact(), 'snapshot')).rejects.toMatchObject({ status: 404, code });
  }
});

test('file permission and transport failures still reject the listing', async () => {
  for (const status of [403, 500]) {
    storageFailure = { endpoint: '/files/stat', status };
    await expect(listFiles(artifact())).rejects.toMatchObject({ status: 503 });
  }
});

test('folder stats are bounded and never fetch asset bodies', async () => {
  entries = Array.from({ length: 35 }, (_, i) => file(`/site/asset-${i}.css`));
  expect(await listFiles(artifact())).toHaveLength(35);
  expect(peakStats).toBe(16);
  expect(requests.filter((url) => url.pathname.endsWith('/files/stat'))).toHaveLength(35);
  expect(requests).toHaveLength(36);
});
