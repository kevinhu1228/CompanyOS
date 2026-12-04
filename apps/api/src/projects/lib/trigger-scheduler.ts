import { logger } from '../../lib/logger';
import { isLeader } from '../../shared/leader-election';
import { claimDueScheduleSlots, claimTriggerExecutions } from '../trigger-execution-store';
import { runTriggerExecution } from './trigger-execution-run';
import { checkAppTriggerSilence } from './app-trigger-silence';
import { resumeSetupPausesTick } from './trigger-setup-pause';
import { runProjectConnectorSweep } from './trigger-connector-sweep';
import { schedulerHealth, triggerScheduleClaimLimit, triggerExecutionConcurrency, connectorSweepIntervalMs, mapWithConcurrency, schedulerSweepIsStale } from './trigger-scheduler-state';

export let triggerSweepRunning = false;
let triggerExecutionDrainRunning = false;

/**
 * Loads cataloged trigger projects and fires due cron triggers.
 *
 * Trigger configuration stays in git. The runtime table is the project catalog
 * and the last-fire state store.
 */

export let lastConnectorSweepAt = 0;

export async function runProjectTriggerSweep(now = new Date()): Promise<{
  projects: number;
  scanned: number;
  fired: number;
  queued: number;
  failed: number;
  skipped: number;
}> {
  if (triggerSweepRunning) {
    return {
      projects: 0,
      scanned: 0,
      fired: 0,
      queued: 0,
      failed: 0,
      skipped: 0,
    };
  }
  triggerSweepRunning = true;
  const startedMs = Date.now();
  schedulerHealth.lastSweepStartedAt = now.toISOString();
  const result = {
    projects: 0,
    scanned: 0,
    fired: 0,
    queued: 0,
    failed: 0,
    skipped: 0,
  };
  let status: 'completed' | 'failed' = 'completed';
  try {
    await runGitTriggerSweep(now, result);
    schedulerHealth.lastError = null;
    return result;
  } catch (err) {
    status = 'failed';
    schedulerHealth.lastError = err instanceof Error ? err.message : String(err);
    console.error('[project-triggers/git] sweep failed', err);
    return result;
  } finally {
    schedulerHealth.lastSweepCompletedAt = new Date().toISOString();
    schedulerHealth.lastSweepDurationMs = Date.now() - startedMs;
    schedulerHealth.lastResult = result;
    triggerSweepRunning = false;
    if (status === 'failed' || result.scanned > 0) {
      console.log('[project-triggers] schedule claim completed', {
        status,
        durationMs: schedulerHealth.lastSweepDurationMs,
        ...result,
        error: schedulerHealth.lastError,
      });
    }
  }
}

/**
 * Reconcile bounded, rotating batches of manifest projects.
 *
 * UI CRUD and `kortix ship` reconcile inline. The discovery batch catches raw
 * git pushes. The catalog batch refreshes known trigger and connector projects.
 */

export async function runGitTriggerSweep(
  now: Date,
  accumulator: {
    projects: number;
    scanned: number;
    fired: number;
    queued: number;
    failed: number;
    skipped: number;
  },
): Promise<void> {
  const claimedSlots = await claimDueScheduleSlots({
    now,
    limit: triggerScheduleClaimLimit(),
  });
  if (claimedSlots.length > 0) {
    const batchMaxClaimLagMs = Math.max(
      ...claimedSlots.map((slot) =>
        Math.max(0, now.getTime() - slot.execution.scheduledFor.getTime()),
      ),
    );
    schedulerHealth.lastClaimLagMs = batchMaxClaimLagMs;
    schedulerHealth.maxObservedClaimLagMs = Math.max(
      schedulerHealth.maxObservedClaimLagMs ?? 0,
      batchMaxClaimLagMs,
    );
  }
  accumulator.scanned += claimedSlots.length;
  accumulator.projects += new Set(claimedSlots.map((slot) => slot.execution.projectId)).size;
}

export async function drainTriggerExecutionQueue(
  now = new Date(),
): Promise<{ fired: number; queued: number; failed: number; skipped: number }> {
  if (triggerExecutionDrainRunning) {
    return { fired: 0, queued: 0, failed: 0, skipped: 0 };
  }
  triggerExecutionDrainRunning = true;
  schedulerHealth.lastExecutionDrainStartedAt = now.toISOString();
  try {
    const rows = await claimTriggerExecutions({
      now,
      workerId: `trigger-execution:${process.pid}:${now.getTime()}`,
      limit: triggerScheduleClaimLimit(),
    });
    // A throw outside the execution's own try (the project read, the failure
    // mark) must not reject the drain while sibling fires still run: the
    // in-flight guard would clear under them.
    const outcomes = await mapWithConcurrency(rows, triggerExecutionConcurrency(), (row) =>
      runTriggerExecution(row).then((run) => run.outcome).catch((error): 'failed' => {
        logger.error('[trigger-executions] execution threw', { executionId: row.executionId, error: error instanceof Error ? error.message : String(error) });
        return 'failed';
      }),
    );
    const result = { fired: 0, queued: 0, failed: 0, skipped: 0 };
    for (const outcome of outcomes) result[outcome] += 1;
    schedulerHealth.lastExecutionResult = result;
    schedulerHealth.lastExecutionError = null;
    return result;
  } catch (error) {
    schedulerHealth.lastExecutionError = error instanceof Error ? error.message : String(error);
    throw error;
  } finally {
    schedulerHealth.lastExecutionDrainCompletedAt = new Date().toISOString();
    triggerExecutionDrainRunning = false;
  }
}

/** One scheduler tick: stall watchdog, trigger sweep + the handler-run drain, connector backstop. */
export function runProjectTriggerSchedulerTick(): void {
  // Watchdog: if we're the leader but the sweep has stalled (started and never
  // completed within the stale window), make it LOUD. A silent dead scheduler
  // is what turned a single hung fire into an ~18h fleet-wide outage.
  if (schedulerSweepIsStale(isLeader())) {
    console.error(
      '[project-triggers] SCHEDULER STALLED — leader but last sweep has not completed',
      {
        lastSweepStartedAt: schedulerHealth.lastSweepStartedAt,
        lastSweepCompletedAt: schedulerHealth.lastSweepCompletedAt,
      },
    );
  }

  runProjectTriggerSweep()
    .then(() => drainTriggerExecutionQueue())
    .then((result) => {
      if (result.fired || result.queued || result.failed || result.skipped) {
        console.log('[project-triggers] execution drain completed', result);
      }
    })
    .catch((error) => {
      console.error('[project-triggers] scheduler tick failed:', error);
    });

  // App triggers that expect an event (`expect_event_within`) and heard none:
  // tell their watchers once. At most once a minute, on the leader.
  checkAppTriggerSilence().catch((error) => {
    logger.warn('[app-trigger-silence] check failed', { error: error instanceof Error ? error.message : String(error) });
  });

  // Triggers paused because the account could not run them (no model, no
  // credits) resume once the cause is gone. At most every 2 minutes.
  resumeSetupPausesTick()
    .then((resumed) => {
      if (resumed) logger.info('[trigger-setup-pause] resumed triggers whose account can run them again', { resumed });
    })
    .catch((error) => {
      logger.warn('[trigger-setup-pause] resume pass failed', { error: error instanceof Error ? error.message : String(error) });
    });

  // Connector reconcile backstop — slower cadence than the trigger sweep so
  // we don't re-read every manifest each tick. Catches out-of-band manifest
  // edits (raw git push / CLI) and heals any DB drift / retries error rows.
  // One pass per interval, on a new leader too: the catalog is in the
  // database, so a new leader has nothing to backfill. Passes back to back
  // until a full cycle completed kept the prod leader near 100 % CPU for
  // 2-3 h after every leader change, and for good on one row the catalog
  // could not fill (2026-10-29).
  if (Date.now() - lastConnectorSweepAt >= connectorSweepIntervalMs()) {
    lastConnectorSweepAt = Date.now();
    runProjectConnectorSweep().catch((error) => {
      console.error('[project-connectors] sweep failed:', error);
    });
  }
}
