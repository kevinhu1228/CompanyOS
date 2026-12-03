/**
 * Integration test (real Postgres, the real routes, Platinum faked at
 * `fetch`): a credential or workspace change that lowers a session's level of
 * the project folder (`/Project`) brings its running box in line before the
 * change answers (Config Volume Plan P6.1, drives/service.ts
 * `followAccessChange`). The box holds `/drives/project` read-write first,
 * and detaches it when
 *
 * - an admin revokes the session's credential (`DELETE /v1/accounts/tokens/:tokenId`);
 *   a personal token of the launcher revoked reaches nothing;
 * - SSO-only sign-in starts to hold for the launcher: the provider's domain is
 *   verified with enforcement on (`setSsoDomainVerified`), or enforcement is
 *   turned on for a verified domain (`upsertSsoProvider`);
 * - the workspace is closed (`closeWorkspace`): a legacy project archived, or
 *   a one-project workspace closed;
 * - the project moves to another account (`transferProjectOwnership`).
 */
import { describe, expect, test } from 'bun:test';
import { and, eq, isNull } from 'drizzle-orm';

const { accountSsoProviders, accountTokens, accounts } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { setSsoDomainVerified, upsertSsoProvider } = await import('../repositories/sso');
const { closeWorkspace } = await import('../workspaces/lifecycle');
const { asWorkspaceId } = await import('../workspaces/ids');
const { transferProjectOwnership } = await import('../projects/lib/project-transfer');
const { MERGER_ACTIONS, bindRole, call, customRole, expectKept, expectLost, installFollowSuite, person, runningBox, world } = await import('./helpers/project-folder-follow');

installFollowSuite('project-folder-follow-workspace');

describe('credentials', () => {
  test("an admin revokes the session's credential: the box detaches /Project before the revoke answers", async () => {
    const w = await world('token-revoked');
    const launcher = await person(w, 'launcher', { projectRole: 'manager' });
    const box = await runningBox(w, launcher);
    const res = await call(w.owner.key, 'DELETE', `/v1/accounts/tokens/${box.tokenId}?account_id=${w.accountId}`);
    expect(res.status).toBe(200);
    await expectLost(box);
  });

  test('a personal token of the launcher revoked: nothing reaches the box', async () => {
    const w = await world('personal-revoked');
    const launcher = await person(w, 'launcher', { projectRole: 'manager' });
    const box = await runningBox(w, launcher);
    const res = await call(w.owner.key, 'DELETE', `/v1/accounts/tokens/${await personalTokenId(w.accountId, launcher.userId)}?account_id=${w.accountId}`);
    expect(res.status).toBe(200);
    await expectKept(box);
  });
});

describe('SSO only', () => {
  test('the domain is verified with enforcement on: the box of a launcher outside the IdP detaches /Project', async () => {
    const domain = `follow-${crypto.randomUUID().slice(0, 8)}.test`;
    const w = await world('sso-verified');
    const launcher = await person(w, 'launcher', { projectRole: 'manager', domain });
    await db.insert(accountSsoProviders).values({ accountId: w.accountId, supabaseSsoProviderId: crypto.randomUUID(), name: 'Synthetic IdP', primaryDomain: domain, enforceSso: true });
    const box = await runningBox(w, launcher);
    expect(await setSsoDomainVerified(w.accountId, true)).not.toBeNull();
    await expectLost(box);
  });

  test('enforcement turned on for a verified domain: the box detaches /Project', async () => {
    const domain = `follow-${crypto.randomUUID().slice(0, 8)}.test`;
    const idp = crypto.randomUUID();
    const w = await world('sso-enforced');
    const launcher = await person(w, 'launcher', { projectRole: 'manager', domain });
    await db.insert(accountSsoProviders).values({ accountId: w.accountId, supabaseSsoProviderId: idp, name: 'Synthetic IdP', primaryDomain: domain, enforceSso: false, domainVerifiedAt: new Date() });
    const box = await runningBox(w, launcher);
    await upsertSsoProvider({ accountId: w.accountId, supabaseSsoProviderId: idp, name: 'Synthetic IdP', primaryDomain: domain, enforceSso: true, createdBy: w.owner.userId });
    await expectLost(box);
  });
});

describe('the workspace', () => {
  test("a legacy project's workspace closed: its project is archived and the box detaches /Project", async () => {
    const w = await world('close-legacy');
    const launcher = await person(w, 'launcher', { projectRole: 'manager' });
    const box = await runningBox(w, launcher);
    expect(await closeWorkspace({ workspaceId: asWorkspaceId(w.projectId), actorUserId: w.owner.userId })).toEqual({ mode: 'archived_project' });
    await expectLost(box);
  });

  test('a one-project workspace closed: the box detaches /Project', async () => {
    const w = await world('close-one', { singleProject: true });
    const launcher = await person(w, 'launcher', { projectRole: 'manager' });
    const box = await runningBox(w, launcher);
    expect((await closeWorkspace({ workspaceId: asWorkspaceId(w.projectId), actorUserId: w.owner.userId })).mode).toBe('closed');
    await expectLost(box);
  });

  test('the project moves to another account: the box detaches /Project', async () => {
    const w = await world('transfer');
    const launcher = await person(w, 'launcher');
    await bindRole(w, { type: 'user', id: launcher.userId }, await customRole(w, 'merger', MERGER_ACTIONS));
    const box = await runningBox(w, launcher);
    const target = crypto.randomUUID();
    await db.insert(accounts).values({ accountId: target, name: 'follow-transfer-target' });
    await transferProjectOwnership({ projectId: w.projectId, fromAccountId: w.accountId, toAccountId: target });
    await expectLost(box);
  });
});

/** The id of the person's personal token (the one `person()` minted). */
async function personalTokenId(accountId: string, userId: string): Promise<string> {
  const [row] = await db
    .select({ tokenId: accountTokens.tokenId })
    .from(accountTokens)
    .where(and(eq(accountTokens.accountId, accountId), eq(accountTokens.userId, userId), isNull(accountTokens.sessionId)));
  return row!.tokenId;
}
