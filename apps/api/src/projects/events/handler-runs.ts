/**
 * Handler runs: every reaction to a workspace event is one row of
 * `project_trigger_executions`, the durable queue cron slots always used.
 * Claims, retries, dead letters, alerts, run history and the 24 h failure
 * pause are the same for every source (lib/trigger-execution-run.ts runs it).
 *
 * A run names the event it reacts to (`event_id`) and the fire key its source
 * named (`fire_key`: a cron slot, a webhook delivery). Without one, the fire
 * key is `trigger:<source>:<project>:<slug>:<event_id>`, so a handler reacts to
 * one event once, however often the run is retried.
 */
import { projectTriggerExecutions } from '@kortix/db';
import { and, eq, inArray } from 'drizzle-orm';
import { chargeEventUsage } from '../../events/log';
import { db } from '../../shared/db';
import type { TriggerFireSource } from '../lib/trigger-webhook-auth';
import type { TriggerExecutionRow } from '../trigger-execution-store';
import type { GitTriggerSpec } from '../trigger-types';

/** A stored run payload larger than this is replaced by a size marker (KRTX-1743). */
export const TRIGGER_RUN_PAYLOAD_MAX_BYTES = 64 * 1024;

/** The payload as stored on a run: over 64 KiB it is a marker and cannot be replayed. */
/**
 * The most a run may store and fire with: a webhook's largest body (1 MiB)
 * plus its envelope. A larger run is stored skipped, with a bounded payload,
 * never fired with a cut one.
 */
export const RUN_PAYLOAD_HARD_MAX_BYTES = 1_280 * 1024;

export function cappedRunPayload(payload: Record<string, unknown>): Record<string, unknown> {
  const bytes = Buffer.byteLength(JSON.stringify(payload));
  return bytes > TRIGGER_RUN_PAYLOAD_MAX_BYTES ? { truncated: true, bytes } : payload;
}

export interface HandlerRun {
  spec: GitTriggerSpec;
  source: TriggerFireSource;
  payload: Record<string, unknown>;
  /** The workspace event; null only for a test fire, which never enters the log. */
  eventId: string | null;
  /** The fire key the source names. Default: `trigger:<source>:<project>:<slug>:<event_id>`. */
  fireKey?: string | null;
  /** The run's unique slot: a cron slot's revision and time. Default: one run per (handler, event). */
  slot?: { revision: string; scheduledFor: Date };
  /** Record the run as skipped with this reason; it never fires. */
  skip?: string | null;
  /**
   * The producer runs it itself (`runHandlersNow`): the drain leaves it alone
   * for this long, and takes it only if the producer died first.
   */
  runsInline?: boolean;
  /** A replay: the run it replays. */
  replayOf?: string | null;
  /** False: the payload's webhook signature never verified (a rejected delivery's replay). */
  verified?: boolean;
}

/** How long the drain leaves a run its producer runs itself. */
export const INLINE_RUN_HOLD_MS = 60_000;

/** The fire key of a run: the source's own, else one per (handler, event). */
export function handlerFireKey(row: Pick<TriggerExecutionRow, 'projectId' | 'slug' | 'source' | 'eventId' | 'fireKey' | 'executionId'>): string {
  return row.fireKey ?? `trigger:${row.source}:${row.projectId}:${row.slug}:${row.eventId ?? row.executionId}`;
}

/**
 * Queue handler runs, in the caller's transaction when there is one. A run
 * whose slot exists already (the same handler and event, or the same cron
 * slot) is not queued again: the stored row is returned instead.
 */
export async function queueHandlerRuns(projectId: string, runs: readonly HandlerRun[], now: Date): Promise<TriggerExecutionRow[]> {
  if (runs.length === 0) return [];
  let storedBytes = 0;
  const values = runs.map((run) => {
    const bytes = Buffer.byteLength(JSON.stringify(run.payload));
    if (!run.skip && bytes > RUN_PAYLOAD_HARD_MAX_BYTES) run.skip = `its payload is ${bytes} bytes, over the ${RUN_PAYLOAD_HARD_MAX_BYTES}-byte limit of a run`;
    storedBytes += run.skip ? Math.min(bytes, TRIGGER_RUN_PAYLOAD_MAX_BYTES) : bytes;
    const slot = run.slot ?? { revision: `${run.source}:${run.eventId ?? crypto.randomUUID()}`, scheduledFor: now };
    return {
      projectId,
      slug: run.spec.slug,
      scheduleRevision: slot.revision.slice(0, 64),
      scheduledFor: slot.scheduledFor,
      source: run.source,
      status: run.skip ? 'skipped' : 'queued',
      lastError: run.skip ? run.skip.slice(0, 2_000) : null,
      completedAt: run.skip ? now : null,
      spec: run.spec as unknown as Record<string, unknown>,
      // A run that never fires keeps a bounded payload; one that fires keeps all of it.
      payload: run.skip ? cappedRunPayload(run.payload) : run.payload,
      eventId: run.eventId,
      fireKey: run.fireKey ?? null,
      replayOf: run.replayOf ?? null,
      payloadVerified: run.verified ?? true,
      availableAt: run.runsInline ? new Date(now.getTime() + INLINE_RUN_HOLD_MS) : now,
      claimedAt: now,
      createdAt: now,
      updatedAt: now,
    };
  });
  // Run payloads count toward the workspace's daily byte budget, like event data.
  chargeEventUsage(projectId, { bytes: storedBytes }, now);
  const inserted = await db
    .insert(projectTriggerExecutions)
    .values(values)
    .onConflictDoNothing({
      target: [
        projectTriggerExecutions.projectId,
        projectTriggerExecutions.slug,
        projectTriggerExecutions.scheduleRevision,
        projectTriggerExecutions.scheduledFor,
      ],
    })
    .returning();
  if (inserted.length === values.length) return inserted;
  // A slot that existed: answer with its stored run.
  const missing = values.filter((value) => !inserted.some((row) => row.slug === value.slug && row.scheduleRevision === value.scheduleRevision));
  const existing = await db
    .select()
    .from(projectTriggerExecutions)
    .where(
      and(
        eq(projectTriggerExecutions.projectId, projectId),
        inArray(projectTriggerExecutions.scheduleRevision, missing.map((value) => value.scheduleRevision)),
      ),
    );
  const stored = existing.filter((row) =>
    missing.some((value) => value.slug === row.slug && value.scheduleRevision === row.scheduleRevision && value.scheduledFor.getTime() === row.scheduledFor.getTime()),
  );
  return [...inserted, ...stored];
}

/** The handler runs of one event, oldest first. */
export async function eventHandlerRuns(projectId: string, eventId: string): Promise<TriggerExecutionRow[]> {
  return db
    .select()
    .from(projectTriggerExecutions)
    .where(and(eq(projectTriggerExecutions.projectId, projectId), eq(projectTriggerExecutions.eventId, eventId)))
    .orderBy(projectTriggerExecutions.createdAt);
}
