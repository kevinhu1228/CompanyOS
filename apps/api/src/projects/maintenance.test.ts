import { describe, expect, mock, spyOn, test } from 'bun:test';
import * as realComputeMetering from '../billing/services/compute-metering';
import * as realSandboxReaper from './sandbox-reaper';
import * as realArchivedBoxRemoval from './reaping/archived-box-removal';
import * as realStuckProvisioning from './reaping/stuck-provisioning';
import * as realAttachments from '../connectors/attachments';
import { mockConfigModule } from './reaping/test-support/mock-config';

// maintenance.ts pulls in the real config module (which validates the real,
// dotenvx-encrypted process.env and calls process.exit on a bare `bun test`
// run — see the sibling sandbox-reaper.test.ts for the same pattern) plus a
// wide fan of DB/provider modules. `shouldForceResetStaleLock` is a pure
// function with none of that runtime surface, so everything below is purely
// to let the module load in isolation.
mock.module('../config', () => mockConfigModule());

// How many sweeps are in flight at once. A tracked sweep holds its slot for one
// timer turn, so sweeps that start together are counted together.
let sweepsInFlight = 0;
let maxSweepsInFlight = 0;
let trackedSweepCalls = 0;
let rejectBranches = false;
let rejectAttachments = false;
let distinctCounters = false;
const appSteps: string[] = [];
function tracked<T>(result: T): () => Promise<T> {
  return async () => {
    trackedSweepCalls += 1;
    sweepsInFlight += 1;
    maxSweepsInFlight = Math.max(maxSweepsInFlight, sweepsInFlight);
    await new Promise((resolve) => setTimeout(resolve, 2));
    sweepsInFlight -= 1;
    return result;
  };
}
// drives/project-folder.ts imports accountTokens and readStoredAgentGrant; never read here.
mock.module('@kortix/db', () => ({ accountTokens: {}, projectSessions: {}, projects: {}, readStoredAgentGrant: () => null }));
// The stub tables above carry no table config for qualifiedColumn to read.
mock.module('../shared/sql-qualified-column', () => ({ qualifiedColumn: () => '' }));
mock.module('../connectors/attachments', () => ({
  ...realAttachments,
  cleanupExpiredConnectorAttachments: () => rejectAttachments
    ? Promise.reject(new Error('attachment unavailable'))
    : tracked({ deleted: distinctCounters ? 17 : 0, errors: 0 })(),
}));
// sweepExpiredSessionBranches() (unlike the other maintenance subtasks) isn't
// wrapped in its own .catch() and makes a real chained db.select(...) call —
// give it an empty-result chain so runProjectMaintenance can complete.
mock.module('../shared/db', () => ({
  db: {
    select: () => ({
      from: () => ({
        innerJoin: () => ({
          where: () => ({
            // The branch sweep orders before it limits (deterministic drain, so
            // the planner's scan order can't crowd rows out of the batch), so
            // the stub has to be chainable through orderBy as well as limit.
            orderBy: () => ({ limit: async () => { if (rejectBranches) throw new Error('branch unavailable'); return []; } }),
            limit: async () => [],
          }),
        }),
        // The monitor-event retention sweep selects straight off one table
        // (no join) before deleting the batch it found.
        where: () => ({
          orderBy: () => ({ limit: async () => [] }),
          limit: async () => [],
        }),
      }),
    }),
    selectDistinct: () => ({ from: () => ({ where: async () => [] }) }),
  },
}));
mock.module('./git', () => ({ deleteRemoteSessionBranch: async () => false }));
// Spread the real module: `mock.module` replaces it WHOLESALE, so a stub that
// lists exports by hand deletes every export it omits — the failure surfaces in
// whatever unrelated file imports the missing name next, attributed to no test.
mock.module('../billing/services/compute-metering', () => ({
  ...realComputeMetering,
  reopenComputeForSandbox: async () => undefined,
  tickRunningComputeCharges: () => tracked({ settled: distinctCounters ? 23 : 0, reconciled: 0 })(),
}));
mock.module('../snapshots/builder', () => ({
  reconcileStaleBuilds: tracked({ checked: 0, closedReady: 0, closedFailed: 0 }),
}));
const emptyQuotaGcPass = async () => ({
  orgTotal: 0,
  managedCount: 0,
  eligible: 0,
  deleted: 0,
  deferred: 0,
  budgetUnresolved: false,
  dryRun: false,
});
mock.module('../snapshots/quota-gc', () => ({
  reconcileSnapshotQuota: emptyQuotaGcPass,
  reconcilePlatinumTemplateQuota: emptyQuotaGcPass,
}));
// Controllable per-test: the first call can be made to hang forever (to
// simulate the exact 2026-07-02 failure mode — an unbounded provider call
// stuck inside reapAndReconcileSandboxes), later calls resolve normally.
let reapAndReconcileSandboxesImpl = async () => ({
  candidates: 0,
  stopped: 0,
  reconciled: 0,
  billingClosed: 0,
  skipped: 0,
  errors: 0,
});

// The prompt-delivery backstop lives with the command queue it drains, not with
// the sandbox reaper — maintenance.ts is simply the tick that calls both.
mock.module('./session-lifecycle/undelivered-prompts', () => ({
  reconcileUndeliveredPrompts: tracked({ claimed: 0, succeeded: 0, failed: 0, queued: 0 }),
}));

mock.module('./session-lifecycle/runtime-wake-maintenance', () => ({
  reconcileRuntimeWakeFences: tracked({ checked: 0, stopped: 0, removed: 0, errors: 0 }),
}));

mock.module('./reaping/archived-box-removal', () => ({
  ...realArchivedBoxRemoval,
  removeArchivedProviderBoxes: tracked({ examined: 0, removed: 0, failed: 0 }),
}));

mock.module('./reaping/stuck-provisioning', () => ({
  ...realStuckProvisioning,
  convergeStuckProvisioningRuntimes: async () => ({
    examined: 0,
    activated: 0,
    parked: 0,
    lost: 0,
    archived: 0,
    errors: 0,
  }),
}));

mock.module('./sandbox-reaper', () => ({
  ...realSandboxReaper,
  reapAndReconcileSandboxes: () => reapAndReconcileSandboxesImpl(),
  reconcileOrphanComputeSessions: tracked({ checked: 0, closed: 0, errors: 0 }),
  reconcileStuckActiveSessions: async () => ({
    candidates: 0,
    reconciled: 0,
    billingClosed: 0,
    errors: 0,
  }),
  reapOrphanProviderBoxes: tracked({ listed: 0, orphans: 0, stopped: 0, errors: 0 }),
  countBillingInvariantViolations: async () => 0,
  // The mirror monitor: evidence-gated billing under-bills SILENTLY when the
  // reaper is starved, where wall-clock billing over-billed loudly.
  countStaleLivenessWindows: async () => 0,
  EMPTY_REAP_RESULT: {
    candidates: 0,
    matching: 0,
    deferred: 0,
    stopped: 0,
    hardStopped: 0,
    reconciled: 0,
    billingClosed: 0,
    skipped: 0,
    warmSkipped: 0,
    busyVetoed: 0,
    idleArmed: 0,
    errors: 0,
  },
}));

const appEmpty = { listed: 0, released: 0, pending: 0, deferred: 0, runtimesRemoved: 0, errors: 0 };
mock.module('../apps/retention', () => ({ sweepAppRetention: async () => {
  appSteps.push('retention');
  return { apps: 0, retired: 31, siteFilesReleased: 0, failedBuildLogLines: 0, artifacts: 37, errors: 0 };
} }));
mock.module('../apps/images', () => ({ EMPTY_APP_IMAGE_RECLAIM_RESULT: appEmpty, reclaimAppDeploymentImages: async () => {
  appSteps.push('images');
  return { ...appEmpty, listed: 41, released: 43 };
} }));
mock.module('../apps/static-site', () => ({ reclaimAppSiteBlobs: async () => {
  appSteps.push('blobs');
  return { reclaimed: 47, errors: 0 };
} }));
mock.module('../apps/volumes', () => ({ sweepAppVolumes: async () => {
  appSteps.push('volumes');
  return { purged: 53, snapshotted: 59, untagged: 0, errors: 0 };
} }));
mock.module('./session-lifecycle/consumption', () => ({ reconcileForwardedPrompts: async () => ({ scanned: 0, confirmed: 0, forceClosed: 0 }) }));
mock.module('./prompt-attachments', () => ({ cleanupExpiredPromptAttachments: async () => ({ deleted: 0, errors: 0 }) }));
mock.module('./reaping/parked-runtime-verification', () => ({ verifyParkedRuntimes: async () => ({ examined: 61, lost: 0, healed: 0, errors: 0 }) }));
mock.module('./lib/monitor-retire', () => ({ retireMonitorBoxes: async () => ({ retired: 0, errors: 0 }) }));
mock.module('./lib/app-runs', () => ({ purgeFiredAppRuns: async () => 0 }));
mock.module('./trigger-execution-store', () => ({ purgeExpiredTriggerRuns: async () => 0 }));
mock.module('./lib/trigger-run-outcome', () => ({ settleTriggerRunsFromTurns: async () => 0 }));
mock.module('./reaping/idle-volume-retire', () => ({ retireIdleVolumeBoxes: async () => ({ retired: 0, removed: 0, failed: 0, held: 0 }) }));

const {
  shouldForceResetStaleLock,
  runProjectMaintenance,
  runSweepsBounded,
  __isMaintenanceRunningForTest,
} = await import('./maintenance');

// R1.11: the sweeps of one cycle share the request pool (5 connections per
// process). Started together in one Promise.all, they held the whole pool and
// request traffic queued behind them.
describe('maintenance sweeps run with bounded concurrency', () => {
  test('one cycle never runs more than 3 sweeps at once, and runs every sweep', async () => {
    sweepsInFlight = 0;
    maxSweepsInFlight = 0;
    trackedSweepCalls = 0;
    await runProjectMaintenance();
    // 8 of the cycle's sweeps are tracked; before the change all 8 overlapped.
    expect(trackedSweepCalls).toBe(8);
    expect(maxSweepsInFlight).toBeLessThanOrEqual(3);
    expect(maxSweepsInFlight).toBeGreaterThan(1);
  });

  test('a rejecting sweep does not stop the others, results keep their order, and the rejection surfaces', async () => {
    const ran: number[] = [];
    const sweep = (id: number, fail = false) => async () => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      ran.push(id);
      if (fail) throw new Error(`sweep ${id} failed`);
      return id;
    };
    expect(await runSweepsBounded([sweep(1), sweep(2), sweep(3), sweep(4), sweep(5)], 2)).toEqual([
      1, 2, 3, 4, 5,
    ]);
    ran.length = 0;
    await expect(
      runSweepsBounded([sweep(1), sweep(2, true), sweep(3), sweep(4), sweep(5)], 2),
    ).rejects.toThrow('sweep 2 failed');
    expect(ran.sort()).toEqual([1, 2, 3, 4, 5]);
  });
});

// Regression coverage for the 2026-07-02 incident: an unbounded Daytona SDK
// call inside a maintenance cycle left `maintenanceRunning` stuck `true`
// forever (its `finally` never ran), silently killing the idle-sandbox
// reaper for hours and accumulating $39k+ in unbilled-idle compute across
// prod. Per-call timeouts (platform/providers/daytona.ts, shared/platinum.ts)
// fix the known cause; this watchdog is the independent backstop against an
// unknown future one — a held lock past the threshold must be force-reset,
// not trusted forever.
describe('shouldForceResetStaleLock', () => {
  test('does not reset a lock held for less than the threshold', () => {
    expect(shouldForceResetStaleLock(1_000, 15 * 60 * 1000)).toBe(false);
  });

  test('does not reset a lock at zero (a genuinely fresh cycle)', () => {
    expect(shouldForceResetStaleLock(0, 15 * 60 * 1000)).toBe(false);
  });

  test('does not reset a lock held for just under the threshold', () => {
    const threshold = 15 * 60 * 1000;
    expect(shouldForceResetStaleLock(threshold - 1, threshold)).toBe(false);
  });

  test('resets a lock held for exactly the threshold', () => {
    const threshold = 15 * 60 * 1000;
    expect(shouldForceResetStaleLock(threshold, threshold)).toBe(true);
  });

  test('resets a lock held well past the threshold (the incident shape — hours, not minutes)', () => {
    const threshold = 15 * 60 * 1000;
    const heldForMs = 3 * 60 * 60 * 1000; // 3 hours, as observed in prod
    expect(shouldForceResetStaleLock(heldForMs, threshold)).toBe(true);
  });
});

// Regression coverage for a bug caught in review of the watchdog itself: the
// first cut cleared `maintenanceRunning` unconditionally in `finally`, so an
// abandoned run that eventually settled in the background (it isn't
// cancelled — only its individual provider calls are now bounded) could
// clobber the lock a NEWER, legitimately-running cycle owned, letting a
// THIRD cycle start concurrently. The fix gates the `finally` release on a
// generation counter so only the run that's still current can release it.
describe('runProjectMaintenance stale-lock generation guard', () => {
  test("an abandoned run settling late does not release a newer run's lock", async () => {
    process.env.KORTIX_PROJECT_MAINTENANCE_STALL_MS = '20';

    let releaseHungRun: () => void = () => {};
    const hungRunSettled = new Promise<void>((resolve) => {
      releaseHungRun = resolve;
    });

    // Run A: hangs until we explicitly release it.
    reapAndReconcileSandboxesImpl = () =>
      hungRunSettled.then(() => ({
        candidates: 0,
        stopped: 0,
        reconciled: 0,
        billingClosed: 0,
        skipped: 0,
        errors: 0,
      }));
    const runA = runProjectMaintenance();

    // Let run A acquire the lock before we try to stall past the threshold.
    await new Promise((r) => setTimeout(r, 5));
    expect(__isMaintenanceRunningForTest()).toBe(true);

    // Wait past the (tiny, test-only) stall threshold, then start run B —
    // this is the watchdog force-reset path.
    await new Promise((r) => setTimeout(r, 30));
    reapAndReconcileSandboxesImpl = async () => ({
      candidates: 0,
      stopped: 0,
      reconciled: 0,
      billingClosed: 0,
      skipped: 0,
      errors: 0,
    });
    const errorSpy = mock((..._args: unknown[]) => {});
    const originalError = console.error;
    console.error = errorSpy;
    const runB = runProjectMaintenance();
    console.error = originalError;
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(String(errorSpy.mock.calls[0]?.[0])).toContain('STALLED');

    // Run B completes fully before run A's hang is ever released — proves
    // the lock is genuinely free for run B, not just "not yet re-acquired".
    await runB;
    expect(__isMaintenanceRunningForTest()).toBe(false);

    // NOW let the abandoned run A settle. Its `finally` must be a no-op:
    // generation-gated, so it does not flip the lock (already false) back on
    // in some inconsistent way, nor race a hypothetical run C that this test
    // doesn't even need to start to prove the point — it's simply neutered.
    releaseHungRun();
    await runA;
    expect(__isMaintenanceRunningForTest()).toBe(false);

    delete process.env.KORTIX_PROJECT_MAINTENANCE_STALL_MS;
  });
});


describe('maintenance cycle characterization', () => {
  test('out-of-order counters retain their names, heartbeat fields and App step order', async () => {
    const log = spyOn(console, 'log').mockImplementation(() => {});
    distinctCounters = true;
    appSteps.length = 0;
    try {
      await runProjectMaintenance();
      const completed = log.mock.calls.find((args) => args[0] === '[project-maintenance] completed');
      expect(completed?.[1]).toMatchObject({
        computeTick: { settled: 23, reconciled: 0 },
        connectorAttachments: { deleted: 17, errors: 0 },
        appImages: { listed: 41, released: 43, deploymentsRetired: 31, artifactsReclaimed: 37,
          siteBlobsReclaimed: 47, volumesPurged: 53, volumesSnapshotted: 59, errors: 0 },
      });
      const heartbeat = log.mock.calls.find((args) => args[0] === '[project-maintenance] heartbeat');
      expect(heartbeat).toContain('app_images_listed=41');
      expect(heartbeat).toContain('app_images_released=43');
      expect(heartbeat).toContain('app_deployments_retired=31');
      expect(heartbeat).toContain('app_artifacts_reclaimed=37');
      expect(heartbeat).toContain('app_site_blobs_reclaimed=47');
      expect(heartbeat).toContain('parked_verified=61');
      expect(heartbeat).toContain('action=true');
      expect(appSteps).toEqual(['retention', 'images', 'blobs', 'volumes']);
    } finally { distinctCounters = false; log.mockRestore(); }
  });

  test('a failed attachment sweep retains its exact warning and empty error result', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    const log = spyOn(console, 'log').mockImplementation(() => {});
    rejectAttachments = true;
    try {
      await runProjectMaintenance();
      expect(warn).toHaveBeenCalledWith('[project-maintenance] connector-attachment cleanup failed:', 'attachment unavailable');
      const completed = log.mock.calls.find((args) => args[0] === '[project-maintenance] completed');
      expect(completed?.[1]).toMatchObject({ connectorAttachments: { deleted: 0, errors: 1 } });
      expect(log.mock.calls.some((args) => args[0] === '[project-maintenance] heartbeat')).toBe(true);
    } finally { rejectAttachments = false; warn.mockRestore(); log.mockRestore(); }
  });

  test('branch-GC rejects only after the remaining sweeps settle and releases the cycle lock', async () => {
    rejectBranches = true;
    appSteps.length = 0;
    trackedSweepCalls = 0;
    try {
      await expect(runProjectMaintenance()).rejects.toThrow('branch unavailable');
      expect(appSteps).toEqual(['retention', 'images', 'blobs', 'volumes']);
      expect(trackedSweepCalls).toBe(8);
      expect(sweepsInFlight).toBe(0);
      expect(__isMaintenanceRunningForTest()).toBe(false);
    } finally { rejectBranches = false; }
  });
});
