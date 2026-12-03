/**
 * Integration test (real Postgres, the real routes, Platinum faked at
 * `fetch`): a role change that lowers a session's level of the project folder
 * (`/Project`) brings its running box in line before the change answers
 * (Config Volume Plan P6.1, drives/service.ts `followAccessChange`). Each box
 * holds `/drives/project` read-write first.
 *
 * - The launcher's project role, manager to member (`PUT /v1/projects/:id/access/:userId`)
 *   or removed (`DELETE …/access/:userId`): the box detaches it.
 * - The launcher's custom role: its actions lose merge (`PUT /v1/accounts/:id/iam/roles/:roleId/permissions`)
 *   or its policy moves to a reading role (`PATCH …/iam/policies/:policyId`):
 *   the box remounts it read-only; the role deleted (`DELETE …/iam/roles/:roleId`)
 *   or unassigned (`DELETE …/iam/policies/:policyId`): the box detaches it.
 * - A reading role bound to the agent's service account (`POST …/iam/policies`):
 *   the governed session's box remounts it read-only.
 * - The launcher's super-admin revoked (`PATCH …/iam/members/:userId/super-admin`): detached.
 * - The launcher's role lapses (`runGrantExpirySweepOnce`): detached.
 * - A change that lowers no level of the session (another person's role, a
 *   role in the account's other project): nothing reaches the box.
 */
import { describe, expect, test } from 'bun:test';
import { eq, sql } from 'drizzle-orm';

const { roleAssignments } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { runGrantExpirySweepOnce } = await import('../iam/expiry-sweeper');
const { MERGER_ACTIONS, READER_ACTIONS, bindRole, call, customRole, expectKept, expectLost, expectReadOnly, helperAccount, installFollowSuite, person, runningBox, world } =
  await import('./helpers/project-folder-follow');

installFollowSuite('project-folder-follow-roles');

describe("a person's project role", () => {
  test('manager to member: the box detaches /Project before the change answers', async () => {
    const w = await world('role-member');
    const launcher = await person(w, 'launcher', { projectRole: 'manager' });
    const box = await runningBox(w, launcher);
    const res = await call(w.owner.key, 'PUT', `/v1/projects/${w.projectId}/access/${launcher.userId}`, { role: 'member' });
    expect(res.status).toBe(200);
    await expectLost(box);
  });

  test('removed from the project: the box detaches /Project', async () => {
    const w = await world('role-removed');
    const launcher = await person(w, 'launcher', { projectRole: 'manager' });
    const box = await runningBox(w, launcher);
    const res = await call(w.owner.key, 'DELETE', `/v1/projects/${w.projectId}/access/${launcher.userId}`);
    expect(res.status).toBe(200);
    await expectLost(box);
  });

  test("another person's role changes: nothing reaches the box", async () => {
    const w = await world('role-colleague');
    const launcher = await person(w, 'launcher', { projectRole: 'manager' });
    const colleague = await person(w, 'colleague', { projectRole: 'manager' });
    const box = await runningBox(w, launcher);
    expect((await call(w.owner.key, 'PUT', `/v1/projects/${w.projectId}/access/${colleague.userId}`, { role: 'member' })).status).toBe(200);
    await expectKept(box);
  });

  test("the launcher's role in the account's other project changes: nothing reaches the box", async () => {
    const w = await world('role-other-project');
    const launcher = await person(w, 'launcher', { projectRole: 'manager' });
    const box = await runningBox(w, launcher);
    expect((await call(w.owner.key, 'PUT', `/v1/projects/${w.otherProjectId}/access/${launcher.userId}`, { role: 'manager' })).status).toBe(200);
    expect((await call(w.owner.key, 'PUT', `/v1/projects/${w.otherProjectId}/access/${launcher.userId}`, { role: 'member' })).status).toBe(200);
    await expectKept(box);
  });
});

describe("the launcher's custom role", () => {
  test('its actions lose project.gitops.merge: the box remounts /Project read-only', async () => {
    const w = await world('custom-actions');
    const launcher = await person(w, 'launcher');
    const role = await customRole(w, 'merger', MERGER_ACTIONS);
    await bindRole(w, { type: 'user', id: launcher.userId }, role);
    const box = await runningBox(w, launcher);
    const res = await call(w.owner.key, 'PUT', `/v1/accounts/${w.accountId}/iam/roles/${role}/permissions`, { actions: READER_ACTIONS });
    expect(res.status).toBe(200);
    await expectReadOnly(box);
  });

  test('its policy moves to a reading role: the box remounts /Project read-only', async () => {
    const w = await world('custom-policy-edit');
    const launcher = await person(w, 'launcher');
    const merger = await customRole(w, 'merger', MERGER_ACTIONS);
    const reader = await customRole(w, 'reader', READER_ACTIONS);
    const policy = await bindRole(w, { type: 'user', id: launcher.userId }, merger);
    const box = await runningBox(w, launcher);
    const res = await call(w.owner.key, 'PATCH', `/v1/accounts/${w.accountId}/iam/policies/${policy}`, { roleId: reader, scopeType: 'project', scopeId: w.projectId });
    expect(res.status).toBe(200);
    await expectReadOnly(box);
  });

  test('the role deleted: the box detaches /Project', async () => {
    const w = await world('custom-deleted');
    const launcher = await person(w, 'launcher');
    const role = await customRole(w, 'merger', MERGER_ACTIONS);
    await bindRole(w, { type: 'user', id: launcher.userId }, role);
    const box = await runningBox(w, launcher);
    const res = await call(w.owner.key, 'DELETE', `/v1/accounts/${w.accountId}/iam/roles/${role}`);
    expect(res.status).toBe(200);
    await expectLost(box);
  });

  test('the role unassigned: the box detaches /Project', async () => {
    const w = await world('custom-unassigned');
    const launcher = await person(w, 'launcher');
    const role = await customRole(w, 'merger', MERGER_ACTIONS);
    const policy = await bindRole(w, { type: 'user', id: launcher.userId }, role);
    const box = await runningBox(w, launcher);
    const res = await call(w.owner.key, 'DELETE', `/v1/accounts/${w.accountId}/iam/policies/${policy}`);
    expect(res.status).toBe(200);
    await expectLost(box);
  });
});

describe("the agent's service account", () => {
  test('a reading role bound to it: the governed session remounts /Project read-only', async () => {
    const w = await world('agent-bound');
    const launcher = await person(w, 'launcher', { projectRole: 'manager' });
    const helper = await helperAccount(w);
    const reader = await customRole(w, 'reader', READER_ACTIONS);
    const box = await runningBox(w, launcher, { serviceAccountId: helper });
    const res = await call(w.owner.key, 'POST', `/v1/accounts/${w.accountId}/iam/policies`, {
      principalType: 'token',
      principalId: helper,
      roleId: reader,
      scopeType: 'project',
      scopeId: w.projectId,
    });
    expect(res.status).toBe(201);
    await expectReadOnly(box);
  });
});

describe('super-admin and expiry', () => {
  test("the launcher's super-admin revoked: the box detaches /Project", async () => {
    const w = await world('super-admin');
    const launcher = await person(w, 'launcher', { superAdmin: true });
    const box = await runningBox(w, launcher);
    const res = await call(w.owner.key, 'PATCH', `/v1/accounts/${w.accountId}/iam/members/${launcher.userId}/super-admin`, { isSuperAdmin: false });
    expect(res.status).toBe(200);
    await expectLost(box);
  });

  test("the launcher's role lapses: the expiry sweep detaches /Project", async () => {
    const w = await world('lapsed');
    const launcher = await person(w, 'launcher');
    const role = await customRole(w, 'merger', MERGER_ACTIONS);
    const policy = await bindRole(w, { type: 'user', id: launcher.userId }, role, new Date(Date.now() + 3_600_000));
    const box = await runningBox(w, launcher);
    // The grant lapses: its expiry passes, and no sweep has claimed it yet.
    await db
      .update(roleAssignments)
      .set({ expiresAt: sql`now() - interval '1 minute'`, updatedAt: sql`now() - interval '2 minutes'` })
      .where(eq(roleAssignments.assignmentId, policy));
    await runGrantExpirySweepOnce();
    await expectLost(box);
  });
});
