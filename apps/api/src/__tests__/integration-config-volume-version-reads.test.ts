/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`):
 * the reads at a config volume version id (`vc_…`). Config Volume Plan P3.7
 * follow-up 2.
 *
 * - `GET /config-archives/:treeId?version=vc_…` answers a version the volume
 *   holds with its archive, as a git commit's; a version it does not hold with
 *   `404`; and an outage with `503 config_volume_unavailable` and
 *   `Retry-After: 10`, never a `500`.
 * - A folder listing at a `vc_` ref of a workspace that has no config volume
 *   answers `404 ref not found`: no store can serve that ref. It is not an
 *   empty folder of the config volume.
 * - A folder listing at a `vc_` ref the workspace's config volume does not
 *   hold answers the same `404 ref not found`, as `/files/content` answers it.
 *   An outage of the volume is no missing ref: the listing answers `200` with
 *   no entries and `X-Kortix-Repo-Status: unavailable`, as the git listing
 *   answers a failed read.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import type { Workspace } from './helpers/config-volume-readers';

const { V1, readerFixtures } = await import('./helpers/config-volume-readers');
const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { __clearConfigReleaseCachesForTests, buildConfigRelease } = await import('../config-releases/builder');
const { __clearVolumeTreesForTests } = await import('../config-releases/volume-release');
const { MemoryConfigArchiveStore } = await import('../config-releases/__tests__/fakes');

const fake = fakePlatinum();
const fx = readerFixtures(fake, 'kortix-cv-version-reads-');
const sleep = spyOn(Bun, 'sleep').mockResolvedValue(undefined);

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-config-volume-version-reads');
  fx.install();
});
afterEach(() => {
  fake.clearFaults();
  __clearConfigReleaseCachesForTests();
  __clearVolumeTreesForTests();
});
afterAll(() => {
  sleep.mockRestore();
  fx.remove();
});

/** A version id no volume of this suite holds. */
const UNKNOWN = `vc_${'9'.padStart(26, '0')}`;

/** The tree id of `w`'s project release at `V1`, built in a store the route does not read: the route rebuilds it from the volume. */
async function releaseTree(w: Workspace): Promise<string> {
  const row = await fx.rowOf(w);
  const project = { projectId: w.projectId, repoUrl: row.repoUrl!, defaultBranch: row.defaultBranch, manifestPath: row.manifestPath ?? 'kortix.yaml', gitAuthToken: null, metadata: row.metadata };
  const release = await buildConfigRelease(project, V1, 'project', { store: new MemoryConfigArchiveStore(), noCache: true });
  __clearConfigReleaseCachesForTests();
  __clearVolumeTreesForTests();
  return release.config_tree_id!;
}

/** Status, `Retry-After`, `X-Kortix-Repo-Status`, type, the first two body bytes and `code` of an answer. */
async function get(w: Workspace, path: string) {
  const got = await fx.request(w, 'GET', path);
  const code = (() => {
    try {
      return (JSON.parse(got.text) as { code?: string }).code ?? null;
    } catch {
      return null;
    }
  })();
  return {
    status: got.status,
    retryAfter: got.headers.get('Retry-After'),
    repoStatus: got.headers.get('X-Kortix-Repo-Status'),
    type: got.headers.get('Content-Type'),
    magic: [...got.bytes.slice(0, 2)],
    code,
    text: got.text,
  };
}

describe('GET /config-archives at a config volume version', () => {
  test('a version the volume holds: 200, its gzip archive', async () => {
    const w = await fx.workspace('on');
    const tree = await releaseTree(w);
    expect(await get(w, `/v1/projects/${w.projectId}/config-archives/${tree}?version=${V1}`)).toMatchObject({ status: 200, type: 'application/gzip', magic: [0x1f, 0x8b] });
  });

  test('a version the volume does not hold: 404', async () => {
    const w = await fx.workspace('on');
    const tree = await releaseTree(w);
    expect(await get(w, `/v1/projects/${w.projectId}/config-archives/${tree}?version=${UNKNOWN}`)).toMatchObject({ status: 404 });
  });

  test('an outage: 503 config_volume_unavailable, Retry-After 10', async () => {
    const w = await fx.workspace('on');
    const tree = await releaseTree(w);
    fake.inject(/./, 503, 'unavailable', Number.MAX_SAFE_INTEGER);
    expect(await get(w, `/v1/projects/${w.projectId}/config-archives/${tree}?version=${V1}`)).toMatchObject({ status: 503, retryAfter: '10', code: 'config_volume_unavailable' });
  });
});

describe('a folder listing at a vc_ ref of a workspace with no config volume', () => {
  test('GET files?depth=1: 404 ref not found', async () => {
    const w = await fx.workspace('nohead');
    const got = await get(w, `/v1/projects/${w.projectId}/files?depth=1&ref=${V1}`);
    expect({ status: got.status, body: JSON.parse(got.text) }).toEqual({ status: 404, body: { error: 'ref not found' } });
  });

  test('GET files (recursive): 404 ref not found', async () => {
    const w = await fx.workspace('nohead');
    const got = await get(w, `/v1/projects/${w.projectId}/files?ref=${V1}`);
    expect({ status: got.status, body: JSON.parse(got.text) }).toEqual({ status: 404, body: { error: 'ref not found' } });
  });
});

describe('a folder listing at a vc_ ref of a workspace with a config volume', () => {
  for (const [listing, query] of [['?depth=1', 'depth=1&'], [' (recursive)', '']] as const) {
    test(`GET files${listing} at a version the volume does not hold: 404 ref not found`, async () => {
      const w = await fx.workspace('on');
      const got = await get(w, `/v1/projects/${w.projectId}/files?${query}ref=${UNKNOWN}`);
      expect({ status: got.status, repoStatus: got.repoStatus, body: JSON.parse(got.text) }).toEqual({ status: 404, repoStatus: null, body: { error: 'ref not found' } });
    });
  }

  test('GET files?depth=1 at a version it holds, during an outage: 200, no entries, X-Kortix-Repo-Status unavailable', async () => {
    const w = await fx.workspace('on');
    fake.inject(/^list /, 503, 'unavailable', Number.MAX_SAFE_INTEGER);
    const got = await get(w, `/v1/projects/${w.projectId}/files?depth=1&ref=${V1}`);
    expect({ status: got.status, repoStatus: got.repoStatus, body: JSON.parse(got.text) }).toEqual({
      status: 200,
      repoStatus: 'unavailable',
      body: { entries: [], truncated: false, next_cursor: null, source: 'config_volume' },
    });
  });

  test('GET files (recursive) at a version it holds, during an outage: 200, no files, X-Kortix-Repo-Status unavailable', async () => {
    const w = await fx.workspace('on');
    fake.inject(/^list /, 503, 'unavailable', Number.MAX_SAFE_INTEGER);
    const got = await get(w, `/v1/projects/${w.projectId}/files?ref=${V1}`);
    expect({ status: got.status, repoStatus: got.repoStatus, body: JSON.parse(got.text) }).toEqual({ status: 200, repoStatus: 'unavailable', body: [] });
  });
});
