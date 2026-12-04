/**
 * One PostHog summary per workspace and UTC day of how it uses triggers,
 * connectors, apps and artifacts, read from the database (decision 2026-12-03).
 *
 * Why from the database: agents do most of this work, and most of it never
 * passes a route that could send an event (a trigger or connector written into
 * kortix.yaml, a cron run, a connector call inside a session). The tables see
 * every path. One event per workspace and day, not one per call: connector
 * calls alone are ~1.4 M a month, past the free plan's 1 M events.
 *
 *   trigger_usage_daily    per `kind` (cron, reminder, webhook, event, manual, app, …)
 *   connector_usage_daily  per `provider` and `app` (connectors/analytics.ts labels)
 *   app_usage_daily        per workspace
 *   artifact_usage_daily   per workspace
 *
 * Counts only, and our own kinds (rule 1 of the product-analytics skill). A
 * Composio app id goes out only when 3 or more accounts use it, so a name a
 * customer typed never does. Each event counts for the account's earliest owner,
 * like `trigger_fired`, so the staff cohort filters Kortix's own workspaces.
 *
 * The flows (runs, calls, deploys, publishes) are the day's. The state counts
 * (`enabled`, `installed`, `apps`, `artifacts`) are sent on the latest day only:
 * the tables keep no history of them. The first run backfills 30 days of flows.
 */
import { platformSettings } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';

import { connectorAppLabel } from '../connectors/app-label';
import { accountOwnersByJoinDate } from '../iam/membership-read';
import { db } from '../shared/db';
import {
  captureProductEvent,
  flushProductAnalytics,
  productAnalyticsEnabled,
  type ProductEvent,
  type ProductEventInput,
} from '../shared/product-analytics';

export const USAGE_DAILY_MARKER = 'analytics.usage_daily.last_day';
const BACKFILL_DAYS = 30;
const DAY_MS = 24 * 60 * 60_000;
/** A day closes 2 h after midnight UTC, so a run that started late in the day has its result. */
const DAY_CLOSES_AFTER_MS = 2 * 60 * 60_000;
/** A Composio or Pipedream app id is sent only when at least this many accounts use it. */
const MIN_ACCOUNTS_PER_APP = 3;
/** Triggers every workspace of an old template carries; no person chose them. */
const BUILT_IN_TRIGGER_SLUGS = ['memory-reflector', 'harness-reflector'];
const TRIGGER_KINDS = new Set(['cron', 'webhook', 'event', 'manual', 'reminder', 'app', 'change_request', 'monitor']);

type Counts = Record<string, number>;

export interface UsageSummary {
  event: Extract<ProductEvent, `${string}_usage_daily`>;
  workspaceId: string;
  accountId: string;
  labels: Record<string, string>;
  counts: Counts;
}

/** Sums counts per (event, workspace, labels). */
class UsageCollector {
  private readonly rows = new Map<string, UsageSummary>();

  add(event: UsageSummary['event'], workspaceId: string, accountId: string, labels: Record<string, string>, counts: Counts): void {
    const key = [event, workspaceId, ...Object.entries(labels).map(([k, v]) => `${k}=${v}`)].join('|');
    const row = this.rows.get(key) ?? { event, workspaceId, accountId, labels, counts: {} };
    for (const [name, value] of Object.entries(counts)) row.counts[name] = (row.counts[name] ?? 0) + Number(value ?? 0);
    this.rows.set(key, row);
  }

  /** Rows with at least one count above zero. */
  summaries(): UsageSummary[] {
    return [...this.rows.values()].filter((row) => Object.values(row.counts).some((n) => n > 0));
  }
}

async function select<T>(query: ReturnType<typeof sql>): Promise<T[]> {
  return (await db.execute(query)) as unknown as T[];
}

/** The day as SQL bounds. Raw `sql` sends a Date as no type postgres-js accepts: pass ISO text, cast. */
function dayBounds(day: string): { start: ReturnType<typeof sql>; end: ReturnType<typeof sql> } {
  const start = new Date(`${day}T00:00:00.000Z`);
  return {
    start: sql`${start.toISOString()}::timestamptz`,
    end: sql`${new Date(start.getTime() + DAY_MS).toISOString()}::timestamptz`,
  };
}

function dayStartMs(day: string): number {
  return new Date(`${day}T00:00:00.000Z`).getTime();
}

export function utcDay(at: Date): string {
  return at.toISOString().slice(0, 10);
}

function addDays(day: string, days: number): string {
  return utcDay(new Date(dayStartMs(day) + days * DAY_MS));
}

function triggerKind(value: string | null): string {
  return value && TRIGGER_KINDS.has(value) ? value : 'other';
}

// ── Triggers ────────────────────────────────────────────────────────────────

async function collectTriggerRuns(out: UsageCollector, day: string): Promise<void> {
  const { start, end } = dayBounds(day);
  // Refusals are matched on the gates' own copy, as dead-letter-cause.ts does.
  const result = await select<{
    workspace_id: string; account_id: string; source: string | null; runs: number; succeeded: number; failed: number;
    not_started: number; skipped: number; no_credits: number; no_model: number;
  }>(sql`
    SELECT x.project_id AS workspace_id, p.account_id, x.source,
      count(*)::int AS runs,
      count(*) FILTER (WHERE x.run_status = 'succeeded')::int AS succeeded,
      count(*) FILTER (WHERE x.run_status = 'failed')::int AS failed,
      count(*) FILTER (WHERE x.status IN ('dead_lettered', 'failed', 'rejected'))::int AS not_started,
      count(*) FILTER (WHERE x.status = 'skipped')::int AS skipped,
      count(*) FILTER (WHERE x.status IN ('dead_lettered', 'failed', 'rejected')
        AND x.last_error ~* '(out of credits|insufficient credits)')::int AS no_credits,
      count(*) FILTER (WHERE x.status IN ('dead_lettered', 'failed', 'rejected')
        AND x.last_error ~* 'is not available for this account')::int AS no_model
    FROM kortix.project_trigger_executions x
    JOIN kortix.projects p ON p.project_id = x.project_id
    WHERE x.created_at >= ${start} AND x.created_at < ${end}
    GROUP BY 1, 2, 3`);
  for (const r of result) {
    const { workspace_id, account_id, source, ...counts } = r;
    out.add('trigger_usage_daily', workspace_id, account_id, { kind: triggerKind(source) }, counts);
  }
}

async function collectTriggerState(out: UsageCollector): Promise<void> {
  // Dotted slugs are session reminders and one-off app runs, not triggers someone set up.
  const result = await select<{ workspace_id: string; account_id: string; trigger_type: string | null; enabled: number; paused: number }>(sql`
    SELECT r.project_id AS workspace_id, p.account_id, r.trigger_type,
      count(*)::int AS enabled,
      count(*) FILTER (WHERE r.auto_paused_at IS NOT NULL)::int AS paused
    FROM kortix.project_trigger_runtime r
    JOIN kortix.projects p ON p.project_id = r.project_id
    WHERE r.enabled AND position('.' in r.slug) = 0
      AND r.slug NOT IN (${sql.join(BUILT_IN_TRIGGER_SLUGS.map((s) => sql`${s}`), sql`, `)})
    GROUP BY 1, 2, 3`);
  for (const { workspace_id, account_id, trigger_type, ...counts } of result) {
    out.add('trigger_usage_daily', workspace_id, account_id, { kind: triggerKind(trigger_type) }, counts);
  }
}

// ── Connectors ──────────────────────────────────────────────────────────────

/** The Composio and Pipedream app ids that enough accounts use to name. */
async function sharedCatalogApps(): Promise<Set<string>> {
  const result = await select<{ app: string }>(sql`
    SELECT config->>'app' AS app FROM kortix.connectors
    WHERE provider_type IN ('composio', 'pipedream') AND config->>'app' IS NOT NULL
    GROUP BY 1 HAVING count(DISTINCT account_id) >= ${MIN_ACCOUNTS_PER_APP}`);
  return new Set(result.map((r) => r.app));
}

interface ConnectorKey { provider: string | null; app: string | null; url: string | null; platform: string | null }

function connectorLabels(key: ConnectorKey, shared: ReadonlySet<string>): { provider: string; app: string } {
  const provider = key.provider ?? 'unknown';
  let app = connectorAppLabel(key.provider, key) ?? 'unknown';
  if ((provider === 'composio' || provider === 'pipedream') && !shared.has(app)) app = 'other';
  return { provider, app };
}

async function collectConnectorCalls(out: UsageCollector, day: string, shared: ReadonlySet<string>): Promise<void> {
  const { start, end } = dayBounds(day);
  // The url and platform are read only to find our catalog id; they are never sent.
  const result = await select<ConnectorKey & {
    workspace_id: string; account_id: string; calls: number; ok: number; denied: number; error: number; approval: number;
  }>(sql`
    SELECT cc.project_id AS workspace_id, cc.account_id, k.provider_type::text AS provider,
      k.config->>'app' AS app, k.config->>'url' AS url, k.config->>'platform' AS platform,
      count(*)::int AS calls,
      count(*) FILTER (WHERE cc.status = 'ok')::int AS ok,
      count(*) FILTER (WHERE cc.status = 'denied')::int AS denied,
      count(*) FILTER (WHERE cc.status = 'error')::int AS error,
      count(*) FILTER (WHERE cc.status IN ('pending_approval', 'approved', 'expired'))::int AS approval
    FROM kortix.connector_calls cc
    LEFT JOIN kortix.connectors k ON k.connector_id = cc.connector_id
    WHERE cc.created_at >= ${start} AND cc.created_at < ${end}
    GROUP BY 1, 2, 3, 4, 5, 6`);
  for (const { workspace_id, account_id, provider, app, url, platform, ...counts } of result) {
    out.add('connector_usage_daily', workspace_id, account_id, connectorLabels({ provider, app, url, platform }, shared), counts);
  }
}

/** Connectors created on `day`, or (no day) every installed one. A workspace's own computer connector is made with it, so it never counts. */
async function collectConnectorRows(out: UsageCollector, shared: ReadonlySet<string>, day: string | null): Promise<void> {
  const window = day
    ? sql`AND created_at >= ${dayBounds(day).start} AND created_at < ${dayBounds(day).end}`
    : sql`AND enabled`;
  const result = await select<ConnectorKey & { workspace_id: string; account_id: string; n: number }>(sql`
    SELECT project_id AS workspace_id, account_id, provider_type::text AS provider,
      config->>'app' AS app, config->>'url' AS url, config->>'platform' AS platform, count(*)::int AS n
    FROM kortix.connectors
    WHERE provider_type <> 'computer' ${window}
    GROUP BY 1, 2, 3, 4, 5, 6`);
  for (const { workspace_id, account_id, n, ...key } of result) {
    out.add('connector_usage_daily', workspace_id, account_id, connectorLabels(key, shared), { [day ? 'added' : 'installed']: n });
  }
}

// ── Apps ────────────────────────────────────────────────────────────────────

async function collectApps(out: UsageCollector, day: string, withState: boolean): Promise<void> {
  const { start, end } = dayBounds(day);
  // `system` deploys are the platform's own runtime refreshes, not a person's or an agent's.
  const deploys = await select<{
    workspace_id: string; account_id: string; deploys: number; ready: number; failed: number; by_agent: number; by_person: number; refreshes: number;
  }>(sql`
    SELECT a.project_id AS workspace_id, a.account_id,
      count(*) FILTER (WHERE d.actor_type IS DISTINCT FROM 'system')::int AS deploys,
      count(*) FILTER (WHERE d.actor_type IS DISTINCT FROM 'system' AND d.ready_at IS NOT NULL)::int AS ready,
      count(*) FILTER (WHERE d.actor_type IS DISTINCT FROM 'system' AND d.status = 'failed')::int AS failed,
      count(*) FILTER (WHERE d.actor_type = 'agent')::int AS by_agent,
      count(*) FILTER (WHERE d.actor_type = 'human')::int AS by_person,
      count(*) FILTER (WHERE d.actor_type = 'system')::int AS refreshes
    FROM kortix.app_deployments d
    JOIN kortix.apps a ON a.app_id = d.app_id
    WHERE d.created_at >= ${start} AND d.created_at < ${end}
    GROUP BY 1, 2`);
  for (const { workspace_id, account_id, ...counts } of deploys) out.add('app_usage_daily', workspace_id, account_id, {}, counts);

  const created = await select<{ workspace_id: string; account_id: string; apps_created: number }>(sql`
    SELECT project_id AS workspace_id, account_id, count(*)::int AS apps_created
    FROM kortix.apps WHERE created_at >= ${start} AND created_at < ${end} GROUP BY 1, 2`);
  for (const { workspace_id, account_id, ...counts } of created) out.add('app_usage_daily', workspace_id, account_id, {}, counts);

  if (!withState) return;
  const state = await select<{ workspace_id: string; account_id: string; apps: number; apps_running: number }>(sql`
    SELECT project_id AS workspace_id, account_id, count(*)::int AS apps,
      count(*) FILTER (WHERE desired_state = 'running')::int AS apps_running
    FROM kortix.apps GROUP BY 1, 2`);
  for (const { workspace_id, account_id, ...counts } of state) out.add('app_usage_daily', workspace_id, account_id, {}, counts);
}

// ── Artifacts ───────────────────────────────────────────────────────────────

async function collectArtifacts(out: UsageCollector, day: string, withState: boolean): Promise<void> {
  const { start, end } = dayBounds(day);
  const published = await select<{ workspace_id: string; account_id: string; published: number; by_agent: number; docs: number; pages: number }>(sql`
    SELECT project_id AS workspace_id, account_id, count(*)::int AS published,
      count(*) FILTER (WHERE created_by_session_id IS NOT NULL)::int AS by_agent,
      count(*) FILTER (WHERE type = 'doc')::int AS docs,
      count(*) FILTER (WHERE type = 'html')::int AS pages
    FROM kortix.artifacts WHERE created_at >= ${start} AND created_at < ${end} GROUP BY 1, 2`);
  for (const { workspace_id, account_id, ...counts } of published) out.add('artifact_usage_daily', workspace_id, account_id, {}, counts);

  const changes = await select<{ workspace_id: string; account_id: string; visibility_changes: number }>(sql`
    SELECT e.project_id AS workspace_id, a.account_id, count(*)::int AS visibility_changes
    FROM kortix.artifact_events e JOIN kortix.artifacts a ON a.artifact_id = e.artifact_id
    WHERE e.type = 'visibility_changed' AND e.created_at >= ${start} AND e.created_at < ${end} GROUP BY 1, 2`);
  for (const { workspace_id, account_id, ...counts } of changes) out.add('artifact_usage_daily', workspace_id, account_id, {}, counts);

  if (!withState) return;
  const state = await select<{ workspace_id: string; account_id: string; artifacts: number; shared: number; public: number }>(sql`
    SELECT project_id AS workspace_id, account_id, count(*)::int AS artifacts,
      count(*) FILTER (WHERE visibility <> 'private' OR cardinality(shared_with_user_ids) > 0)::int AS shared,
      count(*) FILTER (WHERE visibility = 'public')::int AS public
    FROM kortix.artifacts GROUP BY 1, 2`);
  for (const { workspace_id, account_id, ...counts } of state) out.add('artifact_usage_daily', workspace_id, account_id, {}, counts);
}

// ── Send ────────────────────────────────────────────────────────────────────

/** Every summary of one UTC day. `withState`: add the state counts (the latest day only). */
export async function collectUsageSummaries(day: string, withState: boolean): Promise<UsageSummary[]> {
  const out = new UsageCollector();
  const shared = await sharedCatalogApps();
  await collectTriggerRuns(out, day);
  await collectConnectorCalls(out, day, shared);
  await collectConnectorRows(out, shared, day);
  await collectApps(out, day, withState);
  await collectArtifacts(out, day, withState);
  if (withState) {
    await collectTriggerState(out);
    await collectConnectorRows(out, shared, null);
  }
  return out.summaries();
}

/** Queue one event per summary. Returns how many. */
export async function sendUsageSummaries(
  day: string,
  summaries: readonly UsageSummary[],
  latest: boolean,
  capture: (input: ProductEventInput) => void = captureProductEvent,
): Promise<number> {
  const accountIds = [...new Set(summaries.map((s) => s.accountId))];
  const owners = new Map<string, string>();
  for (let i = 0; i < accountIds.length; i += 500) {
    // Earliest-joined first: the first row per account wins.
    for (const row of await accountOwnersByJoinDate(accountIds.slice(i, i + 500))) {
      if (!owners.has(row.accountId)) owners.set(row.accountId, row.userId);
    }
  }
  // Midday: the event lands on its day in any project time zone.
  const timestamp = new Date(`${day}T12:00:00.000Z`);
  for (const s of summaries) {
    capture({
      // A personal account's id is its owner's user id: the fallback when no owner row is left.
      userId: owners.get(s.accountId) ?? s.accountId,
      accountId: s.accountId,
      event: s.event,
      timestamp,
      dedupeKey: [day, s.workspaceId, ...Object.values(s.labels)].join(':'),
      properties: { project_id: s.workspaceId, day, latest, ...s.labels, ...s.counts },
    });
  }
  return summaries.length;
}

async function lastSentDay(): Promise<string | null> {
  const [row] = await db.select({ value: platformSettings.value }).from(platformSettings)
    .where(eq(platformSettings.key, USAGE_DAILY_MARKER)).limit(1);
  return typeof row?.value === 'string' ? row.value : null;
}

async function markSent(day: string): Promise<void> {
  await db.insert(platformSettings).values({ key: USAGE_DAILY_MARKER, value: day })
    .onConflictDoUpdate({ target: platformSettings.key, set: { value: day, updatedAt: new Date() } });
}

/** The newest closed UTC day at `now`. */
export function latestClosedDay(now: Date): string {
  return utcDay(new Date(now.getTime() - DAY_CLOSES_AFTER_MS - DAY_MS));
}

/**
 * Send the oldest closed day not sent yet. True when a day was sent and
 * another may be waiting (a backfill). Off where PostHog is not configured.
 * Sends, then records the day: a crash in between sends the day again, and the
 * events' fixed uuids make PostHog keep one copy.
 */
export async function runUsageDailyTick(now: Date = new Date()): Promise<boolean> {
  if (!productAnalyticsEnabled()) return false;
  const latest = latestClosedDay(now);
  const last = (await lastSentDay()) ?? addDays(latest, -(BACKFILL_DAYS + 1));
  if (last >= latest) return false;
  const day = addDays(last, 1);
  const withState = day === latest;
  const summaries = await collectUsageSummaries(day, withState);
  await sendUsageSummaries(day, summaries, withState);
  await flushProductAnalytics();
  await markSent(day);
  return day < latest;
}
