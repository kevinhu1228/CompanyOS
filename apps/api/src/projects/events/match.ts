/**
 * The router: which handlers an event reaches. It runs inside the append's
 * transaction (emit.ts), so an event and the handler runs it causes commit
 * together.
 *
 * Two kinds of handler:
 *   bound      the source names its trigger: a cron slot, a webhook URL, a
 *              manual fire, a connector subscription. The producer passes the
 *              run (payload, fire key) with the event.
 *   matched    the trigger names events: `on: { event: <glob> }` (`type: log`),
 *              an App's events (`type: app`), a merged change request
 *              (`type: change_request`). The router matches each enabled one.
 *
 * Loop guard: an event EVENT_MAX_DEPTH hops from its root reaches no matched
 * handler; each one it would have reached records a skipped run.
 *
 * Claims: `work.claimed` on a subject (`issue/123`) says someone works on it.
 * Until `work.released` or the claim's `ttl_seconds` (default 4 h), a matched
 * handler that starts an agent records a skipped run for an event of that
 * subject instead of a second agent on the same work. An App target (code)
 * still runs.
 */
import { projectTriggerExecutions, projectTriggerRuntime, workspaceEvents } from '@kortix/db';
import { and, desc, eq, gte, inArray, sql } from 'drizzle-orm';
import { EVENT_MAX_DEPTH, globMatches, type WorkspaceEvent } from '../../events/envelope';
import { db } from '../../shared/db';
import { isAppPlatformEventName } from '../lib/app-platform-events';
import {
  MONITOR_BURST_WINDOW_MS,
  MONITOR_RATE_WINDOW_MS,
  buildAppEventPayload,
  monitorRateVerdict,
  nextMonitorSuppression,
} from '../lib/monitor-events';
import { changeRequestFireKey, changeRequestMatches, type MergedChangeRequest } from '../lib/change-request-keys';
import { triggerFilterMatches } from '../lib/trigger-payload';
import type { GitTriggerSpec } from '../trigger-types';
import type { HandlerRun } from './handler-runs';
import { typeSegment } from './producers';
import { listenedApp } from '../lib/app-event-types';

/** Trigger types the router matches against events. Every other type is bound by its source. */
export const MATCHED_TRIGGER_TYPES = ['log', 'app', 'change_request'] as const;

export interface Handler {
  spec: GitTriggerSpec;
  /** `suppressed_until`, `suppression_count` of an App trigger (its event rate). */
  suppressedUntil: Date | null;
  suppressionCount: number | null;
  /** Runs of an App trigger in the trailing hour and minute, counted once per emit. */
  window?: { hourCount: number; burstCount: number };
}

/** The enabled matched handlers of a workspace. */
export async function loadMatchedHandlers(projectId: string): Promise<Handler[]> {
  const rows = await db
    .select({
      enabled: projectTriggerRuntime.enabled,
      scheduleSpec: projectTriggerRuntime.scheduleSpec,
      suppressedUntil: projectTriggerRuntime.suppressedUntil,
      suppressionCount: projectTriggerRuntime.suppressionCount,
    })
    .from(projectTriggerRuntime)
    .where(and(eq(projectTriggerRuntime.projectId, projectId), inArray(projectTriggerRuntime.triggerType, [...MATCHED_TRIGGER_TYPES])));
  return rows
    .filter((row) => row.enabled && row.scheduleSpec && (row.scheduleSpec as { enabled?: boolean }).enabled !== false)
    .map((row) => ({
      spec: row.scheduleSpec as unknown as GitTriggerSpec,
      suppressedUntil: row.suppressedUntil ?? null,
      suppressionCount: row.suppressionCount ?? null,
    }));
}

// ── `type: log` ─────────────────────────────────────────────────────────────

/** Kortix's own report about an App: `app.<slug>.silent|recovered|crashed`. */
const APP_REPORT_TYPE = /^app\.[a-z0-9_-]+\.(silent|recovered|crashed)$/;

/**
 * True when the event is one the trigger names: a type glob, then the source
 * and subject globs. Kortix's own report about an App (`app.<slug>.crashed`,
 * data `platform: true`) reaches only a trigger that names that exact type,
 * and such a trigger hears nothing else: `app.<slug>.*` hears the App, an App's
 * own event named `crashed` included, never what Kortix says about it.
 */
export function logTriggerMatches(spec: Pick<GitTriggerSpec, 'log'>, event: Pick<WorkspaceEvent, 'type' | 'source' | 'subject'> & { data?: unknown }): boolean {
  const log = spec.log;
  if (!log) return false;
  // Kortix sets `platform` outside the App's payload: an App cannot forge it.
  const platform = (event.data as { platform?: unknown } | undefined)?.platform === true;
  // An App may post its own `crashed`: a trigger that names Kortix's report type exactly hears only Kortix.
  const reportType = APP_REPORT_TYPE.test(event.type);
  const named = log.types.some((type) =>
    type === event.type ? !reportType || platform : !platform && globMatches(type, event.type));
  if (!named) return false;
  if (log.source && !globMatches(log.source, event.source)) return false;
  if (log.subject && !globMatches(log.subject, event.subject ?? '')) return false;
  return true;
}

/**
 * The fire payload of a log trigger: the whole event under `event`. An App's
 * event reads as the App sent it: `event.name` is its name, `event.data` what
 * it posted, `app.slug` the App. A merge's data is under `change_request` too.
 * So a prompt reads `{{ event.data.<field> }}` and `{{ change_request.number }}`
 * whether it was written for an App or merge trigger or for an Event trigger.
 */
export function logEventPayload(spec: GitTriggerSpec, event: WorkspaceEvent, firedAt: Date): Record<string, unknown> {
  const app = appEventData(event);
  return {
    event: {
      id: event.id,
      position: event.position,
      type: event.type,
      source: event.source,
      subject: event.subject,
      time: event.time,
      ...(app
        ? { name: app.name, data: app.payload ?? {}, emitted_at: event.time, ...(app.test ? { test: true } : {}), ...(app.platform ? { platform: true } : {}) }
        : { data: event.data }),
      actor: event.actor,
      session_id: event.session_id,
      caused_by: event.caused_by,
      root_id: event.root_id,
      depth: event.depth,
    },
    ...(app ? { app: { slug: app.app } } : {}),
    ...(event.type === 'change_request.merged' ? { change_request: event.data } : {}),
    trigger: { slug: spec.slug, type: 'log', kind: 'git' },
    fired_at: firedAt.toISOString(),
  };
}

/**
 * What every matched run stores, whatever its source: a reference to its
 * event, never a copy of the content. The event is the one copy; run history
 * and a replay hold nothing the event's audience withholds, and N handlers of
 * one event store no N copies. A public event's reference keeps its subject
 * for run lists. The executor reads the event again and rebuilds the payload
 * before it fires (`eventRunPayload`).
 */
export function withheldEventPayload(spec: GitTriggerSpec, event: WorkspaceEvent): Record<string, unknown> {
  return {
    event: { id: event.id, type: event.type, ...(event.audience ? {} : { subject: event.subject }), withheld: true },
    trigger: { slug: spec.slug, type: spec.type, kind: 'git' },
  };
}

/** A matched run's payload, built from its event: what the run stores for a public event, what the executor rebuilds for a private one. */
export function eventRunPayload(source: 'log' | 'app' | 'change_request', spec: GitTriggerSpec, event: WorkspaceEvent, now: Date): Record<string, unknown> | null {
  if (source === 'log') return logEventPayload(spec, event, now);
  if (source === 'app') {
    const app = appEventData(event);
    return app ? appEventPayload(spec, app, new Date(event.time)) : null;
  }
  const cr = mergedChangeRequest(event);
  return cr ? changeRequestPayload(spec, cr, now) : null;
}

// ── `type: app` ─────────────────────────────────────────────────────────────

/** The App event an `app.<app>.<event>` event carries: what the App posted. */
export interface AppEventData {
  app: string;
  name: string;
  payload?: Record<string, unknown> | null;
  id?: string | null;
  test?: boolean;
  /** Kortix wrote it about the App (`kortix.app.crashed|silent|recovered`). */
  platform?: boolean;
}

function appEventData(event: Pick<WorkspaceEvent, 'type' | 'data'>): AppEventData | null {
  if (!event.type.startsWith('app.')) return null;
  const data = event.data as Partial<AppEventData>;
  return typeof data.app === 'string' && typeof data.name === 'string' ? (data as AppEventData) : null;
}

/**
 * An App trigger hears its App's own events (`event: "*"` or the exact name),
 * and a Kortix platform event only when it names it exactly: `event: "*"`
 * never hears `kortix.app.*`.
 */
export function appTriggerMatches(spec: GitTriggerSpec, data: AppEventData): boolean {
  if (spec.type !== 'app' || spec.app !== data.app) return false;
  const named = spec.filter?.['event.name'];
  if (data.platform || isAppPlatformEventName(data.name)) return named === data.name;
  return named === undefined || named === '*' || named === data.name;
}

export function appEventPayload(spec: GitTriggerSpec, data: AppEventData, emittedAt: Date): Record<string, unknown> {
  const line: Record<string, unknown> = { name: data.name, data: data.payload ?? {} };
  if (data.id) line.id = data.id;
  if (data.test) line.test = true;
  if (data.platform) line.platform = true;
  return buildAppEventPayload({ slug: spec.slug, app: data.app, line, emittedAt });
}

/**
 * The event rate of an App trigger (60 an hour, 30 a minute): a run over it
 * records `skipped`, opens a 10-minute suppression, and the third suppression
 * in 24 h turns the trigger off. Counted from the trigger's runs.
 */
export async function appRateSkip(projectId: string, handler: Handler, now: Date): Promise<string | null> {
  if (!handler.window) {
    const [row] = await db
      .select({
        hourCount: sql<number>`count(*)`,
        burstCount: sql<number>`count(*) filter (where ${projectTriggerExecutions.createdAt} >= ${new Date(now.getTime() - MONITOR_BURST_WINDOW_MS).toISOString()}::timestamptz)`,
      })
      .from(projectTriggerExecutions)
      .where(
        and(
          eq(projectTriggerExecutions.projectId, projectId),
          eq(projectTriggerExecutions.slug, handler.spec.slug),
          gte(projectTriggerExecutions.createdAt, new Date(now.getTime() - MONITOR_RATE_WINDOW_MS)),
        ),
      );
    handler.window = { hourCount: Number(row?.hourCount ?? 0), burstCount: Number(row?.burstCount ?? 0) };
  }
  const window = handler.window;
  const verdict = monitorRateVerdict({ ...window, suppressedUntil: handler.suppressedUntil }, now);
  // Every run counts against the window, a suppressed one too (it is stored).
  window.hourCount += 1;
  window.burstCount += 1;
  if (verdict === 'accept') return null;
  const suppression = nextMonitorSuppression({ now, suppressedUntil: handler.suppressedUntil, suppressionCount: handler.suppressionCount });
  if (suppression.opensNewEpisode) {
    handler.suppressedUntil = suppression.suppressedUntil;
    handler.suppressionCount = suppression.suppressionCount;
    await db
      .update(projectTriggerRuntime)
      .set({
        suppressedUntil: suppression.suppressedUntil,
        suppressionCount: suppression.suppressionCount,
        updatedAt: now,
        ...(suppression.autoDisable
          ? {
              enabled: false,
              lastError: `App trigger turned off after ${suppression.suppressionCount} event-rate suppressions in 24 h: send fewer events or narrow its event, then turn it on again`,
              lastAttemptAt: now,
            }
          : {}),
      })
      .where(and(eq(projectTriggerRuntime.projectId, projectId), eq(projectTriggerRuntime.slug, handler.spec.slug)));
  }
  return `event rate limit: more than 60 events an hour or 30 a minute; suppressed until ${suppression.suppressedUntil.toISOString()}`;
}

// ── `type: change_request` ──────────────────────────────────────────────────

function mergedChangeRequest(event: Pick<WorkspaceEvent, 'type' | 'data'>): MergedChangeRequest | null {
  if (event.type !== 'change_request.merged') return null;
  const data = event.data as Partial<MergedChangeRequest>;
  return typeof data.cr_id === 'string' && typeof data.base_ref === 'string' ? (data as MergedChangeRequest) : null;
}

export function changeRequestPayload(spec: GitTriggerSpec, cr: MergedChangeRequest, firedAt: Date): Record<string, unknown> {
  return {
    change_request: cr,
    // A kortix.yaml slug has no `.`; a runtime id does (`trigger.<hex>`).
    trigger: { slug: spec.slug, type: spec.type, kind: spec.slug.includes('.') ? 'runtime' : 'declared' },
    fired_at: firedAt.toISOString(),
  };
}

// ── Claims ──────────────────────────────────────────────────────────────────

/** A claim holds this long unless its event says `ttl_seconds`. */
export const CLAIM_DEFAULT_TTL_SECONDS = 4 * 3600;
export const CLAIM_TYPES = ['work.claimed', 'work.released'] as const;

export interface OpenClaim {
  by: string;
  until: Date;
  note: string | null;
}

/** The claim in force on a subject at `now`: the latest `work.claimed` not released and not expired. */
export function claimInForce(latest: { type: string; source: string; data: Record<string, unknown>; recordedAt: Date } | null, now: Date): OpenClaim | null {
  if (!latest || latest.type !== 'work.claimed') return null;
  const ttl = Number(latest.data.ttl_seconds);
  const seconds = Number.isFinite(ttl) && ttl > 0 ? Math.min(ttl, 30 * 86_400) : CLAIM_DEFAULT_TTL_SECONDS;
  const until = new Date(latest.recordedAt.getTime() + seconds * 1000);
  if (until <= now) return null;
  // Who holds it is the server-set source (`person:<id>`, `session:<id>`), never a name the claimer wrote.
  return { by: latest.source, until, note: claimNote(latest.data.note) };
}

/** A claim's note as it may appear in a run's reason: one line of printable text, at most 200 characters. */
function claimNote(note: unknown): string | null {
  if (typeof note !== 'string') return null;
  const line = note.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
  return line || null;
}

async function openClaim(projectId: string, subject: string, now: Date): Promise<OpenClaim | null> {
  const [latest] = await db
    .select({ type: workspaceEvents.type, source: workspaceEvents.source, data: workspaceEvents.data, recordedAt: workspaceEvents.recordedAt })
    .from(workspaceEvents)
    .where(and(eq(workspaceEvents.projectId, projectId), eq(workspaceEvents.subject, subject), inArray(workspaceEvents.type, [...CLAIM_TYPES])))
    .orderBy(desc(workspaceEvents.position))
    .limit(1);
  return claimInForce(latest ? { ...latest, data: (latest.data ?? {}) as Record<string, unknown> } : null, now);
}

/** A handler that starts or prompts an agent; an App target runs code and is never held by a claim. */
function startsAgent(spec: GitTriggerSpec): boolean {
  return !spec.target?.app;
}

// ── Matching ────────────────────────────────────────────────────────────────

/** The matched handler runs one new event causes. */
export async function matchEvent(
  projectId: string,
  event: WorkspaceEvent,
  handlers: readonly Handler[],
  now: Date,
  /** The emitter's right to start each handler's agent (a custom emit); absent for Kortix's own producers. */
  authorizeRun?: (spec: GitTriggerSpec) => Promise<string | null>,
): Promise<HandlerRun[]> {
  const runs: HandlerRun[] = [];
  const app = appEventData(event);
  const cr = mergedChangeRequest(event);
  // Read once per event, only when an agent handler could be held by it.
  let claim: OpenClaim | null | undefined;
  for (const handler of handlers) {
    const spec = handler.spec;
    let run: HandlerRun | null = null;
    if (spec.type === 'log' && logTriggerMatches(spec, event)) {
      run = { spec, source: 'log', payload: logEventPayload(spec, event, now), eventId: event.id };
    } else if (spec.type === 'app' && app && appTriggerMatches(spec, app)) {
      run = { spec, source: 'app', payload: appEventPayload(spec, app, new Date(event.time)), eventId: event.id };
    } else if (spec.type === 'change_request' && cr && changeRequestMatches(spec, cr)) {
      run = { spec, source: 'change_request', payload: changeRequestPayload(spec, cr, now), eventId: event.id, fireKey: changeRequestFireKey(projectId, spec.slug, cr.cr_id) };
    }
    if (!run) continue;
    // A delivery the trigger's filter refuses is not a run of it.
    if (!triggerFilterMatches(spec, run.payload)) continue;
    run.payload = withheldEventPayload(spec, event);
    if (event.depth >= EVENT_MAX_DEPTH) {
      run.skip = `event ${event.id} is ${event.depth} hops from its root (limit ${EVENT_MAX_DEPTH}): a loop guard held it`;
    } else if (app && !app.test && (spec.type === 'app' || listenedApp(spec) === typeSegment(app.app))) {
      // The App's event rate, whichever shape of trigger hears it.
      run.skip = await appRateSkip(projectId, handler, now);
    }
    // The emitter may not start, through a handler, an agent it may not run itself.
    // The author's rights decide every handler it reaches: an agent it starts, an App it calls.
    if (!run.skip && authorizeRun) run.skip = await authorizeRun(spec);
    // Someone works on this subject (`work.claimed`): an agent handler does not start a second run of it.
    if (!run.skip && event.subject && startsAgent(spec) && !(CLAIM_TYPES as readonly string[]).includes(event.type)) {
      if (claim === undefined) claim = await openClaim(projectId, event.subject, now);
      // The claimer's own wake-up is not a second run: a handler that prompts the claiming session still fires.
      const claimersOwn = claim && spec.sessionMode === 'pinned' && spec.pinnedSessionId && claim.by === `session:${spec.pinnedSessionId}`;
      if (claim && !claimersOwn) run.skip = `${event.subject} is claimed by ${claim.by} until ${claim.until.toISOString()}${claim.note ? ` (${claim.note})` : ''}: release it with work.released`;
    }
    runs.push(run);
  }
  return runs;
}
