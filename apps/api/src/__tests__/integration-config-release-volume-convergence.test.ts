/**
 * Integration test (real Postgres, Platinum faked at `fetch`, git from a local
 * upstream): convergence on config releases built from config volume versions
 * (Config Volume Plan P3.6).
 *
 * - The turn-end gate converges a box on a git release with no git call; the
 *   ledger records the version id, and the fallback rebuilds from the volume.
 * - The new-version function invalidates, publishes the served head,
 *   converges every running session of the project, and re-applies the
 *   network policy. Flag off, or an older version, writes no row.
 */
import { describe, expect, spyOn, test } from 'bun:test';

const { V, VERSION_1, VERSION_2, fake, store, rowOf, gitProject, workspace, counted, desired, publishDeps, useVolumeReleaseFixture } = await import('./helpers/config-release-volume');
const { projectSessions, sessionSandboxes } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { buildConfigRelease, CONFIG_RELEASE_FORMAT_V3 } = await import('../config-releases/builder');
const { resolveDesiredRelease } = await import('../config-releases/desired');
const { loadAgentRosterAtCommit } = await import('../config-releases/agent-roster');
const { __clearVolumeTreesForTests } = await import('../config-releases/volume-release');
const { __resetCompiledAtCommitForTests } = await import('../projects/lib/compile-agent-config');
const { servedConfigVolumeHead } = await import('../projects/lib/config-volume-head');
const { resolveCommitSha, readMirrorCommitSha } = await import('../projects/git/commits');
const { publishConfigRelease, readReleaseHead } = await import('../config-releases/publish');
const publishModule = await import('../config-releases/publish');
const { MemoryConfigReleaseLedger } = await import('../config-releases/__tests__/fakes');
const { convergeConfigIfBehind } = await import('../projects/lib/turn-start-convergence');
const turnStart = await import('../projects/lib/turn-start-convergence');
const convergence = await import('../projects/lib/session-config-convergence');
const networkApply = await import('../projects/lib/session-network-apply');
const { notifyConfigVersionSaved, listRunningSessionsOfProject } = await import('../projects/lib/config-convergence-triggers');
const { moveConfigVolumeHead } = await import('../projects/config-volume/rows');

useVolumeReleaseFixture('integration-config-release-volume-convergence');

describe('convergence on a volume release', () => {
  test('the turn-end gate finds a box on the git release behind, and converges with no git call', async () => {
    const w = await workspace('crv-converge', true);
    const gitRelease = await buildConfigRelease(w.project, w.sha, 'project', { store, noCache: true });
    let converged = 0;
    const run = await counted(() =>
      convergeConfigIfBehind('session-1', {
        loadTarget: async () => ({}) as never,
        desiredReleaseId: async () => (await desired(w.project)).descriptor.release_id,
        runningReleaseId: () => gitRelease.release_id,
        probeRunningRelease: async () => undefined,
        converge: async () => {
          converged++;
          return 'converged';
        },
        now: () => 0,
      }),
    );
    expect(run.value.decision).toBe('converged');
    expect([converged, run.git]).toEqual([1, 0]);
    // The box on the volume release: current, nothing runs.
    const volumeRelease = (await desired(w.project)).descriptor.release_id;
    const again = await counted(() =>
      convergeConfigIfBehind('session-1', {
        loadTarget: async () => ({}) as never,
        desiredReleaseId: async () => (await desired(w.project)).descriptor.release_id,
        runningReleaseId: () => volumeRelease,
        probeRunningRelease: async () => undefined,
        converge: async () => 'converged',
        now: () => 0,
      }),
    );
    expect([again.value.decision, again.git]).toEqual(['current', 0]);
  });

  test('the ledger records the version id; a quarantined head falls back to the proven version, rebuilt from the volume', async () => {
    const w = await workspace('crv-ledger', true, { [V(1)]: VERSION_1 });
    const ledger = new MemoryConfigReleaseLedger();
    const first = (await desired(w.project, ledger, { recordAssignment: true })).descriptor;
    expect(ledger.assigned.map((row) => row.sourceCommit)).toEqual([V(1)]);
    await ledger.recordProof({ projectId: w.projectId, releaseId: first.release_id!, sessionId: 's1' });
    // A new head that fails in 3 sessions.
    fake.volumes.get(w.cv.volume.name)!.set(V(2), new Map(Object.entries(VERSION_2)));
    const { moveConfigVolumeHead } = await import('../projects/config-volume/rows');
    await moveConfigVolumeHead(w.projectId, V(1), V(2));
    const second = (await desired(w.project, ledger)).descriptor;
    for (const sessionId of ['s1', 's2', 's3']) await ledger.recordFailure({ projectId: w.projectId, releaseId: second.release_id!, sessionId, reason: 'broken' });
    const run = await counted(() => desired(w.project, ledger));
    expect(run.git).toBe(0);
    expect(run.value.quarantinedReleaseId).toBe(second.release_id);
    expect(run.value.descriptor.release_id).toBe(first.release_id);
    expect(run.value.descriptor.source_version).toBe(V(1));
    expect(run.value.fallbackReason).toContain(`version ${V(1)}`);
  });

  test('a config volume outage while the fallback rebuilds: no fallback, and the answer still names why the head is not used', async () => {
    const w = await workspace('crv-ledger-outage', true, { [V(1)]: VERSION_1 });
    const ledger = new MemoryConfigReleaseLedger();
    const first = (await desired(w.project, ledger, { recordAssignment: true })).descriptor;
    await ledger.recordProof({ projectId: w.projectId, releaseId: first.release_id!, sessionId: 's1' });
    fake.volumes.get(w.cv.volume.name)!.set(V(2), new Map(Object.entries(VERSION_2)));
    await moveConfigVolumeHead(w.projectId, V(1), V(2));
    const second = (await desired(w.project, ledger)).descriptor;
    for (const sessionId of ['s1', 's2', 's3']) await ledger.recordFailure({ projectId: w.projectId, releaseId: second.release_id!, sessionId, reason: 'broken' });
    // The head's release stays cached; this replica holds nothing of V(1), and every Platinum call of its rebuild answers 503.
    __clearVolumeTreesForTests();
    __resetCompiledAtCommitForTests();
    const sleep = spyOn(Bun, 'sleep').mockResolvedValue(undefined);
    const rebuilds: string[] = [];
    try {
      const run = await resolveDesiredRelease(
        { project: w.project, baseRef: 'main', sessionAgent: null, repositoryAccess: true, format: CONFIG_RELEASE_FORMAT_V3, recordAssignment: false },
        {
          ledger,
          build: async (p, commit, variant) => {
            if (commit !== V(1)) return buildConfigRelease(p, commit, variant, { store });
            rebuilds.push(commit);
            fake.inject(/./, 503, 'unavailable', Number.MAX_SAFE_INTEGER);
            try {
              return await buildConfigRelease(p, commit, variant, { store, noCache: true });
            } finally {
              fake.clearFaults();
            }
          },
          resolveBase: resolveCommitSha,
          readBase: readMirrorCommitSha,
          checkBase: resolveCommitSha,
          loadRoster: loadAgentRosterAtCommit,
          volumeHead: servedConfigVolumeHead,
        },
      );
      expect(rebuilds).toEqual([V(1)]);
      // The quarantined head stays assigned (each box keeps its own last proven config), and the answer says why.
      expect(run.quarantinedReleaseId).toBeNull();
      expect(run.descriptor.release_id).toBe(second.release_id);
      expect(run.fallbackReason).toContain(`The latest config version (${V(2)}) failed to load in 2 sessions: broken`);
      expect(run.fallbackReason).toContain(`The last config that loaded (version ${V(1)}) could not be rebuilt`);
    } finally {
      sleep.mockRestore();
    }
  });
});

describe('the new-version function', () => {
  async function session(projectId: string, accountId: string, baseRef: string, status: 'running' | 'stopped', sandbox: 'active' | 'stopped') {
    const sessionId = crypto.randomUUID();
    await db.insert(projectSessions).values({ sessionId, accountId, projectId, branchName: `session/${sessionId}`, createdBy: crypto.randomUUID(), baseRef, status });
    await db.insert(sessionSandboxes).values({ sandboxId: crypto.randomUUID(), sessionId, accountId, projectId, externalId: `ext-${sessionId}`, status: sandbox });
    return sessionId;
  }

  test('invalidates, publishes the version, converges every running session of the project, and re-applies the network', async () => {
    const w = await workspace('crv-notify', true);
    const accountId = (await rowOf(w.projectId)).accountId;
    const onMain = await session(w.projectId, accountId, 'main', 'running', 'active');
    const onFeature = await session(w.projectId, accountId, 'feature', 'running', 'active');
    const onRelease = await session(w.projectId, accountId, 'release', 'running', 'active');
    await session(w.projectId, accountId, 'main', 'stopped', 'stopped');
    expect((await listRunningSessionsOfProject(w.projectId, 50)).sort()).toEqual([onMain, onFeature, onRelease].sort());

    const invalidate = spyOn(turnStart, 'invalidateDesiredRelease');
    const publish = spyOn(publishModule, 'schedulePublish').mockImplementation(() => {});
    const converge = spyOn(convergence, 'convergeSessionConfig').mockImplementation(async () => 'current');
    const network = spyOn(networkApply, 'scheduleProjectNetworkApply').mockImplementation(() => {});
    try {
      const run = await counted(async () => {
        notifyConfigVersionSaved(w.projectId, V(2), 'config-version');
        for (let i = 0; i < 200 && (network.mock.calls.length === 0 || converge.mock.calls.length < 3); i++) await new Promise((r) => setTimeout(r, 0));
      });
      expect(invalidate.mock.calls).toEqual([[w.projectId]]);
      // One publish of the default branch: it reads the served head after it takes its time.
      expect(publish.mock.calls.map(([projectId, ref, commit]) => [projectId, ref, commit ?? null])).toEqual([[w.projectId, 'main', null]]);
      expect(converge.mock.calls.map(([sessionId]) => sessionId).sort()).toEqual([onMain, onFeature, onRelease].sort());
      expect(network.mock.calls).toEqual([[w.projectId, 'main', 'config-version']]);
      expect(run.git).toBe(0);
    } finally {
      invalidate.mockRestore();
      publish.mockRestore();
      converge.mockRestore();
      network.mockRestore();
    }
  });

  test('publishes only the served head: flag off writes no row, and an older version after a newer one keeps the newer', async () => {
    // The publish reads the served head itself.
    const deps = publishDeps();
    const publishes: Promise<unknown>[] = [];
    const publish = spyOn(publishModule, 'schedulePublish').mockImplementation((projectId, ref, commit) => {
      publishes.push(rowOf(projectId).then((row) => publishConfigRelease(gitProject(row), ref, commit ?? null, deps)));
    });
    const converge = spyOn(convergence, 'convergeSessionConfig').mockImplementation(async () => 'current');
    const network = spyOn(networkApply, 'scheduleProjectNetworkApply').mockImplementation(() => {});
    const settle = async () => {
      for (let i = 0; i < 200 && network.mock.calls.length < 1; i++) await new Promise((r) => setTimeout(r, 0));
      await Promise.all(publishes);
    };
    try {
      const off = await workspace('crv-notify-off', false);
      notifyConfigVersionSaved(off.projectId, V(2), 'config-version');
      await settle();
      expect(publish.mock.calls).toEqual([]);
      expect(await readReleaseHead(off.projectId, 'main')).toBeNull();

      network.mockClear();
      const on = await workspace('crv-notify-order', true, { [V(1)]: VERSION_1, [V(2)]: VERSION_2, [V(3)]: VERSION_1 });
      notifyConfigVersionSaved(on.projectId, V(3), 'config-version');
      await settle();
      network.mockClear();
      notifyConfigVersionSaved(on.projectId, V(2), 'config-version');
      await settle();
      expect(publish.mock.calls.map(([, , commit]) => commit ?? null)).toEqual([null, null]);
      expect((await readReleaseHead(on.projectId, 'main'))!.sourceCommit).toBe(V(3));
    } finally {
      publish.mockRestore();
      converge.mockRestore();
      network.mockRestore();
    }
  });

  test('a project that does not exist: nothing published, no throw', async () => {
    const publish = spyOn(publishModule, 'schedulePublish').mockImplementation(() => {});
    try {
      expect(() => notifyConfigVersionSaved(crypto.randomUUID(), V(2), 'config-version')).not.toThrow();
      for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
      expect(publish.mock.calls).toEqual([]);
    } finally {
      publish.mockRestore();
    }
  });
});

