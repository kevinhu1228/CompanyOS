/**
 * Integration test (real Postgres, the real routes, Platinum faked at
 * `fetch`): a group change that lowers a session's level of the project
 * folder (`/Project`) brings its running box in line before the change
 * answers (Config Volume Plan P6.1, drives/service.ts `followAccessChange`).
 * The launcher holds `/Project` through a group: the box holds
 * `/drives/project` read-write first, and detaches it when
 *
 * - the launcher leaves the group (`DELETE /v1/accounts/:id/iam/groups/:groupId/members/:userId`);
 * - the group is deleted (`DELETE …/iam/groups/:groupId`);
 * - the group's project role changes to member (`PATCH /v1/projects/:id/group-grants/:groupId`)
 *   or is removed (`DELETE …/group-grants/:groupId`);
 * - the group's custom role is unassigned (`DELETE /v1/accounts/:id/iam/policies/:policyId`);
 * - the identity provider removes the launcher from the group or deletes it
 *   over SCIM (`PATCH` and `DELETE /scim/v2/accounts/:id/Groups/:groupId`);
 * - the launcher's SSO sign-in no longer claims the group (`syncSsoMembership`).
 */
import { describe, expect, test } from 'bun:test';

const { accountGroupMembers, accountGroups, accountSsoGroupMappings, accountSsoProviders, projectGroupGrants } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { createScimToken } = await import('../repositories/scim');
const { syncSsoMembership } = await import('../iam/sso-sync');
const { insertIntoView } = await import('./helpers/compat-views');
const { MERGER_ACTIONS, bindRole, call, customRole, expectLost, installFollowSuite, person, runningBox, world } = await import('./helpers/project-folder-follow');

installFollowSuite('project-folder-follow-groups');

type World = Awaited<ReturnType<typeof world>>;

/** A group of the world's account with the launcher in it; `manager`: the group is a manager of the project. */
async function group(w: World, userId: string, opts: { source?: 'manual' | 'scim' | 'sso'; manager?: boolean } = {}): Promise<string> {
  const groupId = crypto.randomUUID();
  await db.insert(accountGroups).values({ groupId, accountId: w.accountId, name: `builders-${groupId.slice(0, 8)}`, source: opts.source ?? 'manual' });
  await db.insert(accountGroupMembers).values({ groupId, userId });
  if (opts.manager) await insertIntoView(db, projectGroupGrants, { projectId: w.projectId, groupId, accountId: w.accountId, role: 'manager' });
  return groupId;
}

const scim = (w: World, secret: string, method: string, groupId: string, body?: unknown) =>
  import('../index').then(({ app }) =>
    app.request(`/scim/v2/accounts/${w.accountId}/Groups/${groupId}`, {
      method,
      headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/scim+json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );

describe('Kortix groups', () => {
  test('the launcher leaves the group: the box detaches /Project before the change answers', async () => {
    const w = await world('group-member');
    const launcher = await person(w, 'launcher');
    const groupId = await group(w, launcher.userId, { manager: true });
    const box = await runningBox(w, launcher);
    const res = await call(w.owner.key, 'DELETE', `/v1/accounts/${w.accountId}/iam/groups/${groupId}/members/${launcher.userId}`);
    expect(res.status).toBe(200);
    await expectLost(box);
  });

  test('the group deleted: the box detaches /Project', async () => {
    const w = await world('group-deleted');
    const launcher = await person(w, 'launcher');
    const groupId = await group(w, launcher.userId, { manager: true });
    const box = await runningBox(w, launcher);
    const res = await call(w.owner.key, 'DELETE', `/v1/accounts/${w.accountId}/iam/groups/${groupId}`);
    expect(res.status).toBe(200);
    await expectLost(box);
  });

  test("the group's project role changes to member: the box detaches /Project", async () => {
    const w = await world('group-role');
    const launcher = await person(w, 'launcher');
    const groupId = await group(w, launcher.userId, { manager: true });
    const box = await runningBox(w, launcher);
    const res = await call(w.owner.key, 'PATCH', `/v1/projects/${w.projectId}/group-grants/${groupId}`, { role: 'member' });
    expect(res.status).toBe(200);
    await expectLost(box);
  });

  test("the group's project role removed: the box detaches /Project", async () => {
    const w = await world('group-role-removed');
    const launcher = await person(w, 'launcher');
    const groupId = await group(w, launcher.userId, { manager: true });
    const box = await runningBox(w, launcher);
    const res = await call(w.owner.key, 'DELETE', `/v1/projects/${w.projectId}/group-grants/${groupId}`);
    expect(res.status).toBe(200);
    await expectLost(box);
  });

  test("the group's custom role unassigned: the box detaches /Project", async () => {
    const w = await world('group-custom');
    const launcher = await person(w, 'launcher');
    const groupId = await group(w, launcher.userId);
    const policy = await bindRole(w, { type: 'group', id: groupId }, await customRole(w, 'merger', MERGER_ACTIONS));
    const box = await runningBox(w, launcher);
    const res = await call(w.owner.key, 'DELETE', `/v1/accounts/${w.accountId}/iam/policies/${policy}`);
    expect(res.status).toBe(200);
    await expectLost(box);
  });
});

describe('the identity provider', () => {
  test('SCIM removes the launcher from the group: the box detaches /Project', async () => {
    const w = await world('scim-member');
    const launcher = await person(w, 'launcher');
    const groupId = await group(w, launcher.userId, { source: 'scim', manager: true });
    const { secret } = await createScimToken({ accountId: w.accountId, name: 'follow-scim', createdBy: w.owner.userId });
    const box = await runningBox(w, launcher);
    const res = await scim(w, secret, 'PATCH', groupId, {
      schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
      Operations: [{ op: 'remove', path: `members[value eq "${launcher.userId}"]` }],
    });
    expect(res.status).toBe(200);
    await expectLost(box);
  });

  test('SCIM deletes the group: the box detaches /Project', async () => {
    const w = await world('scim-deleted');
    const launcher = await person(w, 'launcher');
    const groupId = await group(w, launcher.userId, { source: 'scim', manager: true });
    const { secret } = await createScimToken({ accountId: w.accountId, name: 'follow-scim', createdBy: w.owner.userId });
    const box = await runningBox(w, launcher);
    const res = await scim(w, secret, 'DELETE', groupId);
    expect(res.status).toBe(204);
    await expectLost(box);
  });

  test("the launcher's SSO sign-in no longer claims the group: the box detaches /Project", async () => {
    const w = await world('sso-claim');
    const launcher = await person(w, 'launcher');
    const groupId = await group(w, launcher.userId, { source: 'sso', manager: true });
    const idp = crypto.randomUUID();
    const [provider] = await db
      .insert(accountSsoProviders)
      .values({ accountId: w.accountId, supabaseSsoProviderId: idp, name: 'Synthetic IdP', primaryDomain: `follow-${idp.slice(0, 8)}.test`, groupClaimName: 'memberOf' })
      .returning({ ssoProviderId: accountSsoProviders.ssoProviderId });
    await db.insert(accountSsoGroupMappings).values({ accountId: w.accountId, ssoProviderId: provider!.ssoProviderId, claimValue: 'Builders', groupId });
    const box = await runningBox(w, launcher);
    const jwt = (memberOf: string[]) => ({ app_metadata: { provider: `sso:${idp}`, providers: [`sso:${idp}`], memberOf } });
    expect((await syncSsoMembership({ userId: launcher.userId, email: launcher.email, jwtPayload: jwt([]) })).groupsRemoved).toEqual([groupId]);
    await expectLost(box);
  });
});
