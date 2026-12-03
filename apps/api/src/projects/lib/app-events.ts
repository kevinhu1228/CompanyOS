/**
 * App events: an App of the project POSTs named events, and each is a
 * workspace event `app.<app>.<event>` (deduplicated by the App's own id). The
 * router (projects/events/match.ts) matches it to every enabled `type: app`
 * trigger on the App: the event rate limit, the trigger's filter and the loop
 * guard apply there; the runs fire from the handler-run queue.
 *
 * An event no trigger listens to is in the log all the same: the App's event
 * log shows it as `unmatched`, and the POST answer says why nothing ran.
 */
import { apps, projectTriggerRuntime } from '@kortix/db';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { createHash, randomUUID } from 'node:crypto';
import { chargeEventUsage, EventQuotaError, EVENT_EMIT_DAILY_BYTES, EVENT_EMIT_DAILY_MAX, eventUsage } from '../../events/log';
import { logger } from '../../lib/logger';
import { db } from '../../shared/db';
import { isUuid } from '../../shared/validate';
import { emit } from '../events/emit';
import { queueHandlerRuns, type HandlerRun } from '../events/handler-runs';
import { appEvent, typeSegment } from '../events/producers';
import { appEventPayload, appRateSkip, appTriggerMatches, logEventPayload, logTriggerMatches, type AppEventData, type Handler } from '../events/match';
import type { WorkspaceEvent } from '../../events/envelope';
import { hearsApp, hearsAppSql, hearsOnlyKortix } from './app-trigger-rows';
import { appEventTypeGlob } from './app-event-types';
import type { GitTriggerSpec } from '../trigger-types';
import { APP_PLATFORM_EVENTS, isAppPlatformEventName, type AppPlatformEventName } from './app-platform-events';
import { MONITOR_INGEST_MAX_EVENTS, truncateMonitorLine } from './monitor-events';
import { triggerFilterMatches } from './trigger-payload';
import { clearTriggerAlert } from './trigger-alerts';

export { APP_PLATFORM_EVENTS };

export interface AppEventInput {
  name: string;
  data?: Record<string, unknown>;
  /** The App's own id for the event. The same id on one trigger is accepted once. */
  id?: string;
}

const EVENT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;

/**
 * `kortix.heartbeat`: "this App is alive". It counts as heard for
 * `expect_event_within` and is never stored and never fires. Every other
 * `kortix.` name is reserved for events Kortix itself writes.
 */
const HEARTBEAT_EVENT_NAME = 'kortix.heartbeat';
const RESERVED_PREFIX = 'kortix.';

export function isAppPlatformEvent(name: string): name is AppPlatformEventName {
  return isAppPlatformEventName(name);
}

/**
 * Validate a POST body: one event object, or `{ events: [...] }`. With
 * `platform`, the test route's option, a `kortix.app.*` name is allowed too.
 */
export function parseAppEventsBody(body: Record<string, unknown>, options: { platform?: boolean } = {}): AppEventInput[] | { error: string } {
  const list = Array.isArray(body.events) ? body.events : [body];
  if (list.length === 0) return { error: 'events must contain at least one event' };
  if (list.length > MONITOR_INGEST_MAX_EVENTS) return { error: `send at most ${MONITOR_INGEST_MAX_EVENTS} events per request` };
  const events: AppEventInput[] = [];
  for (const [i, raw] of list.entries()) {
    const at = Array.isArray(body.events) ? `events[${i}].` : '';
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: `${at || 'body '}must be an object` };
    const { name, data, id } = raw as Record<string, unknown>;
    if (typeof name !== 'string' || !EVENT_NAME_RE.test(name)) {
      return { error: `${at}name must be 1-128 characters: letters, digits and . _ : / -, starting with a letter or digit` };
    }
    if (name.startsWith(RESERVED_PREFIX) && name !== HEARTBEAT_EVENT_NAME && !(options.platform && isAppPlatformEvent(name))) {
      return { error: `${at}name: names starting with "kortix." are reserved; an App sends only "${HEARTBEAT_EVENT_NAME}"` };
    }
    if (data !== undefined && (!data || typeof data !== 'object' || Array.isArray(data))) {
      return { error: `${at}data must be an object` };
    }
    if (id !== undefined && (typeof id !== 'string' || !id || id.length > 256)) {
      return { error: `${at}id must be a string of 1-256 characters` };
    }
    events.push({ name, ...(data ? { data: data as Record<string, unknown> } : {}), ...(id ? { id } : {}) });
  }
  return events;
}

/** The id prefix every test event carries, so a test never spends a real event id. */
const TEST_EVENT_ID_PREFIX = 'test-';

/**
 * Events a person or agent sends to test the wiring (`POST …/events/test`):
 * every id starts with `test-` (one is made when none was sent), so a real
 * event with the same id still fires later.
 */
export function asTestEvents(events: readonly AppEventInput[]): AppEventInput[] {
  return events.map((event) => ({
    ...event,
    id: event.id?.startsWith(TEST_EVENT_ID_PREFIX) ? event.id : `${TEST_EVENT_ID_PREFIX}${event.id ?? randomUUID()}`,
  }));
}

export interface AppEventIngestResult {
  /** Handler runs queued. */
  accepted: number;
  /** Events the App sent before (the same id): nothing new was queued. */
  deduped: number;
  /** Runs the event rate limit held. */
  suppressed: number;
  /** Enabled triggers that name the App. */
  triggers: number;
  /** Events no enabled trigger ran: in the log, shown as `unmatched` in the App's event log. */
  unmatched: number;
  /** `kortix.heartbeat` events: counted as heard, never stored. */
  heartbeats?: number;
  /** What to do when `unmatched` is not 0. */
  hint?: string;
}

/** The triggers that hear an App: a `type: app` one naming it, or an Event trigger on `app.<slug>.…` (app-trigger-rows.ts). */
async function appTriggers(projectId: string, appSlug: string): Promise<Array<{ spec: GitTriggerSpec; enabled: boolean; alertSource: string | null }>> {
  const rows = await db
    .select({ enabled: projectTriggerRuntime.enabled, scheduleSpec: projectTriggerRuntime.scheduleSpec, alertSource: projectTriggerRuntime.alertSource })
    .from(projectTriggerRuntime)
    .where(and(eq(projectTriggerRuntime.projectId, projectId), hearsAppSql(appSlug)));
  return rows
    .map((row) => ({ spec: row.scheduleSpec as unknown as GitTriggerSpec, enabled: row.enabled !== false, alertSource: row.alertSource ?? null }))
    .filter((row) => hearsApp(row.spec, appSlug));
}

/** The event data of an App event: what the App sent, bounded at 8 KiB like before. */
function appEventData(appSlug: string, event: AppEventInput, test: boolean, platform = false): AppEventData {
  const line = truncateMonitorLine({ data: event.data ?? {} });
  return {
    app: appSlug,
    name: event.name,
    payload: line.truncated ? { _truncated: true, raw: line.raw } : (event.data ?? {}),
    id: event.id ?? null,
    ...(test ? { test: true } : {}),
    ...(platform ? { platform: true } : {}),
  };
}

/**
 * What a test event gives one trigger, or null when the trigger does not hear
 * it: a `type: app` trigger gets its App payload; an Event trigger matches the
 * event's type (`app.<slug>.<name>`) and gets the payload a real one would.
 */
function testRunPayload(spec: GitTriggerSpec, appId: string, event: AppEventData, now: Date): Record<string, unknown> | null {
  if (spec.type === 'app') return appTriggerMatches(spec, event) ? appEventPayload(spec, event, now) : null;
  const logged = {
    id: event.id ?? `test-${randomUUID()}`, position: 0, cursor: '', type: appEventTypeGlob(event.app, event.name), source: `app:${appId}`, subject: event.app,
    time: now.toISOString(), data: event as unknown as Record<string, unknown>, actor: { type: 'app' as const, id: appId }, session_id: null,
    caused_by: null, root_id: null, depth: 0, audience: null,
  } as unknown as WorkspaceEvent;
  return logTriggerMatches(spec, logged) ? logEventPayload(spec, logged, now) : null;
}

/**
 * A test event (`POST …/events/test`) checks the wiring: it queues runs of the
 * App's triggers (only `only` when given) and never enters the log, so a real
 * event with the same id still fires later.
 */
async function queueTestRuns(projectId: string, appId: string, triggers: readonly GitTriggerSpec[], data: AppEventData[], now: Date): Promise<number> {
  // A test is held to what a real event is: the App trigger's event rate, the
  // workspace's daily quota of custom events and its byte budget (EventQuotaError past either: 429).
  const handlers = new Map<string, Handler>(triggers.map((spec) => [spec.slug, { spec, suppressedUntil: null, suppressionCount: null }]));
  const day = new Date(`${now.toISOString().slice(0, 10)}T00:00:00.000Z`);
  const runs: HandlerRun[] = [];
  for (const event of data) {
    for (const spec of triggers) {
      const built = testRunPayload(spec, appId, event, now);
      if (!built) continue;
      if (!triggerFilterMatches(spec, built)) continue;
      // The App's id, not its slug, names whose test run it is: a re-created slug never reads it.
      // The App's id names whose test run it is: a re-created slug never reads it.
      const payload = { ...built, app: { ...((built.app as Record<string, unknown> | undefined) ?? { slug: event.app }), id: appId } };
      // One slot per trigger and test event id a day: a resend returns the stored run.
      const key = createHash('sha256').update(`${spec.slug}\0${event.id ?? randomUUID()}`).digest('hex').slice(0, 40);
      const skip = await appRateSkip(projectId, handlers.get(spec.slug)!, now);
      runs.push({ spec, source: 'app', payload, eventId: null, skip, slot: { revision: `app:test:${key}`, scheduledFor: day } });
    }
  }
  if (runs.length === 0) return 0;
  const usage = await eventUsage(projectId, now.toISOString().slice(0, 10));
  if (usage.customCount + runs.length > EVENT_EMIT_DAILY_MAX) {
    throw new EventQuotaError(`this workspace recorded ${EVENT_EMIT_DAILY_MAX} custom events today (UTC): the quota resets at 00:00 UTC`);
  }
  if (usage.bytes >= EVENT_EMIT_DAILY_BYTES) {
    throw new EventQuotaError('this workspace spent its daily event and run byte budget (UTC): the budget resets at 00:00 UTC');
  }
  const rows = await queueHandlerRuns(projectId, runs, now);
  // A resend returns its stored run, written by an earlier call: only a run this call wrote counts.
  chargeEventUsage(projectId, { customCount: rows.filter((row) => row.createdAt.getTime() === now.getTime()).length }, now);
  return rows.filter((run) => run.status === 'queued').length;
}

function unmatchedReason(appSlug: string, disabled: readonly string[]): string {
  if (disabled.length > 0) {
    return `every trigger on App "${appSlug}" is disabled (${disabled.join(', ')}): enable one to run it`;
  }
  return `no trigger listens to App "${appSlug}": add one with kortix triggers add <slug> --type log --event "app.${typeSegment(appSlug)}.*" --prompt "…" --apply`;
}

export async function ingestAppEvents(input: {
  projectId: string;
  appId: string;
  appSlug: string;
  events: readonly AppEventInput[];
  /** Sent through the test route: the events must already carry `test-` ids (asTestEvents). */
  test?: boolean;
  /** The test route's `trigger`: only this trigger gets the events, so a test of one automation starts no other. */
  only?: string;
  now?: Date;
}): Promise<AppEventIngestResult> {
  const now = input.now ?? new Date();
  const named = (await appTriggers(input.projectId, input.appSlug))
    // A trigger on a kortix.app.* name hears only Kortix (emitAppPlatformEvent): an App's own event never matches it.
    .filter((row) => !hearsOnlyKortix(row.spec));
  const live = named.filter((row) => row.enabled && (!input.only || row.spec.slug === input.only));
  const slugs = live.map((row) => row.spec.slug);
  const heartbeats = input.events.filter((event) => event.name === HEARTBEAT_EVENT_NAME).length;
  const events = input.events.filter((event) => event.name !== HEARTBEAT_EVENT_NAME);
  const result: AppEventIngestResult = { accepted: 0, deduped: 0, suppressed: 0, triggers: slugs.length, unmatched: 0, ...(heartbeats > 0 ? { heartbeats } : {}) };

  if (input.test === true) {
    result.accepted = await queueTestRuns(input.projectId, input.appId, live.map((row) => row.spec), events.map((event) => appEventData(input.appSlug, event, true)), now);
    result.unmatched = result.accepted === 0 ? events.length : 0;
  } else if (events.length > 0) {
    // An App's events are its own content: they count against the workspace's daily quota, as
    // custom emits do (EventQuotaError past it; the route answers 429).
    const emitted = await emit(
      input.projectId,
      events.map((event) => ({
        event: appEvent({ appSlug: input.appSlug, appId: input.appId, name: event.name, id: event.id ?? null, data: event.data, eventData: appEventData(input.appSlug, event, false) }),
      })),
      { now, quota: true },
    );
    for (const item of emitted) {
      if (item.event.deduped) {
        result.deduped += 1;
        continue;
      }
      if (item.runs.length === 0) result.unmatched += 1;
      for (const run of item.runs) {
        if (run.status === 'queued') result.accepted += 1;
        else if (run.lastError?.startsWith('event rate limit')) result.suppressed += 1;
      }
    }
  }
  if (result.unmatched > 0) {
    result.hint = input.only
      ? `trigger "${input.only}" does not listen to App "${input.appSlug}", or it is disabled: kortix triggers ls`
      : unmatchedReason(input.appSlug, named.filter((row) => !row.enabled).map((row) => row.spec.slug));
  }
  // The App is alive: a heartbeat or any event, a deduplicated one too (a
  // watcher posts the same content id while nothing changes). A test event is
  // not the App speaking.
  if (input.test !== true && slugs.length > 0 && (heartbeats > 0 || events.length > 0)) {
    const silent = live.filter((row) => row.alertSource === 'silence').map((row) => row.spec.slug);
    await markAppTriggersHeard(input.projectId, input.appSlug, slugs, silent, now);
  }
  return result;
}

/**
 * Stamp `last_event_at` on the triggers an App just posted to, so the silence
 * check (app-trigger-silence.ts) knows the App is alive, and end the silence
 * alert of each that had one, with `kortix.app.recovered` for a repair
 * trigger. Never throws: the events are already stored.
 */
async function markAppTriggersHeard(projectId: string, appSlug: string, slugs: readonly string[], silent: readonly string[], now: Date): Promise<void> {
  try {
    await db
      .update(projectTriggerRuntime)
      .set({ lastEventAt: now })
      .where(and(eq(projectTriggerRuntime.projectId, projectId), inArray(projectTriggerRuntime.slug, [...slugs])));
    for (const slug of silent) {
      if (!(await clearTriggerAlert({ projectId, slug, source: 'silence' }))) continue;
      await emitAppPlatformEvent({
        projectId, appSlug, name: 'kortix.app.recovered', id: `recovered:${slug}:${now.getTime()}`,
        data: { trigger: slug, cause: 'silence' }, now,
      });
    }
  } catch {
    // The next event stamps it again.
  }
}

interface AppPlatformEventResult extends AppEventIngestResult {
  hint?: string;
}

/**
 * Kortix's word about an App (`kortix.app.crashed|silent|recovered`): an
 * event `app.<app>.crashed|silent|recovered` with Kortix as its source. It
 * reaches only a trigger whose event is that exact name, and never stamps
 * `last_event_at`: Kortix speaking about the App is not the App speaking.
 * `id` makes one episode one event. Never throws; null when the App is gone.
 */
export async function emitAppPlatformEvent(input: {
  projectId: string;
  appSlug: string;
  name: AppPlatformEventName;
  id: string;
  data: Record<string, unknown>;
  /** From the test route: the id must already start with `test-`. */
  test?: boolean;
  /** The test route's `trigger`: only this trigger gets it. */
  only?: string;
  now?: Date;
}): Promise<AppPlatformEventResult | null> {
  const now = input.now ?? new Date();
  try {
    const [app] = await db
      .select({ appId: apps.appId })
      .from(apps)
      .where(and(eq(apps.projectId, input.projectId), eq(apps.slug, input.appSlug), isNull(apps.deletedAt)))
      .limit(1);
    if (!app) return null;
    const event: AppEventInput = { name: input.name, data: input.data, id: input.id };
    const data = appEventData(input.appSlug, event, input.test === true, true);
    const triggers = (await appTriggers(input.projectId, input.appSlug)).filter(
      (row) => row.enabled && row.spec.filter?.['event.name'] === input.name && (!input.only || row.spec.slug === input.only),
    );
    const result: AppPlatformEventResult = { accepted: 0, deduped: 0, suppressed: 0, triggers: triggers.length, unmatched: 0 };
    if (input.test === true) {
      result.accepted = await queueTestRuns(input.projectId, app.appId, triggers.map((row) => row.spec), [data], now);
    } else {
      const [item] = await emit(
        input.projectId,
        [{
          event: {
            ...appEvent({ appSlug: input.appSlug, appId: app.appId, name: input.name.replace(/^kortix\.app\./, ''), id: input.id, data: input.data, eventData: data }),
            source: 'kortix',
            actor: { type: 'system' },
          },
        }],
        { now },
      );
      if (item?.event.deduped) result.deduped = 1;
      result.accepted = item?.runs.filter((run) => run.status === 'queued').length ?? 0;
    }
    if (result.accepted === 0 && result.deduped === 0) {
      result.unmatched = 1;
      result.hint = input.only
        ? `trigger "${input.only}" does not listen to ${input.name} on App "${input.appSlug}", or it is disabled: kortix triggers ls`
        : `no trigger listens to ${input.name} on App "${input.appSlug}": add one with on: { event: ${input.name}, app: ${input.appSlug} } to start a repair agent`;
    }
    return result;
  } catch (error) {
    // A test past the daily quota is the caller's answer (429), not a failed write.
    if (error instanceof EventQuotaError) throw error;
    logger.warn('[app-events] platform event failed', { projectId: input.projectId, app: input.appSlug, name: input.name, error: String(error) });
    return null;
  }
}

// ─── The App's event log (read) ─────────────────────────────────────────────

export const APP_EVENT_LOG_STATUSES = ['pending', 'fired', 'skipped', 'suppressed', 'failed', 'unmatched'] as const;
export type AppEventLogStatus = (typeof APP_EVENT_LOG_STATUSES)[number];

/** One row of the log: one event as one trigger saw it, or an unmatched event. */
export interface AppEventLogEntry {
  /** The log row's id. */
  log_id: string;
  name: string | null;
  /** The App's own id for the event, when it sent one. */
  id: string | null;
  data: Record<string, unknown> | null;
  /** The event was over 8 KiB: `data` is null and `raw` holds its head. */
  truncated: boolean;
  raw: string | null;
  /** Sent through the test route by a person or agent, not by the App. */
  test: boolean;
  /** The trigger the row belongs to; null when no trigger listened. */
  trigger: string | null;
  status: AppEventLogStatus;
  /** Why it was skipped, suppressed or failed; null when it fired or waits. */
  reason: string | null;
  session_id: string | null;
  attempts: number;
  emitted_at: string;
  received_at: string;
  fired_at: string | null;
}

interface LogRow {
  log_id: string;
  slug: string | null;
  data: Record<string, unknown> | null;
  status: AppEventLogStatus;
  reason: string | null;
  session_id: string | null;
  attempts: number;
  emitted_at: Date | string;
  received_at: Date | string;
  fired_at: Date | string | null;
}

const iso = (value: Date | string): string => (value instanceof Date ? value : new Date(value)).toISOString();

/** A log row → the API shape. Pure. */
function appEventLogEntry(row: LogRow): AppEventLogEntry {
  const data = row.data ?? {};
  const payload = data.payload && typeof data.payload === 'object' && !Array.isArray(data.payload) ? (data.payload as Record<string, unknown>) : null;
  const truncated = payload?._truncated === true;
  return {
    log_id: row.log_id,
    name: typeof data.name === 'string' ? data.name : null,
    id: typeof data.id === 'string' ? data.id : null,
    data: truncated ? null : payload,
    truncated,
    raw: truncated && typeof payload?.raw === 'string' ? payload.raw : null,
    test: data.test === true,
    trigger: row.slug,
    status: row.status,
    reason: row.status === 'fired' || row.status === 'pending' ? null : row.reason,
    session_id: row.session_id,
    attempts: row.attempts,
    emitted_at: iso(row.emitted_at),
    received_at: iso(row.received_at),
    fired_at: row.fired_at ? iso(row.fired_at) : null,
  };
}

/** Keyset cursor: the last row's received time and id. */
export function encodeAppEventCursor(row: { receivedAt: Date; logId: string }): string {
  return Buffer.from(`${row.receivedAt.toISOString()}|${row.logId}`, 'utf8').toString('base64url');
}

export function decodeAppEventCursor(cursor: string): { receivedAt: Date; logId: string } | null {
  const [at, logId] = Buffer.from(cursor, 'base64url').toString('utf8').split('|');
  const receivedAt = new Date(at ?? '');
  if (!logId || Number.isNaN(receivedAt.getTime()) || !isUuid(logId)) return null;
  return { receivedAt, logId };
}

/**
 * The App's event log, newest first: each event as each trigger handled it
 * (one row per run), an event no trigger ran as one `unmatched` row, and the
 * test events sent to check the wiring (runs with no event). `trigger`
 * narrows to one trigger; `status` to one outcome.
 */
export async function listAppEventLog(input: {
  projectId: string;
  appId: string;
  limit: number;
  cursor?: { receivedAt: Date; logId: string } | null;
  status?: AppEventLogStatus;
  trigger?: string;
  /** The App's own id for the event (a test event's starts with `test-`). */
  eventId?: string;
  /** The sessions of these ids the reader may open: a run of any other session is left out, as run history leaves it out. */
  visibleSessions?: (sessionIds: string[]) => Promise<{ has(sessionId: string): boolean }>;
}): Promise<{ events: AppEventLogEntry[]; next_cursor: string | null }> {
  const [app] = await db.select({ slug: apps.slug }).from(apps).where(and(eq(apps.projectId, input.projectId), eq(apps.appId, input.appId))).limit(1);
  if (!app) return { events: [], next_cursor: null };
  const status = sql`case
      when x.execution_id is null then 'unmatched'
      when x.status in ('queued', 'running') then 'pending'
      when x.status in ('succeeded', 'requeued') then 'fired'
      when x.status = 'skipped' and x.last_error like 'event rate limit%' then 'suppressed'
      when x.status = 'skipped' then 'skipped'
      else 'failed' end`;
  const filters = [sql`true`];
  if (input.status) filters.push(sql`l.status = ${input.status}`);
  if (input.trigger) filters.push(sql`l.slug = ${input.trigger}`);
  if (input.eventId) filters.push(sql`l.data->>'id' = ${input.eventId}`);
  if (input.cursor) {
    const at = input.cursor.receivedAt.toISOString();
    filters.push(sql`(l.received_at < ${at}::timestamptz or (l.received_at = ${at}::timestamptz and l.log_id < ${input.cursor.logId}::uuid))`);
  }
  const rows = (await db.execute(sql`
    with l as (
      select coalesce(x.execution_id, e.event_id) as log_id, x.slug, e.data, ${status} as status,
             x.last_error as reason, x.session_id, coalesce(x.attempts, 0) as attempts,
             e.occurred_at as emitted_at, e.recorded_at as received_at,
             case when x.status in ('succeeded', 'requeued') then x.completed_at end as fired_at
        from kortix.workspace_events e
        left join kortix.project_trigger_executions x on x.project_id = e.project_id and x.event_id = e.event_id
       where e.project_id = ${input.projectId}
         and e.type like ${`app.${typeSegment(app.slug)}.%`}
         and e.audience @> ARRAY[${`app:${input.appId}`}]::text[]
      union all
      -- A test run keeps the App event under event: its id, name and data (an App trigger's and an Event trigger's alike).
      select x.execution_id, x.slug, x.payload->'event' || jsonb_build_object('payload', x.payload->'event'->'data'), ${status},
             x.last_error, x.session_id, x.attempts, x.created_at, x.created_at,
             case when x.status in ('succeeded', 'requeued') then x.completed_at end
        from kortix.project_trigger_executions x
       where x.project_id = ${input.projectId} and x.source = 'app' and x.event_id is null
         and x.payload->'app'->>'id' = ${input.appId}
    )
    select * from l where ${sql.join(filters, sql` and `)}
    order by l.received_at desc, l.log_id desc
    limit ${input.limit + 1}`)) as unknown as LogRow[];
  const visible = input.visibleSessions ? await input.visibleSessions(rows.flatMap((row) => (row.session_id ? [row.session_id] : []))) : null;
  const page = rows.slice(0, input.limit).filter((row) => !visible || !row.session_id || visible.has(row.session_id));
  const last = page.at(-1);
  // Why an event ran nothing, from the App's triggers as they are now.
  const unmatched = page.some((row) => row.status === 'unmatched')
    ? unmatchedReason(app.slug, (await appTriggers(input.projectId, app.slug)).filter((row) => !row.enabled).map((row) => row.spec.slug))
    : null;
  return {
    events: page.map((row) => appEventLogEntry(row.status === 'unmatched' ? { ...row, reason: unmatched } : row)),
    next_cursor: rows.length > input.limit && last ? encodeAppEventCursor({ receivedAt: new Date(last.received_at), logId: last.log_id }) : null,
  };
}
