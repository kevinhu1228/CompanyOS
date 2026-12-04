/**
 * The workspace event log's public operations: emit a
 * custom event, read one event with its place in the graph. The routes
 * (projects/routes/events.ts) authorize the caller and hand plain values here.
 */
import { projectSessions, projectTriggerExecutions } from '@kortix/db';
import { and, eq, inArray, sql } from 'drizzle-orm';
import {
  EVENT_EMIT_MAX_BATCH,
  checkCustomEventType,
  type EventActorType,
  type EventInput,
  type WorkspaceEvent,
} from '../../events/envelope';
import { EventQuotaError, eventCauses, eventEffects, getEvent, type AppendedEvent, type EventAudiences } from '../../events/log';
import { emit, type RunAuthorizer } from './emit';
import { eventVisibleTo, publicEvent, visibleEvents, type EventReader } from './visibility';
import { loadVisibleSessionsForList } from '../lib/session-visibility';
import { eventHandlerRuns } from './handler-runs';
import { db } from '../../shared/db';
import { isUuid } from '../../shared/validate';

/** Who emits: the server derives it from the credential, never from the body. */
export interface EventEmitter {
  /** `person:<user id>` or `session:<session id>`. */
  source: string;
  actorType: EventActorType;
  actorId: string;
  /** The emitting session, when a session credential emits. */
  sessionId: string | null;
}

export type EmitResult =
  | { ok: true; events: Array<AppendedEvent & { handlers: number }> }
  | { ok: false; status: 400 | 429; error: string; code: string };

const SUBJECT_MAX = 512;
const DEDUP_KEY_MAX = 200;

/** One body entry → an append input, or the reason it is refused. */
function parseEmitEntry(raw: unknown, index: number): { input: Omit<EventInput, 'source' | 'actor' | 'sessionId'> } | { error: string } {
  const where = (field: string) => (index < 0 ? field : `events[${index}].${field}`);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: `${where('event')} must be an object` };
  const entry = raw as Record<string, unknown>;
  const typeCheck = checkCustomEventType(entry.type);
  if (!typeCheck.ok) return { error: `${where('type')}: ${typeCheck.error}` };
  const subject = entry.subject;
  if (subject != null && (typeof subject !== 'string' || subject.length > SUBJECT_MAX)) {
    return { error: `${where('subject')} must be a string of at most ${SUBJECT_MAX} characters` };
  }
  const data = entry.data;
  if (data != null && (typeof data !== 'object' || Array.isArray(data))) return { error: `${where('data')} must be an object` };
  const time = entry.time;
  if (time != null && (typeof time !== 'string' || Number.isNaN(Date.parse(time)))) return { error: `${where('time')} must be an ISO-8601 time` };
  const id = entry.id;
  if (id != null && (typeof id !== 'string' || id.length === 0 || id.length > DEDUP_KEY_MAX)) {
    return { error: `${where('id')} must be a string of at most ${DEDUP_KEY_MAX} characters: your own id, so a retry does not record the event twice` };
  }
  const causedBy = entry.caused_by;
  if (causedBy != null && (typeof causedBy !== 'string' || !/^[0-9a-f-]{36}$/i.test(causedBy))) {
    return { error: `${where('caused_by')} must be an event id` };
  }
  return {
    input: {
      type: entry.type as string,
      subject: (subject as string | null | undefined) ?? null,
      data: (data as Record<string, unknown> | null | undefined) ?? {},
      time: (time as string | null | undefined) ?? null,
      causedBy: (causedBy as string | null | undefined) ?? null,
      dedupKey: id ? `emit:${id}` : null,
    },
  };
}

/** The event that started a session (`caused_by_event_id` in its metadata), or null. */
export async function sessionCauseEvent(projectId: string, sessionId: string): Promise<string | null> {
  const [row] = await db
    .select({ cause: sql<string | null>`${projectSessions.metadata} ->> 'caused_by_event_id'` })
    .from(projectSessions)
    .where(and(eq(projectSessions.projectId, projectId), eq(projectSessions.sessionId, sessionId)))
    .limit(1);
  return row?.cause ?? null;
}

/**
 * Emit custom events. A body is one event or `{ events: [...] }` (at most
 * EVENT_EMIT_MAX_BATCH). An event emitted from a session without `caused_by`
 * is caused by the event that started that session, so the chain stays whole.
 */
export async function emitEvents(
  projectId: string,
  emitter: EventEmitter,
  body: Record<string, unknown>,
  /** The emitter's right to start each matched handler's agent (emit.ts `RunAuthorizer`). */
  authorizeRun?: RunAuthorizer,
  /** Who emits, as a reader: a named `caused_by` links only to an event they may read. */
  reader?: EventReader,
): Promise<EmitResult> {
  const rawList = Array.isArray(body.events) ? body.events : null;
  if (rawList && rawList.length === 0) return { ok: false, status: 400, error: 'events is empty', code: 'invalid_event' };
  if (rawList && rawList.length > EVENT_EMIT_MAX_BATCH) {
    return { ok: false, status: 400, error: `at most ${EVENT_EMIT_MAX_BATCH} events in one call`, code: 'invalid_event' };
  }
  const entries = rawList ?? [body];
  const parsed: Array<Omit<EventInput, 'source' | 'actor' | 'sessionId'>> = [];
  for (const [i, raw] of entries.entries()) {
    const result = parseEmitEntry(raw, rawList ? i : -1);
    if ('error' in result) return { ok: false, status: 400, error: result.error, code: 'invalid_event' };
    parsed.push(result.input);
  }
  const sessionCause = emitter.sessionId ? await sessionCauseEvent(projectId, emitter.sessionId) : null;
  // A named cause joins its chain only when the emitter may read it; the session's own cause always links.
  const linkable = new Map<string, boolean>();
  for (const id of new Set(parsed.map((input) => input.causedBy).filter((id): id is string => Boolean(id) && id !== sessionCause))) {
    const parent = isUuid(id) ? await getEvent(projectId, id, 'all') : null;
    linkable.set(id, Boolean(parent && (!reader || (await eventVisibleTo(reader, parent)))));
  }
  const inputs: EventInput[] = parsed.map((input) => ({
    ...input,
    // A key names the emitter's own id space: two emitters never collide.
    dedupKey: input.dedupKey ? `${emitter.source}:${input.dedupKey}` : null,
    causedBy: input.causedBy && (input.causedBy === sessionCause || linkable.get(input.causedBy)) ? input.causedBy : sessionCause,
    source: emitter.source,
    actor: { type: emitter.actorType, id: emitter.actorId },
    sessionId: emitter.sessionId,
  }));
  // Each event reaches every trigger that names it, in the same transaction.
  let emitted: Awaited<ReturnType<typeof emit>>;
  try {
    emitted = await emit(projectId, inputs.map((event) => ({ event })), { authorizeRun, quota: true });
  } catch (error) {
    if (error instanceof EventQuotaError) return { ok: false, status: 429, error: error.message, code: 'event_quota' };
    throw error;
  }
  return { ok: true, events: emitted.map((item) => ({ ...item.event, handlers: item.runs.filter((run) => run.status !== 'skipped').length })) };
}

export interface EventDetail {
  event: WorkspaceEvent;
  /** The chain from the parent to the root, nearest first. */
  causes: WorkspaceEvent[];
  /** The events this one caused. */
  effects: WorkspaceEvent[];
  /** The sessions this event started. Ids only: opening one takes the session's own access check. */
  sessions: Array<{ session_id: string; agent: string; trigger_slug: string | null; created_at: string }>;
  /**
   * What happened to it: `handled` (every handler run ended, one at least
   * fired), `pending` (a run waits or runs), `failed` (a run failed and none
   * fired), `skipped` (every run was held: a filter, a pause, a cap, the loop
   * guard), `ignored` (no handler names it).
   */
  handled: EventHandledState;
  /** One row per handler run, oldest first. */
  handlers: EventHandlerRun[];
}

export type EventHandledState = 'handled' | 'pending' | 'failed' | 'skipped' | 'ignored';

export interface EventHandlerRun {
  run_id: string;
  trigger: string;
  /** What bound the handler: the event's own source (`cron`, `webhook`, …) or a match (`log`, `app`, `change_request`). */
  source: string;
  status: 'queued' | 'running' | 'fired' | 'skipped' | 'failed';
  reason: string | null;
  session_id: string | null;
  attempts: number;
  at: string;
}

/** A run's status as one word: the run history's statuses folded to five. */
export function handlerRunStatus(status: string): EventHandlerRun['status'] {
  if (status === 'queued' || status === 'running') return status;
  if (status === 'succeeded' || status === 'requeued') return 'fired';
  if (status === 'skipped' || status === 'rejected') return 'skipped';
  return 'failed';
}

/** Each event's handled state and run count, for a page of the log: one query. */
export async function handledSummaries(projectId: string, eventIds: readonly string[]): Promise<Map<string, { handled: EventHandledState; handlers: number }>> {
  const out = new Map<string, { handled: EventHandledState; handlers: number }>();
  if (eventIds.length === 0) return out;
  const rows = await db
    .select({ eventId: projectTriggerExecutions.eventId, status: projectTriggerExecutions.status })
    .from(projectTriggerExecutions)
    .where(and(eq(projectTriggerExecutions.projectId, projectId), inArray(projectTriggerExecutions.eventId, [...eventIds])));
  const byEvent = new Map<string, Array<{ status: EventHandlerRun['status'] }>>();
  for (const row of rows) (byEvent.get(row.eventId!) ?? byEvent.set(row.eventId!, []).get(row.eventId!)!).push({ status: handlerRunStatus(row.status) });
  for (const id of eventIds) {
    const runs = byEvent.get(id) ?? [];
    out.set(id, { handled: eventHandledState(runs), handlers: runs.length });
  }
  return out;
}

/** The handled state of an event from its runs. Pure. */
export function eventHandledState(runs: ReadonlyArray<Pick<EventHandlerRun, 'status'>>): EventHandledState {
  if (runs.length === 0) return 'ignored';
  if (runs.some((run) => run.status === 'queued' || run.status === 'running')) return 'pending';
  if (runs.some((run) => run.status === 'fired')) return 'handled';
  if (runs.some((run) => run.status === 'failed')) return 'failed';
  return 'skipped';
}

/** One event with its causes, its effects and the sessions it started. Null when absent or not visible. */
export async function eventDetail(reader: EventReader, eventId: string, audiences: EventAudiences): Promise<EventDetail | null> {
  const projectId = reader.loaded.row.projectId;
  const found = await getEvent(projectId, eventId, audiences);
  if (!found || !(await eventVisibleTo(reader, found))) return null;
  const event = publicEvent(found);
  const [causesAll, effectsAll, runs, sessions] = await Promise.all([
    eventCauses(projectId, found, audiences),
    eventEffects(projectId, eventId, audiences),
    eventHandlerRuns(projectId, eventId),
    db
      .select({
        sessionId: projectSessions.sessionId,
        agent: projectSessions.agentName,
        triggerSlug: sql<string | null>`${projectSessions.metadata} ->> 'trigger_slug'`,
        createdAt: projectSessions.createdAt,
      })
      .from(projectSessions)
      .where(
        and(
          eq(projectSessions.projectId, projectId),
          sql`${projectSessions.metadata} ->> 'caused_by_event_id' = ${eventId}`,
        ),
      )
      .limit(50),
  ]);
  // A run or session the reader may not open is left out, as run history leaves it out.
  const visibleSessions = await loadVisibleSessionsForList(
    reader.loaded,
    [...runs.flatMap((run) => (run.sessionId ? [run.sessionId] : [])), ...sessions.map((row) => row.sessionId)],
    reader.binding,
    reader.binding,
    { triggerReaderRead: true, personRead: true },
  );
  const handlers: EventHandlerRun[] = runs.filter((run) => !run.sessionId || visibleSessions.has(run.sessionId)).map((run) => ({
    run_id: run.executionId,
    trigger: run.slug,
    source: run.source,
    status: handlerRunStatus(run.status),
    reason: run.status === 'succeeded' ? null : (run.lastError ?? null),
    session_id: run.sessionId ?? null,
    attempts: run.attempts,
    at: (run.completedAt ?? run.createdAt).toISOString(),
  }));
  // Causes and effects this reader may not read are left out (a gap in the chain, not its content).
  const [causes, effects] = await Promise.all([visibleEvents(reader, causesAll), visibleEvents(reader, effectsAll)]);
  return {
    event,
    causes: causes.map(publicEvent),
    effects: effects.map(publicEvent),
    // Every run counts toward the state: a run hidden from this reader still handled the event.
    handled: eventHandledState(runs.map((run) => ({ status: handlerRunStatus(run.status) }))),
    handlers,
    sessions: sessions.filter((row) => visibleSessions.has(row.sessionId)).map((row) => ({
      session_id: row.sessionId,
      agent: row.agent,
      trigger_slug: row.triggerSlug ?? null,
      created_at: row.createdAt.toISOString(),
    })),
  };
}
