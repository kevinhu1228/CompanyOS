/**
 * The workspace events Kortix itself produces. Trigger sources (schedules,
 * webhooks, manual fires, connector events, App events, merges) emit through
 * `emit` with their handlers (emit.ts). The producers here record what
 * happens around a session, best effort: a write that throws is logged and the
 * session's work goes on.
 *
 *   session.message.received  a person or an agent sends a message to a session   always
 *   session.created           a session exists; caused by the event that started it ┐ only while a
 *   session.turn.completed    a root turn ended                                      │ trigger of the
 *   session.turn.failed       a root turn ended in an error                          ┘ workspace names it
 *   schedule.fired            a schedule slot of a trigger came due
 *   webhook.received          a trigger's webhook was called
 *   connector.<app>.<event>   a connector event (Composio or a Kortix poll)
 *   app.<app>.<event>         an App emitted an event
 *   change_request.merged     a change request merged
 *   trigger.fired_manually    a person or agent fired a trigger by hand
 *
 * An event that carries content some members may not see names who may read
 * it (its audience); only content every member may read is public. A session's
 * events read as the session does; a channel message as the session its thread
 * lands in; a trigger source's payload as its handler runs
 * (projects/events/visibility.ts).
 */
import { projectSessions } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { anyGlobMatches, type EventInput } from '../../events/envelope';
import { logger } from '../../lib/logger';
import { db } from '../../shared/db';

const INTEREST_TTL_MS = 30_000;
// replica-local: a 30 s memo of each workspace's log-trigger type globs; a trigger change reaches every replica within the TTL.
const interest = new Map<string, { patterns: string[]; at: number }>();

/**
 * True when a `type: log` trigger of the workspace names this type. A
 * session's own lifecycle (each turn, its creation) is recorded only then: the
 * log holds what the company does, not each step of a session.
 */
export async function eventTypeWanted(projectId: string, type: string): Promise<boolean> {
  let entry = interest.get(projectId);
  if (!entry || Date.now() - entry.at >= INTEREST_TTL_MS) {
    const { loadMatchedHandlers } = await import('./match');
    const handlers = await loadMatchedHandlers(projectId);
    entry = { patterns: handlers.flatMap((handler) => (handler.spec.type === 'log' ? (handler.spec.log?.types ?? []) : [])), at: Date.now() };
    interest.set(projectId, entry);
    if (interest.size > 10_000) interest.delete(interest.keys().next().value!);
  }
  return anyGlobMatches(entry.patterns, type);
}

/** Record a session lifecycle event only when a trigger of the workspace wants its type. */
export async function produceIfWanted(projectId: string, input: EventInput): Promise<string | null> {
  try {
    if (!(await eventTypeWanted(projectId, input.type))) return null;
  } catch (error) {
    logger.warn('[events] not recorded', { type: input.type, projectId, error: error instanceof Error ? error.message : String(error) });
    return null;
  }
  return produce(projectId, input);
}

/** Emit one event and its matched handler runs, best effort. The event id, or null when the write failed. */
export async function produce(projectId: string, input: EventInput): Promise<string | null> {
  try {
    const { emitOne } = await import('./emit');
    return (await emitOne(projectId, input)).event.id;
  } catch (error) {
    logger.warn('[events] not recorded', { type: input.type, projectId, error: error instanceof Error ? error.message : String(error) });
    return null;
  }
}

/**
 * The audience of an event about a session: public only for a session every
 * member can open (`project` visibility outside any channel space); a private,
 * restricted or channel session's events read only for whoever may open it.
 */
export function sessionAudience(session: { sessionId: string; visibility?: string | null; spaceId?: string | null }): string[] | null {
  return session.visibility === 'project' && !session.spaceId ? null : [`session:${session.sessionId}`];
}

/** The audience of a trigger source's payload (a webhook body, a connector event, a manual fire): its handler runs'. */
export const RUNS_AUDIENCE: string[] = ['runs'];

/**
 * What an event about a session needs from its row: the audience and the event
 * that started it. Null when the session is gone or the log is off (no read then).
 */
export async function sessionEventContext(
  projectId: string,
  sessionId: string,
  type: string,
): Promise<{ audience: string[] | null; causedBy: string | null } | null> {
  if (!(await eventTypeWanted(projectId, type))) return null;
  const [row] = await db
    .select({ sessionId: projectSessions.sessionId, visibility: projectSessions.visibility, spaceId: projectSessions.spaceId, metadata: projectSessions.metadata })
    .from(projectSessions)
    .where(eq(projectSessions.sessionId, sessionId))
    .limit(1);
  if (!row) return null;
  const cause = (row.metadata as Record<string, unknown> | null)?.caused_by_event_id;
  return { audience: sessionAudience(row), causedBy: typeof cause === 'string' ? cause : null };
}

/** A segment of an event type: lower case, `[a-z0-9_-]`, never empty. */
/** `s` without leading and trailing underscores: a scan, not `/^_+|_+$/`, which is quadratic on "a____…b". */
function trimUnderscores(s: string): string {
  let start = 0;
  let end = s.length;
  while (start < end && s[start] === '_') start += 1;
  while (end > start && s[end - 1] === '_') end -= 1;
  return s.slice(start, end);
}

export function typeSegment(value: string | null | undefined, fallback = 'unknown'): string {
  const segment = trimUnderscores((value ?? '').toLowerCase().replace(/[^a-z0-9_-]+/g, '_')).slice(0, 60);
  return segment || fallback;
}

/** An event name of an App or a connector as one or more type segments: `order.created` stays two. */
export function typeSegments(value: string | null | undefined, fallback = 'event'): string {
  const parts = (value ?? '').split('.').map((part) => typeSegment(part, '')).filter(Boolean).slice(0, 5);
  return parts.length > 0 ? parts.join('.') : fallback;
}

export function sessionMessageEvent(input: {
  sessionId: string;
  text: string;
  key: string;
  author: { type: 'person' | 'session'; id: string };
  audience: string[] | null;
  causedBy?: string | null;
}): EventInput {
  return {
    type: 'session.message.received',
    source: input.author.type === 'session' ? `session:${input.author.id}` : `person:${input.author.id}`,
    subject: input.sessionId,
    sessionId: input.sessionId,
    data: { text: input.text, session_id: input.sessionId },
    actor: input.author,
    audience: input.audience,
    causedBy: input.causedBy ?? null,
    dedupKey: input.key,
  };
}

export function sessionCreatedEvent(input: {
  sessionId: string;
  agent: string;
  source: string;
  createdBy: string | null;
  audience: string[] | null;
  causedBy: string | null;
  trigger?: string | null;
}): EventInput {
  return {
    type: 'session.created',
    source: 'kortix',
    subject: input.sessionId,
    sessionId: input.sessionId,
    data: { session_id: input.sessionId, agent: input.agent, origin: input.source, trigger: input.trigger ?? null },
    actor: input.createdBy ? { type: 'person', id: input.createdBy } : { type: 'system' },
    audience: input.audience,
    causedBy: input.causedBy,
    dedupKey: `session.created:${input.sessionId}`,
  };
}

export function sessionTurnEndedEvent(input: {
  sessionId: string;
  turnId: string;
  failed: boolean;
  reason: string | null;
  error: string | null;
  audience: string[] | null;
  causedBy: string | null;
}): EventInput {
  return {
    type: input.failed ? 'session.turn.failed' : 'session.turn.completed',
    source: `session:${input.sessionId}`,
    subject: input.sessionId,
    sessionId: input.sessionId,
    data: { session_id: input.sessionId, turn_id: input.turnId, reason: input.reason, ...(input.error ? { error: input.error } : {}) },
    actor: { type: 'session', id: input.sessionId },
    audience: input.audience,
    causedBy: input.causedBy,
    dedupKey: `session.turn:${input.sessionId}:${input.turnId}`,
  };
}

/** The event a trigger source produces before its trigger fires. `key` is the fire's own idempotency key. */
export function triggerSourceEvent(input: {
  kind: 'schedule' | 'webhook' | 'manual';
  slug: string;
  key: string;
  data: Record<string, unknown>;
  actor?: { type: 'person' | 'session'; id: string } | null;
}): EventInput {
  const type = input.kind === 'schedule' ? 'schedule.fired' : input.kind === 'webhook' ? 'webhook.received' : 'trigger.fired_manually';
  return {
    type,
    source: `trigger:${input.slug}`,
    subject: input.slug,
    data: { trigger: input.slug, ...input.data },
    actor: input.actor ?? (input.kind === 'webhook' ? { type: 'external' } : { type: 'system' }),
    // A schedule slot carries no content; a webhook body or a manual fire's message reads as its runs.
    audience: input.kind === 'schedule' ? null : RUNS_AUDIENCE,
    dedupKey: `${type}:${input.key}`,
  };
}

export function connectorEvent(input: {
  app: string | null;
  provider: string;
  connector: string | null;
  eventType: string;
  eventId: string;
  occurredAt: string;
  data: unknown;
}): EventInput {
  const app = typeSegment(input.app ?? input.connector ?? input.provider);
  return {
    type: `connector.${app}.${typeSegments(input.eventType)}`,
    source: `connector:${input.connector ?? app}`,
    subject: null,
    time: input.occurredAt,
    data: {
      event_type: input.eventType,
      provider: input.provider,
      app: input.app,
      connector: input.connector,
      payload: input.data,
    },
    actor: { type: 'external' },
    // Third-party content (a mail, a message) reads as the runs it caused.
    audience: RUNS_AUDIENCE,
    dedupKey: `connector:${input.provider}:${input.eventId}`,
  };
}

/** An App's event. `eventData` is the stored shape (projects/events/match.ts `AppEventData`). */
export function appEvent(input: {
  appSlug: string;
  appId: string;
  name: string;
  id: string | null;
  data: unknown;
  eventData?: Record<string, unknown> | object;
}): EventInput {
  return {
    type: `app.${typeSegment(input.appSlug)}.${typeSegments(input.name.replace(/^kortix\.app\./, ''))}`,
    source: `app:${input.appSlug}`,
    subject: input.appSlug,
    data: (input.eventData as Record<string, unknown> | undefined) ?? { name: input.name, app: input.appSlug, payload: input.data ?? null, id: input.id },
    actor: { type: 'agent', id: `app:${input.appSlug}` },
    // An App's payloads read as the App: its access policy decides.
    audience: [`app:${input.appId}`],
    dedupKey: input.id ? `app:${input.appId}:${input.id}` : null,
  };
}

/**
 * A merged change request. `data` is the request itself: what a `type:
 * change_request` trigger's payload carries. `audience`: its origin session's
 * (`sessionAudience`), as the change-request routes read it.
 */
export function changeRequestMergedEvent(cr: {
  cr_id: string;
  number?: number | null;
  title?: string | null;
  base_ref: string;
  head_ref?: string | null;
  merge_commit_sha?: string | null;
}, audience: string[]): EventInput {
  return {
    type: 'change_request.merged',
    source: 'kortix',
    subject: cr.number != null ? `cr:${cr.number}` : `cr:${cr.cr_id}`,
    data: {
      cr_id: cr.cr_id,
      number: cr.number ?? null,
      title: cr.title ?? null,
      base_ref: cr.base_ref,
      head_ref: cr.head_ref ?? null,
      merge_commit_sha: cr.merge_commit_sha ?? null,
    },
    actor: { type: 'system' },
    audience,
    dedupKey: `change_request.merged:${cr.cr_id}`,
  };
}
