import { and, desc, eq, gte, inArray, type SQL, sql } from 'drizzle-orm';
import {
  accountGroupMembers,
  gatewayBudgets,
  gatewayRequestLogs,
  gatewaySpendDaily,
  gatewaySpendPendingDays,
  projectSessions,
} from '@kortix/db';
import type { AuthedPrincipal } from '@kortix/llm-gateway';
import { groupMemberRows, groupsForMemberRows } from '../iam/group-read';
import { db } from '../shared/db';
import { rowTotalSpendSql, totalSpendSql, totalSpendWhereSql } from '../shared/llm-spend';
import { formatUsdAsCredits } from '@kortix/shared';

export type Period = 'day' | 'week' | 'month';
type BudgetScope = 'project' | 'member' | 'agent' | 'group';

/**
 * The order the gate checks budgets in, narrowest first (KRTX-1843): an agent
 * budget caps one agent's sessions, a member budget one person, a group budget
 * the members of one account group together, the project budget everything.
 * Every applicable budget binds. The order decides which exhausted budget the
 * refusal names: the narrowest one, so the person reads the cap they can act on.
 */
const SCOPE_RANK: Record<BudgetScope, number> = { agent: 0, member: 1, group: 2, project: 3 };

/** The subject columns of a gateway_budgets row: who it caps. */
interface BudgetSubject {
  scope: string;
  subjectUserId: string | null;
  subjectAgentName?: string | null;
  subjectGroupId?: string | null;
  period: string;
}

/** A budget at or past 80% of its limit this period: who to tell (KRTX-1718). */
export interface BudgetCrossing {
  budgetId: string;
  /** The highest threshold reached; spend only grows within a period. */
  threshold: 80 | 100;
  scope: BudgetScope;
  subjectUserId: string | null;
  /** scope 'agent': the agent it caps. */
  subjectAgentName: string | null;
  /** scope 'group': the group's name, for the alert. */
  subjectGroupName: string | null;
  period: Period;
  action: 'block' | 'warn';
  limitUsd: number;
  spentUsd: number;
}

export interface BudgetCheckResult {
  /** A 'block' budget is exhausted — the caller must deny the request. */
  exceeded: boolean;
  /** Human-readable reason when `exceeded` is true. */
  message?: string;
  /**
   * One or more 'warn' budgets are exhausted. Unlike `exceeded`, this never
   * blocks the request — it's a signal for the caller to log/notify so a
   * 'warn' budget isn't a silent no-op (it used to never even be queried).
   */
  warnings?: string[];
  /** Budgets at or past 80% this period, for the budget alerts. */
  crossings?: BudgetCrossing[];
  /**
   * The id of an admitted 'block' check: its in-flight entry, or no entry
   * when the project has no block budget. Its settlement passes it to
   * `releaseBudgetReservation`, which releases exactly that entry, if any.
   */
  reservationId?: string;
}

/** The start of a budget's current period: UTC midnight, the Monday of a week, the 1st of a month. */
export function startOfBudgetPeriod(period: Period, now: Date = new Date()): Date {
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  if (period === 'week') start.setUTCDate(start.getUTCDate() - ((start.getUTCDay() + 6) % 7));
  if (period === 'month') start.setUTCDate(1);
  return start;
}

/** When a budget's current period ends and its spend starts again from 0. */
export function budgetPeriodResetsAt(period: Period, now: Date = new Date()): Date {
  const next = startOfBudgetPeriod(period, now);
  if (period === 'month') next.setUTCMonth(next.getUTCMonth() + 1);
  else next.setUTCDate(next.getUTCDate() + (period === 'week' ? 7 : 1));
  return next;
}

export interface BudgetSpend {
  spentUsd: number;
  periodStart: Date;
  resetsAt: Date;
}

/** gateway_spend_daily's key for a log row with no actor. */
const NO_ACTOR = '00000000-0000-0000-0000-000000000000';
const utcDay = (d: Date) => d.toISOString().slice(0, 10);

/**
 * True when gateway_spend_daily is complete for every UTC day from `from`:
 * no day in gateway_spend_pending_days (the days before the trigger and the
 * day it was installed). Otherwise the readers sum gateway_request_logs.
 */
async function dailyTotalsComplete(from: Date): Promise<boolean> {
  const [pending] = await db
    .select({ day: gatewaySpendPendingDays.day })
    .from(gatewaySpendPendingDays)
    .where(gte(gatewaySpendPendingDays.day, utcDay(from)))
    .limit(1);
  return !pending;
}

/** Which actors a budget counts: one member, the members of one group, or everyone (null). */
function actorFilter(budget: BudgetSubject, actor: typeof gatewaySpendDaily.actorUserId | typeof gatewayRequestLogs.actorUserId): SQL | null {
  if (budget.scope === 'member' && budget.subjectUserId) return eq(actor, budget.subjectUserId);
  if (budget.scope === 'group' && budget.subjectGroupId) {
    return sql`${actor} in (select ${accountGroupMembers.userId} from ${accountGroupMembers} where ${eq(accountGroupMembers.groupId, budget.subjectGroupId)})`;
  }
  return null;
}

/**
 * Each budget's spend in its current period, in input order: the number
 * `checkBudget` compares with the limit. GET /gateway/budgets reports these
 * same numbers, so the meter and the gate cannot disagree (KRTX-1725). A
 * member budget counts the requests of its member only, a group budget the
 * requests of every member of its group, and an agent budget the requests of
 * every session that runs its agent (KRTX-1843).
 *
 * One statement for any number of project, member and group budgets, one
 * filtered sum per budget. It reads the running total gateway_spend_daily (one
 * row per UTC day and actor), or, while a day of the window is still pending,
 * the log rows as before. Budget periods start at UTC midnight, so whole UTC
 * days cover them exactly. gateway_spend_daily has no agent dimension, so the
 * agent budgets add one statement over the log rows of their agents' sessions
 * (`agentSpends`).
 */
export async function budgetSpends(
  projectId: string,
  budgets: ReadonlyArray<BudgetSubject>,
  now: Date = new Date(),
): Promise<BudgetSpend[]> {
  if (budgets.length === 0) return [];
  const windows = budgets.map((budget) => {
    const period = budget.period as Period;
    return {
      periodStart: startOfBudgetPeriod(period, now),
      resetsAt: budgetPeriodResetsAt(period, now),
      budget,
    };
  });
  // Agent budgets read the log rows (gateway_spend_daily has no agent
  // dimension); the others read the running total. Each list keeps input order.
  const agentSpent = windows.some((w) => w.budget.scope === 'agent')
    ? await agentSpends(projectId, windows.filter((w) => w.budget.scope === 'agent'))
    : [];
  const actorSpent = windows.some((w) => w.budget.scope !== 'agent')
    ? await actorSpends(projectId, windows.filter((w) => w.budget.scope !== 'agent'))
    : [];
  let agentAt = 0;
  let actorAt = 0;
  return windows.map((w) => ({
    spentUsd: (w.budget.scope === 'agent' ? agentSpent[agentAt++] : actorSpent[actorAt++]) ?? 0,
    periodStart: w.periodStart,
    resetsAt: w.resetsAt,
  }));
}

interface SpendWindow {
  periodStart: Date;
  budget: BudgetSubject;
}

/**
 * The spend of each agent budget: the log rows of the project's sessions that
 * run its agent. The session rollup index (project_id, session_id, created_at,
 * covering the cost columns) answers it without the wide log rows.
 */
async function agentSpends(projectId: string, windows: SpendWindow[]): Promise<number[]> {
  const l = gatewayRequestLogs;
  const s = projectSessions;
  const from = new Date(Math.min(...windows.map((w) => w.periodStart.getTime())));
  const sessionsOf = (agentNames: SQL) =>
    sql`${l.sessionId} in (select ${s.sessionId} from ${s} where ${eq(s.projectId, projectId)} and ${s.agentName} ${agentNames})`;
  const names = [...new Set(windows.map((w) => w.budget.subjectAgentName ?? ''))];
  const [row] = await db
    .select(
      Object.fromEntries(
        windows.map((w, i) => [
          `b${i}`,
          totalSpendWhereSql(
            sql`${gte(l.createdAt, w.periodStart)} and ${sessionsOf(sql`= ${w.budget.subjectAgentName ?? ''}`)}`,
          ),
        ]),
      ),
    )
    .from(l)
    .where(
      and(
        eq(l.projectId, projectId),
        gte(l.createdAt, from),
        sessionsOf(sql`in (${sql.join(names.map((name) => sql`${name}`), sql`, `)})`),
      ),
    );
  return windows.map((_, i) => Number(row?.[`b${i}`] ?? 0));
}

/** The spend of each project, member and group budget, in one statement. */
async function actorSpends(projectId: string, windows: SpendWindow[]): Promise<number[]> {
  const from = new Date(Math.min(...windows.map((w) => w.periodStart.getTime())));

  // The pending-day check rides in the same statement as the sum, so the
  // admission gate pays one round trip once every day has settled.
  const d = gatewaySpendDaily;
  const [daily] = await db
    .select({
      pending: sql<boolean>`exists (select 1 from ${gatewaySpendPendingDays} where ${gte(gatewaySpendPendingDays.day, utcDay(from))})`,
      ...Object.fromEntries(
        windows.map((w, i) => {
          const actors = actorFilter(w.budget, d.actorUserId);
          const rows = actors
            ? sql`${gte(d.day, utcDay(w.periodStart))} and ${actors}`
            : gte(d.day, utcDay(w.periodStart));
          return [`b${i}`, sql<number>`coalesce(sum(${d.totalCost}) filter (where ${rows}), 0)::float8`];
        }),
      ),
    })
    .from(d)
    .where(and(eq(d.projectId, projectId), gte(d.day, utcDay(from))));
  let agg = daily as Record<string, unknown> | undefined;
  if (daily?.pending) {
    [agg] = await db
      // TOTAL spend, not the Kortix-billed slice. A gateway budget caps what a
      // project spends on inference; measuring it with `final_cost` alone made
      // every budget on a BYOK project permanently inert, because BYOK routes
      // resolve to `billingMode: 'none'` with `markup: 0` and bill 0 no matter
      // how many tokens they burn. See shared/llm-spend.ts.
      .select(
        Object.fromEntries(
          windows.map((w, i) => {
            const inPeriod = gte(gatewayRequestLogs.createdAt, w.periodStart);
            const actors = actorFilter(w.budget, gatewayRequestLogs.actorUserId);
            const rows = actors ? sql`${inPeriod} and ${actors}` : inPeriod;
            return [`b${i}`, totalSpendWhereSql(rows)];
          }),
        ),
      )
      .from(gatewayRequestLogs)
      .where(and(eq(gatewayRequestLogs.projectId, projectId), gte(gatewayRequestLogs.createdAt, from)));
  }
  return windows.map((_, i) => Number(agg?.[`b${i}`] ?? 0));
}

export interface MonthToDateGatewaySpend {
  project: { requests: number; cost: number };
  /** Per actor, most spend first. Rows without an actor are left out. */
  members: { userId: string; requests: number; cost: number; tokens: number }[];
}

/**
 * Month-to-date requests and total spend of a project, and per member. With
 * `onlyUserId`, `members` holds that member only; only `null` means every
 * member, so an empty id matches no row (fails closed). Reads gateway_spend_daily,
 * or the log rows while a day of the month is pending.
 */
export async function monthToDateGatewaySpend(
  projectId: string,
  onlyUserId: string | null,
  now: Date = new Date(),
): Promise<MonthToDateGatewaySpend> {
  const monthStart = startOfBudgetPeriod('month', now);
  if (await dailyTotalsComplete(monthStart)) {
    const d = gatewaySpendDaily;
    const rows = await db
      .select({
        userId: d.actorUserId,
        requests: sql<number>`sum(${d.requests})::int`,
        cost: sql<number>`sum(${d.totalCost})::float8`,
        tokens: sql<number>`sum(${d.tokens})::float8`,
        // The project totals over every actor row, as one exact numeric sum.
        projectRequests: sql<number>`(sum(sum(${d.requests})) over ())::int`,
        projectCost: sql<number>`(sum(sum(${d.totalCost})) over ())::float8`,
      })
      .from(d)
      .where(and(eq(d.projectId, projectId), gte(d.day, utcDay(monthStart))))
      .groupBy(d.actorUserId);
    const project = { requests: rows[0]?.projectRequests ?? 0, cost: rows[0]?.projectCost ?? 0 };
    const members = rows
      .filter((r) => r.userId !== NO_ACTOR && (onlyUserId === null || r.userId === onlyUserId))
      .map(({ userId, requests, cost, tokens }) => ({ userId, requests, cost, tokens }))
      .sort((a, b) => b.cost - a.cost);
    return { project, members };
  }

  const inMonth = and(eq(gatewayRequestLogs.projectId, projectId), gte(gatewayRequestLogs.createdAt, monthStart));
  const members = await db
    .select({
      userId: sql<string>`${gatewayRequestLogs.actorUserId}`,
      requests: sql<number>`count(*)::int`,
      // Budgets cap what a project SPENDS, so per-member spend here is the
      // same total-spend figure the budget gate enforces on — not the
      // Kortix-billed slice, which is 0 on every BYOK request.
      cost: totalSpendSql,
      tokens: sql<number>`coalesce(sum(${gatewayRequestLogs.inputTokens} + ${gatewayRequestLogs.outputTokens}), 0)::float8`,
    })
    .from(gatewayRequestLogs)
    .where(
      and(
        inMonth,
        onlyUserId !== null
          ? eq(gatewayRequestLogs.actorUserId, onlyUserId)
          : sql`${gatewayRequestLogs.actorUserId} is not null`,
      ),
    )
    .groupBy(gatewayRequestLogs.actorUserId)
    .orderBy(desc(totalSpendSql));
  const [project] = await db
    .select({ requests: sql<number>`count(*)::int`, cost: totalSpendSql })
    .from(gatewayRequestLogs)
    .where(inMonth);
  return { project: { requests: project?.requests ?? 0, cost: project?.cost ?? 0 }, members };
}

/**
 * Recompute one closed pending UTC day of gateway_spend_daily from the log
 * rows and take it off the pending list, in one transaction. Returns false
 * when no closed day is pending. A day counts as closed 10 minutes after UTC
 * midnight: a log row's created_at is its INSERT's start, and the audit pool
 * that runs the INSERT (DB_AUDIT_STATEMENT_TIMEOUT_MS, 10 s by default) ends
 * every INSERT long before that. `skip locked`
 * lets a second runner pass over a day in progress.
 */
export async function settleGatewaySpendDay(): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [pending] = await tx.execute<{ day: string }>(sql`
      delete from kortix.gateway_spend_pending_days
      where day = (
        select day from kortix.gateway_spend_pending_days
        where day < ((now() - interval '10 minutes') at time zone 'UTC')::date
        order by day desc
        limit 1
        for update skip locked
      )
      returning day::text`);
    if (!pending) return false;
    await tx.execute(sql`delete from kortix.gateway_spend_daily where day = ${pending.day}::date`);
    await tx.execute(sql`
      insert into kortix.gateway_spend_daily (project_id, day, actor_user_id, requests, total_cost, tokens)
      select project_id, ${pending.day}::date, coalesce(actor_user_id, ${NO_ACTOR}::uuid), count(*)::int,
             sum(${rowTotalSpendSql}), sum(input_tokens::bigint + output_tokens)
      from kortix.gateway_request_logs
      where project_id is not null
        and created_at >= (${pending.day}::date)::timestamp at time zone 'UTC'
        and created_at < (${pending.day}::date + 1)::timestamp at time zone 'UTC'
      group by 1, 3`);
    return true;
  });
}

// ─── In-flight admission reservation for 'block' budgets ───────────────────
//
// checkBudget's `spent` comes from gatewayRequestLogs, which is only written
// once a request fully SETTLES (post-stream, for a streaming completion that
// can run for tens of seconds to the pipeline's 240s retry deadline). Without
// this, N concurrent requests admitted inside that window all read the same
// stale `spent` and all pass (e.g. 20 concurrent agent sessions against a
// project 'block' budget).
//
// Every request admitted in a project with a 'block' budget holds one entry
// here: a FIXED $0.50 estimate, held in-process and released when the request
// settles (`releaseBudgetReservation`, from the usage settlement), with a TTL
// as the backstop for a request that never settles on this process (crash, or
// a settlement handled by another replica). The overshoot is bounded by
// (concurrent admissions × RESERVATION_USD). Resets on process restart; in a
// multi-pod deployment the bound is per-pod.
//
// An entry records who sent the request, never which budget it charged. Each
// budget counts the entries that belong to it at the moment it is checked,
// the same way it counts settled spend (KRTX-1843): a member budget its
// member's entries, a group budget the entries of the group's members now, an
// agent budget the entries of the sessions that run the agent now. A user can
// join a group, and a release can repoint a session to another agent, while a
// request runs; the entry then counts for the new group or agent with nothing
// to move. A settlement releases its own entry by the id its admission
// returned; an entry that already expired is gone, so a late settlement
// releases nothing. Every admission returns an id, also one that holds no
// entry, so a request that settles more than once (the playground settles
// once per model) never releases another request's entry. A usage event
// without the id (a gateway older than KRTX-1843) releases the oldest live
// entry of its (user, session).
const RESERVATION_USD = 0.5;
const RESERVATION_TTL_MS = 5 * 60_000;

interface InFlight {
  id: string;
  userId: string;
  sessionId: string | null;
  /**
   * The agent the session ran at admission. Read only for a session admitted
   * while a check awaited its own read of the in-flight sessions' agents.
   */
  agentName: string | null;
  expiresAt: number;
}

// replica-local: the in-flight admissions of each project, oldest first.
const inFlightByProject = new Map<string, InFlight[]>();

/** The live entries of a project. */
function inFlightOf(projectId: string): InFlight[] {
  return inFlightByProject.get(projectId) ?? [];
}

/** Drop every expired entry and every emptied project, so nothing outlives its TTL. */
function purgeExpired(now: number): void {
  for (const [projectId, list] of inFlightByProject) {
    const live = list.filter((e) => e.expiresAt > now);
    if (live.length === 0) inFlightByProject.delete(projectId);
    else if (live.length !== list.length) inFlightByProject.set(projectId, live);
  }
}

/**
 * Release the in-flight entry of a settled request: its cost is in the logged
 * spend now. With the admission's `reservationId`, exactly that entry, and
 * nothing once it expired. Without one, the oldest live entry of this (user,
 * session). Called once per settled request; an entry this process does not
 * hold is left alone.
 */
export function releaseBudgetReservation(
  projectId: string | null | undefined,
  userId: string | null | undefined,
  sessionId?: string | null,
  reservationId?: string | null,
): void {
  if (!projectId) return;
  purgeExpired(Date.now());
  const list = inFlightOf(projectId);
  const index = reservationId
    ? list.findIndex((e) => e.id === reservationId)
    : list.findIndex((e) => e.userId === userId && e.sessionId === (sessionId ?? null));
  if (index < 0) return;
  list.splice(index, 1);
  if (list.length === 0) inFlightByProject.delete(projectId);
}

/** Test-only seam: clears every in-flight reservation. */
export function __resetBudgetReservationsForTests(): void {
  inFlightByProject.clear();
}

/** Test-only seam: how many projects and entries are held in flight. */
export function __inFlightSizeForTests(): { projects: number; entries: number } {
  let entries = 0;
  for (const list of inFlightByProject.values()) entries += list.length;
  return { projects: inFlightByProject.size, entries };
}

/** The budget refusal or warning a caller reads, in credits (1 credit = $0.01). */
function budgetExhaustedMessage(who: string, limitUsd: number, spentUsd: number, period: Period): string {
  return `${who} gateway budget (${formatUsdAsCredits(limitUsd)} credits/${period}) is exhausted — ${formatUsdAsCredits(spentUsd)} credits used this ${period}.`;
}

/** Whose budget a refusal or a warning names. */
function budgetOwner(scope: BudgetScope, agentName: string | null | undefined, groupName: string | null): string {
  if (scope === 'member') return 'Your';
  if (scope === 'agent') return `The ${agentName ?? ''} agent's`;
  if (scope === 'group') return `The ${groupName ?? ''} group's`;
  return "This project's";
}

/**
 * Who the request is, for the agent and group budgets: the agent its session
 * runs, and the account groups its user is in. Read only when a budget of
 * that scope exists, so a project with project and member budgets pays no
 * extra statement. A request with no session matches no agent budget.
 */
async function requestSubjects(
  principal: AuthedPrincipal,
  projectId: string,
  budgets: ReadonlyArray<BudgetSubject>,
): Promise<{ agentName: string | null; groups: Map<string, string> }> {
  const [session, groups] = await Promise.all([
    budgets.some((b) => b.scope === 'agent') && principal.sessionId
      ? db
          .select({ sessionId: projectSessions.sessionId, agentName: projectSessions.agentName })
          .from(projectSessions)
          .where(and(eq(projectSessions.sessionId, principal.sessionId), eq(projectSessions.projectId, projectId)))
      : [],
    budgets.some((b) => b.scope === 'group') ? groupsForMemberRows(principal.accountId, principal.userId) : [],
  ]);
  return {
    agentName: session.find((row) => row.sessionId === principal.sessionId)?.agentName ?? null,
    groups: new Map(groups.map((g) => [g.groupId, g.name])),
  };
}

/** True when the budget caps this request: its project, its member, its agent or one of its groups. */
function budgetApplies(
  budget: BudgetSubject,
  principal: AuthedPrincipal,
  subjects: { agentName: string | null; groups: Map<string, string> },
): boolean {
  if (budget.scope === 'member') return budget.subjectUserId === principal.userId;
  if (budget.scope === 'agent') return !!subjects.agentName && budget.subjectAgentName === subjects.agentName;
  if (budget.scope === 'group') return !!budget.subjectGroupId && subjects.groups.has(budget.subjectGroupId);
  return true;
}

/**
 * What the block group and agent budgets read to count in-flight entries:
 * each group's members now, and the current agent of each session in flight
 * when the read starts. One statement per scope, only when a block budget of
 * that scope applies.
 */
async function inFlightSubjects(
  projectId: string,
  budgets: ReadonlyArray<BudgetSubject & { action: string }>,
): Promise<{ groupMembers: Map<string, Set<string>>; sessionAgents: Map<string, string> }> {
  const blocks = budgets.filter((b) => b.action === 'block');
  const groupIds = blocks.flatMap((b) => (b.scope === 'group' && b.subjectGroupId ? [b.subjectGroupId] : []));
  const sessionIds = blocks.some((b) => b.scope === 'agent')
    ? [...new Set(inFlightOf(projectId).flatMap((e) => (e.sessionId ? [e.sessionId] : [])))]
    : [];
  const [members, sessions] = await Promise.all([
    groupIds.length > 0 ? groupMemberRows(groupIds) : [],
    sessionIds.length > 0
      ? db
          .select({ sessionId: projectSessions.sessionId, agentName: projectSessions.agentName })
          .from(projectSessions)
          .where(and(eq(projectSessions.projectId, projectId), inArray(projectSessions.sessionId, sessionIds)))
      : [],
  ]);
  const groupMembers = new Map<string, Set<string>>();
  for (const row of members) groupMembers.set(row.groupId, (groupMembers.get(row.groupId) ?? new Set()).add(row.userId));
  return { groupMembers, sessionAgents: new Map(sessions.map((s) => [s.sessionId, s.agentName])) };
}

/** True when this in-flight entry counts against the budget now. */
function entryCounts(
  entry: InFlight,
  budget: BudgetSubject,
  inFlight: { groupMembers: Map<string, Set<string>>; sessionAgents: Map<string, string> },
): boolean {
  if (budget.scope === 'member') return entry.userId === budget.subjectUserId;
  if (budget.scope === 'group') return !!inFlight.groupMembers.get(budget.subjectGroupId ?? '')?.has(entry.userId);
  if (budget.scope === 'agent') {
    const agent = entry.sessionId ? (inFlight.sessionAgents.get(entry.sessionId) ?? entry.agentName) : null;
    return agent === budget.subjectAgentName;
  }
  return true;
}

/**
 * Evaluate the project's gateway budgets of one action. 'block' runs at
 * admission: every applicable budget binds, checked narrowest first (agent,
 * member, group, project — `SCOPE_RANK`), and the first exhausted one denies
 * the request, so the refusal names the narrowest cap. An admitted request in
 * a project with any block budget holds one in-flight entry, capped or not
 * (see the reservation comment above). 'warn' never denies, so it runs at
 * settlement, after the response, off the latency path. An exhausted 'warn'
 * budget goes into `warnings`.
 */
export async function checkBudget(
  principal: AuthedPrincipal,
  action: 'block' | 'warn' = 'block',
): Promise<BudgetCheckResult> {
  const { projectId } = principal;
  if (!projectId) return { exceeded: false };

  const budgets = await db
    .select()
    .from(gatewayBudgets)
    .where(eq(gatewayBudgets.projectId, projectId));
  const ofAction = budgets.filter((b) => b.action === action);
  if (ofAction.length === 0) {
    if (action === 'warn') return { exceeded: false };
    // An admission with no entry to hold still gets an id (see the reservation
    // comment), and still sweeps: entries can outlive their project's budgets.
    purgeExpired(Date.now());
    return { exceeded: false, reservationId: crypto.randomUUID() };
  }

  const now = new Date();
  const warnings: string[] = [];
  const crossings: BudgetCrossing[] = [];
  const signals = () => ({
    ...(warnings.length ? { warnings } : {}),
    ...(crossings.length ? { crossings } : {}),
  });
  const subjects = await requestSubjects(principal, projectId, ofAction);
  const applicable = ofAction
    .filter((b) => budgetApplies(b, principal, subjects))
    .sort((a, b) => SCOPE_RANK[a.scope] - SCOPE_RANK[b.scope]);
  const [spends, inFlight] = applicable.length
    ? await Promise.all([budgetSpends(projectId, applicable, now), inFlightSubjects(projectId, applicable)])
    : [[], { groupMembers: new Map<string, Set<string>>(), sessionAgents: new Map<string, string>() }];
  // From here to the reservation below nothing awaits, so a concurrent
  // admission is either counted here or sees this one.
  const clock = Date.now();
  purgeExpired(clock);
  for (const [i, b] of applicable.entries()) {
    const subject = b.scope === 'member' ? b.subjectUserId : null;
    const groupName = b.scope === 'group' && b.subjectGroupId ? (subjects.groups.get(b.subjectGroupId) ?? null) : null;
    const who = budgetOwner(b.scope, b.subjectAgentName, groupName);
    const spent = spends[i]?.spentUsd ?? 0;
    const limit = Number(b.limitUsd);
    const threshold = spent >= limit ? 100 : spent >= limit * 0.8 ? 80 : null;
    if (threshold && b.budgetId) {
      crossings.push({
        budgetId: b.budgetId,
        threshold,
        scope: b.scope,
        subjectUserId: subject,
        subjectAgentName: b.scope === 'agent' ? b.subjectAgentName : null,
        subjectGroupName: groupName,
        period: b.period as Period,
        action: b.action as BudgetCrossing['action'],
        limitUsd: limit,
        spentUsd: spent,
      });
    }

    if (b.action === 'block') {
      const reserved = inFlightOf(projectId).filter((e) => entryCounts(e, b, inFlight)).length * RESERVATION_USD;
      if (spent + reserved >= limit) {
        return { exceeded: true, message: budgetExhaustedMessage(who, limit, spent, b.period), ...signals() };
      }
      continue;
    }

    // action === 'warn': never blocks and never needs a reservation.
    if (spent >= limit) warnings.push(budgetExhaustedMessage(who, limit, spent, b.period));
  }
  if (action === 'block') {
    const id = crypto.randomUUID();
    inFlightByProject.set(projectId, [
      ...inFlightOf(projectId),
      {
        id,
        userId: principal.userId,
        sessionId: principal.sessionId ?? null,
        agentName: subjects.agentName,
        expiresAt: clock + RESERVATION_TTL_MS,
      },
    ]);
    return { exceeded: false, reservationId: id, ...signals() };
  }
  return { exceeded: false, ...signals() };
}
