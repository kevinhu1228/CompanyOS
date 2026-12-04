import { assembleCostSummary } from './cost-summary';
import type { CostSummary } from './cost-summary';
export { buildCostSeries } from './cost-summary';
export type { CostSeriesPoint, CostSummaryTotals, CostModelRow, CostModelDayPoint, CostMemberRow, CostMemberDayPoint, CostSummary } from './cost-summary';
import { drainCostReadQueries } from './cost-read-guard';
import { numberValue, isoValue } from './cost-values';
import { gatewayRequestLogs, projectSessions, sandboxComputeSessions, storageCharges } from '@kortix/db';
import { and, eq, gte, lt, sql } from 'drizzle-orm';

import type { CostSort, CostWindow } from './cost-window';
import { db } from './db';
import { kortixBilledSpendSql, providerBilledSpendSql } from './llm-spend';
import { billedComputeSecondsExpression } from './session-costs';
import { projectsView } from '../workspaces/rows';

export interface ProjectCostRow {
  project_id: string;
  project_name: string;
  session_count: number;
  llm_cost: number;
  /** Alias of `llm_cost`, retained for the additive payee breakdown. */
  llm_kortix_cost: number;
  /** Provider-side BYOK spend. Excluded from `llm_cost` and `total_cost`. */
  llm_provider_cost: number;
  compute_cost: number;
  /** Storage charged to the project (storage_charges: volumes and stopped or archived box disks), included in total_cost. */
  storage_cost: number;
  storage_gib_hours: number;
  total_cost: number;
  last_activity_at: string | null;
  /** True when the project now lives in another workspace; `project_name` is then MOVED_PROJECT_LABEL. */
  moved?: boolean;
}

export interface ProjectCostPage {
  projects: ProjectCostRow[];
  total: number;
  limit: number;
  offset: number;
  next_offset: number | null;
}

interface LlmProjectAggregateRow {
  projectId: string | null;
  llmCost: number | string;
  llmKortixCost?: number | string;
  llmProviderCost?: number | string;
  sessionCount: number | string;
  lastAt: Date | string | null;
}

interface ComputeProjectAggregateRow {
  projectId: string | null;
  computeCost: number | string;
  sessionCount: number | string;
  lastAt: Date | string | null;
}

interface StorageProjectAggregateRow {
  projectId: string | null;
  storageCost: number | string;
  gibHours: number | string;
}

/**
 * The storage_charges days a window covers: every UTC day that starts before
 * `to` and ends after `from`. Storage is charged per whole UTC day.
 */
export function storageDayRange(window: CostWindow): { fromDay: string; toDayExclusive: string } {
  const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  const DAY_MS = 86_400_000;
  return {
    fromDay: day(window.from.getTime()),
    toDayExclusive: day(Math.ceil(window.to.getTime() / DAY_MS) * DAY_MS),
  };
}

function laterIso(left: string | null, right: string | null): string | null {
  if (!left) return right;
  if (!right) return left;
  return left > right ? left : right;
}

/** The name of a project row whose project moved to another workspace (design.md §3.1 finding 31). */
export const MOVED_PROJECT_LABEL = 'Moved to another workspace';

// Pure merge of the two windowed, per-project aggregates into one row per
// project. Both inputs already carry numeric-ish values straight out of a
// `coalesce(sum(...), 0)::float8` — this never re-sums money itself, it only
// combines the two already-summed totals.
export function mergeProjectCostRows(
  llmRows: LlmProjectAggregateRow[],
  computeRows: ComputeProjectAggregateRow[],
  projectNames: Map<string, string>,
  storageRows: StorageProjectAggregateRow[] = [],
): ProjectCostRow[] {
  const byProject = new Map<string, ProjectCostRow>();

  const ensure = (projectId: string): ProjectCostRow => {
    const existing = byProject.get(projectId);
    if (existing) return existing;
    const created: ProjectCostRow = {
      project_id: projectId,
      // A project this account paid for that now lives in another workspace
      // (a split or a transfer): the money stays here, the name does not.
      // Never resolve its new name across accounts, never show a bare id.
      project_name: projectNames.get(projectId) ?? MOVED_PROJECT_LABEL,
      ...(projectNames.has(projectId) ? {} : { moved: true }),
      session_count: 0,
      llm_cost: 0,
      llm_kortix_cost: 0,
      llm_provider_cost: 0,
      compute_cost: 0,
      storage_cost: 0,
      storage_gib_hours: 0,
      total_cost: 0,
      last_activity_at: null,
    };
    byProject.set(projectId, created);
    return created;
  };

  for (const row of llmRows) {
    if (!row.projectId) continue;
    const target = ensure(row.projectId);
    target.llm_cost = numberValue(row.llmCost);
    target.llm_kortix_cost = numberValue(row.llmKortixCost);
    target.llm_provider_cost = numberValue(row.llmProviderCost);
    target.session_count = Math.max(target.session_count, numberValue(row.sessionCount));
    target.last_activity_at = laterIso(target.last_activity_at, isoValue(row.lastAt));
  }

  for (const row of computeRows) {
    if (!row.projectId) continue;
    const target = ensure(row.projectId);
    target.compute_cost = numberValue(row.computeCost);
    target.session_count = Math.max(target.session_count, numberValue(row.sessionCount));
    target.last_activity_at = laterIso(target.last_activity_at, isoValue(row.lastAt));
  }

  for (const row of storageRows) {
    if (!row.projectId) continue;
    const target = ensure(row.projectId);
    target.storage_cost = numberValue(row.storageCost);
    target.storage_gib_hours = numberValue(row.gibHours);
  }

  for (const row of byProject.values()) {
    row.total_cost = Number((row.llm_cost + row.compute_cost + row.storage_cost).toFixed(10));
  }

  return [...byProject.values()];
}

/** What every account-led LLM cost scan filters on. */
export interface CostLlmScope {
  accountId: string;
  projectId?: string;
  sessionId?: string;
  /** One member's spend: the rows whose `actor_user_id` is this user. */
  memberId?: string;
}

function llmScopeWhere(scope: CostLlmScope, w: CostWindow) {
  const conditions = [
    eq(gatewayRequestLogs.accountId, scope.accountId),
    // createdAt is a Date-mode timestamp, so the bounds are Date objects.
    gte(gatewayRequestLogs.createdAt, w.from),
    lt(gatewayRequestLogs.createdAt, w.to),
  ];
  if (scope.projectId) conditions.push(eq(gatewayRequestLogs.projectId, scope.projectId));
  if (scope.sessionId) conditions.push(eq(gatewayRequestLogs.sessionId, scope.sessionId));
  // actor_user_id is in the covering index's INCLUDE list, so the filter keeps
  // the scan index-only.
  if (scope.memberId) conditions.push(eq(gatewayRequestLogs.actorUserId, scope.memberId));
  return and(...conditions);
}

// The account+window LLM scans of the cost explorer (getCostSummary and
// listCostByProject), exported as builders the way gateway-series exports
// gatewaySeriesQuery: integration-cost-rollups-covering-index.test.ts runs
// them under EXPLAIN and fails unless the plan is an Index Only Scan of
// idx_gateway_logs_account_time_covering (the KRTX-4022 rule — every column
// an aggregate reads must live in that index's INCLUDE list, or the scan
// heap-fetches every wide request/response row in the window).

export function costByProjectLlmQuery(accountId: string, window: CostWindow, projectId?: string, memberId?: string) {
  return db
    .select({
      projectId: gatewayRequestLogs.projectId,
      llmCost: kortixBilledSpendSql,
      llmKortixCost: kortixBilledSpendSql,
      llmProviderCost: providerBilledSpendSql,
      sessionCount: sql<number>`count(distinct ${gatewayRequestLogs.sessionId})::int`,
      lastAt: sql<Date | null>`max(${gatewayRequestLogs.createdAt})`,
    })
    .from(gatewayRequestLogs)
    .where(
      and(
        llmScopeWhere({ accountId, projectId, memberId }, window),
        sql`${gatewayRequestLogs.projectId} is not null`,
      ),
    )
    .groupBy(gatewayRequestLogs.projectId);
}

export function costLlmGroupedQuery(scope: CostLlmScope, w: CostWindow) {
  return db
    .select({
      setId: LLM_SET_ID,
      provider: gatewayRequestLogs.provider,
      model: gatewayRequestLogs.resolvedModel,
      day: LLM_DAY_EXPRESSION,
      projectId: gatewayRequestLogs.projectId,
      actorUserId: gatewayRequestLogs.actorUserId,
      llmCost: kortixBilledSpendSql,
      llmKortixCost: kortixBilledSpendSql,
      llmProviderCost: providerBilledSpendSql,
      requestCount: sql<number>`count(*)::int`,
      sessionCount: sql<number>`count(distinct ${gatewayRequestLogs.sessionId})::int`,
    })
    .from(gatewayRequestLogs)
    .where(llmScopeWhere(scope, w))
    .groupBy(
      sql`grouping sets (
        (${gatewayRequestLogs.provider}, ${gatewayRequestLogs.resolvedModel}),
        (${LLM_DAY_EXPRESSION}, ${gatewayRequestLogs.provider}, ${gatewayRequestLogs.resolvedModel}),
        (${LLM_DAY_EXPRESSION}, ${gatewayRequestLogs.actorUserId}),
        (${LLM_DAY_EXPRESSION}),
        (${gatewayRequestLogs.projectId}),
        ()
      )`,
    );
}

export function costLlmPriorQuery(scope: CostLlmScope, w: CostWindow) {
  return db
    .select({ cost: kortixBilledSpendSql })
    .from(gatewayRequestLogs)
    .where(llmScopeWhere(scope, w));
}

// The JS mirror of the project rollup's order. This IS the sort, not a
// redundant re-statement of one Postgres already did: listCostByProject pages
// entirely in memory (see the comment there), so nothing upstream orders
// these rows before this runs. Ties always break on project_id so the
// slice() below is a total order — without it a row could land on two pages
// or on none, the same hazard the SQL ORDER BY guards against in
// session-costs.ts.
export function sortProjectRows(rows: ProjectCostRow[], sort: CostSort): ProjectCostRow[] {
  const compare = (left: ProjectCostRow, right: ProjectCostRow): number => {
    let delta: number;
    switch (sort) {
      case 'name_asc':
        delta = left.project_name.localeCompare(right.project_name);
        break;
      case 'recent':
        delta = (right.last_activity_at ?? '').localeCompare(left.last_activity_at ?? '');
        break;
      case 'total_asc':
        delta = left.total_cost - right.total_cost;
        break;
      case 'total_desc':
        delta = right.total_cost - left.total_cost;
        break;
      default: {
        const unsupported: never = sort;
        throw new Error(`unsupported sort: ${String(unsupported)}`);
      }
    }
    return delta || left.project_id.localeCompare(right.project_id);
  };
  return [...rows].sort(compare);
}

// LLM rows carry project_id directly (idx_gateway_logs_project_time). Compute
// rows do not: they reach project_id by joining project_sessions, whose
// session_id is the primary key — a PK join, not a scan.
export async function listCostByProject(input: {
  accountId: string;
  projectId?: string;
  /** The projects the caller may read; undefined = every project. */
  visibleProjectIds?: ReadonlySet<string>;
  /** One member's spend: LLM and compute they started. Storage has no member, so it is left out. */
  memberId?: string;
  window: CostWindow;
  sort: CostSort;
  limit: number;
  offset: number;
}): Promise<ProjectCostPage> {
  const { accountId, window } = input;

  const storageDays = storageDayRange(window);
  const [llmRows, computeRows, projectRows, storageRows] = await drainCostReadQueries([
    costByProjectLlmQuery(accountId, window, input.projectId, input.memberId),
    db
      .select({
        projectId: projectSessions.projectId,
        computeCost: sql<number>`coalesce(sum(${sandboxComputeSessions.costUsd}), 0)::float8`,
        sessionCount: sql<number>`count(distinct ${sandboxComputeSessions.sessionId})::int`,
        lastAt: sql<string | null>`max(${sandboxComputeSessions.lastBilledAt})`,
      })
      .from(sandboxComputeSessions)
      .innerJoin(projectSessions, eq(projectSessions.sessionId, sandboxComputeSessions.sessionId))
      .where(
        and(
          eq(sandboxComputeSessions.accountId, accountId),
          input.projectId ? eq(projectSessions.projectId, input.projectId) : undefined,
          input.memberId ? eq(sandboxComputeSessions.actorUserId, input.memberId) : undefined,
          // startedAt is declared mode:'string', so the bounds are ISO strings.
          // Never last_billed_at — its only index is partial (WHERE state =
          // 'active'), built for the biller, not for windowed reporting.
          gte(sandboxComputeSessions.startedAt, window.from.toISOString()),
          lt(sandboxComputeSessions.startedAt, window.to.toISOString()),
        ),
      )
      .groupBy(projectSessions.projectId),
    db
      .select({ projectId: projectsView.projectId, name: projectsView.name })
      .from(projectsView)
      .where(and(
        eq(projectsView.accountId, accountId),
        input.projectId ? eq(projectsView.projectId, input.projectId) : undefined,
      )),
    // Volume storage (idx_storage_charges_account_day), charged per UTC day.
    db
      .select({
        projectId: storageCharges.projectId,
        storageCost: sql<number>`coalesce(sum(${storageCharges.chargedUsd}), 0)::float8`,
        gibHours: sql<number>`coalesce(sum(${storageCharges.chargedGibHours}), 0)::float8`,
      })
      .from(storageCharges)
      .where(
        and(
          eq(storageCharges.accountId, accountId),
          input.projectId ? eq(storageCharges.projectId, input.projectId) : undefined,
          // Storage belongs to a volume, not to a person.
          input.memberId ? sql`false` : undefined,
          gte(storageCharges.usageDay, storageDays.fromDay),
          lt(storageCharges.usageDay, storageDays.toDayExclusive),
          sql`${storageCharges.projectId} is not null`,
        ),
      )
      .groupBy(storageCharges.projectId),
  ]);

  const projectNames = new Map(projectRows.map((row) => [row.projectId, row.name]));
  const visible = input.visibleProjectIds;
  const merged = sortProjectRows(
    mergeProjectCostRows(llmRows, computeRows, projectNames, storageRows).filter(
      (row) => !visible || visible.has(row.project_id),
    ),
    input.sort,
  );

  // Paging happens in memory, on purpose: an account has tens to hundreds of
  // projects, not millions, and both grouped queries above are already
  // window-bounded by an index (idx_gateway_logs_account_time /
  // idx_sandbox_compute_sessions_account_time). Sessions page in SQL instead
  // (listSessionCosts in session-costs.ts) because they can number in the
  // tens of thousands — do not "fix" this into a SQL LIMIT/OFFSET.
  const page = merged.slice(input.offset, input.offset + input.limit);

  return {
    projects: page,
    total: merged.length,
    limit: input.limit,
    offset: input.offset,
    next_offset: input.offset + page.length < merged.length ? input.offset + page.length : null,
  };
}

// The equally long window immediately before `window`: [from - span, from).
// Half-open like every CostWindow. Pure so the boundary math (month/day
// crossings, single-day windows) is unit-testable without a database.
export function previousWindow(window: CostWindow): CostWindow {
  const span = window.to.getTime() - window.from.getTime();
  return {
    from: new Date(window.from.getTime() - span),
    to: new Date(window.from.getTime()),
  };
}

// UTC day bucket for the LLM daily series, keyed off created_at (Date-mode).
const LLM_DAY_EXPRESSION = sql<string>`to_char(date_trunc('day', ${gatewayRequestLogs.createdAt} at time zone 'UTC'), 'YYYY-MM-DD')`;
// UTC day bucket for the compute daily series, keyed off started_at. The
// underlying column is timestamptz regardless of the client-side string
// mode, so `at time zone 'UTC'` on the raw column is valid the same way.
const COMPUTE_DAY_EXPRESSION = sql<string>`to_char(date_trunc('day', ${sandboxComputeSessions.startedAt} at time zone 'UTC'), 'YYYY-MM-DD')`;

/**
 * Which grouping set a grouped-scan row belongs to.
 *
 * `grouping(expr)` is 1 when `expr` is NOT a grouping column of the row's
 * set — decided by the GROUP BY, never by the data. Each set below has
 * exactly one expression with `grouping() = 0`, except the grand total
 * (none) and the by-day breakdowns (model by day, member by day: two
 * grouping columns each, tested first), so one CASE labels every row. Dispatching on the null shape of
 * the projected columns instead would silently misroute the day a provider
 * or a day expression ever returns NULL — the label must come from the
 * query plan, not from the data.
 */
const LLM_SET_ID = sql<string>`case
  when grouping(${gatewayRequestLogs.provider}) = 0 and grouping(${LLM_DAY_EXPRESSION}) = 0 then 'model_day'
  when grouping(${gatewayRequestLogs.actorUserId}) = 0 then 'member_day'
  when grouping(${gatewayRequestLogs.provider}) = 0 then 'model'
  when grouping(${LLM_DAY_EXPRESSION}) = 0 then 'day'
  when grouping(${gatewayRequestLogs.projectId}) = 0 then 'project'
  else 'totals'
end`;

const COMPUTE_SET_ID = sql<string>`case
  when grouping(${sandboxComputeSessions.actorUserId}) = 0 then 'member_day'
  when grouping(${COMPUTE_DAY_EXPRESSION}) = 0 then 'day'
  when grouping(${projectSessions.projectId}) = 0 then 'project'
  else 'totals'
end`;

// Scoped, windowed spend totals, a gap-filled daily series, the top 10
// models by spend, and the prior equal-length window's total for a period
// delta. One function serves all three cost explorer levels: account-wide
// when neither projectId nor sessionId is supplied, one project when
// projectId is supplied, one session when sessionId is supplied.
export async function getCostSummary(input: {
  accountId: string;
  projectId?: string;
  sessionId?: string;
  /** One member's spend: LLM and compute they started. Storage has no member, so it is left out. */
  memberId?: string;
  window: CostWindow;
}): Promise<CostSummary> {
  const { accountId, projectId, sessionId, memberId, window } = input;
  const llmScope: CostLlmScope = { accountId, projectId, sessionId, memberId };

  // Compute rows carry no project_id of their own — reaching it means
  // joining project_sessions (session_id is its primary key, as in
  // listCostByProject above). The grouped scan LEFT JOINs project_sessions
  // always: the grand-total set must still cover compute cost from sessions
  // with no project_sessions row (the account-wide total includes unassigned
  // spend — the same constraint loadReconciliation in session-costs.ts
  // enforces with a LEFT JOIN), and a LEFT JOIN keeps every row. When
  // scoping to one project the ps.project_id predicate in the WHERE makes
  // the LEFT JOIN behave exactly like the INNER JOIN the ungrouped version
  // used (a right side that fails the predicate drops the row, matched or
  // not), and the project grouping set then sees only that project.
  const computeScope = (w: CostWindow) => {
    const conditions = [
      eq(sandboxComputeSessions.accountId, accountId),
      // startedAt is declared mode:'string', so the bounds are ISO strings.
      // Never last_billed_at — its only index is partial (WHERE state =
      // 'active'), built for the biller, not for windowed reporting.
      gte(sandboxComputeSessions.startedAt, w.from.toISOString()),
      lt(sandboxComputeSessions.startedAt, w.to.toISOString()),
    ];
    if (sessionId) conditions.push(eq(sandboxComputeSessions.sessionId, sessionId));
    if (projectId) conditions.push(eq(projectSessions.projectId, projectId));
    if (memberId) conditions.push(eq(sandboxComputeSessions.actorUserId, memberId));
    return and(...conditions);
  };

  const previous = previousWindow(window);

  // The prior-window compute total carries no project attribution of its
  // own, but computeScope still filters on project_sessions.project_id
  // when a project scope is set — so the join exists exactly when that
  // predicate needs it (an INNER join, as before: at project scope every
  // surviving row must match the project). Drizzle's joined and unjoined
  // builders are differently-typed chain objects, so the branch awaits
  // inside each arm rather than unifying them at a ternary.
  function loadComputePrior(w: CostWindow) {
    if (projectId) {
      return db
        .select({ cost: sql<number>`coalesce(sum(${sandboxComputeSessions.costUsd}), 0)::float8` })
        .from(sandboxComputeSessions)
        .innerJoin(projectSessions, eq(projectSessions.sessionId, sandboxComputeSessions.sessionId))
        .where(computeScope(w));
    }
    return db
      .select({ cost: sql<number>`coalesce(sum(${sandboxComputeSessions.costUsd}), 0)::float8` })
      .from(sandboxComputeSessions)
      .where(computeScope(w));
  }

  // One grouped scan per source per window. Prod Server-Timing (2026-10-04,
  // the largest account) showed this route spending db;dur=4.5–25s across
  // n=10 statements: five independent scans of the same 30-day
  // gateway_request_logs window and four of sandbox_compute_sessions, each
  // re-reading the same heap pages, with repeats after the first load
  // settling at ~0.1s once the buffer cache was warm. The scan itself is
  // the cost — GROUPING SETS computes totals, the daily series, the model
  // breakdown and the distinct-project list from a single pass, keeping
  // every figure identical to the one-query-per-figure version.
  // Volume storage: one row per (volume, UTC day). Project scope reads its
  // project's volumes; session scope its /workspace volume and scratch disk.
  const storageScope = (w: CostWindow) => {
    const days = storageDayRange(w);
    const conditions = [
      eq(storageCharges.accountId, accountId),
      gte(storageCharges.usageDay, days.fromDay),
      lt(storageCharges.usageDay, days.toDayExclusive),
    ];
    if (projectId) conditions.push(eq(storageCharges.projectId, projectId));
    if (sessionId) conditions.push(eq(storageCharges.sessionId, sessionId));
    // Storage belongs to a volume, not to a person.
    if (memberId) conditions.push(sql`false`);
    return and(...conditions);
  };

  const [llmGroupRows, llmPriorRows, computeGroupRows, computePriorRows, storageDayRows, storagePriorRows] = await drainCostReadQueries([
    costLlmGroupedQuery(llmScope, window),
    costLlmPriorQuery(llmScope, previous),
    db
      .select({
        setId: COMPUTE_SET_ID,
        day: COMPUTE_DAY_EXPRESSION,
        projectId: projectSessions.projectId,
        actorUserId: sandboxComputeSessions.actorUserId,
        computeCost: sql<number>`coalesce(sum(${sandboxComputeSessions.costUsd}), 0)::float8`,
        computeSeconds: sql<number>`coalesce(sum(${billedComputeSecondsExpression}), 0)::float8`,
        sessionCount: sql<number>`count(distinct ${sandboxComputeSessions.sessionId})::int`,
      })
      .from(sandboxComputeSessions)
      .leftJoin(projectSessions, eq(projectSessions.sessionId, sandboxComputeSessions.sessionId))
      .where(computeScope(window))
      .groupBy(
        sql`grouping sets (
          (${COMPUTE_DAY_EXPRESSION}, ${sandboxComputeSessions.actorUserId}),
          (${COMPUTE_DAY_EXPRESSION}),
          (${projectSessions.projectId}),
          ()
        )`,
      ),
    loadComputePrior(previous),
    db
      .select({
        day: sql<string>`to_char(${storageCharges.usageDay}, 'YYYY-MM-DD')`,
        cost: sql<number>`coalesce(sum(${storageCharges.chargedUsd}), 0)::float8`,
        gibHours: sql<number>`coalesce(sum(${storageCharges.chargedGibHours}), 0)::float8`,
        projectIds: sql<string[]>`coalesce(array_agg(distinct ${storageCharges.projectId}) filter (where ${storageCharges.projectId} is not null), '{}')`,
      })
      .from(storageCharges)
      .where(storageScope(window))
      .groupBy(storageCharges.usageDay),
    db
      .select({ cost: sql<number>`coalesce(sum(${storageCharges.chargedUsd}), 0)::float8` })
      .from(storageCharges)
      .where(storageScope(previous)),
  ]);

  return assembleCostSummary(window, llmGroupRows, llmPriorRows, computeGroupRows, computePriorRows, storageDayRows, storagePriorRows);
}
