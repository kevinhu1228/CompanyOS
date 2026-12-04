/**
 * `emit`: the one way an occurrence enters a workspace and reaches its
 * handlers. In one transaction it appends the events (events/log.ts) and
 * queues the handler runs they cause (match.ts, handler-runs.ts). The runs
 * fire from the durable queue (lib/trigger-execution-run.ts): on the leader's
 * 1 s drain, or at once when the producer runs them itself (`runHandlersNow`),
 * as a webhook does to answer its caller.
 *
 * A replayed event (its dedup key is stored) queues nothing new; its result
 * carries the runs the first delivery queued.
 */
import { projectSessions, projectTriggerExecutions } from '@kortix/db';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { appendEvents, type AppendedEvent } from '../../events/log';
import type { EventInput } from '../../events/envelope';
import { db, withDbTransaction } from '../../shared/db';
import type { TriggerExecutionRow } from '../trigger-execution-store';
import { eventHandlerRuns, queueHandlerRuns, type HandlerRun } from './handler-runs';
import { loadMatchedHandlers, matchEvent } from './match';

export interface Emission {
  event: EventInput;
  /** The runs the source itself names (a cron slot, a webhook, a subscription), without `eventId`. */
  bound?: Array<Omit<HandlerRun, 'eventId'>>;
}

export interface Emitted {
  event: AppendedEvent;
  /** The handler runs of the event: bound first, then matched. */
  runs: TriggerExecutionRow[];
}

/**
 * A caller's right to start a matched handler's agent: null when it may, else
 * why not. A person or an agent emitting an event may not start, through a
 * handler, an agent it may not run itself.
 */
export type RunAuthorizer = (spec: HandlerRun['spec']) => Promise<string | null>;

/** Emit events and queue their handler runs, in the caller's transaction when there is one. */
export async function emit(projectId: string, emissions: readonly Emission[], opts: { now?: Date; authorizeRun?: RunAuthorizer; quota?: boolean } = {}): Promise<Emitted[]> {
  if (emissions.length === 0) return [];
  const now = opts.now ?? new Date();
  const handlers = await loadMatchedHandlers(projectId);
  return withDbTransaction(async () => {
    const appended = await appendEvents(projectId, emissions.map((emission) => emission.event), { now, quota: opts.quota });
    const out: Emitted[] = [];
    for (const [i, event] of appended.entries()) {
      if (event.deduped || !event.event) {
        out.push({ event, runs: await eventHandlerRuns(projectId, event.id) });
        continue;
      }
      const bound = (emissions[i]!.bound ?? []).map((run) => ({ ...run, eventId: event.id }));
      const matched = await matchEvent(projectId, event.event, handlers, now, opts.authorizeRun ?? (await defaultRunAuthorizer(projectId, emissions[i]!.event)));
      out.push({ event, runs: await queueHandlerRuns(projectId, [...bound, ...matched], now) });
    }
    return out;
  });
}

/**
 * Who an event's author is, as a right to start handler agents, when the
 * caller passed none (the events API passes its own). A person: their own agent
 * rights. A session: the person it acts for, else (no person) only its own
 * agent, the delegation rule of an agent credential. Kortix's facts about a
 * session (`session.turn.*`), an App's own events (its App token) and
 * third-party or scheduled sources: the handler's creator and owner, checked
 * when it was built and at every automatic fire, decide.
 */
async function defaultRunAuthorizer(projectId: string, event: EventInput): Promise<RunAuthorizer | undefined> {
  const actor = event.actor;
  if (!actor?.id || actor.type === 'system' || actor.type === 'external') return undefined;
  if (actor.type === 'agent' && actor.id.startsWith('app:')) return undefined;
  if (actor.type === 'session' && event.type.startsWith('session.turn.')) return undefined;
  const [{ projectsView }, { personRunAuthorizer, handlerAgentName }] = await Promise.all([import('../../workspaces/rows'), import('../lib/handler-agent')]);
  const [project] = await db.select().from(projectsView).where(eq(projectsView.projectId, projectId)).limit(1);
  if (!project) return async () => 'the workspace is gone';
  if (actor.type === 'person') return personRunAuthorizer(project as never, actor.id);
  if (actor.type === 'session') {
    const [session] = await db
      .select({ createdBy: projectSessions.createdBy, agentName: projectSessions.agentName, origin: projectSessions.origin })
      .from(projectSessions)
      .where(and(eq(projectSessions.projectId, projectId), eq(projectSessions.sessionId, actor.id)))
      .limit(1);
    if (!session) return async () => 'the session that wrote this event is gone';
    if (session.createdBy && session.origin !== 'trigger') return personRunAuthorizer(project as never, session.createdBy);
    return async (spec) => {
      if (spec.target?.app) return null; // A trigger-run session's App code calls stay its workspace's own wiring.
      return (await handlerAgentName(project as never, spec)) === session.agentName
        ? null
        : `a session with no person behind it starts only its own agent (${session.agentName}) through a handler`;
    };
  }
  return async () => `an event an ${actor.type} writes outside the events API starts no agent handler`;
}

/** Emit one event; see `emit`. */
export async function emitOne(projectId: string, event: EventInput, bound?: Emission['bound'], opts: { now?: Date } = {}): Promise<Emitted> {
  return (await emit(projectId, [{ event, ...(bound ? { bound } : {}) }], opts))[0]!;
}

/**
 * A sender redelivered an event whose run failed (it answered the sender with
 * an error): queue that run again, so the redelivery runs it instead of
 * replaying the failure. Returns the event's runs as they now stand.
 */
export async function reopenFailedRuns(runs: readonly TriggerExecutionRow[]): Promise<TriggerExecutionRow[]> {
  // A fired run whose session was deleted answers for nothing either: a redelivery starts a new one.
  const gone = new Set(
    (await sessionsGone(runs.filter((run) => run.status === 'succeeded' && run.sessionId).map((run) => run.sessionId!))),
  );
  const failed = runs.filter((run) => run.status === 'failed' || run.status === 'dead_lettered' || (run.status === 'succeeded' && run.sessionId && gone.has(run.sessionId)));
  if (failed.length === 0) return [...runs];
  const reopened = await db
    .update(projectTriggerExecutions)
    .set({ status: 'queued', attempts: 0, availableAt: sql`now() + interval '60 seconds'`, completedAt: null, sessionId: null, commandId: null, runStatus: null, updatedAt: sql`now()` })
    .where(
      and(
        inArray(projectTriggerExecutions.executionId, failed.map((run) => run.executionId)),
        inArray(projectTriggerExecutions.status, ['failed', 'dead_lettered', 'succeeded']),
      ),
    )
    .returning();
  return runs.map((run) => reopened.find((row) => row.executionId === run.executionId) ?? run);
}

/** The sessions of these ids that are deleted (gone, or marked deleted). */
async function sessionsGone(sessionIds: readonly string[]): Promise<string[]> {
  if (sessionIds.length === 0) return [];
  const rows = await db
    .select({ sessionId: projectSessions.sessionId, deletedAt: sql<string | null>`${projectSessions.metadata} ->> 'deletedAt'` })
    .from(projectSessions)
    .where(inArray(projectSessions.sessionId, [...sessionIds]));
  const live = new Set(rows.filter((row) => !row.deletedAt).map((row) => row.sessionId));
  return sessionIds.filter((id) => !live.has(id));
}
