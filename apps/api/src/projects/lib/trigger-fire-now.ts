/**
 * Fire a trigger once, now, on a person's or an agent's word: `…/fire`, a
 * replay, `…/triggers/runtime/:id/run`, a loop's Retry. The fire is an event
 * (`trigger.fired_manually`) whose bound handler is the trigger; its run is
 * run here, with no retry, so the caller hears the outcome.
 */
import { emitOne } from '../events/emit';
import { triggerSourceEvent } from '../events/producers';
import type { TriggerExecutionRow } from '../trigger-execution-store';
import type { GitTriggerSpec } from '../trigger-types';
import { runHandlersNow, type RunOptions, type RunResult } from './trigger-execution-run';
import type { TriggerFireSource } from './trigger-webhook-auth';

export interface FiredNow {
  eventId: string;
  run: TriggerExecutionRow | null;
  result: RunResult | null;
}

export async function fireTriggerNow(input: {
  projectId: string;
  spec: GitTriggerSpec;
  payload: Record<string, unknown>;
  /** The run's source: `manual`, or a replayed run's own source. */
  source: TriggerFireSource;
  actor: { type: 'person' | 'session'; id: string };
  /** The fire's idempotency key (a replay's); default: one per fire. */
  fireKey?: string | null;
  replayOf?: string | null;
  verified?: boolean;
  fire?: RunOptions['fire'];
  now?: Date;
}): Promise<FiredNow> {
  const now = input.now ?? new Date();
  const emitted = await emitOne(
    input.projectId,
    triggerSourceEvent({
      kind: 'manual',
      slug: input.spec.slug,
      key: input.fireKey ?? `${input.spec.slug}:${now.getTime()}:${crypto.randomUUID()}`,
      data: { message: input.payload.message ?? null, replay_of: input.replayOf ?? null },
      actor: input.actor,
    }),
    [{
      spec: input.spec,
      source: input.source,
      payload: input.payload,
      fireKey: input.fireKey ?? null,
      runsInline: true,
      replayOf: input.replayOf ?? null,
      verified: input.verified ?? true,
    }],
    { now },
  );
  const run = emitted.runs.find((candidate) => candidate.slug === input.spec.slug) ?? null;
  // Explicit fire bypasses soft caps and pauses; hard_run_caps still reserve atomically.
  const [result] = run ? await runHandlersNow([run], { retry: false, fire: { deliberate: true, ...input.fire } }) : [];
  return { eventId: emitted.event.id, run, result: result ?? null };
}
