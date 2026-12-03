/**
 * The workspace event log: every occurrence in a
 * workspace, in one order, forever. Messages from Slack, Teams, Telegram,
 * Discord and email, webhooks, schedules, connector and App events, change
 * request merges, and the custom events people, agents and Apps emit.
 *
 * Resume a reader with `after: <the last event's cursor>` and it never misses
 * an event, even one whose transaction commits late. `position` is for
 * display only. A trigger with `on: { event: "<type glob>" }` reacts to any
 * of them.
 *
 * A custom type is lower case `<domain>.<object>.<verb>` outside the domains
 * Kortix emits (`session`, `slack`, `email`, `app`, `connector`, …). The server
 * sets `source` from the credential: a person, an agent session, or an App.
 */

import { backendApi } from '../../http/api-client';
import { querySuffix } from '../../http/url';
import { unwrap } from './shared';

/** One recorded event. */
export interface WorkspaceEvent {
  id: string;
  /** For display: unique and rising, with gaps. */
  position: number;
  /** Where a reader resumes after this event (`after`). Opaque. */
  cursor: string;
  /** `<domain>.<object>.<verb>`: `slack.message.received`, `sales.lead.qualified`. */
  type: string;
  /** Who produced it: `slack:<team>`, `trigger:<slug>`, `session:<id>`, `person:<user>`, `app:<slug>`, `kortix`. */
  source: string;
  /** Routing key: a thread, a session, a goal, a change request. */
  subject: string | null;
  /** When it happened at the source. */
  time: string;
  /** When the log recorded it. */
  recorded_at: string;
  data: Record<string, unknown>;
  actor: { type: string; id: string | null } | null;
  session_id: string | null;
  /** The parent event. */
  caused_by: string | null;
  /** The first event of the chain. */
  root_id: string;
  /** Hops from the root. */
  depth: number;
  /** What happened to it, from its handler runs (see {@link WorkspaceEventDetail.handled}). On list and tail rows; absent from an older server. */
  handled?: WorkspaceEventHandledState;
  /** How many handler runs it queued. On list and tail rows; absent from an older server. */
  handlers?: number;
}

/** A read of the log. Globs: `*` matches any characters. */
export interface WorkspaceEventQuery {
  /** Events after this cursor (an event's `cursor`, or a page's `head_cursor`), oldest first: a tail. */
  after?: string | null;
  /** Events before this cursor, newest first. */
  before?: string | null;
  /** 1–500, default 50. */
  limit?: number;
  types?: string[];
  sources?: string[];
  subject?: string | null;
  sessionId?: string | null;
  /** Every event of the chain that starts at this event id. */
  root?: string | null;
  /** Only events in this handled state (`failed`, `pending`, …), decided from their runs on the server. */
  handled?: WorkspaceEventHandledState | null;
}

export interface WorkspaceEventPage {
  events: WorkspaceEvent[];
  /** Where a tail that starts now begins (`after`). */
  head_cursor: string;
}

export interface WorkspaceEventDetail {
  event: WorkspaceEvent;
  /** The chain from the parent to the root, nearest first. */
  causes: WorkspaceEvent[];
  /** The events this one caused. */
  effects: WorkspaceEvent[];
  /** The sessions this event started. */
  sessions: Array<{ session_id: string; agent: string; trigger_slug: string | null; created_at: string }>;
  /**
   * What happened to it: `handled` (a handler run fired), `pending` (a run
   * waits or runs), `failed` (a run failed, none fired), `skipped` (every run
   * was held: a filter, a pause, a cap, the loop guard), `ignored` (no handler
   * names it).
   */
  handled: WorkspaceEventHandledState;
  /** One row per handler run, oldest first. */
  handlers: WorkspaceEventHandlerRun[];
}

export type WorkspaceEventHandledState = 'handled' | 'pending' | 'failed' | 'skipped' | 'ignored';

/** One run of a handler (a trigger) for one event. */
export interface WorkspaceEventHandlerRun {
  run_id: string;
  /** The trigger's slug or runtime id. */
  trigger: string;
  /** What bound it: the event's own source (`cron`, `webhook`, …) or a match (`log`, `app`, `change_request`). */
  source: string;
  status: 'queued' | 'running' | 'fired' | 'skipped' | 'failed';
  /** Why it was skipped or failed. */
  reason: string | null;
  session_id: string | null;
  attempts: number;
  at: string;
}

/** A custom event to record. */
export interface WorkspaceEventInput {
  type: string;
  subject?: string;
  data?: Record<string, unknown>;
  /** ISO-8601; default now. */
  time?: string;
  /** Your own id: a retry with the same id returns the stored event. */
  id?: string;
  /** The event this one follows from. From a session, default: the event that started it. */
  caused_by?: string;
}

export interface EmittedWorkspaceEvent {
  id: string;
  position: number;
  type: string;
  depth: number;
  /** True when `id` named an event already recorded: nothing new was written. */
  deduped: boolean;
  /** The handler runs the event queued: every trigger whose `on: { event }` names it. */
  handlers: number;
}

/** Where an event comes from: Kortix itself, a clock, a webhook call. */
export type KortixEventOrigin = 'kortix' | 'clock' | 'webhook';

export interface KortixEventCatalogEntry {
  /** The event type, as a trigger names it. */
  type: string;
  origin: KortixEventOrigin;
  /** `when_listened`: recorded only while a trigger of the workspace names this type. */
  recorded: 'always' | 'when_listened';
  description: string;
}

/**
 * The events Kortix itself records, so a trigger can name one before it ever
 * happened, most used first. App events (`app.<slug>.<name>`), connector
 * events (`connector.<app>.<type>`) and custom ones are the workspace's own.
 */
export const KORTIX_EVENT_CATALOG: readonly KortixEventCatalogEntry[] = [
  { type: 'change_request.merged', origin: 'kortix', recorded: 'always', description: 'A change request merged (subject cr:<number>; data base_ref, title).' },
  { type: 'session.turn.completed', origin: 'kortix', recorded: 'when_listened', description: 'A session finished a turn.' },
  { type: 'session.turn.failed', origin: 'kortix', recorded: 'when_listened', description: 'A session turn failed.' },
  { type: 'goal.verdict', origin: 'kortix', recorded: 'always', description: 'A goal was judged (data.to_state: done, failed…).' },
  { type: 'goal.blocked', origin: 'kortix', recorded: 'always', description: 'A goal is blocked and waits on someone.' },
  { type: 'handler.failed', origin: 'kortix', recorded: 'always', description: 'A trigger run failed for good (caused by its event).' },
  { type: 'slack.message.received', origin: 'kortix', recorded: 'always', description: 'A Slack message the bot admitted.' },
  { type: 'teams.message.received', origin: 'kortix', recorded: 'always', description: 'A Teams message the bot admitted.' },
  { type: 'email.message.received', origin: 'kortix', recorded: 'always', description: 'An email to the workspace inbox the bot admitted.' },
  { type: 'telegram.message.received', origin: 'kortix', recorded: 'always', description: 'A Telegram message the bot admitted.' },
  { type: 'discord.message.received', origin: 'kortix', recorded: 'always', description: 'A Discord message the bot admitted.' },
  { type: 'phone.message.received', origin: 'kortix', recorded: 'always', description: 'A text to a workspace phone number from a sender the number admits.' },
  { type: 'phone.message.failed', origin: 'kortix', recorded: 'always', description: 'A text a workspace phone number sent that the carrier did not deliver, with the reason.' },
  { type: 'phone.call.incoming', origin: 'kortix', recorded: 'always', description: "A call to a workspace phone number, answered as the number's call setting says." },
  { type: 'phone.call.ended', origin: 'kortix', recorded: 'always', description: 'A call of a workspace phone number ended, with its length, transcript and recordings.' },
  { type: 'phone.voicemail.received', origin: 'kortix', recorded: 'always', description: 'A voicemail left on a workspace phone number, with its transcript.' },
  { type: 'session.message.received', origin: 'kortix', recorded: 'when_listened', description: 'A person or an agent sent a session a message.' },
  { type: 'session.created', origin: 'kortix', recorded: 'when_listened', description: 'A session started.' },
  { type: 'goal.unblocked', origin: 'kortix', recorded: 'always', description: 'A blocked goal can continue.' },
  { type: 'work.claimed', origin: 'kortix', recorded: 'always', description: 'Someone claimed a subject: other agent triggers hold off it.' },
  { type: 'work.released', origin: 'kortix', recorded: 'always', description: 'A claim on a subject ended.' },
  { type: 'schedule.fired', origin: 'clock', recorded: 'always', description: 'A schedule fired (subject: the trigger).' },
  { type: 'webhook.received', origin: 'webhook', recorded: 'always', description: 'A signed call reached a webhook trigger (data: the body).' },
  { type: 'trigger.fired_manually', origin: 'kortix', recorded: 'always', description: 'Someone ran a trigger now.' },
];

export interface WorkspaceEventTypeCount {
  type: string;
  count: number;
  last_at: string;
}

const eventsPath = (projectId: string) => `/workspaces/${encodeURIComponent(projectId)}/events`;

function eventQuery(query: WorkspaceEventQuery): string {
  const params = new URLSearchParams();
  if (query.after != null) params.set('after', String(query.after));
  if (query.before != null) params.set('before', String(query.before));
  if (query.limit != null) params.set('limit', String(query.limit));
  if (query.types?.length) params.set('type', query.types.join(','));
  if (query.sources?.length) params.set('source', query.sources.join(','));
  if (query.subject) params.set('subject', query.subject);
  if (query.sessionId) params.set('session_id', query.sessionId);
  if (query.root) params.set('root', query.root);
  if (query.handled) params.set('handled', query.handled);
  return querySuffix(params);
}

/** A page of the log: newest first, or oldest first from `after`. */
export async function listWorkspaceEvents(projectId: string, query: WorkspaceEventQuery = {}): Promise<WorkspaceEventPage> {
  return unwrap(await backendApi.get<WorkspaceEventPage>(`${eventsPath(projectId)}${eventQuery(query)}`), 'Events request failed');
}

/** One event with its causes, its effects and the sessions it started. Throws `ApiError` 404 when absent or not visible. */
export async function getWorkspaceEvent(projectId: string, eventId: string): Promise<WorkspaceEventDetail> {
  return unwrap(
    await backendApi.get<WorkspaceEventDetail>(`${eventsPath(projectId)}/${encodeURIComponent(eventId)}`),
    'Event request failed',
  );
}

/** Record one custom event, or up to 100. Every trigger with `on: { event }` that names the type fires. */
export async function emitWorkspaceEvents(
  projectId: string,
  events: WorkspaceEventInput | WorkspaceEventInput[],
): Promise<EmittedWorkspaceEvent[]> {
  const body = Array.isArray(events) ? { events } : events;
  return unwrap(
    await backendApi.post<{ events: EmittedWorkspaceEvent[] }>(eventsPath(projectId), body),
    'Event emit failed',
  ).events;
}

/** The types recorded in the last `days` days (default 30, at most 90), most frequent first. */
/** One event type a workspace can listen to, as its source declares it. */
export interface WorkspaceEventTypeSpec {
  /** The full type in the log: 'phone.call.incoming', 'connector.crm.deal.won'. */
  type: string;
  title: string;
  description: string;
  /** The subject pattern: 'deal:<id>'. */
  subject: string;
  /** Top-level data fields a trigger prompt reads as {{ event.data.<field> }}. */
  data: Record<string, { type: string; description: string }>;
  /** `when_listened`: recorded only while a trigger names the type. */
  recorded?: 'always' | 'when_listened';
}

/** What emits a group of event types: Kortix itself, a connected channel, or an App connector. */
export interface WorkspaceEventSource {
  kind: 'kortix' | 'channel' | 'app';
  /** The connector's slug; null for Kortix's own. */
  connector: string | null;
  title: string;
  events: WorkspaceEventTypeSpec[];
}

/** Every event type the workspace can listen to, grouped by what emits it. */
export async function listWorkspaceEventCatalog(projectId: string): Promise<WorkspaceEventSource[]> {
  return unwrap(
    await backendApi.get<{ sources: WorkspaceEventSource[] }>(`${eventsPath(projectId)}/catalog`),
    'Event catalog request failed',
  ).sources;
}

export async function listWorkspaceEventTypes(
  projectId: string,
  options: { days?: number; prefix?: string } = {},
): Promise<WorkspaceEventTypeCount[]> {
  const params = new URLSearchParams();
  if (options.days) params.set('days', String(options.days));
  if (options.prefix) params.set('prefix', options.prefix);
  return unwrap(
    await backendApi.get<{ types: WorkspaceEventTypeCount[] }>(`${eventsPath(projectId)}/types${querySuffix(params)}`),
    'Event types request failed',
  ).types;
}

/**
 * Follow the log: yields each new event in order, from `after` (default: the
 * current head), until `signal` aborts. Polls every `intervalMs` (default 2 s)
 * while the log is quiet; a page of 200 is read back to back.
 */
export async function* tailWorkspaceEvents(
  projectId: string,
  options: Omit<WorkspaceEventQuery, 'before' | 'limit'> & { intervalMs?: number; signal?: AbortSignal } = {},
): AsyncGenerator<WorkspaceEvent> {
  const { intervalMs = 2_000, signal, ...query } = options;
  let cursor = query.after ?? (await listWorkspaceEvents(projectId, { ...query, after: null, limit: 1 })).head_cursor;
  while (!signal?.aborted) {
    const page = await listWorkspaceEvents(projectId, { ...query, after: cursor, limit: 200 });
    for (const event of page.events) {
      if (signal?.aborted) return;
      cursor = event.cursor;
      yield event;
    }
    if (page.events.length === 200) continue;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, intervalMs);
      signal?.addEventListener('abort', () => {
        clearTimeout(timer);
        resolve();
      }, { once: true });
    });
  }
}
