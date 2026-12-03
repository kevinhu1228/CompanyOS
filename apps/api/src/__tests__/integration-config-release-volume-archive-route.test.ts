/**
 * Integration test (real Postgres, Platinum faked at `fetch`, git from a local
 * upstream): the config archive route of a release built from a config volume
 * version (Config Volume Plan P3.6), on a store miss.
 *
 * - It rebuilds from THIS project's volume and serves only a tree that
 *   matches; anything else is 404 and stores nothing.
 * - Its bounds: a known tree id answers with no provider read, one rebuild per
 *   archive at a time, a busy answer past the process bound, 413 for an
 *   over-cap version, remembered.
 * - An agent the version does not declare is refused before any file read;
 *   only a version the provider does not hold is remembered as unknown.
 */
import { describe, expect, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';
import type { TestProject } from './helpers/config-release-volume';

const { V, VERSION_1, VERSION_2, someTree, fake, store, workspace, contentReads, useVolumeReleaseFixture } = await import('./helpers/config-release-volume');
const builder = await import('../config-releases/builder');
const { buildConfigRelease, __clearConfigReleaseCachesForTests, TreeJobBusyError } = await import('../config-releases/builder');
const { knownVolumeOutcome: volumeOutcomeOf } = await import('../config-releases/builder');
const releaseTree = await import('../config-releases/release-tree');
const { ConfigArchiveTooLargeError, ConfigListTimeoutError } = await import('../config-releases/release-tree');
const volumeRelease = await import('../config-releases/volume-release');
const { __clearVolumeTreesForTests, __setVolumeBuildBoundsForTests, __setVolumeTreeMemoBudgetForTests, VolumeReleaseTooLargeError, readVolumeTree, volumeTreeId } = await import('../config-releases/volume-release');
const { serveVolumeArchive } = await import('../config-releases/serve-archive');
const { configArchiveKey } = await import('../config-releases/store');
const { MemoryConfigArchiveStore } = await import('../config-releases/__tests__/fakes');
const compileAgent = await import('../projects/lib/compile-agent-config');

useVolumeReleaseFixture('integration-config-release-volume-archive-route');

describe('the archive route on a store miss', () => {
  async function release(label: string) {
    const w = await workspace(label, true, { [V(1)]: VERSION_1, [V(2)]: VERSION_2 });
    const built = await buildConfigRelease(w.project, V(2), 'project', { store: new MemoryConfigArchiveStore(), noCache: true });
    return { w, treeId: built.config_tree_id! };
  }
  const serve = (project: TestProject, treeId: string, version: string) =>
    serveVolumeArchive(project, treeId, version, null, { store, publicOverride: null });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  test('the right version and tree: rebuilt from this project volume, served, then stored', async () => {
    const { w, treeId } = await release('crv-route-ok');
    const res = await serve(w.project, treeId, V(2));
    expect(res.status).toBe(200);
    const body = Buffer.from(await res.arrayBuffer());
    const tree = await readVolumeTree(w.project, V(2));
    expect(volumeTreeId([...tree.files.values()].map(({ file }) => file))).toBe(treeId);
    await settle();
    expect(store.objects.get(configArchiveKey(w.projectId, treeId))!.equals(body)).toBe(true);
  });

  test('an unknown version: 404, nothing stored', async () => {
    const { w, treeId } = await release('crv-route-unknown');
    expect((await serve(w.project, treeId, V(9))).status).toBe(404);
    await settle();
    expect(store.puts).toBe(0);
  });

  test("another workspace's version: 404, nothing stored", async () => {
    const { w } = await release('crv-route-mine');
    const other = await workspace('crv-route-other', true, { [V(7)]: VERSION_2 });
    const otherTree = (await buildConfigRelease(other.project, V(7), 'project', { store: new MemoryConfigArchiveStore(), noCache: true })).config_tree_id!;
    expect((await serve(w.project, otherTree, V(7))).status).toBe(404);
    await settle();
    expect(store.puts).toBe(0);
  });

  test('a version whose tree differs from the requested id: 404, nothing stored', async () => {
    const { w, treeId } = await release('crv-route-differs');
    expect((await serve(w.project, treeId, V(1))).status).toBe(404);
    await settle();
    expect(store.puts).toBe(0);
  });
});

describe("the archive route's bounds", () => {
  const serve = (project: TestProject, treeId: string, version: string) =>
    serveVolumeArchive(project, treeId, version, null, { store, publicOverride: null });

  test('a tree id other than the one a build found: 404 with no provider read', async () => {
    const w = await workspace('crv-bound-known', true);
    const treeId = (await buildConfigRelease(w.project, V(2), 'project', { store: new MemoryConfigArchiveStore(), noCache: true })).config_tree_id!;
    __clearVolumeTreesForTests();
    const before = fake.calls.length;
    const res = await serve(w.project, createHash('sha256').update('another tree').digest('hex'), V(2));
    expect([res.status, await res.json()]).toEqual([404, { error: 'Not found' }]);
    expect(fake.calls.length - before).toBe(0);
    // The known tree still rebuilds.
    expect((await serve(w.project, treeId, V(2))).status).toBe(200);
  });

  test('two concurrent requests for one archive share one rebuild', async () => {
    const w = await workspace('crv-bound-flight', true);
    const treeId = (await buildConfigRelease(w.project, V(2), 'project', { store: new MemoryConfigArchiveStore(), noCache: true })).config_tree_id!;
    __clearVolumeTreesForTests();
    const builds = spyOn(volumeRelease, 'buildVolumeArchive');
    const from = fake.reads.length;
    try {
      const [a, b] = await Promise.all([serve(w.project, treeId, V(2)), serve(w.project, treeId, V(2))]);
      expect([a.status, b.status]).toEqual([200, 200]);
      expect(Buffer.from(await a.arrayBuffer()).equals(Buffer.from(await b.arrayBuffer()))).toBe(true);
      expect(builds.mock.calls.length).toBe(1);
      const contents = fake.reads.slice(from).filter((read) => read.route === 'content').map((read) => read.path);
      expect(contents.length).toBe(new Set(contents).size);
    } finally {
      builds.mockRestore();
    }
  });

  test('past the process bound: the busy answer of the git branch, for the route and for a release build', async () => {
    const w = await workspace('crv-bound-busy', true);
    const treeId = (await buildConfigRelease(w.project, V(2), 'project', { store: new MemoryConfigArchiveStore(), noCache: true })).config_tree_id!;
    // V(1)'s governance compiles now; the gate below then holds only file reads.
    await buildConfigRelease(w.project, V(1), 'project', { store: new MemoryConfigArchiveStore(), noCache: true });
    __clearVolumeTreesForTests();
    __clearConfigReleaseCachesForTests();
    __setVolumeBuildBoundsForTests({ builds: 1, maxWaiting: 0 });
    const gate = fake.gate();
    try {
      const held = serve(w.project, treeId, V(2));
      while (gate.pending() === 0) await new Promise((r) => setTimeout(r, 0));
      const busy = await serve(w.project, treeId, V(1));
      expect(busy.status).toBe(503);
      expect(await busy.json()).toEqual({ error: new TreeJobBusyError(w.projectId).message });
      const release = await buildConfigRelease(w.project, V(1), 'project', { store, noCache: true });
      expect([release.release_id, release.deferred, release.reason]).toEqual([null, true, new TreeJobBusyError(w.projectId).message]);
      gate.release();
      expect((await held).status).toBe(200);
    } finally {
      gate.release();
      __setVolumeBuildBoundsForTests();
    }
  });


  test('an agent name the git branch refuses: 404 with no provider read', async () => {
    const w = await workspace('crv-bound-agent-name', true);
    const before = fake.calls.length;
    const res = await serveVolumeArchive(w.project, createHash('sha256').update('x').digest('hex'), V(2), 'agent:../x', { store, publicOverride: null });
    expect([res.status, await res.json()]).toEqual([404, { error: 'Not found' }]);
    expect(fake.calls.length - before).toBe(0);
  });

  test('an agent the version does not declare: 404, and again with no provider read and no compile', async () => {
    const w = await workspace('crv-bound-agent-unknown', true);
    const tree = createHash('sha256').update('x').digest('hex');
    const ask = () => serveVolumeArchive(w.project, tree, V(2), 'agent:nobody', { store, publicOverride: null });
    expect([(await ask()).status, store.puts]).toEqual([404, 0]);
    __clearVolumeTreesForTests();
    const before = fake.calls.length;
    const compiles = spyOn(compileAgent, 'resolveSelectedAgentConfigForSession');
    try {
      expect((await ask()).status).toBe(404);
      expect([fake.calls.length - before, compiles.mock.calls.length]).toEqual([0, 0]);
    } finally {
      compiles.mockRestore();
    }
  });

  test('an over-cap error of the file list answers 413, as the archive cap does', async () => {
    const w = await workspace('crv-bound-413', true);
    const tooLarge = spyOn(builder, 'rebuildVolumeArchive').mockRejectedValue(new ConfigArchiveTooLargeError(64, 128));
    try {
      expect((await serve(w.project, createHash('sha256').update('x').digest('hex'), V(2))).status).toBe(413);
    } finally {
      tooLarge.mockRestore();
    }
  });

  test('an archive the route found over the cap answers 413 again with no provider read', async () => {
    const w = await workspace('crv-bound-413-known', true);
    const treeId = createHash('sha256').update('over the cap').digest('hex');
    const overCap = spyOn(volumeRelease, 'buildVolumeArchive').mockRejectedValueOnce(new VolumeReleaseTooLargeError(V(2), 64, 128, 'archive'));
    try {
      expect((await serve(w.project, treeId, V(2))).status).toBe(413);
      __clearVolumeTreesForTests();
      const before = fake.calls.length;
      expect((await serve(w.project, treeId, V(2))).status).toBe(413);
      expect(fake.calls.length - before).toBe(0);
    } finally {
      overCap.mockRestore();
    }
  });
});

describe('what the route remembers about a version', () => {
  const serve = (project: TestProject, treeId: string, version: string, variant: Parameters<typeof serveVolumeArchive>[3] = null) =>
    serveVolumeArchive(project, treeId, version, variant, { store, publicOverride: null });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  test('an agent the version does not declare is refused before any file of the version is read', async () => {
    const w = await workspace('crv-d1-compile-first', true);
    // No tree is kept: every read of the version would be a full read.
    __setVolumeTreeMemoBudgetForTests(1);
    try {
      for (const name of ['nobody-1', 'nobody-2']) {
        const from = fake.reads.length;
        expect((await serve(w.project, someTree(name), V(2), `agent:${name}`)).status).toBe(404);
        const read = contentReads(from);
        // The governance compile reads the manifest; no file the release would ship is read.
        for (const path of ['assets/logo.bin', 'tools/run.sh', 'AGENTS.md']) expect([name, path, read.includes(path)]).toEqual([name, path, false]);
      }
    } finally {
      __setVolumeTreeMemoBudgetForTests();
    }
  });

  test('a version the provider does not hold (commit_not_found) is remembered: the second request reads nothing', async () => {
    const w = await workspace('crv-d1-unknown', true);
    expect((await serve(w.project, someTree('unknown'), V(9))).status).toBe(404);
    const before = fake.calls.length;
    expect((await serve(w.project, someTree('unknown'), V(9))).status).toBe(404);
    expect(fake.calls.length - before).toBe(0);
  });

  test('a transient answer is never remembered: index_pending, then valid, serves 200 on the second request', async () => {
    const w = await workspace('crv-d1-transient', true);
    const treeId = (await buildConfigRelease(w.project, V(2), 'project', { store: new MemoryConfigArchiveStore(), noCache: true })).config_tree_id!;
    __clearConfigReleaseCachesForTests();
    __clearVolumeTreesForTests();
    // The read retries `index_pending` 5 times with waits: the waits take no time here.
    const sleep = spyOn(Bun, 'sleep').mockResolvedValue(undefined);
    try {
      fake.inject(/^list /, 409, 'index_pending', 6);
      await expect(serve(w.project, treeId, V(2))).rejects.toThrow();
      expect(volumeOutcomeOf(w.projectId, V(2), 'project')).toBeUndefined();
      expect((await serve(w.project, treeId, V(2))).status).toBe(200);
      // A read point the provider no longer keeps is no answer about the version either: 404 now, not remembered.
      store.reset();
      __clearVolumeTreesForTests();
      fake.inject(/^list /, 410, 'read_point_gone', 1);
      expect((await serve(w.project, treeId, V(2))).status).toBe(404);
      expect((await serve(w.project, treeId, V(2))).status).toBe(200);
    } finally {
      sleep.mockRestore();
    }
  });


  test('a wall-time stop is remembered as busy: 503 with no provider read inside its window, a build after it, and a window twice as long after a second stop', async () => {
    const w = await workspace('crv-f3-busy', true);
    const treeId = (await buildConfigRelease(w.project, V(2), 'agent:from-volume', { store: new MemoryConfigArchiveStore(), noCache: true })).config_tree_id!;
    __clearConfigReleaseCachesForTests();
    __clearVolumeTreesForTests();
    let now = Date.now();
    const clock = spyOn(Date, 'now').mockImplementation(() => now);
    const slow = spyOn(releaseTree, 'agentReleaseFilesFrom').mockRejectedValueOnce(new ConfigListTimeoutError());
    /** The route's answer, whether a file list ran, and the provider requests it made. */
    const ask = async () => {
      const [lists, requests] = [slow.mock.calls.length, fake.calls.length];
      const res = await serve(w.project, treeId, V(2), 'agent:from-volume');
      return [res.status, slow.mock.calls.length > lists ? 'built' : 'not built', fake.calls.length - requests];
    };
    try {
      expect((await ask()).slice(0, 2)).toEqual([503, 'built']);
      // Inside the 1 min window: busy with no provider request; a release build is deferred with none either.
      now += 30_000;
      expect(await ask()).toEqual([503, 'not built', 0]);
      const before = fake.calls.length;
      const deferred = await buildConfigRelease(w.project, V(2), 'agent:from-volume', { store, noCache: true });
      expect([deferred.deferred, fake.calls.length - before]).toEqual([true, 0]);
      // After it: a build, which stops again; the next window is 2 min.
      now += 31_000;
      slow.mockRejectedValueOnce(new ConfigListTimeoutError());
      expect((await ask()).slice(0, 2)).toEqual([503, 'built']);
      now += 61_000;
      expect(await ask()).toEqual([503, 'not built', 0]);
      now += 60_000;
      expect((await ask()).slice(0, 2)).toEqual([200, 'built']);
    } finally {
      slow.mockRestore();
      clock.mockRestore();
    }
  });

  test('the busy window doubles to 4 min under its 15 min cap, and a finished build starts it at 1 min again', async () => {
    const w = await workspace('crv-f3-window', true);
    const treeId = (await buildConfigRelease(w.project, V(2), 'agent:from-volume', { store: new MemoryConfigArchiveStore(), noCache: true })).config_tree_id!;
    __clearConfigReleaseCachesForTests();
    __clearVolumeTreesForTests();
    let now = Date.now();
    const clock = spyOn(Date, 'now').mockImplementation(() => now);
    const slow = spyOn(releaseTree, 'agentReleaseFilesFrom');
    /** The route's answer, whether a file list ran, and the provider requests it made; `stop` makes its file list stop on wall time. */
    const ask = async (stop = false) => {
      if (stop) slow.mockRejectedValueOnce(new ConfigListTimeoutError());
      const [lists, requests] = [slow.mock.calls.length, fake.calls.length];
      const res = await serve(w.project, treeId, V(2), 'agent:from-volume');
      return [res.status, slow.mock.calls.length > lists ? 'built' : 'not built', fake.calls.length - requests];
    };
    try {
      // Three stops, each past the window before it: 1 min, 2 min, then 4 min.
      expect((await ask(true)).slice(0, 2)).toEqual([503, 'built']);
      now += 61_000;
      expect((await ask(true)).slice(0, 2)).toEqual([503, 'built']);
      now += 121_000;
      expect((await ask(true)).slice(0, 2)).toEqual([503, 'built']);
      now += 3 * 60_000;
      expect(await ask()).toEqual([503, 'not built', 0]);
      // Past the 4 min window: a finished build, which ends the window.
      now += 61_000;
      expect((await ask()).slice(0, 2)).toEqual([200, 'built']);
      // The next request must rebuild, not read the stored archive.
      await settle();
      store.reset();
      expect((await ask(true)).slice(0, 2)).toEqual([503, 'built']);
      now += 61_000;
      expect((await ask()).slice(0, 2)).toEqual([200, 'built']);
    } finally {
      slow.mockRestore();
      clock.mockRestore();
    }
  });
});
