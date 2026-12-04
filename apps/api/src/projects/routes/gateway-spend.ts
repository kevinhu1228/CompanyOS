import { llmValueFields, llmValueBasis } from '../../shared/llm-value';
import { and, eq, sql } from 'drizzle-orm';
import { createRoute, z } from '@hono/zod-openapi';
import { gatewayBudgets, gatewayRequestLogs } from '@kortix/db';
import { db } from '../../shared/db';
import { budgetSpends, monthToDateGatewaySpend } from '../../llm-gateway/budgets';
import { groupRows, groupsForMemberRows } from '../../iam/group-read';
import { actorOf, type Actor } from '../../iam/actor';
import { visibleDirectory } from '../../iam/directory-visibility';
import { auth, errors, json } from '../../openapi';
import { PROJECT_ACTIONS } from '../../iam/actions';
import {
  assertProjectCapability,
  loadProjectForUser,
  lookupEmailsByUserIds,
  projectCapabilityAllowed,
} from '../lib/access';
import { projectsApp } from '../lib/app';
import { gatewaySeriesRows } from '../lib/gateway-series';
import { projectReadView } from '../lib/project-read-view';
import {
  InvalidGatewayUsageQueryError,
  parseGatewayUsageQuery,
} from '../../shared/gateway-usage-query';
import { runGatewayUsageQuery } from '../../shared/gateway-usage-run';
import { listProjectGatewaySessionSpend, listProjectGatewaySourceSpend } from '../../shared/session-costs';
import { projectSpendByModel } from '../lib/session-model-usage';
import {
  kortixBilledSpendSql,
  providerBilledSpendSql,
  totalSpendSql,
} from '../../shared/llm-spend';
import { workspaceIdParam } from '../../shared/route-params';

/**
 * The account groups a budget manager may see and cap: every group with the
 * account's `group.read`, else only their own (iam/directory-visibility.ts).
 */
async function cappableGroups(actor: Actor, userId: string) {
  const { groupIds } = await visibleDirectory(actor);
  return groupIds === null ? groupRows({ accountId: actor.accountId }) : groupsForMemberRows(actor.accountId, userId);
}

export function registerGatewaySpendRoutes(): void {
  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/gateway/overview',
      tags: ['gateway'],
      summary: 'Get LLM gateway usage overview',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string() }),
        query: z.object({ days: z.string().refine((value) => Number.isInteger(Number(value))).optional() }),
      },
      responses: { 200: json(z.any(), 'Gateway usage overview'), ...errors(404) },
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      const loaded = await loadProjectForUser(c, projectId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      await assertProjectCapability(
        c,
        loaded.userId,
        loaded.row.accountId,
        projectId,
        PROJECT_ACTIONS.PROJECT_GATEWAY_SPEND_READ,
      );

      const days = Math.min(Math.max(Number(c.req.query('days')) || 30, 1), 365);
      const [agg] = await db
        .select({
          ...llmValueFields,
          requests: sql<number>`count(*)::int`,
          errors: sql<number>`count(*) filter (where not ok)::int`,
          totalCost: totalSpendSql,
          kortixCost: kortixBilledSpendSql,
          providerCost: providerBilledSpendSql,
          inputTokens: sql<string>`coalesce(sum(input_tokens), 0)`,
          outputTokens: sql<string>`coalesce(sum(output_tokens), 0)`,
        })
        .from(gatewayRequestLogs)
        .where(
          and(
            eq(gatewayRequestLogs.projectId, projectId),
            sql`${gatewayRequestLogs.createdAt} >= now() - make_interval(days => ${days})`,
          ),
        );

      return c.json({
        window_days: days,
        valuation: llmValueBasis,
        estimated_usage_value: agg?.estimated_usage_value ?? null,
        priced_requests: agg?.priced_requests ?? 0,
        unpriced_requests: agg?.unpriced_requests ?? 0,
        requests: agg?.requests ?? 0,
        errors: agg?.errors ?? 0,
        total_cost: agg?.totalCost ?? 0,
        kortix_cost: agg?.kortixCost ?? 0,
        provider_cost: agg?.providerCost ?? 0,
        input_tokens: Number(agg?.inputTokens ?? 0),
        output_tokens: Number(agg?.outputTokens ?? 0),
      });
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/gateway/series',
      tags: ['gateway'],
      summary: 'Get LLM gateway usage time series',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string() }),
        query: z.object({ days: z.string().refine((value) => Number.isInteger(Number(value))).optional() }),
      },
      responses: { 200: json(z.any(), 'Gateway daily usage series'), ...errors(404) },
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      const loaded = await loadProjectForUser(c, projectId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      await assertProjectCapability(
        c,
        loaded.userId,
        loaded.row.accountId,
        projectId,
        PROJECT_ACTIONS.PROJECT_GATEWAY_SPEND_READ,
      );

      const days = Math.min(Math.max(Number(c.req.query('days')) || 30, 1), 365);
      const rows = await gatewaySeriesRows(projectId, days);

      const byDay = new Map(rows.map((r) => [r.day, r]));
      const series: {
        day: string;
        estimated_usage_value: number | null;
        priced_requests: number;
        unpriced_requests: number;
        requests: number;
        errors: number;
        cost: number;
        kortix_cost: number;
        provider_cost: number;
        input_tokens: number;
        output_tokens: number;
        p50: number;
        p95: number;
        p99: number;
      }[] = [];
      for (let i = days - 1; i >= 0; i--) {
        const d = new Date(Date.now() - i * 86_400_000);
        const key = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
        const r = byDay.get(key);
        series.push({
          day: key,
          estimated_usage_value: r?.estimated_usage_value ?? null,
          priced_requests: r?.priced_requests ?? 0,
          unpriced_requests: r?.unpriced_requests ?? 0,
          requests: r?.requests ?? 0,
          errors: r?.errors ?? 0,
          cost: r?.cost ?? 0,
          kortix_cost: r?.kortixCost ?? 0,
          provider_cost: r?.providerCost ?? 0,
          input_tokens: Number(r?.inputTokens ?? 0),
          output_tokens: Number(r?.outputTokens ?? 0),
          p50: r?.p50 ?? 0,
          p95: r?.p95 ?? 0,
          p99: r?.p99 ?? 0,
        });
      }
      return c.json({ window_days: days, series });
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/gateway/sessions',
      tags: ['gateway'],
      summary: 'List LLM gateway usage per session',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string() }),
        query: z.object({ days: z.string().refine((value) => Number.isInteger(Number(value))).optional() }),
      },
      responses: { 200: json(z.any(), 'Gateway spend by session'), ...errors(404) },
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      const loaded = await loadProjectForUser(c, projectId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      await assertProjectCapability(
        c,
        loaded.userId,
        loaded.row.accountId,
        projectId,
        PROJECT_ACTIONS.PROJECT_GATEWAY_SPEND_READ,
      );

      const days = Math.min(Math.max(Number(c.req.query('days')) || 30, 1), 365);
      const view = await projectReadView(c, loaded);
      return c.json(
        await listProjectGatewaySessionSpend({
          accountId: loaded.row.accountId,
          projectId,
          days,
          sessionsVisibleTo: (column) => view.where(column),
        }),
      );
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/gateway/sources',
      tags: ['gateway'],
      summary: 'List LLM gateway spend by source (trigger, member, channel, API)',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string() }),
        query: z.object({ hours: z.string().optional() }),
      },
      responses: { 200: json(z.any(), 'Gateway spend by source'), ...errors(404) },
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      const loaded = await loadProjectForUser(c, projectId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      await assertProjectCapability(
        c,
        loaded.userId,
        loaded.row.accountId,
        projectId,
        PROJECT_ACTIONS.PROJECT_GATEWAY_SPEND_READ,
      );

      return c.json(
        await listProjectGatewaySourceSpend({
          accountId: loaded.row.accountId,
          projectId,
          hours: Number(c.req.query('hours')) || 24,
        }),
      );
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/gateway/breakdown',
      tags: ['gateway'],
      summary: 'Get LLM gateway usage breakdown',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string() }),
        query: z.object({ days: z.string().refine((value) => Number.isInteger(Number(value))).optional() }),
      },
      responses: { 200: json(z.any(), 'Gateway usage by model'), ...errors(404) },
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      const loaded = await loadProjectForUser(c, projectId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      await assertProjectCapability(
        c,
        loaded.userId,
        loaded.row.accountId,
        projectId,
        PROJECT_ACTIONS.PROJECT_GATEWAY_SPEND_READ,
      );

      const days = Math.min(Math.max(Number(c.req.query('days')) || 30, 1), 365);
      return c.json({ window_days: days, models: await projectSpendByModel(projectId, days) });
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/gateway/usage',
      tags: ['gateway'],
      summary: 'Cross-session gateway spend + token usage, grouped and paginated',
      description:
        'Aggregates EVERY matching gateway ledger row (no row ceiling) over an ' +
        'absolute (since/until) or rolling (days) window, grouped by any subset ' +
        'of model/agent/source/session/day. Paid wallet spend, BYOK provider ' +
        'spend, total, tokens and the list-price usage ESTIMATE are separate ' +
        'fields. The returned GROUPS are keyset-paginated via next_cursor.',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string() }),
        query: z.object({
          since: z.string().optional(),
          until: z.string().optional(),
          days: z.string().optional(),
          group_by: z.string().optional(),
          limit: z.string().optional(),
          cursor: z.string().optional(),
        }),
      },
      responses: {
        200: json(z.any(), 'Grouped gateway usage page'),
        400: json(z.object({ error: z.string() }), 'Invalid query'),
        ...errors(404),
      },
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      const loaded = await loadProjectForUser(c, projectId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      await assertProjectCapability(
        c,
        loaded.userId,
        loaded.row.accountId,
        projectId,
        PROJECT_ACTIONS.PROJECT_GATEWAY_SPEND_READ,
      );

      let query;
      try {
        query = parseGatewayUsageQuery({
          since: c.req.query('since'),
          until: c.req.query('until'),
          days: c.req.query('days'),
          group_by: c.req.query('group_by'),
          limit: c.req.query('limit'),
          cursor: c.req.query('cursor'),
        });
      } catch (err) {
        if (err instanceof InvalidGatewayUsageQueryError) {
          return c.json({ error: err.message }, 400);
        }
        throw err;
      }

      // A session id leaves the aggregate only for sessions this caller may
      // read (the per-session route's rule); model/agent/source/day stay
      // project-wide like overview/breakdown/sources.
      const view = await projectReadView(c, loaded);
      const result = await runGatewayUsageQuery({
        accountId: loaded.row.accountId,
        projectId,
        query,
        visibility: { sessionFilter: view.where(gatewayRequestLogs.sessionId) },
      });
      return c.json(result, 200);
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/gateway/budgets',
      tags: ['gateway'],
      summary: 'List LLM gateway budgets',
      ...auth,
      request: { params: z.object({ workspaceId: z.string() }) },
      responses: { 200: json(z.any(), 'Gateway budgets + per-member spend'), ...errors(404) },
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      const loaded = await loadProjectForUser(c, projectId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      await assertProjectCapability(
        c,
        loaded.userId,
        loaded.row.accountId,
        projectId,
        PROJECT_ACTIONS.PROJECT_GATEWAY_SPEND_READ,
      );

      const now = new Date();
      // A non-manager reads the project budget, the agent budgets, their own
      // member budget, the budgets of their own groups and their own spend
      // row, never another member's id, email or spend, nor another group.
      const { full } = await projectReadView(c, loaded);
      const groups = full
        ? await cappableGroups(await actorOf(c, loaded.row.accountId), loaded.userId)
        : await groupsForMemberRows(loaded.row.accountId, loaded.userId);
      const groupNames = new Map(groups.map((g) => [g.groupId, g.name]));
      const rows = await db
        .select()
        .from(gatewayBudgets)
        .where(
          and(
            eq(gatewayBudgets.projectId, projectId),
            full
              ? undefined
              : sql`(${gatewayBudgets.subjectUserId} is null or ${gatewayBudgets.subjectUserId} = ${loaded.userId})`,
          ),
        );
      const budgets = rows.filter((b) => b.scope !== 'group' || (!!b.subjectGroupId && groupNames.has(b.subjectGroupId)));

      const { project: projectSpend, members: memberRows } = await monthToDateGatewaySpend(
        projectId,
        full ? null : loaded.userId,
        now,
      );

      // The gate's own measure of each budget, in one statement (KRTX-1725).
      const spends = await budgetSpends(projectId, budgets, now);

      // A member budget's member can have no spend this month, so no row in
      // `members`: resolve the budget subjects' emails too.
      const emails = await lookupEmailsByUserIds(
        [...memberRows.map((r) => r.userId), ...budgets.map((b) => b.subjectUserId)].filter(
          (v): v is string => !!v,
        ),
      );

      return c.json({
        // Month-to-date, whatever the budgets' periods. A meter reads its own
        // budget's `spent_usd`.
        project_spend: projectSpend,
        budgets: budgets.map((b, i) => ({
          budget_id: b.budgetId,
          scope: b.scope,
          subject_user_id: b.subjectUserId,
          subject_email: b.subjectUserId ? (emails.get(b.subjectUserId) ?? null) : null,
          subject_agent_name: b.subjectAgentName,
          subject_group_id: b.subjectGroupId,
          subject_group_name: b.subjectGroupId ? (groupNames.get(b.subjectGroupId) ?? null) : null,
          limit_usd: Number(b.limitUsd),
          period: b.period,
          action: b.action,
          spent_usd: spends[i]!.spentUsd,
          period_start: spends[i]!.periodStart.toISOString(),
          resets_at: spends[i]!.resetsAt.toISOString(),
        })),
        members: memberRows.map((r) => ({
          user_id: r.userId,
          email: r.userId ? (emails.get(r.userId) ?? null) : null,
          requests: r.requests,
          cost: r.cost,
          tokens: r.tokens,
        })),
        // The account's groups a manager can cap; empty for anyone else.
        groups: full ? groups.map((g) => ({ group_id: g.groupId, name: g.name })) : [],
      });
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'put',
      path: '/{workspaceId}/gateway/budgets',
      tags: ['gateway'],
      summary: 'Set an LLM gateway budget',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string() }),
        body: {
          content: {
            'application/json': {
              schema: z.object({
                scope: z.enum(['project', 'member', 'agent', 'group']),
                subject_user_id: z.string().nullable().optional(),
                /** scope 'agent': the agent whose sessions the budget caps. */
                subject_agent_name: z.string().trim().min(1).max(128).nullable().optional(),
                /** scope 'group': an account group of this project's account. */
                subject_group_id: z.string().uuid().nullable().optional(),
                limit_usd: z.number().positive(),
                period: z.enum(['day', 'week', 'month']).optional(),
                action: z.enum(['block', 'warn']).optional(),
              }),
            },
          },
        },
      },
      responses: { 200: json(z.any(), 'Budget upserted'), ...errors(400, 403, 404) },
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      const loaded = await loadProjectForUser(c, projectId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      if (!(await projectCapabilityAllowed(
        c,
        loaded.userId,
        loaded.row.accountId,
        projectId,
        PROJECT_ACTIONS.PROJECT_GATEWAY_BUDGET_SET,
      ))) {
        return c.json({ error: 'You do not have permission to set budgets' }, 403);
      }

      const body = c.req.valid('json');
      const scope = body.scope;
      const subjectUserId = scope === 'member' ? (body.subject_user_id ?? null) : null;
      const subjectAgentName = scope === 'agent' ? (body.subject_agent_name ?? null) : null;
      const subjectGroupId = scope === 'group' ? (body.subject_group_id ?? null) : null;
      if (scope === 'member' && !subjectUserId) {
        return c.json({ error: 'subject_user_id is required for a member budget' }, 400);
      }
      if (scope === 'agent' && !subjectAgentName) {
        return c.json({ error: 'subject_agent_name is required for an agent budget' }, 400);
      }
      if (scope === 'group') {
        if (!subjectGroupId) return c.json({ error: 'subject_group_id is required for a group budget' }, 400);
        const groups = await cappableGroups(await actorOf(c, loaded.row.accountId), loaded.userId);
        if (!groups.some((g) => g.groupId === subjectGroupId)) return c.json({ error: "subject_group_id is not a group of this project's account" }, 400);
      }
      const period = body.period ?? 'month';
      const action = body.action ?? 'block';
      const limit = String(body.limit_usd);

      const existing = await db
        .select({ id: gatewayBudgets.budgetId })
        .from(gatewayBudgets)
        .where(
          and(
            eq(gatewayBudgets.projectId, projectId),
            eq(gatewayBudgets.scope, scope),
            subjectUserId
              ? eq(gatewayBudgets.subjectUserId, subjectUserId)
              : sql`${gatewayBudgets.subjectUserId} is null`,
            subjectAgentName ? eq(gatewayBudgets.subjectAgentName, subjectAgentName) : undefined,
            subjectGroupId ? eq(gatewayBudgets.subjectGroupId, subjectGroupId) : undefined,
          ),
        )
        .limit(1);

      if (existing[0]) {
        await db
          .update(gatewayBudgets)
          .set({ limitUsd: limit, period, action, updatedAt: new Date() })
          .where(eq(gatewayBudgets.budgetId, existing[0].id));
      } else {
        await db.insert(gatewayBudgets).values({
          projectId,
          scope,
          subjectUserId,
          subjectAgentName,
          subjectGroupId,
          limitUsd: limit,
          period,
          action,
          createdBy: c.get('userId'),
        });
      }
      return c.json({ ok: true });
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'delete',
      path: '/{workspaceId}/gateway/budgets/{budgetId}',
      tags: ['gateway'],
      summary: 'Delete an LLM gateway budget',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string(), budgetId: z.string().uuid() }),
      },
      responses: { 200: json(z.any(), 'Budget removed'), ...errors(403, 404) },
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      const budgetId = c.req.param('budgetId');
      const loaded = await loadProjectForUser(c, projectId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      if (!(await projectCapabilityAllowed(
        c,
        loaded.userId,
        loaded.row.accountId,
        projectId,
        PROJECT_ACTIONS.PROJECT_GATEWAY_BUDGET_SET,
      ))) {
        return c.json({ error: 'You do not have permission to set budgets' }, 403);
      }
      await db
        .delete(gatewayBudgets)
        .where(and(eq(gatewayBudgets.budgetId, budgetId), eq(gatewayBudgets.projectId, projectId)));
      return c.json({ ok: true });
    },
  );
}
