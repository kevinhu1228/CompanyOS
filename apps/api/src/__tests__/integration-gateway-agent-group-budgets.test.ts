/**
 * Integration test (real HTTP routes, real Postgres): agent and group gateway
 * budgets (KRTX-1843).
 *
 * An agent budget counts the requests of every session that runs its agent,
 * whoever started the session. A group budget counts the requests of every
 * member of its account group together. Both bind next to the project and
 * member budgets, and the gate checks them narrowest first.
 *
 * The spend rows cost distinct powers of two, so a sum names exactly the rows
 * it counted.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  accountGroupMembers,
  accountGroups,
  accountMembers,
  gatewayBudgets,
  gatewayRequestLogs,
  gatewaySpendPendingDays,
  projectMembers,
  projectSessions,
} from '@kortix/db';
import type { AuthedPrincipal } from '@kortix/llm-gateway';
import { eq, inArray, sql } from 'drizzle-orm';
import { app } from '../index';
import { __resetBudgetReservationsForTests, checkBudget, releaseBudgetReservation } from '../llm-gateway/budgets';
import { createAccountToken } from '../repositories/account-tokens';
import { db } from '../shared/db';
import { insertIntoView } from './helpers/compat-views';
import { removeSeeded, seedProject, seedSession, type SeededProject } from './helpers/integration-fixtures';

const OWNER = crypto.randomUUID();
const MEMBER = crypto.randomUUID();
const OTHER = crypto.randomUUID();
// Manages the project, but as a plain account member holds no `group.read`.
const MANAGER = crypto.randomUUID();
// Spends in the project, in no group and in no agent session.
const OUTSIDER = crypto.randomUUID();
const SUFFIX = crypto.randomUUID().slice(0, 8);

const NOW = new Date();
const DAY_START = new Date(Date.UTC(NOW.getUTCFullYear(), NOW.getUTCMonth(), NOW.getUTCDate()));
const TODAY = DAY_START.toISOString().slice(0, 10);

let project: SeededProject;
let foreign: SeededProject;
let design = '';
let sales = '';
let foreignGroup = '';
let researcherByMember = '';
let researcherByOther = '';
let writerByMember = '';
let ownerSecret = '';
let memberSecret = '';
let managerSecret = '';
const minted: string[] = [];

interface WireBudget {
  budget_id: string;
  scope: string;
  subject_agent_name?: string | null;
  subject_group_id?: string | null;
  subject_group_name?: string | null;
  spent_usd: number;
}

async function seedGroup(accountId: string, name: string): Promise<string> {
  const [group] = await db.insert(accountGroups).values({ accountId, name }).returning({ groupId: accountGroups.groupId });
  if (!group) throw new Error(`no group row for ${name}`);
  return group.groupId;
}

beforeAll(async () => {
  await db.execute(sql`alter table kortix.account_tokens add column if not exists agent_grant jsonb`);
  await db.execute(sql`alter table kortix.account_tokens add column if not exists session_id text`);
  await db.execute(sql`alter table kortix.account_tokens add column if not exists service_account_id uuid`);

  project = await seedProject('agent-group-budgets');
  foreign = await seedProject('agent-group-budgets-foreign');
  await insertIntoView(db, accountMembers, [
    { userId: OWNER, accountId: project.account_id, accountRole: 'owner', isSuperAdmin: false },
    { userId: MEMBER, accountId: project.account_id, accountRole: 'member', isSuperAdmin: false },
    { userId: OTHER, accountId: project.account_id, accountRole: 'member', isSuperAdmin: false },
    { userId: MANAGER, accountId: project.account_id, accountRole: 'member', isSuperAdmin: false },
  ]);
  await insertIntoView(db, projectMembers, [
    { accountId: project.account_id, projectId: project.project_id, userId: MEMBER, projectRole: 'member' },
    { accountId: project.account_id, projectId: project.project_id, userId: MANAGER, projectRole: 'manager' },
  ]);
  for (const [userId, name] of [[OWNER, 'owner'], [MEMBER, 'member'], [MANAGER, 'manager']] as const) {
    const token = await createAccountToken({ accountId: project.account_id, userId, name: `agent-group-budgets-${name}` });
    minted.push(token.tokenId);
    if (userId === OWNER) ownerSecret = token.secretKey;
    else if (userId === MEMBER) memberSecret = token.secretKey;
    else managerSecret = token.secretKey;
  }

  design = await seedGroup(project.account_id, `design-${SUFFIX}`);
  sales = await seedGroup(project.account_id, `sales-${SUFFIX}`);
  foreignGroup = await seedGroup(foreign.account_id, `foreign-${SUFFIX}`);
  await db.insert(accountGroupMembers).values([
    { groupId: design, userId: MEMBER },
    { groupId: design, userId: OTHER },
    { groupId: sales, userId: OTHER },
    { groupId: design, userId: MANAGER },
  ]);

  researcherByMember = await seedSession(project, MEMBER);
  researcherByOther = await seedSession(project, OTHER);
  writerByMember = await seedSession(project, MEMBER);
  await db
    .update(projectSessions)
    .set({ agentName: 'researcher' })
    .where(inArray(projectSessions.sessionId, [researcherByMember, researcherByOther]));
  await db.update(projectSessions).set({ agentName: 'writer' }).where(eq(projectSessions.sessionId, writerByMember));

  const log = (n: number, usd: number, actor: string, sessionId: string | null, at: Date) => ({
    requestId: `agent-group-budgets-${SUFFIX}-${n}`,
    accountId: project.account_id,
    projectId: project.project_id,
    actorUserId: actor,
    sessionId,
    requestedModel: 'm',
    resolvedModel: 'm',
    provider: 'test',
    status: 200,
    ok: true,
    finalCost: String(usd),
    billingMode: 'credits',
    createdAt: at,
  });
  await db.insert(gatewayRequestLogs).values([
    log(0, 1, MEMBER, researcherByMember, NOW),
    log(1, 2, OTHER, researcherByOther, NOW),
    log(2, 4, MEMBER, writerByMember, NOW),
    log(3, 8, OUTSIDER, null, NOW),
    log(4, 16, MEMBER, researcherByMember, new Date(DAY_START.getTime() - 1)), // yesterday
  ]);

  // Warn budgets with a limit every spend passes, so checkBudget reports each
  // applicable one as a crossing that carries the spend it measured.
  await db.insert(gatewayBudgets).values([
    { projectId: project.project_id, scope: 'agent', subjectAgentName: 'researcher', limitUsd: '0.0001', period: 'day', action: 'warn' },
    { projectId: project.project_id, scope: 'agent', subjectAgentName: 'writer', limitUsd: '0.0001', period: 'day', action: 'warn' },
    { projectId: project.project_id, scope: 'group', subjectGroupId: design, limitUsd: '0.0001', period: 'day', action: 'warn' },
    { projectId: project.project_id, scope: 'group', subjectGroupId: sales, limitUsd: '0.0001', period: 'day', action: 'warn' },
  ]);
}, 30_000);

afterAll(async () => {
  for (const tokenId of minted) await db.execute(sql`delete from kortix.account_tokens where token_id = ${tokenId}`);
  if (!project) return;
  await db.delete(gatewayRequestLogs).where(eq(gatewayRequestLogs.projectId, project.project_id));
  await db.delete(gatewayBudgets).where(eq(gatewayBudgets.projectId, project.project_id));
  await db.delete(projectSessions).where(eq(projectSessions.projectId, project.project_id));
  await db.delete(accountGroups).where(inArray(accountGroups.groupId, [design, sales, foreignGroup]));
  await removeSeeded([project, foreign]);
});

const principal = (userId: string, sessionId?: string): AuthedPrincipal => ({
  accountId: project.account_id,
  projectId: project.project_id,
  userId,
  sessionId,
});

/** budget subject → the spend checkBudget measured for it. */
async function measured(userId: string, sessionId?: string): Promise<Record<string, number>> {
  const { crossings } = await checkBudget(principal(userId, sessionId), 'warn');
  return Object.fromEntries(
    (crossings ?? []).map((c) => [c.scope === 'agent' ? `agent:${c.subjectAgentName}` : `group:${c.subjectGroupName}`, c.spentUsd]),
  );
}

async function readBudgets(secret: string): Promise<{ budgets: WireBudget[]; groups: Array<{ group_id: string; name: string }> }> {
  const res = await app.request(`/v1/projects/${project.project_id}/gateway/budgets`, {
    headers: { Authorization: `Bearer ${secret}` },
  });
  expect(res.status).toBe(200);
  return (await res.json()) as { budgets: WireBudget[]; groups: Array<{ group_id: string; name: string }> };
}

async function putBudget(body: Record<string, unknown>, secret = ownerSecret): Promise<Response> {
  return app.request(`/v1/projects/${project.project_id}/gateway/budgets`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('checkBudget: agent and group spend on real Postgres', () => {
  test("an agent budget counts every session of its agent, whoever started it; a group budget counts all its members", async () => {
    // MEMBER in a researcher session: the researcher agent ($1 MEMBER + $2 OTHER
    // today; yesterday's $16 is out) and the design group ($1 + $2 + $4).
    expect(await measured(MEMBER, researcherByMember)).toEqual({
      'agent:researcher': 3,
      [`group:design-${SUFFIX}`]: 7,
    });
    // OTHER in no session: no agent budget applies; both of OTHER's groups do.
    expect(await measured(OTHER)).toEqual({
      [`group:design-${SUFFIX}`]: 7,
      [`group:sales-${SUFFIX}`]: 2,
    });
    // OUTSIDER: in no group and in no session, so neither scope applies.
    expect(await measured(OUTSIDER)).toEqual({});
  });

  test('a pending day reads the same spend from the log rows as from the running total', async () => {
    const settled = await measured(MEMBER, writerByMember);
    expect(settled).toEqual({ 'agent:writer': 4, [`group:design-${SUFFIX}`]: 7 });
    const inserted = await db
      .insert(gatewaySpendPendingDays)
      .values({ day: TODAY })
      .onConflictDoNothing()
      .returning({ day: gatewaySpendPendingDays.day });
    try {
      expect(await measured(MEMBER, writerByMember)).toEqual(settled);
    } finally {
      if (inserted.length) await db.delete(gatewaySpendPendingDays).where(eq(gatewaySpendPendingDays.day, TODAY));
    }
  });

  test("a block agent budget refuses its agent's sessions only, and names the agent", async () => {
    await db
      .insert(gatewayBudgets)
      .values({ projectId: project.project_id, scope: 'agent', subjectAgentName: 'researcher', limitUsd: '2.5', period: 'day', action: 'block' });
    try {
      const refused = await checkBudget(principal(MEMBER, researcherByMember));
      expect(refused.exceeded).toBe(true);
      expect(refused.message).toBe(
        "The researcher agent's gateway budget (250 credits/day) is exhausted — 300 credits used this day.",
      );
      expect((await checkBudget(principal(MEMBER, writerByMember))).exceeded).toBe(false);
    } finally {
      await db.delete(gatewayBudgets).where(sql`${gatewayBudgets.projectId} = ${project.project_id} and ${gatewayBudgets.action} = 'block'`);
    }
  });
});

describe('checkBudget: in-flight requests of an agent on real Postgres', () => {
  test('an agent counts the in-flight requests of the sessions that run it now, also after a repoint', async () => {
    __resetBudgetReservationsForTests();
    // researcher spent $3 today; each in-flight request reserves $0.50.
    await db.insert(gatewayBudgets).values({
      projectId: project.project_id,
      scope: 'agent',
      subjectAgentName: 'researcher',
      limitUsd: '3.4',
      period: 'day',
      action: 'block',
    });
    try {
      expect((await checkBudget(principal(MEMBER, researcherByMember))).exceeded).toBe(false);
      // The other researcher session sees the first one in flight: $3 + $0.50 ≥ $3.40.
      expect((await checkBudget(principal(OTHER, researcherByOther))).exceeded).toBe(true);
      // A release repoints the in-flight session to writer: its request now counts there.
      await db.update(projectSessions).set({ agentName: 'writer' }).where(eq(projectSessions.sessionId, researcherByMember));
      expect((await checkBudget(principal(OTHER, researcherByOther))).exceeded).toBe(false);
    } finally {
      await db.update(projectSessions).set({ agentName: 'researcher' }).where(eq(projectSessions.sessionId, researcherByMember));
      releaseBudgetReservation(project.project_id, MEMBER, researcherByMember);
      releaseBudgetReservation(project.project_id, OTHER, researcherByOther);
      __resetBudgetReservationsForTests();
      await db.delete(gatewayBudgets).where(sql`${gatewayBudgets.projectId} = ${project.project_id} and ${gatewayBudgets.action} = 'block'`);
    }
  });
});

describe('checkBudget: a block group budget on real Postgres', () => {
  test("refuses every member of the group and names it; a user outside the group is admitted", async () => {
    await db.insert(gatewayBudgets).values({
      projectId: project.project_id,
      scope: 'group',
      subjectGroupId: design,
      limitUsd: '6.5',
      period: 'day',
      action: 'block',
    });
    try {
      // design spent $7 today ($1 + $2 + $4 of MEMBER and OTHER).
      const refused = await checkBudget(principal(OTHER));
      expect(refused.exceeded).toBe(true);
      expect(refused.message).toBe(
        `The design-${SUFFIX} group's gateway budget (650 credits/day) is exhausted — 700 credits used this day.`,
      );
      expect((await checkBudget(principal(MEMBER, writerByMember))).exceeded).toBe(true);
      expect((await checkBudget(principal(OUTSIDER))).exceeded).toBe(false);
    } finally {
      await db.delete(gatewayBudgets).where(sql`${gatewayBudgets.projectId} = ${project.project_id} and ${gatewayBudgets.action} = 'block'`);
    }
  });
});

describe('GET and PUT /gateway/budgets: agent and group budgets', () => {
  test('a manager reads every agent and group budget with its subject and spend, and the groups it can cap', async () => {
    const { budgets, groups } = await readBudgets(ownerSecret);
    const bySubject = Object.fromEntries(
      budgets.map((b) => [b.scope === 'agent' ? `agent:${b.subject_agent_name}` : `group:${b.subject_group_name}`, b.spent_usd]),
    );
    expect(bySubject).toEqual({
      'agent:researcher': 3,
      'agent:writer': 4,
      [`group:design-${SUFFIX}`]: 7,
      [`group:sales-${SUFFIX}`]: 2,
    });
    expect(budgets.find((b) => b.scope === 'group' && b.subject_group_id === design)?.subject_group_name).toBe(`design-${SUFFIX}`);
    // The account's own groups only, never another account's.
    expect(groups.map((g) => g.group_id).sort()).toEqual([design, sales].sort());
  });

  test("a member reads the agent budgets and their own groups' budgets, never another group's", async () => {
    const { budgets, groups } = await readBudgets(memberSecret);
    expect(budgets.filter((b) => b.scope === 'group').map((b) => b.subject_group_id)).toEqual([design]);
    expect(budgets.filter((b) => b.scope === 'agent').map((b) => b.subject_agent_name).sort()).toEqual(['researcher', 'writer']);
    expect(groups).toEqual([]);
  });

  test("a project manager without the account's group.read sees and caps only their own groups", async () => {
    const { budgets, groups } = await readBudgets(managerSecret);
    expect(groups.map((g) => g.group_id)).toEqual([design]);
    expect(budgets.filter((b) => b.scope === 'group').map((b) => b.subject_group_id)).toEqual([design]);
    const hidden = await putBudget({ scope: 'group', subject_group_id: sales, limit_usd: 5, action: 'block' }, managerSecret);
    expect(hidden.status).toBe(400);
    expect(((await hidden.json()) as { error: string }).error).toBe("subject_group_id is not a group of this project's account");
    const [row] = await db.execute<{ count: number }>(
      sql`select count(*)::int as count from kortix.gateway_budgets where project_id = ${project.project_id} and subject_group_id = ${sales} and action = 'block'`,
    );
    expect(row?.count).toBe(0);
  });

  test('PUT sets an agent and a group budget, and a second PUT updates the same row', async () => {
    expect((await putBudget({ scope: 'agent', subject_agent_name: 'planner', limit_usd: 5, period: 'week' })).status).toBe(200);
    expect((await putBudget({ scope: 'agent', subject_agent_name: 'planner', limit_usd: 7, period: 'week' })).status).toBe(200);
    expect((await putBudget({ scope: 'group', subject_group_id: sales, limit_usd: 9, action: 'block' })).status).toBe(200);
    try {
      const rows = await db
        .select()
        .from(gatewayBudgets)
        .where(sql`${gatewayBudgets.projectId} = ${project.project_id} and (${gatewayBudgets.subjectAgentName} = 'planner' or (${gatewayBudgets.subjectGroupId} = ${sales} and ${gatewayBudgets.action} = 'block'))`);
      expect(rows.map((r) => [r.scope, r.subjectAgentName, r.subjectGroupId, Number(r.limitUsd), r.period])).toEqual(
        expect.arrayContaining([
          ['agent', 'planner', null, 7, 'week'],
          ['group', null, sales, 9, 'month'],
        ]),
      );
      expect(rows).toHaveLength(2);
    } finally {
      await db
        .delete(gatewayBudgets)
        .where(sql`${gatewayBudgets.projectId} = ${project.project_id} and (${gatewayBudgets.subjectAgentName} = 'planner' or ${gatewayBudgets.action} = 'block')`);
    }
  });

  test('PUT refuses an agent budget with no agent, and a group of another account', async () => {
    const noAgent = await putBudget({ scope: 'agent', limit_usd: 5 });
    expect(noAgent.status).toBe(400);
    expect(((await noAgent.json()) as { error: string }).error).toBe('subject_agent_name is required for an agent budget');
    const elsewhere = await putBudget({ scope: 'group', subject_group_id: foreignGroup, limit_usd: 5 });
    expect(elsewhere.status).toBe(400);
    expect(((await elsewhere.json()) as { error: string }).error).toBe("subject_group_id is not a group of this project's account");
    const [row] = await db.execute<{ count: number }>(
      sql`select count(*)::int as count from kortix.gateway_budgets where project_id = ${project.project_id} and subject_group_id = ${foreignGroup}`,
    );
    expect(row?.count).toBe(0);
  });
});
