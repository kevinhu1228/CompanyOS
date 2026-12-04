/**
 * The workspace event log: append and read.
 *
 * Write first, react second. Producers append through `emit`
 * (projects/events/emit.ts), which routes each new event to its handlers in
 * the same transaction: the event and the handler runs it causes commit
 * together, or not at all. A producer that emits inside its own transaction
 * (`withDbTransaction`) commits them with the state change that produced it.
 *
 * No per-workspace lock: appends run in parallel. `position` comes from one
 * sequence (unique, rising, with gaps) and is for display. A reader that must
 * not miss a row pages on the cursor `(tx_id, position)` and reads only rows
 * whose transaction ended before every running one began (`tx_id <
 * pg_snapshot_xmin`): a transaction that commits late is never skipped.
 * Source keys deduplicate on a unique index, not a lock. Daily usage is
 * bumped after commit, outside the append's transaction.
 */
import { workspaceEventKeys, workspaceEventUsage, workspaceEvents } from '@kortix/db';
import { and, asc, desc, eq, inArray, isNull, or, sql, type SQL } from 'drizzle-orm';
import { db, withDbTransaction, afterDbCommit } from '../shared/db';
import { publishWorkspaceEvent } from '../shared/pg-broadcast';
import {
  boundEventData,
  eventTime,
  globPrefix,
  globToLike,
  type EventInput,
  type WorkspaceEvent,
} from './envelope';
import { qualifiedColumn } from '../shared/sql-qualified-column';

/** A source key resolves to its event for this long; an older replay records a new event. */
export const EVENT_KEY_RETENTION_DAYS = 30;
/** Custom events (POST /events, `kortix events emit`, an App's events) one workspace may record per UTC day. */
export const EVENT_EMIT_DAILY_MAX = 100_000;
/**
 * Bytes of event data one workspace may record per UTC day, every producer
 * counted. Past it a custom emit is refused, and Kortix's own producers record
 * the envelope without its data (`EVENT_DATA_WITHHELD`). Counted after
 * commit: parallel appends can pass it by what they write at once.
 */
export const EVENT_EMIT_DAILY_BYTES = 256 * 1024 * 1024;
/** The data of an event recorded past the daily byte budget. */
export const EVENT_DATA_WITHHELD = { withheld: 'event_quota' } as const;

/** A custom emit past the workspace's daily quota: nothing was recorded. */
export class EventQuotaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EventQuotaError';
  }
}

export interface AppendedEvent {
  id: string;
  /** For display; page with the event's `cursor`. */
  position: number;
  type: string;
  depth: number;
  /** True when the dedup key already named a stored event: nothing was written. */
  deduped: boolean;
  /** The stored event; null when `deduped`. */
  event: WorkspaceEvent | null;
}

/**
 * Append events to a workspace's log, in the caller's transaction when there
 * is one.
 */
export async function appendEvents(
  projectId: string,
  inputs: EventInput[],
  /** `quota`: custom and App emits, counted against the workspace's daily quota (EventQuotaError past it). */
  opts: { now?: Date; quota?: boolean } = {},
): Promise<AppendedEvent[]> {
  if (inputs.length === 0) return [];
  const now = opts.now ?? new Date();
  const { appended, usage } = await withDbTransaction(() => appendInTransaction(projectId, inputs, now, opts.quota === true));
  if (usage.bytes > 0 || usage.customCount > 0) {
    // After commit, in its own statement: the usage row is never held by an append's transaction.
    const queued = afterDbCommit(() => {
      publishWorkspaceEvent(projectId);
      void bumpEventUsage(projectId, usage);
    });
    if (!queued) {
      publishWorkspaceEvent(projectId);
      await bumpEventUsage(projectId, usage);
    }
  }
  return appended;
}

/**
 * Charge what an append does not count itself (a handler run's payload bytes,
 * an App test run as a custom emit) to the workspace's day, after commit like
 * an append's own usage.
 */
export function chargeEventUsage(projectId: string, charge: { bytes?: number; customCount?: number }, now: Date = new Date()): void {
  const delta: UsageDelta = { day: now.toISOString().slice(0, 10), customCount: charge.customCount ?? 0, bytes: charge.bytes ?? 0 };
  if (delta.bytes <= 0 && delta.customCount <= 0) return;
  if (!afterDbCommit(() => void bumpEventUsage(projectId, delta))) void bumpEventUsage(projectId, delta);
}

/** Has the workspace spent today's byte budget? A caller-started fire is refused (429) once it has. */
export async function eventBytesSpent(projectId: string, now: Date = new Date()): Promise<boolean> {
  return (await eventUsage(projectId, now.toISOString().slice(0, 10))).bytes >= EVENT_EMIT_DAILY_BYTES;
}

/** Append one event; see `appendEvents`. */
export async function appendEvent(projectId: string, input: EventInput, opts: { now?: Date } = {}): Promise<AppendedEvent> {
  return (await appendEvents(projectId, [input], opts))[0]!;
}

interface UsageDelta {
  day: string;
  customCount: number;
  bytes: number;
}

/** A workspace's usage of one UTC day: `{ customCount, bytes }`, zero when nothing was recorded. */
export async function eventUsage(projectId: string, day: string): Promise<{ customCount: number; bytes: number }> {
  const [row] = await db
    .select({ customCount: workspaceEventUsage.customCount, bytes: workspaceEventUsage.bytes })
    .from(workspaceEventUsage)
    .where(and(eq(workspaceEventUsage.projectId, projectId), eq(workspaceEventUsage.day, day)))
    .limit(1);
  return { customCount: row?.customCount ?? 0, bytes: Number(row?.bytes ?? 0) };
}

async function bumpEventUsage(projectId: string, delta: UsageDelta): Promise<void> {
  try {
    await db
      .insert(workspaceEventUsage)
      .values({ projectId, day: delta.day, customCount: delta.customCount, bytes: delta.bytes })
      .onConflictDoUpdate({
        target: [workspaceEventUsage.projectId, workspaceEventUsage.day],
        set: {
          customCount: sql`${workspaceEventUsage.customCount} + ${delta.customCount}`,
          bytes: sql`${workspaceEventUsage.bytes} + ${delta.bytes}`,
          updatedAt: sql`now()`,
        },
      });
  } catch {
    // Usage is a bound, not a ledger: a lost bump lets the day run a little over.
  }
}

const dataBytes = (data: unknown) => Buffer.byteLength(JSON.stringify(data ?? {}));

async function appendInTransaction(
  projectId: string,
  inputs: EventInput[],
  now: Date,
  quota: boolean,
): Promise<{ appended: AppendedEvent[]; usage: UsageDelta }> {
  const day = now.toISOString().slice(0, 10);
  const ids = inputs.map(() => Bun.randomUUIDv7());

  // 1. Source keys: the first claim of a key wins on its unique index; a key
  //    already stored (or claimed by a running append, which this waits for)
  //    resolves to the stored event. Within one call, a repeated key is the
  //    first input's event.
  const firstOfKey = new Map<string, number>();
  inputs.forEach((input, index) => {
    if (input.dedupKey && !firstOfKey.has(input.dedupKey)) firstOfKey.set(input.dedupKey, index);
  });
  const known = new Map<string, { eventId: string; position: number }>();
  if (firstOfKey.size > 0) {
    const claimed = await db
      .insert(workspaceEventKeys)
      .values([...firstOfKey].map(([dedupKey, index]) => ({ projectId, dedupKey, eventId: ids[index]! })))
      .onConflictDoNothing()
      .returning({ dedupKey: workspaceEventKeys.dedupKey });
    const won = new Set(claimed.map((row) => row.dedupKey));
    const lost = [...firstOfKey.keys()].filter((key) => !won.has(key));
    if (lost.length > 0) {
      const rows = await db
        .select({ dedupKey: workspaceEventKeys.dedupKey, eventId: workspaceEventKeys.eventId, position: workspaceEvents.position })
        .from(workspaceEventKeys)
        .leftJoin(workspaceEvents, and(eq(workspaceEvents.projectId, workspaceEventKeys.projectId), eq(workspaceEvents.eventId, workspaceEventKeys.eventId)))
        .where(and(eq(workspaceEventKeys.projectId, projectId), inArray(workspaceEventKeys.dedupKey, lost)));
      for (const row of rows) known.set(row.dedupKey, { eventId: row.eventId, position: Number(row.position ?? 0) });
    }
  }

  // 2. Parents give depth and root. A parent outside this workspace links nothing.
  const parentIds = [...new Set(inputs.map((input) => input.causedBy).filter((id): id is string => Boolean(id)))];
  const parents = new Map<string, { rootId: string; depth: number }>();
  if (parentIds.length > 0) {
    const rows = await db
      .select({ eventId: workspaceEvents.eventId, rootId: workspaceEvents.rootId, depth: workspaceEvents.depth })
      .from(workspaceEvents)
      .where(and(eq(workspaceEvents.projectId, projectId), inArray(workspaceEvents.eventId, parentIds)));
    for (const row of rows) parents.set(row.eventId, { rootId: row.rootId, depth: row.depth });
  }

  // 3. The rows to write; a key's later duplicate in this call, or a stored key, writes nothing.
  const rows: Array<typeof workspaceEvents.$inferInsert> = [];
  const slot: Array<number | { eventId: string; position: number } | string> = [];
  inputs.forEach((input, index) => {
    const first = input.dedupKey ? firstOfKey.get(input.dedupKey) : undefined;
    const stored = input.dedupKey ? known.get(input.dedupKey) : undefined;
    if (stored) return void slot.push(stored);
    if (first !== undefined && first !== index) return void slot.push(ids[first]!);
    const id = ids[index]!;
    const parent = input.causedBy ? parents.get(input.causedBy) : undefined;
    slot.push(rows.length);
    rows.push({
      projectId,
      eventId: id,
      type: input.type,
      source: input.source.slice(0, 300),
      subject: input.subject ? input.subject.slice(0, 512) : null,
      occurredAt: eventTime(input.time, now),
      data: boundEventData(input.data),
      actorType: input.actor?.type ?? null,
      actorId: input.actor?.id ?? null,
      sessionId: input.sessionId ?? null,
      causedBy: parent ? input.causedBy! : null,
      rootId: parent ? parent.rootId : id,
      depth: parent ? parent.depth + 1 : 0,
      audience: input.audience ?? null,
      dedupKey: input.dedupKey ?? null,
    });
  });

  // 4. The day's usage: a custom emit past the quota is refused (the keys it
  //    claimed roll back with it); Kortix's own producers past the byte budget
  //    record the envelope, not its data (a webhook still fires).
  const usage: UsageDelta = { day, customCount: quota ? rows.length : 0, bytes: rows.reduce((sum, row) => sum + dataBytes(row.data), 0) };
  if (rows.length > 0) {
    const today = await eventUsage(projectId, day);
    if (quota) {
      if (today.customCount + usage.customCount > EVENT_EMIT_DAILY_MAX) {
        throw new EventQuotaError(`this workspace recorded ${EVENT_EMIT_DAILY_MAX} custom events today (UTC): the quota resets at 00:00 UTC`);
      }
      if (today.bytes + usage.bytes > EVENT_EMIT_DAILY_BYTES) {
        throw new EventQuotaError(`this workspace recorded ${EVENT_EMIT_DAILY_BYTES / 1024 / 1024} MiB of event data today (UTC): the quota resets at 00:00 UTC`);
      }
    } else if (today.bytes + usage.bytes > EVENT_EMIT_DAILY_BYTES) {
      for (const row of rows) row.data = EVENT_DATA_WITHHELD;
      usage.bytes = rows.length * dataBytes(EVENT_DATA_WITHHELD);
    }
  }

  const stored = rows.length > 0 ? await db.insert(workspaceEvents).values(rows).returning() : [];
  const byId = new Map(stored.map((row) => [row.eventId, row]));
  const appended = inputs.map((input, index): AppendedEvent => {
    const at = slot[index]!;
    if (typeof at === 'number') {
      const row = stored[at]!;
      return { id: row.eventId, position: row.position, type: input.type, depth: row.depth, deduped: false, event: serializeEvent(row) };
    }
    if (typeof at === 'string') {
      const row = byId.get(at);
      return { id: at, position: row?.position ?? 0, type: input.type, depth: row?.depth ?? 0, deduped: true, event: null };
    }
    return { id: at.eventId, position: at.position, type: input.type, depth: 0, deduped: true, event: null };
  });
  return { appended, usage };
}

// ── Reads ───────────────────────────────────────────────────────────────────

type EventRow = typeof workspaceEvents.$inferSelect;

/**
 * A reader's place in the log: `<tx_id>.<position>`. Opaque to clients;
 * events after it are read in (tx_id, position) order.
 */
export function eventCursor(row: { txId: string; position: number }): string {
  return `${row.txId}.${row.position}`;
}

function parseCursor(cursor: string): { txId: string; position: string } | null {
  const match = /^(\d{1,20})\.(\d{1,19})$/.exec(cursor);
  return match ? { txId: match[1]!, position: match[2]! } : null;
}

/** Is this a cursor `eventCursor` wrote? */
export function isEventCursor(value: string): boolean {
  return parseCursor(value) !== null;
}

export function serializeEvent(row: EventRow): WorkspaceEvent {
  return {
    id: row.eventId,
    position: row.position,
    cursor: eventCursor(row),
    type: row.type,
    source: row.source,
    subject: row.subject,
    time: row.occurredAt.toISOString(),
    recorded_at: row.recordedAt.toISOString(),
    data: row.data ?? {},
    actor: row.actorType ? { type: row.actorType, id: row.actorId } : null,
    session_id: row.sessionId,
    caused_by: row.causedBy,
    root_id: row.rootId,
    depth: row.depth,
    audience: row.audience ?? null,
  };
}

export interface EventQuery {
  /** Events after this cursor, oldest first (a tail): never a row that commits later below it. */
  after?: string | null;
  /** Events before this cursor, newest first (paging back). */
  before?: string | null;
  limit?: number;
  /** Type globs; any one matches. */
  types?: string[];
  /** Source globs; any one matches. */
  sources?: string[];
  subject?: string | null;
  sessionId?: string | null;
  rootId?: string | null;
  /** The audiences the reader may see besides the whole workspace; `'all'` for a server-side read. */
  audiences?: EventAudiences;
  /** What happened to it, from its handler runs (projects/events/service.ts `eventHandledState`). */
  handled?: 'handled' | 'pending' | 'failed' | 'skipped' | 'ignored' | null;
}

/** The handled state as SQL over the event's handler runs: the same order of precedence as `eventHandledState`. */
function handledCondition(state: NonNullable<EventQuery['handled']>): SQL {
  const runs = (statuses: string) =>
    sql.raw(`EXISTS (SELECT 1 FROM kortix.project_trigger_executions x WHERE x.project_id = "workspace_events"."project_id" AND x.event_id = "workspace_events"."event_id" AND x.status IN (${statuses}))`);
  const any = sql.raw(`EXISTS (SELECT 1 FROM kortix.project_trigger_executions x WHERE x.project_id = "workspace_events"."project_id" AND x.event_id = "workspace_events"."event_id")`);
  const pending = runs(`'queued', 'running'`);
  const fired = runs(`'succeeded', 'requeued'`);
  const failed = runs(`'failed', 'dead_lettered'`);
  if (state === 'ignored') return sql`NOT ${any}`;
  if (state === 'pending') return pending;
  if (state === 'handled') return sql`(NOT ${pending} AND ${fired})`;
  if (state === 'failed') return sql`(NOT ${pending} AND NOT ${fired} AND ${failed})`;
  return sql`(${any} AND NOT ${pending} AND NOT ${fired} AND NOT ${failed})`;
}

function globCondition(column: typeof workspaceEvents.type | typeof workspaceEvents.source, patterns: string[]): SQL | undefined {
  const parts = patterns.map((pattern) =>
    pattern === '*' ? sql`true` : pattern.includes('*') ? sql`${column} LIKE ${globToLike(pattern)}` : eq(column, pattern),
  );
  return parts.length === 0 ? undefined : or(...parts);
}

/**
 * A page of a workspace's log. With `after`, oldest first from there; else
 * newest first, before `before` when given. At most 500 rows.
 */
export async function listEvents(projectId: string, query: EventQuery = {}): Promise<WorkspaceEvent[]> {
  const limit = Math.min(Math.max(query.limit ?? 50, 1), 500);
  const conditions: Array<SQL | undefined> = [eq(workspaceEvents.projectId, projectId)];
  const after = query.after != null ? parseCursor(query.after) : null;
  const before = query.before != null ? parseCursor(query.before) : null;
  if (query.after != null && !after) throw new Error('after: not an event cursor');
  if (query.before != null && !before) throw new Error('before: not an event cursor');
  if (after) {
    conditions.push(sql`(${workspaceEvents.txId}, ${workspaceEvents.position}) > (${after.txId}::xid8, ${after.position}::bigint)`);
    // Only transactions that ended before every running one began: a late commit is read next time, not skipped.
    conditions.push(sql`${workspaceEvents.txId} < pg_snapshot_xmin(pg_current_snapshot())`);
  }
  if (before) conditions.push(sql`(${workspaceEvents.txId}, ${workspaceEvents.position}) < (${before.txId}::xid8, ${before.position}::bigint)`);
  if (query.types?.length) conditions.push(globCondition(workspaceEvents.type, query.types));
  if (query.sources?.length) conditions.push(globCondition(workspaceEvents.source, query.sources));
  if (query.subject) conditions.push(eq(workspaceEvents.subject, query.subject));
  if (query.sessionId) conditions.push(eq(workspaceEvents.sessionId, query.sessionId));
  if (query.rootId) conditions.push(eq(workspaceEvents.rootId, query.rootId));
  conditions.push(audienceCondition(query.audiences));
  if (query.handled) conditions.push(handledCondition(query.handled));
  const ascending = after !== null;
  const rows = await db
    .select()
    .from(workspaceEvents)
    .where(and(...conditions))
    .orderBy(...(ascending ? [asc(workspaceEvents.txId), asc(workspaceEvents.position)] : [desc(workspaceEvents.txId), desc(workspaceEvents.position)]))
    .limit(limit);
  return rows.map(serializeEvent);
}

/**
 * Who reads. `'all'`: the server itself. A list: a person's direct grants
 * (`user:<id>`); the query then also returns the rows whose grants need a
 * per-reader check (a session, a channel thread, an App, its source's runs), which the
 * caller filters (projects/events/visibility.ts). Absent: public rows only.
 */
export type EventAudiences = string[] | 'all';

/** The grant kinds the database cannot decide alone. */
const SCOPED_GRANT = /^(?:session:|thread:|app:|perm:|runs$)/;
export function isScopedGrant(grant: string): boolean {
  return SCOPED_GRANT.test(grant);
}

function audienceCondition(audiences: EventAudiences | undefined): SQL | undefined {
  if (audiences === 'all') return undefined;
  if (!audiences) return isNull(workspaceEvents.audience);
  const direct = audiences.length > 0
    ? sql`${workspaceEvents.audience} && ARRAY[${sql.join(audiences.map((grant) => sql`${grant}`), sql`, `)}]::text[]`
    : sql`false`;
  return or(
    isNull(workspaceEvents.audience),
    direct,
    sql`EXISTS (SELECT 1 FROM unnest(${qualifiedColumn(workspaceEvents.audience)}) AS grant_ WHERE grant_ LIKE 'session:%' OR grant_ LIKE 'thread:%' OR grant_ LIKE 'app:%' OR grant_ LIKE 'perm:%' OR grant_ = 'runs')`,
  )!;
}

/** One event by id, or null. */
export async function getEvent(projectId: string, eventId: string, audiences?: EventAudiences): Promise<WorkspaceEvent | null> {
  const [row] = await db
    .select()
    .from(workspaceEvents)
    .where(and(eq(workspaceEvents.projectId, projectId), eq(workspaceEvents.eventId, eventId), audienceCondition(audiences)))
    .limit(1);
  return row ? serializeEvent(row) : null;
}

/** One event by position, or null. */
export async function getEventAt(projectId: string, position: number): Promise<WorkspaceEvent | null> {
  const [row] = await db
    .select()
    .from(workspaceEvents)
    .where(and(eq(workspaceEvents.projectId, projectId), eq(workspaceEvents.position, position)))
    .limit(1);
  return row ? serializeEvent(row) : null;
}

/** The events this one caused, oldest first (at most 200). */
export async function eventEffects(projectId: string, eventId: string, audiences?: EventAudiences): Promise<WorkspaceEvent[]> {
  const rows = await db
    .select()
    .from(workspaceEvents)
    .where(and(eq(workspaceEvents.projectId, projectId), eq(workspaceEvents.causedBy, eventId), audienceCondition(audiences)))
    .orderBy(asc(workspaceEvents.position))
    .limit(200);
  return rows.map(serializeEvent);
}

/** The chain from this event's parent up to its root, nearest first (at most 32 hops). */
export async function eventCauses(projectId: string, event: WorkspaceEvent, audiences?: EventAudiences): Promise<WorkspaceEvent[]> {
  const causes: WorkspaceEvent[] = [];
  let next = event.caused_by;
  while (next && causes.length < 32) {
    const parent = await getEvent(projectId, next, audiences);
    if (!parent) break;
    causes.push(parent);
    next = parent.caused_by;
  }
  return causes;
}

/**
 * Where a tail that starts now begins: every transaction below the current
 * snapshot's xmin has ended. A tail from here may re-read an event committed
 * just before (at least once, never a miss).
 */
export async function headCursor(): Promise<string> {
  const [row] = Array.from(await db.execute<{ xmin: string }>(sql`SELECT pg_snapshot_xmin(pg_current_snapshot())::text AS xmin`));
  return `${row!.xmin}.0`;
}

/**
 * The types seen in the workspace since `since`, with counts and the last time
 * each was seen, most frequent first. Reads the recent partitions only.
 */
export async function eventTypeCounts(
  projectId: string,
  since: Date,
  prefix?: string,
  /**
   * The grants the reader holds outright: their `user:` grant and each
   * `perm:<action>` they hold. Counts cover public events and these; a type
   * only session-, thread-, App- or run-scoped events carry is never named.
   */
  direct: string[] = [],
): Promise<Array<{ type: string; count: number; last_at: string }>> {
  const rows = await db
    .select({
      type: workspaceEvents.type,
      count: sql<number>`count(*)::int`,
      lastAt: sql<Date>`max(${workspaceEvents.recordedAt})`,
    })
    .from(workspaceEvents)
    .where(
      and(
        eq(workspaceEvents.projectId, projectId),
        sql`${workspaceEvents.recordedAt} >= ${since.toISOString()}::timestamptz`,
        prefix ? sql`${workspaceEvents.type} LIKE ${globToLike(globPrefix(prefix))} || '%'` : undefined,
        or(
          isNull(workspaceEvents.audience),
          direct.length > 0 ? sql`${workspaceEvents.audience} && ARRAY[${sql.join(direct.map((grant) => sql`${grant}`), sql`, `)}]::text[]` : sql`false`,
        ),
      ),
    )
    .groupBy(workspaceEvents.type)
    .orderBy(sql`count(*) DESC`)
    .limit(500);
  return rows.map((row) => ({ type: row.type, count: Number(row.count), last_at: new Date(row.lastAt).toISOString() }));
}

// ── Maintenance ─────────────────────────────────────────────────────────────

/** Keep weekly partitions supplied `weeksAhead` weeks ahead. Idempotent; serialised in SQL. */
export async function ensureEventPartitions(weeksAhead = 8): Promise<{ created: number; defaultPartitionHasRows: boolean }> {
  const [created] = Array.from(
    await db.execute<{ n: number }>(sql`SELECT kortix.workspace_events_ensure_partitions(current_date, ${weeksAhead}::integer) AS n`),
  );
  const [stray] = Array.from(
    await db.execute<{ present: boolean }>(sql`SELECT EXISTS (SELECT 1 FROM kortix.workspace_events_default) AS present`),
  );
  return { created: Number(created?.n ?? 0), defaultPartitionHasRows: Boolean(stray?.present) };
}

/**
 * Retention: drop the weekly partitions that ended more than `retentionDays`
 * ago (DETACH, then DROP). Returns how many weeks it dropped.
 */
export async function dropOldEventPartitions(retentionDays: number): Promise<number> {
  const keepWeeks = Math.max(1, Math.ceil(retentionDays / 7));
  const [dropped] = Array.from(
    await db.execute<{ n: number }>(sql`SELECT kortix.workspace_events_drop_partitions(${keepWeeks}::integer) AS n`),
  );
  return Number(dropped?.n ?? 0);
}

/** Delete source keys older than EVENT_KEY_RETENTION_DAYS, at most `limit` per call. */
export async function pruneEventKeys(limit = 5_000): Promise<number> {
  const result = await db.execute(sql`
    DELETE FROM kortix.workspace_event_keys
     WHERE ctid IN (
       SELECT ctid FROM kortix.workspace_event_keys
        WHERE created_at < now() - make_interval(days => ${EVENT_KEY_RETENTION_DAYS})
        LIMIT ${limit})`);
  return Number((result as unknown as { count?: number }).count ?? 0);
}
