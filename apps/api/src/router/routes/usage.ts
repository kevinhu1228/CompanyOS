import { createRoute, z } from '@hono/zod-openapi';
import { usageEvents } from '@kortix/db';
import { type SQL, and, desc, eq, gte, lte, sql } from 'drizzle-orm';
import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { ACCOUNT_ACTIONS, PROJECT_ACTIONS } from '../../iam/actions';
import { assertAuthorized, listAccessible } from '../../iam/authorize';
import { visibleDirectory } from '../../iam/directory-visibility';
import { actorOf } from '../../middleware/actor';
import { combinedAuth } from '../../middleware/auth';
import { createUsageRollupRateLimitMiddleware } from '../../middleware/rate-limit';
import { rejectSandboxTokens } from '../../middleware/reject-sandbox-tokens';
import { auth, errors, json, makeOpenApiApp } from '../../openapi';
import { assertProjectCapability, loadProjectForUser } from '../../projects/lib/access';
import { CSV_ROW_CAP, toCsv } from '../../shared/cost-csv';
import { type CostSummary, getCostSummary, listCostByProject } from '../../shared/cost-rollups';
import { resolveSessionOwnerIdentities } from '../../projects/surface';
import { withCostReadGuard } from '../../shared/cost-read-guard';
import {
  type CostSort,
  type CostWindow,
  InvalidCostQueryError,
  parseCostPagination,
  parseCostSort,
  parseCostWindow,
} from '../../shared/cost-window';
import { db } from '../../shared/db';
import { resolveScopedAccountId } from '../../middleware/resolve-account';
import { findSessionCostOwner, getSessionCostRecord, listSessionCosts } from '../../shared/session-costs';
import { isUuid } from '../../shared/validate';
import type { AppEnv } from '../../types';
import {
  InvalidUsageQueryError,
  type UsageQueryParams,
  mapUsageBreakdownRow,
  mapUsageTotals,
  parseUsageQuery,
} from './usage-query';

// The route's allowed sorts. Deliberately excludes `name_asc`: CostSort is
// shared with the project-level rollup, but a session page has no name to
// sort on and sessionCostSortKey throws for it by design. Keeping it out of
// this list is what makes that a clean 400 (rejected by parseCostSort before
// listSessionCosts ever runs) instead of a 500.
export const SESSION_COST_SORTS: readonly CostSort[] = ['total_desc', 'total_asc', 'recent'];

const usageApp = makeOpenApiApp<AppEnv>();

usageApp.use('*', combinedAuth);
// Sandbox agent tokens (kortix_ keys with a sandboxId) have no legitimate
// reason to read account-wide usage/cost rollups — without this they'd see
// every project's spend on multi-user accounts. See reject-sandbox-tokens.ts.
usageApp.use('*', rejectSandboxTokens);
// The heavy account-wide rollups hold a DB pool connection for the whole query:
// one flooding caller must not drain the pool for every other route (KRTX-4895).
// `/session-costs/{sessionId}` takes the same per-caller bound: one detail read
// runs six statements in parallel (getSessionCostRecord) against the 6-connection pool.
const usageRollupGuard = createUsageRollupRateLimitMiddleware();
for (const path of ['/', '/session-costs', '/session-costs/:sessionId', '/cost-by-project', '/cost-summary']) {
  usageApp.use(path, usageRollupGuard);
}

/**
 * The workspace a workspace-bound token reads usage for: its own, always.
 *
 *   no project_id            -> the token's own workspace (W's slice)
 *   project_id = W           -> W
 *   project_id = another one -> 403
 *   account_id               -> must name the token's own workspace or its
 *                               account (the CLI sends the workspace id as
 *                               `account_id` on every account-scoped call);
 *                               the read stays W's slice either way
 *
 * Exported for unit tests. Pure: the capability check runs after it.
 */
export function boundUsageProjectId(
  tokenProjectId: string,
  tokenAccountId: string | undefined,
  requestedProjectId: string | undefined,
  requestedAccountId: string | undefined,
): { ok: true; projectId: string } | { ok: false; message: string } {
  const own = tokenProjectId.toLowerCase();
  if (requestedProjectId && requestedProjectId.toLowerCase() !== own) {
    return { ok: false, message: 'A workspace-bound token reads only its own workspace usage; omit project_id or pass its own workspace id' };
  }
  if (requestedAccountId) {
    const named = requestedAccountId.toLowerCase();
    if (named !== own && named !== tokenAccountId?.toLowerCase()) {
      return { ok: false, message: 'A workspace-bound token reads only its own workspace usage; omit account_id' };
    }
  }
  return { ok: true, projectId: tokenProjectId };
}

/**
 * The account and project a project-scoped usage read runs on. A
 * workspace-bound token always reads its own workspace (`boundUsageProjectId`),
 * authorized by `project.usage.read` on it. Any other caller names a project
 * with `project_id` (checked with `project.gateway.spend.read`), or gets the
 * account-wide read (`billing.read`).
 */
async function resolveSessionCostScope(
  c: Context<AppEnv>,
  projectId?: string,
): Promise<{ accountId: string; projectId: string | undefined }> {
  const tokenAccountId = c.get('accountId');
  const tokenProjectId = c.get('tokenProjectId');
  if (tokenProjectId) {
    if (!tokenAccountId) throw new HTTPException(403, { message: 'Workspace token has no workspace binding' });
    const bound = boundUsageProjectId(tokenProjectId, tokenAccountId, projectId, c.req.query('account_id'));
    if (!bound.ok) throw new HTTPException(403, { message: bound.message });
    await assertProjectCapability(
      c, c.get('userId'), tokenAccountId, bound.projectId, PROJECT_ACTIONS.PROJECT_USAGE_READ,
    );
    return { accountId: tokenAccountId, projectId: bound.projectId };
  }
  if (projectId) {
    const loaded = await loadProjectForUser(c, projectId, 'read');
    if (!loaded) {
      throw new HTTPException(404, { message: 'Workspace not found' });
    }
    const explicitAccountId = tokenAccountId ?? c.req.query('account_id');
    if (explicitAccountId && explicitAccountId !== loaded.row.accountId) {
      throw new HTTPException(404, { message: 'Workspace not found' });
    }
    await assertProjectCapability(
      c,
      loaded.userId,
      loaded.row.accountId,
      projectId,
      PROJECT_ACTIONS.PROJECT_GATEWAY_SPEND_READ,
    );
    return { accountId: loaded.row.accountId, projectId };
  }
  return { accountId: await resolveAccountWideUsageAccountId(c), projectId: undefined };
}

/**
 * Account-wide usage, cost and request-log reads. Every credential class
 * (JWT, PAT, OAuth, service account) needs `billing.read`: an account-bound
 * token or `?account_id=` alone is not authority. Project-scoped reads use the
 * project leaves instead (resolveSessionCostScope).
 */
export async function resolveAccountWideUsageAccountId(c: Context<AppEnv>): Promise<string> {
  if (c.get('tokenProjectId')) {
    throw new HTTPException(403, { message: 'Workspace-bound tokens cannot read usage across workspaces' });
  }
  const accountId = c.get('accountId') ?? (await resolveScopedAccountId(c, 'query'));
  await assertAuthorized(await actorOf(c, accountId), ACCOUNT_ACTIONS.BILLING_READ);
  return accountId;
}

/**
 * Session costs name each session's owner, with their email. A caller without
 * `member.read` sees only their own sessions (iam/directory-visibility.ts):
 * another `owner_id` → 403, the same answer whether that person exists or not.
 * Returns the owner filter to apply; undefined = every owner.
 */
async function sessionCostOwner(
  c: Context<AppEnv>,
  accountId: string,
  requested: string | undefined,
): Promise<string | undefined> {
  const actor = await actorOf(c, accountId);
  const { userIds } = await visibleDirectory(actor);
  if (!userIds) return requested;
  if (requested && requested !== actor.userId) {
    throw new HTTPException(403, { message: 'You can read only your own session costs' });
  }
  return actor.userId;
}

const UsageTotalsSchema = z
  .object({
    total_input_tokens: z.number(),
    total_output_tokens: z.number(),
    total_cached_tokens: z.number(),
    total_cache_write_tokens: z.number(),
    total_cost: z.number(),
    count: z.number(),
  })
  .openapi('UsageTotals');

const UsageBreakdownItemSchema = z
  .object({
    day: z.string().optional(),
    provider: z.string().nullable().optional(),
    model: z.string().optional(),
    input_tokens: z.number(),
    output_tokens: z.number(),
    cached_tokens: z.number(),
    cache_write_tokens: z.number(),
    cost: z.number(),
    count: z.number(),
  })
  .openapi('UsageBreakdownItem');

const UsageResponseSchema = z
  .object({
    data: UsageTotalsSchema,
    breakdown: z.array(UsageBreakdownItemSchema).optional(),
  })
  .openapi('UsageResponse');

const UsageQuerySchema = z
  .object({
    start: z.string().optional(),
    end: z.string().optional(),
    group_by: z.enum(['model', 'provider', 'day']).optional(),
    account_id: z.string().optional(),
  })
  .openapi('UsageQuery');

const SessionCostSummarySchema = z
  .object({
    session_id: z.string(),
    project_id: z.string(),
    project_name: z.string(),
    owner_id: z.string().nullable(),
    owner_type: z.enum(['user', 'service_account', 'unknown']).nullable(),
    owner_name: z.string().nullable(),
    owner_email: z.string().nullable(),
    status: z.enum([
      'queued',
      'branching',
      'provisioning',
      'running',
      'stopped',
      'failed',
      'completed',
    ]),
    created_at: z.string(),
    updated_at: z.string(),
    last_activity_at: z.string().nullable(),
    llm_cost: z.number(),
    compute_cost: z.number(),
    total_cost: z.number(),
    request_count: z.number(),
    error_count: z.number(),
    input_tokens: z.number(),
    output_tokens: z.number(),
    cached_tokens: z.number(),
    cache_write_tokens: z.number(),
    model_count: z.number(),
    compute_seconds: z.number(),
  })
  .openapi('SessionCostSummary');

const SessionCostReconciliationSchema = z
  .object({
    llm_cost: z.number(),
    compute_cost: z.number(),
    total_cost: z.number(),
    request_count: z.number(),
    compute_window_count: z.number(),
    compute_seconds: z.number(),
  })
  .openapi('SessionCostReconciliation');

const SessionCostModelUsageSchema = z
  .object({
    provider: z.string(),
    model: z.string(),
    request_count: z.number(),
    error_count: z.number(),
    input_tokens: z.number(),
    output_tokens: z.number(),
    cached_tokens: z.number(),
    cache_write_tokens: z.number(),
    cost: z.number(),
    last_at: z.string(),
  })
  .openapi('SessionCostModelUsage');

const SessionCostLlmLedgerEntrySchema = z
  .object({
    kind: z.literal('llm'),
    id: z.string(),
    occurred_at: z.string(),
    cost: z.number(),
    provider: z.string(),
    model: z.string(),
    request_id: z.string(),
    status: z.number(),
    ok: z.boolean(),
    input_tokens: z.number(),
    output_tokens: z.number(),
    cached_tokens: z.number(),
    cache_write_tokens: z.number(),
  })
  .openapi('SessionCostLlmLedgerEntry');

const SessionCostComputeLedgerEntrySchema = z
  .object({
    kind: z.literal('compute'),
    id: z.string(),
    started_at: z.string(),
    ended_at: z.string().nullable(),
    billed_through_at: z.string(),
    cost: z.number(),
    provider: z.string(),
    state: z.string(),
    compute_seconds: z.number(),
    cpu_cores: z.number(),
    memory_gb: z.number(),
    disk_gb: z.number(),
    gpu_count: z.number(),
  })
  .openapi('SessionCostComputeLedgerEntry');

const SessionCostDetailSchema = SessionCostSummarySchema.extend({
  model_usage: z.array(SessionCostModelUsageSchema),
  ledger_entries: z.array(
    z.discriminatedUnion('kind', [
      SessionCostLlmLedgerEntrySchema,
      SessionCostComputeLedgerEntrySchema,
    ]),
  ),
}).openapi('SessionCostDetail');

const SessionCostListResponseSchema = z
  .object({
    sessions: z.array(SessionCostSummarySchema),
    total: z.number(),
    limit: z.number(),
    offset: z.number(),
    next_offset: z.number().nullable(),
    reconciliation: SessionCostReconciliationSchema,
  })
  .openapi('SessionCostListResponse');

const SessionCostListQuerySchema = z
  .object({
    account_id: z.string().optional(),
    project_id: z.string().optional(),
    owner_id: z.string().optional(),
    from: z.string().optional(),
    to: z.string().optional(),
    sort: z.enum(['total_desc', 'total_asc', 'recent']).optional(),
    limit: z.string().optional(),
    offset: z.string().optional(),
    format: z.enum(['csv']).optional(),
  })
  .openapi('SessionCostListQuery');

const SessionCostDetailQuerySchema = z
  .object({
    account_id: z.string().optional(),
    project_id: z.string().optional(),
  })
  .openapi('SessionCostDetailQuery');

const ProjectCostRowSchema = z
  .object({
    project_id: z.string(),
    project_name: z.string(),
    session_count: z.number(),
    llm_cost: z.number(),
    compute_cost: z.number(),
    total_cost: z.number(),
    last_activity_at: z.string().nullable(),
  })
  .openapi('ProjectCostRow');

const ProjectCostPageSchema = z
  .object({
    projects: z.array(ProjectCostRowSchema),
    total: z.number(),
    limit: z.number(),
    offset: z.number(),
    next_offset: z.number().nullable(),
  })
  .openapi('ProjectCostPage');

// The route's allowed sorts — all four CostSort members. Unlike
// SESSION_COST_SORTS, this includes name_asc: a project rollup has a name to
// sort on, so sortProjectRows never hits its `never`-typed default branch.
// `as const` (not `: readonly CostSort[]`) so the same array satisfies both
// z.enum()'s non-empty-tuple requirement below and parseCostSort()'s
// `readonly CostSort[]` parameter.
const PROJECT_COST_SORTS = ['total_desc', 'total_asc', 'recent', 'name_asc'] as const;

const CostSummaryTotalsSchema = z
  .object({
    llm_cost: z.number(),
    compute_cost: z.number(),
    total_cost: z.number(),
    request_count: z.number(),
    compute_seconds: z.number(),
    session_count: z.number(),
    project_count: z.number(),
  })
  .openapi('CostSummaryTotals');

const CostSeriesPointSchema = z
  .object({
    day: z.string(),
    llm_cost: z.number(),
    compute_cost: z.number(),
    total_cost: z.number(),
  })
  .openapi('CostSeriesPoint');

const CostModelRowSchema = z
  .object({
    provider: z.string(),
    model: z.string(),
    cost: z.number(),
    request_count: z.number(),
  })
  .openapi('CostModelRow');

const CostModelDayPointSchema = z
  .object({
    day: z.string(),
    provider: z.string(),
    model: z.string(),
    cost: z.number(),
  })
  .openapi('CostModelDayPoint');

const CostMemberRowSchema = z
  .object({
    user_id: z.string().nullable().openapi({ description: 'Null for spend no person started (a trigger, an API key, a system task).' }),
    name: z.string().nullable(),
    cost: z.number(),
  })
  .openapi('CostMemberRow');

const CostMemberDayPointSchema = z
  .object({
    day: z.string(),
    user_id: z.string().nullable(),
    cost: z.number(),
  })
  .openapi('CostMemberDayPoint');

const CostSummarySchema = z
  .object({
    totals: CostSummaryTotalsSchema,
    previous: z.object({ total_cost: z.number() }).openapi('CostSummaryPrevious'),
    series: z.array(CostSeriesPointSchema),
    models: z.array(CostModelRowSchema),
    model_series: z
      .array(CostModelDayPointSchema)
      .openapi({ description: 'Daily LLM spend of each model in `models`. Days without spend are omitted.' }),
    members: z
      .array(CostMemberRowSchema)
      .openapi({ description: 'The ten members with the most LLM and compute spend in the window, most first.' }),
    member_series: z
      .array(CostMemberDayPointSchema)
      .openapi({ description: 'Daily LLM and compute spend of each member in `members`. Days without spend are omitted.' }),
  })
  .openapi('CostSummary');

usageApp.openapi(
  createRoute({
    method: 'get',
    path: '/',
    tags: ['router'],
    summary: 'Get account usage rollup',
    description:
      'Aggregates usage_events for the caller’s account over an optional [start,end] window, ' +
      'with an optional breakdown grouped by model, provider, or day.',
    ...auth,
    request: { query: UsageQuerySchema },
    responses: {
      200: json(UsageResponseSchema, 'Usage rollup'),
      ...errors(400, 401),
    },
  }),
  async (c) => {
    let parsed: UsageQueryParams;
    try {
      parsed = parseUsageQuery({
        start: c.req.query('start'),
        end: c.req.query('end'),
        group_by: c.req.query('group_by'),
      });
    } catch (err) {
      if (err instanceof InvalidUsageQueryError) {
        throw new HTTPException(400, { message: err.message });
      }
      throw err;
    }

    const accountId = await resolveAccountWideUsageAccountId(c);

    const conds: SQL[] = [eq(usageEvents.accountId, accountId)];
    if (parsed.start) conds.push(gte(usageEvents.createdAt, parsed.start));
    if (parsed.end) conds.push(lte(usageEvents.createdAt, parsed.end));
    const [totalsRow] = await db
      .select({
        totalInputTokens: sql<number>`coalesce(sum(${usageEvents.inputTokens}), 0)`,
        totalOutputTokens: sql<number>`coalesce(sum(${usageEvents.outputTokens}), 0)`,
        totalCachedTokens: sql<number>`coalesce(sum(${usageEvents.cachedTokens}), 0)`,
        totalCacheWriteTokens: sql<number>`coalesce(sum(${usageEvents.cacheWriteTokens}), 0)`,
        totalCost: sql<number>`coalesce(sum(${usageEvents.costUsd}), 0)::float8`,
        count: sql<number>`count(*)::int`,
      })
      .from(usageEvents)
      .where(and(...conds));

    const data = mapUsageTotals(totalsRow);

    if (!parsed.groupBy) {
      return c.json({ data });
    }

    if (parsed.groupBy === 'day') {
      const rows = await db
        .select({
          day: sql<string>`to_char(date_trunc('day', ${usageEvents.createdAt}), 'YYYY-MM-DD')`,
          inputTokens: sql<number>`coalesce(sum(${usageEvents.inputTokens}), 0)`,
          outputTokens: sql<number>`coalesce(sum(${usageEvents.outputTokens}), 0)`,
          cachedTokens: sql<number>`coalesce(sum(${usageEvents.cachedTokens}), 0)`,
          cacheWriteTokens: sql<number>`coalesce(sum(${usageEvents.cacheWriteTokens}), 0)`,
          cost: sql<number>`coalesce(sum(${usageEvents.costUsd}), 0)::float8`,
          count: sql<number>`count(*)::int`,
        })
        .from(usageEvents)
        .where(and(...conds))
        .groupBy(sql`date_trunc('day', ${usageEvents.createdAt})`)
        .orderBy(sql`date_trunc('day', ${usageEvents.createdAt})`);
      return c.json({ data, breakdown: rows.map(mapUsageBreakdownRow) });
    }

    if (parsed.groupBy === 'model') {
      const rows = await db
        .select({
          provider: usageEvents.provider,
          model: usageEvents.model,
          inputTokens: sql<number>`coalesce(sum(${usageEvents.inputTokens}), 0)`,
          outputTokens: sql<number>`coalesce(sum(${usageEvents.outputTokens}), 0)`,
          cachedTokens: sql<number>`coalesce(sum(${usageEvents.cachedTokens}), 0)`,
          cacheWriteTokens: sql<number>`coalesce(sum(${usageEvents.cacheWriteTokens}), 0)`,
          cost: sql<number>`coalesce(sum(${usageEvents.costUsd}), 0)::float8`,
          count: sql<number>`count(*)::int`,
        })
        .from(usageEvents)
        .where(and(...conds))
        .groupBy(usageEvents.provider, usageEvents.model)
        .orderBy(desc(sql`sum(${usageEvents.costUsd})`));
      return c.json({ data, breakdown: rows.map(mapUsageBreakdownRow) });
    }

    // groupBy === 'provider'
    const rows = await db
      .select({
        provider: usageEvents.provider,
        inputTokens: sql<number>`coalesce(sum(${usageEvents.inputTokens}), 0)`,
        outputTokens: sql<number>`coalesce(sum(${usageEvents.outputTokens}), 0)`,
        cachedTokens: sql<number>`coalesce(sum(${usageEvents.cachedTokens}), 0)`,
        cacheWriteTokens: sql<number>`coalesce(sum(${usageEvents.cacheWriteTokens}), 0)`,
        cost: sql<number>`coalesce(sum(${usageEvents.costUsd}), 0)::float8`,
        count: sql<number>`count(*)::int`,
      })
      .from(usageEvents)
      .where(and(...conds))
      .groupBy(usageEvents.provider)
      .orderBy(desc(sql`sum(${usageEvents.costUsd})`));
    return c.json({ data, breakdown: rows.map(mapUsageBreakdownRow) });
  },
);

usageApp.openapi(
  createRoute({
    method: 'get',
    path: '/session-costs',
    tags: ['usage'],
    summary: 'List session costs for one account',
    description:
      'Lists every project session, including zero-cost sessions, with LLM and billed ' +
      'compute totals over a date window. LLM cost is windowed on request time ' +
      '(created_at); compute cost is windowed on the billing window start (started_at). ' +
      'Bounds are half-open [from, to) and always UTC; an absent from/to defaults to the ' +
      'trailing 30 days. ' +
      '`reconciliation` covers spend the account cannot attribute to any session in the ' +
      'same window: per-session totals attribute LLM cost by session_id, but ' +
      '`reconciliation` attributes it by the nullable gateway_request_logs.project_id, ' +
      'because by definition no session_id match exists. A project-scoped ' +
      'reconciliation figure and the per-session table beside it can therefore ' +
      'legitimately disagree.',
    ...auth,
    request: { query: SessionCostListQuerySchema },
    responses: {
      200: {
        description:
          'Paginated session cost summaries, or (format=csv) the same filtered rows as a ' +
          'CSV attachment capped at CSV_ROW_CAP.',
        content: {
          'application/json': { schema: SessionCostListResponseSchema },
          'text/csv': { schema: z.string() },
        },
      },
      ...errors(400, 401, 403, 429),
    },
  }),
  async (c) => {
    let parsed: {
      window: CostWindow;
      sort: CostSort;
      limit: number;
      offset: number;
    };
    try {
      parsed = {
        window: parseCostWindow({ from: c.req.query('from'), to: c.req.query('to') }),
        sort: parseCostSort(c.req.query('sort'), SESSION_COST_SORTS, 'total_desc'),
        ...parseCostPagination({ limit: c.req.query('limit'), offset: c.req.query('offset') }),
      };
    } catch (error) {
      if (error instanceof InvalidCostQueryError) {
        throw new HTTPException(400, { message: error.message });
      }
      throw error;
    }

    // owner_id is compared with the uuid-typed project_sessions.created_by: a
    // malformed value would fail in Postgres (22P02) and surface as a 500.
    const requestedOwnerId = c.req.query('owner_id') || undefined;
    if (requestedOwnerId && !isUuid(requestedOwnerId)) {
      throw new HTTPException(400, { message: 'owner_id must be a UUID' });
    }

    const { accountId, projectId } = await resolveSessionCostScope(c, c.req.query('project_id') || undefined);
    const ownerId = await sessionCostOwner(c, accountId, requestedOwnerId);

    const csv = c.req.query('format') === 'csv';
    // Same filtered query as the JSON branch (accountId, projectId, ownerId,
    // window, sort) — only limit/offset differ, because a CSV export wants
    // up to CSV_ROW_CAP rows in one shot, not one paginated page of it.
    const page = await withCostReadGuard(() =>
      listSessionCosts({ accountId, projectId, ownerId, ...parsed, ...(csv ? { limit: CSV_ROW_CAP, offset: 0 } : {}) }),
    );

    if (csv) {
      const body = toCsv(
        [
          'session_id',
          'project_name',
          'owner',
          'status',
          'requests',
          'llm_cost_usd',
          'compute_cost_usd',
          'total_cost_usd',
          'last_activity_at',
        ],
        page.sessions.map((row) => [
          row.session_id,
          row.project_name,
          // owner_name is the resolved display label (it already falls back
          // to owner_email when a user has no name set — see
          // resolveSessionOwnerIdentities), so one "owner" column reuses it
          // instead of the route picking its own fallback across
          // owner_name/owner_email/owner_id.
          row.owner_name,
          row.status,
          row.request_count,
          row.llm_cost,
          row.compute_cost,
          row.total_cost,
          row.last_activity_at,
        ]),
      );
      return c.body(body, 200, {
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': 'attachment; filename="kortix-session-costs.csv"',
        'x-kortix-row-cap': String(CSV_ROW_CAP),
      });
    }

    return c.json(page);
  },
);

usageApp.openapi(
  createRoute({
    method: 'get',
    path: '/session-costs/{sessionId}',
    tags: ['usage'],
    summary: 'Get one session cost ledger',
    description:
      'Returns one account-scoped session summary with model usage and LLM/compute ledger entries.',
    ...auth,
    request: {
      params: z.object({ sessionId: z.string().min(1) }),
      query: SessionCostDetailQuerySchema,
    },
    responses: {
      200: json(SessionCostDetailSchema, 'Session cost detail'),
      ...errors(400, 401, 403, 404, 429),
    },
  }),
  async (c) => {
    const { accountId, projectId } = await resolveSessionCostScope(c, c.req.query('project_id') || undefined);
    const detail = await getSessionCostRecord({
      accountId,
      projectId,
      sessionId: c.req.param('sessionId'),
    });
    const owner = await sessionCostOwner(c, accountId, undefined);
    if (!detail || (owner && detail.owner_id !== owner)) {
      throw new HTTPException(404, { message: 'Session not found' });
    }
    return c.json(detail);
  },
);

usageApp.openapi(
  createRoute({
    method: 'get',
    path: '/cost-by-project',
    tags: ['usage'],
    summary: 'Roll up spend by project over a date window',
    description:
      'Groups LLM and billed compute spend by project. LLM is windowed on request time ' +
      '(created_at); compute is windowed on the billing window start (started_at). Bounds ' +
      'are half-open [from, to) and always UTC; an absent from/to defaults to the trailing ' +
      '30 days. A project_id narrows the rollup to that project and needs ' +
      'project.gateway.spend.read on it (project.usage.read for a project token). Paging ' +
      'happens in memory: an account has tens to hundreds of projects, not the tens of ' +
      'thousands a session list can reach.',
    ...auth,
    request: {
      query: z
        .object({
          account_id: z.string().optional(),
          project_id: z.string().optional(),
          member_id: z
            .string()
            .optional()
            .openapi({ description: 'One member (user id): only LLM and compute spend they started. Storage is left out.' }),
          from: z.string().optional(),
          to: z.string().optional(),
          sort: z.enum(PROJECT_COST_SORTS).optional(),
          limit: z.string().optional(),
          offset: z.string().optional(),
          format: z.enum(['csv']).optional(),
        })
        .openapi('ProjectCostQuery'),
    },
    responses: {
      200: {
        description:
          'Project spend rollup, or (format=csv) the same filtered rows as a CSV ' +
          'attachment capped at CSV_ROW_CAP.',
        content: {
          'application/json': { schema: ProjectCostPageSchema },
          'text/csv': { schema: z.string() },
        },
      },
      ...errors(400, 401, 403, 429),
    },
  }),
  async (c) => {
    let accountId: string;
    let projectId: string | undefined;
    let window: CostWindow;
    let memberId: string | undefined;
    let sort: CostSort;
    let limit: number;
    let offset: number;
    try {
      // accountId resolves FIRST, exactly as it did before format=csv existed
      // — resolveScopedAccountId can throw HTTPException(403), which this
      // catch block does not intercept (it only maps InvalidCostQueryError to
      // 400) and lets propagate as-is. Parsing window/sort/pagination first
      // would let an invalid window on a request the caller cannot access
      // surface as 400 instead of 403 — telling an unauthorized caller which
      // of their parameters was malformed. Authorization must be decided
      // before input validation, not after.
      // A project token names its own project; any other caller may name one
      // with `project_id`, checked exactly as /session-costs checks it.
      ({ accountId, projectId } = await resolveSessionCostScope(c, c.req.query('project_id') || undefined));
      window = parseCostWindow({ from: c.req.query('from'), to: c.req.query('to') });
      memberId = parseMemberId(c.req.query('member_id'));
      sort = parseCostSort(c.req.query('sort'), PROJECT_COST_SORTS, 'total_desc');
      ({ limit, offset } = parseCostPagination({
        limit: c.req.query('limit'),
        offset: c.req.query('offset'),
      }));
    } catch (error) {
      if (error instanceof InvalidCostQueryError) {
        throw new HTTPException(400, { message: error.message });
      }
      throw error;
    }

    // billing.read shows the account's spend, not every project's name: a
    // caller sees the rows of the projects they can read (owners and admins:
    // all of them). A named project was already checked above.
    const accessible = projectId
      ? null
      : await listAccessible(await actorOf(c, accountId), PROJECT_ACTIONS.PROJECT_READ, 'project');
    const visibleProjectIds =
      !accessible || accessible.mode === 'all'
        ? undefined
        : accessible.mode === 'allow_only' ? accessible.allowed : new Set<string>();

    const csv = c.req.query('format') === 'csv';
    // Same filtered query as the JSON branch (accountId, window, sort) —
    // only limit/offset differ, because a CSV export wants up to
    // CSV_ROW_CAP rows in one shot, not one paginated page of it.
    const page = await withCostReadGuard(() =>
      listCostByProject({ accountId, projectId, visibleProjectIds, memberId, window, sort, limit: csv ? CSV_ROW_CAP : limit, offset: csv ? 0 : offset }),
    );

    if (csv) {
      const body = toCsv(
        [
          'project_id',
          'project_name',
          'sessions',
          'llm_cost_usd',
          'compute_cost_usd',
          'total_cost_usd',
          'last_activity_at',
        ],
        page.projects.map((row) => [
          row.project_id,
          row.project_name,
          row.session_count,
          row.llm_cost,
          row.compute_cost,
          row.total_cost,
          row.last_activity_at,
        ]),
      );
      return c.body(body, 200, {
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': 'attachment; filename="kortix-cost-by-project.csv"',
        'x-kortix-row-cap': String(CSV_ROW_CAP),
      });
    }

    return c.json(page);
  },
);

usageApp.openapi(
  createRoute({
    method: 'get',
    path: '/cost-summary',
    tags: ['usage'],
    summary: 'Spend totals, daily series and model breakdown over a date window',
    description:
      'Scoped to the account, or to one project or session when project_id / session_id is ' +
      'supplied. LLM is windowed on request time (created_at); compute is windowed on the ' +
      'billing window start (started_at), never last_billed_at. Bounds are half-open ' +
      '[from, to) and always UTC; an absent from/to defaults to the trailing 30 days. Day ' +
      'buckets in `series` are UTC and gap days are zero-filled, never omitted. `previous` ' +
      'covers the equally long window immediately before [from, to). The account-scoped ' +
      '(no project_id / session_id) `totals.total_cost` covers ALL account spend in the ' +
      'window, including compute cost not attributable to any project.',
    ...auth,
    request: {
      query: z
        .object({
          account_id: z.string().optional(),
          project_id: z.string().optional(),
          session_id: z.string().optional(),
          member_id: z
            .string()
            .optional()
            .openapi({ description: 'One member (user id): only LLM and compute spend they started. Storage is left out.' }),
          from: z.string().optional(),
          to: z.string().optional(),
        })
        .openapi('CostSummaryQuery'),
    },
    responses: { 200: json(CostSummarySchema, 'Cost summary'), ...errors(400, 401, 403, 404, 429) },
  }),
  async (c) => {
    try {
      const { accountId, projectId } = await resolveSessionCostScope(c, c.req.query('project_id') || undefined);
      const sessionId = c.req.query('session_id') || undefined;
      if (c.get('tokenProjectId') && sessionId) {
        throw new HTTPException(403, {
          message: 'A workspace-bound token cannot query an arbitrary session',
        });
      }
      if (sessionId) {
        // The same owner rule as /session-costs/{sessionId}: a caller who may
        // read only their own session costs gets 404 for anyone else's session.
        const owner = await sessionCostOwner(c, accountId, undefined);
        const session = owner ? await findSessionCostOwner({ accountId, sessionId }) : undefined;
        if (owner && session?.ownerId !== owner) {
          throw new HTTPException(404, { message: 'Session not found' });
        }
      }
      const window = parseCostWindow({ from: c.req.query('from'), to: c.req.query('to') });
      const memberId = parseMemberId(c.req.query('member_id'));
      const summary = await withCostReadGuard(() =>
        getCostSummary({ accountId, projectId, sessionId, memberId, window }),
      );
      return c.json(await withMemberNames(summary, accountId));
    } catch (error) {
      if (error instanceof InvalidCostQueryError) {
        throw new HTTPException(400, { message: error.message });
      }
      throw error;
    }
  },
);

/** `member_id`, when given, must be a user id (a uuid). */
function parseMemberId(value: string | undefined): string | undefined {
  if (!value) return undefined;
  if (!isUuid(value)) throw new InvalidCostQueryError('member_id must be a user id');
  return value;
}

/** Names the summary's members: display name, else email, else null. */
async function withMemberNames(summary: CostSummary, accountId: string): Promise<CostSummary> {
  const ids = summary.members.flatMap((row) => (row.user_id ? [row.user_id] : []));
  if (ids.length === 0) return summary;
  const identities = await resolveSessionOwnerIdentities(ids, accountId);
  return {
    ...summary,
    members: summary.members.map((row) => {
      const identity = row.user_id ? identities.get(row.user_id) : undefined;
      return { ...row, name: identity?.name ?? identity?.email ?? null };
    }),
  };
}

export { usageApp };
