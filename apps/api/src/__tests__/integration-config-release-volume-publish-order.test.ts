/**
 * Integration test (real Postgres, Platinum faked at `fetch`, git from a local
 * upstream): the order of config release publishes on a workspace served from
 * its config volume (Config Volume Plan P3.6).
 *
 * - A publish reads the served tip after it takes the time its row is
 *   ordered by: a late publish, a box poll that read an older version, or a
 *   git commit read before a flag flip never replaces a newer row.
 * - A volume version given by a caller is never published as given.
 * - The git config summary follows the tip the publish resolved.
 */
import { describe, expect, spyOn, test } from 'bun:test';

const { V, VERSION_1, fake, store, rowOf, gitProject, workspace, publishDeps, useVolumeReleaseFixture } = await import('./helpers/config-release-volume');
const { buildConfigRelease } = await import('../config-releases/builder');
const { publishConfigRelease, readReleaseHead } = await import('../config-releases/publish');
const publishModule = await import('../config-releases/publish');
const { loadAgentRosterAtCommit } = await import('../config-releases/agent-roster');
const { MemoryConfigReleaseLedger } = await import('../config-releases/__tests__/fakes');
const convergence = await import('../projects/lib/session-config-convergence');
const networkApply = await import('../projects/lib/session-network-apply');
const { notifyConfigVersionSaved } = await import('../projects/lib/config-convergence-triggers');
const { moveConfigVolumeHead } = await import('../projects/config-volume/rows');

useVolumeReleaseFixture('integration-config-release-volume-publish-order');

describe('a publish never writes an older tip over a newer row', () => {
  test('a late publish for an older version leaves the row on the newer one (an injected clock)', async () => {
    const w = await workspace('crv-d4-late', true);
    let clock = 0;
    const deps: NonNullable<Parameters<typeof publishConfigRelease>[3]> = {
      build: (p, commit) => buildConfigRelease(p, commit, 'project', { store }),
      roster: loadAgentRosterAtCommit,
      resolveTip: (p, ref) => publishModule.resolvePublishTip(p, ref),
      store: () => store,
      ledger: new MemoryConfigReleaseLedger(),
      now: () => new Date(clock),
      schedule: () => {},
    };
    const held: Array<() => Promise<unknown>> = [];
    const publish = spyOn(publishModule, 'schedulePublish').mockImplementation((projectId, ref, commit) => {
      held.push(() => rowOf(projectId).then((row) => publishConfigRelease(gitProject(row), ref, commit ?? null, deps)));
    });
    const converge = spyOn(convergence, 'convergeSessionConfig').mockImplementation(async () => 'current');
    const network = spyOn(networkApply, 'scheduleProjectNetworkApply').mockImplementation(() => {});
    const settle = async (calls: number) => {
      for (let i = 0; i < 200 && network.mock.calls.length < calls; i++) await new Promise((r) => setTimeout(r, 0));
    };
    try {
      // A slow process checks that V(2) is the head, then waits.
      notifyConfigVersionSaved(w.projectId, V(2), 'config-version');
      await settle(1);
      // V(3) is saved and published first.
      fake.volumes.get(w.cv.volume.name)!.set(V(3), new Map(Object.entries(VERSION_1)));
      await moveConfigVolumeHead(w.projectId, V(2), V(3));
      notifyConfigVersionSaved(w.projectId, V(3), 'config-version');
      await settle(2);
      expect(held.length).toBe(2);
      clock = 200;
      await held[1]!();
      expect((await readReleaseHead(w.projectId, 'main'))!.sourceCommit).toBe(V(3));
      // The slow process publishes last, at a later time.
      clock = 300;
      await held[0]!();
      expect((await readReleaseHead(w.projectId, 'main'))!.sourceCommit).toBe(V(3));
    } finally {
      publish.mockRestore();
      converge.mockRestore();
      network.mockRestore();
    }
  });

  /** A clock that moves 1 s forward on each read. */
  const ticking = () => {
    let at = Date.parse('2026-01-01T00:00:00Z');
    return () => new Date((at += 1_000));
  };
  /** Run what `notePublishedTip` (the descriptor route's call on each box poll) schedules, later, with `deps`. */
  async function polled(projectId: string, tip: string, deps: ReturnType<typeof publishDeps>) {
    const scheduled: Array<string | null> = [];
    const publish = spyOn(publishModule, 'schedulePublish').mockImplementation((_projectId, _ref, commit) => {
      scheduled.push(commit ?? null);
    });
    try {
      publishModule.notePublishedTip(projectId, 'main', tip);
    } finally {
      publish.mockRestore();
    }
    expect(scheduled).toEqual([tip]);
    const row = await rowOf(projectId);
    return publishConfigRelease(gitProject(row), 'main', scheduled[0]!, deps);
  }

  test('a box poll that read v2 and lands after a save of v3 leaves the row on v3', async () => {
    const w = await workspace('crv-f1-poll', true);
    const deps = publishDeps({ now: ticking() });
    expect(await publishConfigRelease(w.project, 'main', null, deps)).toBe('published');
    // V(3) is saved and published while the poll that read V(2) is still on its way.
    fake.volumes.get(w.cv.volume.name)!.set(V(3), new Map(Object.entries(VERSION_1)));
    await moveConfigVolumeHead(w.projectId, V(2), V(3));
    expect(await publishConfigRelease(w.project, 'main', null, deps)).toBe('published');
    await polled(w.projectId, V(2), deps);
    expect((await readReleaseHead(w.projectId, 'main'))!.sourceCommit).toBe(V(3));
  });

  test('a git tip read just before the flag went on never replaces the volume head row', async () => {
    const w = await workspace('crv-f1-git', true);
    const deps = publishDeps({ now: ticking() });
    expect(await publishConfigRelease(w.project, 'main', null, deps)).toBe('published');
    await polled(w.projectId, w.sha, deps);
    expect((await readReleaseHead(w.projectId, 'main'))!.sourceCommit).toBe(V(2));
  });

  test('a volume version read just before the flag went off is never published: the row names the git tip', async () => {
    const w = await workspace('crv-f1-off', false);
    await polled(w.projectId, V(2), publishDeps({ now: ticking() }));
    expect((await readReleaseHead(w.projectId, 'main'))!.sourceCommit).toBe(w.sha);
  });

  test('a publish takes its time before it reads the tip: one that read v2 first and wrote last keeps the row on v3', async () => {
    const w = await workspace('crv-f2-order', true);
    fake.volumes.get(w.cv.volume.name)!.set(V(3), new Map(Object.entries(VERSION_1)));
    const now = ticking();
    let served = V(2);
    let readFirst: () => void = () => {};
    const firstRead = new Promise<void>((resolve) => (readFirst = resolve));
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    // Publish A reads V(2), then waits; publish B reads V(3) and writes; then A writes.
    const a = publishConfigRelease(w.project, 'main', null, publishDeps({
      now,
      resolveTip: async () => {
        const tip = served;
        readFirst();
        await gate;
        return tip;
      },
    }));
    await firstRead;
    served = V(3);
    expect(await publishConfigRelease(w.project, 'main', null, publishDeps({ now, resolveTip: async () => served }))).toBe('published');
    release();
    await a;
    expect((await readReleaseHead(w.projectId, 'main'))!.sourceCommit).toBe(V(3));
  });

  test('the git config summary follows the tip the publish resolved: a git tip gets one, a volume version none', async () => {
    const summaries: Array<[string, string]> = [];
    const summary = (_projectId: string, ref: string, tip: string) => void summaries.push([ref, tip]);
    // A session pinned to V(1) just before the flag went off: its publish resolves the git tip.
    const off = await workspace('crv-cr4-off', false);
    await publishConfigRelease(off.project, 'main', V(1), publishDeps({ summary }));
    expect(summaries).toEqual([['main', off.sha]]);
    summaries.length = 0;
    const on = await workspace('crv-cr4-on', true);
    await publishConfigRelease(on.project, 'main', null, publishDeps({ summary }));
    expect(summaries).toEqual([]);
  });
});
