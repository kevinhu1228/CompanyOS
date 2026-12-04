import { afterEach, beforeEach, describe, expect, mock, setSystemTime, test } from 'bun:test';
import { gatewayBudgets, gatewayRequestLogs, gatewaySpendDaily, projectSessions } from '@kortix/db';
import type { AuthedPrincipal } from '@kortix/llm-gateway';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

/**
 * BILLING-CORRECTNESS: checkBudget (the function gating every gateway
 * request's project/member spend cap) had zero unit tests, and its DB query
 * hard-filtered to `action = 'block'` — a 'warn' budget (a real, persisted,
 * API-creatable option) was fetched nowhere and did nothing at all. This file
 * covers: block vs warn (warn never blocks but IS reported), project vs
 * member scope, and the multi-budget mix. Period rollover is NOT covered here
 * — spend is a mocked constant per test, not a live time-bucketed query. The
 * day/week/month boundaries run against real Postgres in
 * integration-gateway-budget-meters-http.test.ts.
 */

// One FIFO queue per (projectId, subjectUserId, period) key, in the exact
// call order budgetSpends issues them in checkBudget's budget loop — avoids
// needing to introspect drizzle's `where` condition object, since the mock
// below never inspects it.
let spendQueue: number[] = [];
// The rendered SQL of the money expression each spend query selected, so a
// test can assert WHICH cost the budget gate is actually measuring — not just
// that it issued a query. See the total-spend test at the bottom.
let spendExpressions: string[] = [];
// True: a day of the window is still pending, so budgetSpends falls back from
// gateway_spend_daily to the log SUM. False: the running total answers alone.
let pendingDay = true;
// The table of every spend statement issued, in order.
let spendStatements: string[] = [];
let budgetRows: Array<{
  budgetId?: string;
  scope: 'project' | 'member' | 'agent' | 'group';
  subjectUserId: string | null;
  subjectAgentName?: string | null;
  subjectGroupId?: string | null;
  limitUsd: string;
  period: 'day' | 'week' | 'month';
  action: 'block' | 'warn';
}> = [];

// The agent each session runs now, and the account groups of the principal's user.
let sessionAgents: Record<string, string> = {};
let userGroups: Array<{ groupId: string; name: string }> = [];
// The current members of each group.
let groupMembers: Record<string, string[]> = {};
let subjectReads: string[] = [];

mock.module('../iam/group-read', () => ({
  groupsForMemberRows: async () => {
    subjectReads.push('groups');
    return userGroups;
  },
  groupMemberRows: async (groupIds: string[]) =>
    groupIds.flatMap((groupId) => (groupMembers[groupId] ?? []).map((userId) => ({ groupId, userId }))),
}));

mock.module('../shared/db', () => ({
  db: {
    select: (fields?: Record<string, unknown>) => ({
      from: (table: unknown) => ({
        // The real SQL of both paths runs against PostgreSQL in
        // llm-gateway/gateway-spend-daily.integration.test.ts.
        where: async () => {
          if (table === gatewayBudgets) return budgetRows;
          if (table === projectSessions) {
            subjectReads.push('session');
            return Object.entries(sessionAgents).map(([sessionId, agentName]) => ({ sessionId, agentName }));
          }
          if (table !== gatewaySpendDaily && table !== gatewayRequestLogs) {
            throw new Error('unexpected table in mocked db.select().from()');
          }
          spendStatements.push(table === gatewaySpendDaily ? 'daily' : 'logs');
          if (table === gatewaySpendDaily && pendingDay) return [{ pending: true }];
          // One statement for every budget: one `b<i>` field per budget, in order.
          const row: Record<string, unknown> = { pending: false };
          for (const [key, expression] of Object.entries(fields ?? {})) {
            if (!/^b\d+$/.test(key)) continue;
            if (table === gatewayRequestLogs) spendExpressions.push(new PgDialect().sqlToQuery(expression as SQL).sql);
            row[key] = spendQueue.length ? spendQueue.shift()! : 0;
          }
          return [row];
        },
      }),
    }),
  },
}));

const { checkBudget, releaseBudgetReservation, __resetBudgetReservationsForTests, __inFlightSizeForTests } = await import(
  '../llm-gateway/budgets'
);

function principal(overrides: Partial<AuthedPrincipal> = {}): AuthedPrincipal {
  return {
    userId: 'user-1',
    accountId: 'acct-1',
    projectId: 'project-1',
    ...overrides,
  };
}

describe('checkBudget', () => {
  beforeEach(() => {
    spendQueue = [];
    spendExpressions = [];
    spendStatements = [];
    pendingDay = true;
    budgetRows = [];
    __resetBudgetReservationsForTests();
  });

  test('no project on the principal → never queries, never exceeded', async () => {
    const result = await checkBudget(principal({ projectId: undefined }));
    expect(result).toEqual({ exceeded: false });
  });

  test('no budgets configured for the project → not exceeded', async () => {
    budgetRows = [];
    const result = await checkBudget(principal());
    expect(result.exceeded).toBe(false);
    expect(result.warnings).toBeUndefined();
  });

  describe('action = "block"', () => {
    test('a refused check rolls back the reservations it took for the budgets it admitted', async () => {
      // The member budget admits (0.6 < 1) and reserves $0.50; the project
      // budget then refuses. Nothing of this check may stay reserved.
      budgetRows = [
        { scope: 'member', subjectUserId: 'user-1', limitUsd: '1', period: 'day', action: 'block' },
        { scope: 'project', subjectUserId: null, limitUsd: '1', period: 'day', action: 'block' },
      ];
      spendQueue = [0.6, 1];
      expect((await checkBudget(principal())).exceeded).toBe(true);

      // With a leaked member reservation the next check reads 0.6 + 0.5 ≥ 1 and refuses.
      budgetRows = [
        { scope: 'member', subjectUserId: 'user-1', limitUsd: '1', period: 'day', action: 'block' },
      ];
      spendQueue = [0.6];
      expect((await checkBudget(principal())).exceeded).toBe(false);
    });

    test('spend under the limit → not exceeded', async () => {
      budgetRows = [
        { scope: 'project', subjectUserId: null, limitUsd: '50', period: 'day', action: 'block' },
      ];
      spendQueue = [10];
      const result = await checkBudget(principal());
      expect(result.exceeded).toBe(false);
    });

    test('spend at or over the limit → exceeded, with a human message', async () => {
      budgetRows = [
        { scope: 'project', subjectUserId: null, limitUsd: '50', period: 'day', action: 'block' },
      ];
      spendQueue = [50];
      const result = await checkBudget(principal());
      expect(result.exceeded).toBe(true);
      expect(result.message).toContain('5,000 credits/day');
      expect(result.message).toContain("project's");
    });

    test('member-scope budget only applies to the matching member', async () => {
      budgetRows = [
        {
          scope: 'member',
          subjectUserId: 'user-1',
          limitUsd: '10',
          period: 'month',
          action: 'block',
        },
      ];
      spendQueue = [12];
      const mine = await checkBudget(principal({ userId: 'user-1' }));
      expect(mine.exceeded).toBe(true);
      expect(mine.message).toContain('Your');

      // A different member's budget row must be skipped entirely for THIS
      // caller — no spend query issued for it at all.
      spendQueue = [];
      const someoneElse = await checkBudget(principal({ userId: 'user-2' }));
      expect(someoneElse.exceeded).toBe(false);
    });

    test('the FIRST exceeded block budget short-circuits — later rows are not evaluated', async () => {
      budgetRows = [
        { scope: 'project', subjectUserId: null, limitUsd: '10', period: 'day', action: 'block' },
        { scope: 'project', subjectUserId: null, limitUsd: '100', period: 'month', action: 'block' },
      ];
      spendQueue = [10, 0];
      const result = await checkBudget(principal());
      expect(result.exceeded).toBe(true);
      expect(result.message).toContain('1,000 credits/day');
      expect(spendStatements).toHaveLength(2); // one daily-total probe + one log SUM for both budgets
    });
  });

  describe('action = "warn" — the fixed silent no-op', () => {
    test('a warn budget over its limit is reported in `warnings`, never blocks', async () => {
      budgetRows = [
        { scope: 'project', subjectUserId: null, limitUsd: '50', period: 'day', action: 'warn' },
      ];
      spendQueue = [75];
      const result = await checkBudget(principal(), 'warn');
      expect(result.exceeded).toBe(false);
      expect(result.warnings).toBeDefined();
      expect(result.warnings).toHaveLength(1);
      expect(result.warnings![0]).toContain('5,000 credits/day');
    });

    test('a warn budget under its limit produces no warning', async () => {
      budgetRows = [
        { scope: 'project', subjectUserId: null, limitUsd: '50', period: 'day', action: 'warn' },
      ];
      spendQueue = [10];
      const result = await checkBudget(principal(), 'warn');
      expect(result.exceeded).toBe(false);
      expect(result.warnings).toBeUndefined();
    });

    test('member-scope warn budget is scoped like a block budget (only the matching member sees it)', async () => {
      budgetRows = [
        {
          scope: 'member',
          subjectUserId: 'user-1',
          limitUsd: '5',
          period: 'week',
          action: 'warn',
        },
      ];
      spendQueue = [9];
      const mine = await checkBudget(principal({ userId: 'user-1' }), 'warn');
      expect(mine.warnings).toHaveLength(1);

      spendQueue = [];
      const someoneElse = await checkBudget(principal({ userId: 'user-2' }), 'warn');
      expect(someoneElse.warnings).toBeUndefined();
    });
  });

  describe('mixed block + warn budgets on the same project', () => {
    test('admission evaluates only block budgets: a warn budget costs no spend query', async () => {
      budgetRows = [
        { scope: 'project', subjectUserId: null, limitUsd: '10', period: 'day', action: 'warn' },
        { scope: 'project', subjectUserId: null, limitUsd: '20', period: 'month', action: 'block' },
      ];
      spendQueue = [25];
      const result = await checkBudget(principal());
      expect(result.exceeded).toBe(true);
      expect(result.warnings).toBeUndefined();
      expect(spendExpressions).toHaveLength(1);
    });

    test('a warn-only project issues no spend query at admission', async () => {
      budgetRows = [
        { scope: 'project', subjectUserId: null, limitUsd: '10', period: 'day', action: 'warn' },
      ];
      spendQueue = [15];
      expect(await checkBudget(principal())).toEqual({ exceeded: false, reservationId: expect.any(String) });
      expect(spendExpressions).toHaveLength(0);
    });

    test('settlement evaluates only warn budgets: never blocks, never reserves', async () => {
      budgetRows = [
        { scope: 'project', subjectUserId: null, limitUsd: '10', period: 'day', action: 'warn' },
        { scope: 'project', subjectUserId: null, limitUsd: '20', period: 'month', action: 'block' },
      ];
      budgetRows[0]!.budgetId = 'warn-1';
      budgetRows[1]!.budgetId = 'block-1';
      spendQueue = [15, 25];
      const result = await checkBudget(principal(), 'warn');
      expect(result.exceeded).toBe(false);
      expect(result.warnings).toHaveLength(1);
      expect(result.crossings?.map((c) => c.action)).toEqual(['warn']);
      expect(spendExpressions).toHaveLength(1);
    });

    test('two separate warn budgets both exceeded are both reported', async () => {
      budgetRows = [
        { scope: 'project', subjectUserId: null, limitUsd: '10', period: 'day', action: 'warn' },
        { scope: 'project', subjectUserId: null, limitUsd: '50', period: 'month', action: 'warn' },
      ];
      spendQueue = [15, 60];
      const result = await checkBudget(principal(), 'warn');
      expect(result.exceeded).toBe(false);
      expect(result.warnings).toHaveLength(2);
    });
  });

  describe('in-flight admission reservation (BILLING-CORRECTNESS: concurrent check-then-act race)', () => {
    // Every concurrent checkBudget call under test reads the SAME `spent`
    // value from gatewayRequestLogs (nothing has settled yet — that's the
    // whole bug) but each call still gets its own budgetSpends query, so we
    // queue that constant value once per call.
    test('N concurrent admissions against a nearly-full block budget are bounded, not all admitted', async () => {
      budgetRows = [
        { scope: 'project', subjectUserId: null, limitUsd: '5', period: 'day', action: 'block' },
      ];
      const STALE_SPEND = 4.9; // $0.10 of headroom under the $5 cap
      const CONCURRENCY = 20;
      spendQueue = Array(CONCURRENCY).fill(STALE_SPEND);

      const results = await Promise.all(
        Array.from({ length: CONCURRENCY }, () => checkBudget(principal())),
      );
      const admitted = results.filter((r) => !r.exceeded).length;

      // Without the reservation, ALL 20 would read spend=4.9 < 5 and pass —
      // exactly the audit's "20 concurrent sessions" scenario. With a 0.5
      // reservation per admission, only a small, bounded number can be
      // admitted before the reservation itself pushes effective spend over
      // the cap.
      expect(admitted).toBeLessThan(CONCURRENCY);
      expect(admitted).toBeGreaterThan(0);
    });

    test('a reservation only affects the SAME project/member key — a different project is unaffected', async () => {
      budgetRows = [
        { scope: 'project', subjectUserId: null, limitUsd: '1', period: 'day', action: 'block' },
      ];
      spendQueue = [0.9]; // admitted, reserves 0.5 for project-1
      const first = await checkBudget(principal({ projectId: 'project-1' }));
      expect(first.exceeded).toBe(false);

      spendQueue = [0.9]; // a totally different project's spend — must not see project-1's reservation
      const other = await checkBudget(principal({ projectId: 'project-2' }));
      expect(other.exceeded).toBe(false);
    });

    test('settled requests release their reservation: sequential calls under a low budget keep running', async () => {
      budgetRows = [
        { scope: 'project', subjectUserId: null, limitUsd: '2', period: 'day', action: 'block' },
      ];
      // 30 sequential calls with real spend near $0: each one settles before
      // the next is admitted. The held $0.50 per call used to deny the 5th.
      for (let i = 0; i < 30; i++) {
        spendQueue = [0.01 * i];
        const result = await checkBudget(principal());
        expect(result.exceeded).toBe(false);
        releaseBudgetReservation('project-1', 'user-1');
      }
    });

    test('a member budget reservation is released by that member\'s settlement', async () => {
      budgetRows = [
        { scope: 'member', subjectUserId: 'user-1', limitUsd: '1', period: 'day', action: 'block' },
      ];
      spendQueue = [0.4];
      expect((await checkBudget(principal())).exceeded).toBe(false);
      spendQueue = [0.4];
      // In flight: 0.4 spent + 0.5 reserved + this admission's check → still 0.9 < 1.
      expect((await checkBudget(principal())).exceeded).toBe(false);
      spendQueue = [0.4];
      // Two reservations held: 0.4 + 1.0 >= 1 → denied.
      expect((await checkBudget(principal())).exceeded).toBe(true);
      releaseBudgetReservation('project-1', 'user-1');
      releaseBudgetReservation('project-1', 'user-1');
      spendQueue = [0.4];
      expect((await checkBudget(principal())).exceeded).toBe(false);
    });

    test('a warn-only budget never reserves — concurrent warn checks never affect each other', async () => {
      budgetRows = [
        { scope: 'project', subjectUserId: null, limitUsd: '5', period: 'day', action: 'warn' },
      ];
      spendQueue = [10, 10, 10];
      const results = await Promise.all([
        checkBudget(principal(), 'warn'),
        checkBudget(principal(), 'warn'),
        checkBudget(principal(), 'warn'),
      ]);
      expect(results.every((r) => !r.exceeded)).toBe(true);
      expect(results.every((r) => (r.warnings?.length ?? 0) === 1)).toBe(true);
    });
  });
});

/**
 * BILLING-CORRECTNESS: the gate measured spend with `sum(final_cost)`, which is
 * what KORTIX billed. A BYOK route resolves to `billingMode: 'none'` with
 * `markup: 0` (resolve-candidates.ts), so `final_cost` is 0 on every one of its
 * requests — a "$50/month" budget on a BYOK project could never reach its limit
 * and was silently inert no matter how many tokens the project burned.
 *
 * Asserted on the rendered SQL rather than on a mocked number: the number comes
 * from `spendQueue` here, so only the expression itself can prove which cost
 * the gate reads. See shared/llm-spend.ts.
 */
describe('checkBudget spend measurement', () => {
  beforeEach(() => {
    spendQueue = [];
    spendExpressions = [];
    spendStatements = [];
    pendingDay = true;
    budgetRows = [];
    __resetBudgetReservationsForTests();
  });

  test('measures TOTAL spend, so a BYOK project budget is enforceable', async () => {
    budgetRows = [
      {
        scope: 'project',
        subjectUserId: null,
        limitUsd: '50',
        period: 'month',
        action: 'block',
      },
    ];
    spendQueue = [10];

    await checkBudget(principal());

    expect(spendExpressions).toHaveLength(1);
    const [expression] = spendExpressions;
    // The BYOK side — absent from the old `sum(final_cost)` query entirely.
    expect(expression).toContain('upstream_cost_precise');
    // The Kortix-billed side, still counted.
    expect(expression).toContain('final_cost_precise');
    // ...and excluded on managed rows, where the upstream price is Kortix's own
    // cost of goods and was never the caller's spend.
    expect(expression).toContain("'credits'");
  });

  test('a BYOK project whose total spend passes the limit is blocked', async () => {
    budgetRows = [
      { scope: 'project', subjectUserId: null, limitUsd: '5', period: 'month', action: 'block' },
    ];
    // All of it provider-billed: under the old final_cost-only measurement this
    // same project reported 0 and sailed through every check.
    spendQueue = [12.6];

    const result = await checkBudget(principal());

    expect(result.exceeded).toBe(true);
    expect(result.message).toContain('1,260 credits used this month');
  });
});

/**
 * BILLING-CORRECTNESS: once no day of the window is pending, the admission
 * gate decides on the running total gateway_spend_daily alone, in ONE
 * statement for every budget of the action (no log SUM, no second round trip).
 */
describe('checkBudget on the running total', () => {
  beforeEach(() => {
    spendQueue = [];
    spendExpressions = [];
    spendStatements = [];
    pendingDay = false;
    budgetRows = [];
    __resetBudgetReservationsForTests();
  });

  test('a block budget past its limit denies the request from one daily-total statement', async () => {
    budgetRows = [
      { scope: 'project', subjectUserId: null, limitUsd: '100', period: 'month', action: 'block' },
      { scope: 'member', subjectUserId: 'user-1', limitUsd: '5', period: 'day', action: 'block' },
    ];
    // Narrowest first (KRTX-1843): the member budget's spend is read before the project's.
    spendQueue = [6, 20];
    const result = await checkBudget(principal());
    expect(spendStatements).toEqual(['daily']);
    expect(result.exceeded).toBe(true);
    expect(result.message).toContain('Your gateway budget (500 credits/day)');
    expect(result.message).toContain('600 credits used this day');
  });

  test('under every limit → admitted, still one statement', async () => {
    budgetRows = [
      { scope: 'project', subjectUserId: null, limitUsd: '100', period: 'month', action: 'block' },
      { scope: 'project', subjectUserId: null, limitUsd: '10', period: 'week', action: 'block' },
    ];
    spendQueue = [20, 2];
    expect((await checkBudget(principal())).exceeded).toBe(false);
    expect(spendStatements).toEqual(['daily']);
  });

  test('a pending day falls back to the log SUM for the decision', async () => {
    pendingDay = true;
    budgetRows = [{ scope: 'project', subjectUserId: null, limitUsd: '5', period: 'day', action: 'block' }];
    spendQueue = [7];
    const result = await checkBudget(principal());
    expect(spendStatements).toEqual(['daily', 'logs']);
    expect(result.exceeded).toBe(true);
  });
});

describe('checkBudget: agent and group budgets (KRTX-1843)', () => {
  beforeEach(() => {
    spendQueue = [];
    spendExpressions = [];
    spendStatements = [];
    subjectReads = [];
    pendingDay = false;
    budgetRows = [];
    sessionAgents = { 'session-1': 'researcher' };
    userGroups = [];
    groupMembers = { 'group-1': ['user-1'], 'group-2': [] };
    __resetBudgetReservationsForTests();
  });

  const agentBudget = (limitUsd: string) => ({
    scope: 'agent' as const,
    subjectUserId: null,
    subjectAgentName: 'researcher',
    limitUsd,
    period: 'day' as const,
    action: 'block' as const,
  });
  const groupBudget = (limitUsd: string) => ({
    scope: 'group' as const,
    subjectUserId: null,
    subjectGroupId: 'group-1',
    limitUsd,
    period: 'week' as const,
    action: 'block' as const,
  });

  test("an agent budget caps the sessions of its agent and names the agent in the refusal", async () => {
    budgetRows = [agentBudget('1')];
    spendQueue = [2];
    const result = await checkBudget(principal({ sessionId: 'session-1' }));
    expect(result.exceeded).toBe(true);
    expect(result.message).toBe(
      "The researcher agent's gateway budget (100 credits/day) is exhausted — 200 credits used this day.",
    );
    // gateway_spend_daily has no agent dimension: the agent spend reads the log rows.
    expect(spendStatements).toEqual(['logs']);
  });

  test("another agent's session and a request with no session are not capped by an agent budget", async () => {
    budgetRows = [agentBudget('1')];
    sessionAgents = { 'session-2': 'writer' };
    spendQueue = [2];
    expect((await checkBudget(principal({ sessionId: 'session-2' }))).exceeded).toBe(false);
    expect(spendStatements).toEqual([]);
    expect((await checkBudget(principal())).exceeded).toBe(false);
    // No session to look up: one read for the session above, none for this request.
    expect(subjectReads).toEqual(['session']);
  });

  test("a group budget caps the group's members and names the group in the refusal", async () => {
    budgetRows = [groupBudget('1')];
    userGroups = [{ groupId: 'group-1', name: 'Design' }];
    spendQueue = [3];
    const result = await checkBudget(principal());
    expect(result.exceeded).toBe(true);
    expect(result.message).toContain("The Design group's gateway budget (100 credits/week)");
    expect(spendStatements).toEqual(['daily']);
  });

  test("a group budget does not cap a user outside the group", async () => {
    budgetRows = [groupBudget('1')];
    userGroups = [{ groupId: 'group-2', name: 'Sales' }];
    spendQueue = [3];
    expect((await checkBudget(principal())).exceeded).toBe(false);
    expect(spendStatements).toEqual([]);
  });

  test('project and member budgets read no session and no group membership', async () => {
    budgetRows = [{ scope: 'project', subjectUserId: null, limitUsd: '10', period: 'day', action: 'block' }];
    spendQueue = [1];
    expect((await checkBudget(principal({ sessionId: 'session-1' }))).exceeded).toBe(false);
    expect(subjectReads).toEqual([]);
  });

  test('every applicable budget binds, and the refusal names the narrowest exhausted one', async () => {
    const all = () => [
      { scope: 'project' as const, subjectUserId: null, limitUsd: '1', period: 'month' as const, action: 'block' as const },
      groupBudget('1'),
      { scope: 'member' as const, subjectUserId: 'user-1', limitUsd: '1', period: 'day' as const, action: 'block' as const },
      agentBudget('1'),
    ];
    userGroups = [{ groupId: 'group-1', name: 'Design' }];
    const refusal = async (spend: { agent: number; member: number; group: number; project: number }) => {
      __resetBudgetReservationsForTests();
      budgetRows = all();
      // The order the gate reads them in: agent (log statement), then member, group, project.
      spendQueue = [spend.agent, spend.member, spend.group, spend.project];
      return (await checkBudget(principal({ sessionId: 'session-1' }))).message ?? null;
    };
    expect(await refusal({ agent: 2, member: 2, group: 2, project: 2 })).toContain("The researcher agent's");
    expect(await refusal({ agent: 0, member: 2, group: 2, project: 2 })).toContain('Your gateway budget');
    expect(await refusal({ agent: 0, member: 0, group: 2, project: 2 })).toContain("The Design group's");
    // A narrower budget with headroom never lifts the project cap.
    expect(await refusal({ agent: 0, member: 0, group: 0, project: 2 })).toContain("This project's");
    expect(await refusal({ agent: 0, member: 0, group: 0, project: 0 })).toBeNull();
  });

  test("an agent budget's reservation is released by the settlement of the session that took it", async () => {
    budgetRows = [agentBudget('1')];
    const check = async () => {
      spendQueue = [0.6];
      return (await checkBudget(principal({ sessionId: 'session-1' }))).exceeded;
    };
    expect(await check()).toBe(false);
    // In flight: 0.6 spent + 0.5 reserved ≥ 1.
    expect(await check()).toBe(true);
    // Another session's settlement leaves this agent's reservation alone.
    releaseBudgetReservation('project-1', 'user-1', 'session-9');
    expect(await check()).toBe(true);
    releaseBudgetReservation('project-1', 'user-1', 'session-1');
    expect(await check()).toBe(false);
  });

  test("a session counts toward the agent it runs now: a repointed session's request moves to its new agent", async () => {
    budgetRows = [agentBudget('1'), { ...agentBudget('1'), subjectAgentName: 'writer' }];
    const check = async (sessionId: string) => {
      spendQueue = [0.6];
      return (await checkBudget(principal({ sessionId }))).exceeded;
    };
    sessionAgents = { 'session-1': 'researcher', 'session-2': 'researcher', 'session-3': 'writer' };
    expect(await check('session-1')).toBe(false); // researcher: 0.6 + 0.0
    // A release repoints session-1 to writer while its request runs: its spend will count there.
    sessionAgents = { 'session-1': 'writer', 'session-2': 'researcher', 'session-3': 'writer' };
    expect(await check('session-2')).toBe(false); // researcher: 0.6 + 0.0
    expect(await check('session-3')).toBe(true); // writer: 0.6 + 0.5 of session-1
    releaseBudgetReservation('project-1', 'user-1', 'session-1');
    expect(await check('session-3')).toBe(false); // writer: 0.6 + 0.0
  });

  test('two concurrent first requests of two sessions of one agent: one is admitted, one refused', async () => {
    budgetRows = [agentBudget('1')];
    sessionAgents = { 'session-1': 'researcher', 'session-2': 'researcher' };
    spendQueue = [0.6, 0.6];
    const results = await Promise.all([
      checkBudget(principal({ sessionId: 'session-1' })),
      checkBudget(principal({ sessionId: 'session-2' })),
    ]);
    // 0.6 settled + 0.5 of the other in-flight request ≥ 1.
    expect(results.map((r) => r.exceeded).sort()).toEqual([false, true]);
  });

  test('concurrent first requests of two users of one capped group: one is admitted, one refused', async () => {
    budgetRows = [{ ...groupBudget('1'), budgetId: 'b-g1' }];
    groupMembers = { 'group-1': ['user-1', 'user-2'] };
    userGroups = [{ groupId: 'group-1', name: 'Design' }];
    spendQueue = [0.6, 0.6];
    const results = await Promise.all([
      checkBudget(principal({ userId: 'user-1' })),
      checkBudget(principal({ userId: 'user-2' })),
    ]);
    expect(results.map((r) => r.exceeded).sort()).toEqual([false, true]);
  });

  test("a group budget's reservation is released by the settlement of its requester", async () => {
    budgetRows = [groupBudget('1')];
    userGroups = [{ groupId: 'group-1', name: 'Design' }];
    const check = async () => {
      spendQueue = [0.6];
      return (await checkBudget(principal())).exceeded;
    };
    expect(await check()).toBe(false);
    expect(await check()).toBe(true);
    releaseBudgetReservation('project-1', 'user-1');
    expect(await check()).toBe(false);
  });

  test("a group counts the in-flight requests of its members now, the same members its settled spend counts", async () => {
    budgetRows = [
      { ...groupBudget('1'), budgetId: 'b-g1' },
      { ...groupBudget('1'), budgetId: 'b-g2', subjectGroupId: 'group-2' },
    ];
    const check = async (userId: string, groupId: 'group-1' | 'group-2') => {
      userGroups = [{ groupId, name: groupId }];
      spendQueue = [0.6];
      return (await checkBudget(principal({ userId }))).exceeded;
    };
    groupMembers = { 'group-1': ['user-1', 'user-2'], 'group-2': ['user-3'] };
    expect(await check('user-1', 'group-1')).toBe(false); // in flight: 0.6 + 0.5 on group-1
    expect(await check('user-2', 'group-1')).toBe(true);
    // user-1 moves to group-2 while the request runs: its spend will count there.
    groupMembers = { 'group-1': ['user-2'], 'group-2': ['user-1', 'user-3'] };
    expect(await check('user-2', 'group-1')).toBe(false);
    expect(await check('user-3', 'group-2')).toBe(true);
  });

  test('a request of a user outside every capped group counts once its user joins one while it runs', async () => {
    budgetRows = [{ ...groupBudget('1'), budgetId: 'b-g1' }];
    groupMembers = { 'group-1': ['user-2'] };
    userGroups = [];
    spendQueue = [0.6];
    expect((await checkBudget(principal({ userId: 'user-1' }))).exceeded).toBe(false); // no budget applies
    groupMembers = { 'group-1': ['user-1', 'user-2'] };
    userGroups = [{ groupId: 'group-1', name: 'Design' }];
    spendQueue = [0.6];
    // 0.6 settled + user-1's 0.5 in flight ≥ 1.
    expect((await checkBudget(principal({ userId: 'user-2' }))).exceeded).toBe(true);
  });

  test('a settlement with its admission id releases exactly that entry, not the oldest of its user', async () => {
    budgetRows = [{ ...groupBudget('10'), budgetId: 'b-g1' }];
    userGroups = [{ groupId: 'group-1', name: 'Design' }];
    const first = await checkBudget(principal());
    const second = await checkBudget(principal());
    releaseBudgetReservation('project-1', 'user-1', null, second.reservationId);
    // Releasing the same id again is a no-op: the first entry stays.
    releaseBudgetReservation('project-1', 'user-1', null, second.reservationId);
    expect(__inFlightSizeForTests()).toEqual({ projects: 1, entries: 1 });
    releaseBudgetReservation('project-1', 'user-1', null, first.reservationId);
    expect(__inFlightSizeForTests()).toEqual({ projects: 0, entries: 0 });
  });

  test('an admission that holds no entry still returns an id, and its settlements release nothing', async () => {
    budgetRows = [];
    const unbudgeted = await checkBudget(principal());
    expect(unbudgeted.reservationId).toBeString();
    expect(__inFlightSizeForTests()).toEqual({ projects: 0, entries: 0 });
    // A block budget appears while that request runs; the same user's next request holds an entry.
    budgetRows = [{ ...groupBudget('10'), budgetId: 'b-g1' }];
    userGroups = [{ groupId: 'group-1', name: 'Design' }];
    const held = await checkBudget(principal());
    // The first request settles once per model (the playground): none of it frees the other entry.
    for (let i = 0; i < 6; i++) releaseBudgetReservation('project-1', 'user-1', null, unbudgeted.reservationId);
    expect(__inFlightSizeForTests()).toEqual({ projects: 1, entries: 1 });
    releaseBudgetReservation('project-1', 'user-1', null, held.reservationId);
    expect(__inFlightSizeForTests()).toEqual({ projects: 0, entries: 0 });
  });

  test('a refused or warn check records no entry and returns no id', async () => {
    budgetRows = [agentBudget('1'), { ...agentBudget('1'), action: 'warn' as const }];
    spendQueue = [2];
    const refused = await checkBudget(principal({ sessionId: 'session-1' }));
    expect(refused.exceeded).toBe(true);
    expect(refused.reservationId).toBeUndefined();
    spendQueue = [0];
    expect((await checkBudget(principal({ sessionId: 'session-1' }), 'warn')).reservationId).toBeUndefined();
    expect(__inFlightSizeForTests()).toEqual({ projects: 0, entries: 0 });
  });

  test('overlapping requests of one user release one reservation each, whichever settles first', async () => {
    budgetRows = [{ ...groupBudget('1.4'), budgetId: 'b-g1' }];
    groupMembers = { 'group-1': ['user-1', 'user-2'] };
    userGroups = [{ groupId: 'group-1', name: 'Design' }];
    const check = async (userId: string) => {
      spendQueue = [0.4];
      return (await checkBudget(principal({ userId }))).exceeded;
    };
    expect(await check('user-1')).toBe(false); // 0.4 spent + 0.0 in flight
    expect(await check('user-1')).toBe(false); // 0.4 + 0.5
    expect(await check('user-2')).toBe(true); // 0.4 + 1.0 ≥ 1.4
    // Either of user-1's requests settles: one of its two reservations goes.
    releaseBudgetReservation('project-1', 'user-1');
    expect(await check('user-2')).toBe(false); // 0.4 + 0.5
  });

  // The independent review of PR #13484 found seven ways the keyed reservations
  // leaked or undercounted. Each test below is one of them.

  test('a user who changes group between two admissions leaves nothing reserved once both settle', async () => {
    budgetRows = [
      { ...groupBudget('10'), budgetId: 'b-g1' },
      { ...groupBudget('10'), budgetId: 'b-g2', subjectGroupId: 'group-2' },
    ];
    groupMembers = { 'group-1': ['user-1'], 'group-2': [] };
    userGroups = [{ groupId: 'group-1', name: 'Design' }];
    expect((await checkBudget(principal())).exceeded).toBe(false);
    groupMembers = { 'group-1': [], 'group-2': ['user-1'] };
    userGroups = [{ groupId: 'group-2', name: 'Sales' }];
    expect((await checkBudget(principal())).exceeded).toBe(false);
    releaseBudgetReservation('project-1', 'user-1');
    releaseBudgetReservation('project-1', 'user-1');
    expect(__inFlightSizeForTests()).toEqual({ projects: 0, entries: 0 });
  });

  test('when the newer of two requests of one user settles first, the older one still counts for its group', async () => {
    budgetRows = [{ ...groupBudget('1'), budgetId: 'b-g1' }];
    // Request A while user-1 is outside the group, request B after it joins.
    groupMembers = { 'group-1': ['user-2'] };
    userGroups = [];
    expect((await checkBudget(principal())).exceeded).toBe(false);
    groupMembers = { 'group-1': ['user-1', 'user-2'] };
    userGroups = [{ groupId: 'group-1', name: 'Design' }];
    spendQueue = [0];
    expect((await checkBudget(principal())).exceeded).toBe(false);
    // B settles; A still runs, and user-1 is a member now: 0.6 + 0.5 ≥ 1.
    releaseBudgetReservation('project-1', 'user-1');
    spendQueue = [0.6];
    expect((await checkBudget(principal({ userId: 'user-2' }))).exceeded).toBe(true);
  });

  test('a session repointed between two of its requests leaves nothing reserved once both settle', async () => {
    budgetRows = [agentBudget('10'), { ...agentBudget('10'), subjectAgentName: 'writer' }];
    sessionAgents = { 'session-1': 'researcher' };
    expect((await checkBudget(principal({ sessionId: 'session-1' }))).exceeded).toBe(false);
    sessionAgents = { 'session-1': 'writer' };
    expect((await checkBudget(principal({ sessionId: 'session-1' }))).exceeded).toBe(false);
    // Both requests now count for writer, the agent the session runs: 0.6 + 1.0 ≥ 1.5.
    budgetRows = [{ ...agentBudget('1.5'), subjectAgentName: 'writer' }];
    sessionAgents = { 'session-1': 'writer', 'session-2': 'writer' };
    spendQueue = [0.6];
    expect((await checkBudget(principal({ sessionId: 'session-2' }))).exceeded).toBe(true);
    releaseBudgetReservation('project-1', 'user-1', 'session-1');
    releaseBudgetReservation('project-1', 'user-1', 'session-1');
    expect(__inFlightSizeForTests()).toEqual({ projects: 0, entries: 0 });
  });

  describe('expiry', () => {
    afterEach(() => setSystemTime());

    test("a request that settles after its entry expired releases nothing, not a newer request's entry", async () => {
      budgetRows = [{ ...groupBudget('1'), budgetId: 'b-g1' }];
      groupMembers = { 'group-1': ['user-1', 'user-2'] };
      userGroups = [{ groupId: 'group-1', name: 'Design' }];
      setSystemTime(new Date('2026-12-02T12:00:00Z'));
      const a = await checkBudget(principal());
      setSystemTime(new Date('2026-12-02T12:04:00Z'));
      const b = await checkBudget(principal());
      expect(a.reservationId).toBeString();
      expect(b.reservationId).not.toBe(a.reservationId);
      // A outlived its TTL; it settles while B still runs.
      setSystemTime(new Date('2026-12-02T12:05:01Z'));
      releaseBudgetReservation('project-1', 'user-1', null, a.reservationId);
      spendQueue = [0.6];
      // 0.6 settled + B's 0.5 in flight ≥ 1.
      expect((await checkBudget(principal({ userId: 'user-2' }))).exceeded).toBe(true);
      releaseBudgetReservation('project-1', 'user-1', null, b.reservationId);
      spendQueue = [0.6];
      expect((await checkBudget(principal({ userId: 'user-2' }))).exceeded).toBe(false);
    });

    test('an admission in a project with no block budget left still sweeps expired entries', async () => {
      budgetRows = [agentBudget('1000')];
      setSystemTime(new Date('2026-12-02T12:00:00Z'));
      await checkBudget(principal({ sessionId: 'session-1' }));
      expect(__inFlightSizeForTests()).toEqual({ projects: 1, entries: 1 });
      budgetRows = [];
      setSystemTime(new Date('2026-12-02T12:06:00Z'));
      await checkBudget(principal({ sessionId: 'session-1' }));
      expect(__inFlightSizeForTests()).toEqual({ projects: 0, entries: 0 });
    });

    test('an expired reservation is dropped with everything it recorded, in every project', async () => {
      budgetRows = [agentBudget('1000')];
      setSystemTime(new Date('2026-12-02T12:00:00Z'));
      for (let i = 0; i < 100; i++) {
        await checkBudget(principal({ projectId: `project-${i}`, sessionId: `session-${i}` }));
      }
      expect(__inFlightSizeForTests()).toEqual({ projects: 100, entries: 100 });
      // Past the TTL, nothing settled: one more admission leaves only itself.
      setSystemTime(new Date('2026-12-02T12:06:00Z'));
      await checkBudget(principal({ sessionId: 'session-1' }));
      expect(__inFlightSizeForTests()).toEqual({ projects: 1, entries: 1 });
    });
  });
});
