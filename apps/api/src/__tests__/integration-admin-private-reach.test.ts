/**
 * Integration test (real local DB, real routes): a workspace admin does not
 * read other people's private work unless the account's owner turned on
 * session oversight (Security, `accounts.admins_see_all_sessions`).
 *
 * People: ADMIN (account admin), ALICE (project member). ALICE has a private
 * session, a project-visible one, her own ChatGPT login (kept to herself) and
 * an API key kept to herself. GONE created a ChatGPT login and left the
 * account.
 *
 * - Logins: an admin neither lists nor changes ALICE's own login; her API key
 *   stays listed. A login whose creator left is listed.
 * - Gateway log: the admin reads the private session's spend, never its title.
 * - Audit log: the admin reads who did what in the private session, never the
 *   tool content; a text search finds none of it.
 * - With oversight on, each of these opens, to a person only: never to a
 *   session-bound token. An `audit.read` role that manages no project reads
 *   no private trigger run's content.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { accountMembers, accountSecretGrants, accountSecretResources, accounts, gatewayRequestLogs, iamPolicies, iamRoleActions, iamRoles, projectMembers, projectSessions, projects, sessionSandboxes } from '@kortix/db';
import { and, eq, sql } from 'drizzle-orm';
import { app } from '../index';
import { applyAdminOverride } from '../billing/services/account-write-owner';
import { ACCOUNT_ACTIONS } from '../iam';
import { invalidateSessionOversight } from '../iam/session-oversight';
import { createAccountToken } from '../repositories/account-tokens';
import { encryptAccountSecret } from '../secrets/account-resource';
import { sessionsClosedTo } from '../projects/lib/private-work';
import { flushAuditEvents, recordAuditEvent } from '../shared/audit';
import { db } from '../shared/db';
import { deleteFromView, insertIntoView } from './helpers/compat-views';

const ACCOUNT = crypto.randomUUID();
const PROJECT = crypto.randomUUID();
// A second workspace: with two, project membership decides who reads PROJECT.
const OTHER_PROJECT = crypto.randomUUID();
const ADMIN = crypto.randomUUID();
const ALICE = crypto.randomUUID();
const GONE = crypto.randomUUID();
const AUDITOR = crypto.randomUUID();
const USERS = [ADMIN, ALICE, GONE, AUDITOR];
const AUDITOR_ROLE = crypto.randomUUID();
const PRIVATE_S = crypto.randomUUID();
const SHARED_S = crypto.randomUUID();
const TRIGGER_RUN = crypto.randomUUID();
const ADMIN_S = crypto.randomUUID();
const LOGIN = crypto.randomUUID();
const KEY = crypto.randomUUID();
const SHARED_KEY = crypto.randomUUID();
const ORPHAN_LOGIN = crypto.randomUUID();
const WORD = `quokka${PROJECT.slice(0, 6)}`;
const minted: string[] = [];
const keys: Record<string, string> = {};

async function mint(name: string, userId: string, projectId?: string, sessionId?: string): Promise<string> {
  const t = await createAccountToken({ accountId: ACCOUNT, userId, name, agentGrant: null as any, ...(projectId ? { projectId } : {}), ...(sessionId ? { sessionId } : {}) });
  minted.push(t.tokenId);
  return t.secretKey;
}

async function call(method: string, path: string, secret: string, body?: unknown) {
  const res = await app.request(`/v1${path}`, {
    method,
    headers: { Authorization: `Bearer ${secret}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let parsed: any = text;
  try {
    parsed = JSON.parse(text);
  } catch {}
  return { status: res.status, body: parsed };
}

async function setOversight(on: boolean) {
  await db.update(accounts).set({ adminsSeeAllSessions: on }).where(eq(accounts.accountId, ACCOUNT));
  invalidateSessionOversight();
}

const secretRow = (secretId: string, createdBy: string, providerId: string, name: string) => ({
  secretId,
  accountId: ACCOUNT,
  projectId: PROJECT,
  label: `${providerId} of ${createdBy.slice(0, 6)}`,
  accessMode: 'members',
  providerId,
  name,
  valueEnc: encryptAccountSecret(ACCOUNT, JSON.stringify({ openai: { access: 'test-token' } })),
  consumer: 'llm_gateway' as const,
  strategy: 'broker' as const,
  createdBy,
});

beforeAll(async () => {
  await db.insert(accounts).values({ accountId: ACCOUNT, name: 'admin-private-reach', adminsSeeAllSessions: false });
  await db.insert(projects).values([
    { splitPending: true, projectId: PROJECT, accountId: ACCOUNT, name: 'Reach', repoUrl: 'https://example.test/r.git', metadata: {} },
    { splitPending: true, projectId: OTHER_PROJECT, accountId: ACCOUNT, name: 'Other', repoUrl: 'https://example.test/o.git', metadata: {} },
  ]);
  for (const id of USERS) {
    await db.execute(sql`
      insert into auth.users (id, email, instance_id, aud, role, raw_user_meta_data)
      values (${id}::uuid, ${`${id.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', '{}'::jsonb)`);
  }
  await insertIntoView(db, accountMembers, [
    { userId: ADMIN, accountId: ACCOUNT, accountRole: 'admin' as const, isSuperAdmin: false },
    { userId: ALICE, accountId: ACCOUNT, accountRole: 'member' as const, isSuperAdmin: false },
    { userId: AUDITOR, accountId: ACCOUNT, accountRole: 'member' as const, isSuperAdmin: false },
  ]);
  // A custom account role that reads the audit log and manages no project.
  await db.insert(iamRoles).values({ roleId: AUDITOR_ROLE, accountId: ACCOUNT, key: `aud-${AUDITOR_ROLE.slice(0, 6)}`, name: 'Auditor', scopeType: 'account' });
  await db.insert(iamRoleActions).values({ roleId: AUDITOR_ROLE, action: ACCOUNT_ACTIONS.AUDIT_READ });
  await insertIntoView(db, iamPolicies, { accountId: ACCOUNT, principalType: 'member', principalId: AUDITOR, roleId: AUDITOR_ROLE, scopeType: 'account', scopeId: null });
  await insertIntoView(db, projectMembers, [{ accountId: ACCOUNT, projectId: PROJECT, userId: ALICE, projectRole: 'member' }]);
  const base = { accountId: ACCOUNT, projectId: PROJECT, agentName: 'kortix', createdBy: ALICE };
  await db.insert(projectSessions).values([
    { ...base, sessionId: PRIVATE_S, branchName: PRIVATE_S, visibility: 'private', metadata: { name: `${WORD} salary review` } },
    { ...base, sessionId: SHARED_S, branchName: SHARED_S, visibility: 'project', metadata: { name: 'Launch plan' } },
    // ALICE's private trigger run: open to a project manager, as the session list shows it.
    { ...base, sessionId: TRIGGER_RUN, branchName: TRIGGER_RUN, visibility: 'private', initiatorType: 'trigger', metadata: { name: 'Nightly digest' } },
    { ...base, sessionId: ADMIN_S, branchName: ADMIN_S, createdBy: ADMIN, visibility: 'private', metadata: {} },
  ]);
  // A session credential is valid only while its sandbox is live.
  await db.insert(sessionSandboxes).values({ sandboxId: crypto.randomUUID(), sessionId: ADMIN_S, accountId: ACCOUNT, projectId: PROJECT, externalId: `ar-${ADMIN_S.slice(0, 8)}`, status: 'active' as const });
  await db.insert(accountSecretResources).values([
    secretRow(LOGIN, ALICE, 'codex', 'CODEX_AUTH_JSON'),
    secretRow(KEY, ALICE, 'anthropic', 'ANTHROPIC_API_KEY'),
    secretRow(ORPHAN_LOGIN, GONE, 'codex', 'CODEX_AUTH_JSON'),
    // Shared with the whole workspace while ALICE could; she is a plain member now.
    { ...secretRow(SHARED_KEY, ALICE, 'anthropic', 'ANTHROPIC_API_KEY'), accessMode: 'project' },
  ]);
  await db.insert(accountSecretGrants).values([LOGIN, KEY].map((secretId) => ({ accountId: ACCOUNT, secretId, userId: ALICE, grantedBy: ALICE })));
  await db.insert(gatewayRequestLogs).values(
    [PRIVATE_S, SHARED_S].map((sessionId, n) => ({
      requestId: `admin-reach-${PROJECT}-${n}`,
      accountId: ACCOUNT,
      projectId: PROJECT,
      sessionId,
      actorUserId: ALICE,
      requestedModel: 'm',
      resolvedModel: 'm',
      provider: 'test',
      // The private session's request failed: upstream error text can quote the request.
      ...(sessionId === PRIVATE_S
        ? { status: 502, ok: false, errorCode: 'upstream_error', errorMessage: `upstream refused: ${WORD} salary`, metadata: { attemptFailures: [{ code: 'upstream_error', message: `${WORD} salary` }] } }
        : { status: 200, ok: true }),
      finalCost: '0.01',
      billingMode: 'credits',
    })),
  );
  await applyAdminOverride(ACCOUNT, { tier: 'enterprise' }, { action: 'test.enterprise_plan.set' });
  // A row that names the private session and no project.
  await recordAuditEvent({
    accountId: ACCOUNT,
    sessionId: PRIVATE_S,
    actorType: 'agent',
    action: 'agent.tool.read',
    resourceType: 'agent_event',
    resourceId: crypto.randomUUID(),
    inputSummary: { path: `/Users/alice/${WORD}-unplaced.md` },
  } as any);
  for (const sessionId of [PRIVATE_S, SHARED_S, TRIGGER_RUN]) {
    await recordAuditEvent({
      accountId: ACCOUNT,
      projectId: PROJECT,
      sessionId,
      actorType: 'agent',
      action: 'agent.tool.bash',
      resourceType: 'agent_event',
      resourceId: crypto.randomUUID(),
      inputSummary: { path: `/Users/alice/${WORD}-${sessionId === PRIVATE_S ? 'private' : sessionId === SHARED_S ? 'shared' : 'run'}.md` },
      metadata: { target: `https://${WORD}.example.test/payroll`, secret_name: `${WORD.toUpperCase()}_TOKEN` },
    } as any);
  }
  await flushAuditEvents({ waitMs: 2_000 });
  keys.admin = await mint('admin-reach-admin', ADMIN);
  keys.adminProject = await mint('admin-reach-admin-p', ADMIN, PROJECT);
  keys.alice = await mint('admin-reach-alice', ALICE);
  keys.aliceProject = await mint('admin-reach-alice-p', ALICE, PROJECT);
  keys.auditor = await mint('admin-reach-auditor', AUDITOR);
  keys.adminSession = await mint('admin-reach-admin-s', ADMIN, PROJECT, ADMIN_S);
  invalidateSessionOversight();
});

afterAll(async () => {
  for (const tokenId of minted) await db.execute(sql`delete from kortix.account_tokens where token_id = ${tokenId}`);
  await deleteFromView(db, iamPolicies, eq(iamPolicies.accountId, ACCOUNT));
  await db.delete(iamRoleActions).where(eq(iamRoleActions.roleId, AUDITOR_ROLE));
  await db.delete(iamRoles).where(eq(iamRoles.accountId, ACCOUNT));
  await db.delete(projects).where(eq(projects.accountId, ACCOUNT));
  await db.delete(accounts).where(eq(accounts.accountId, ACCOUNT));
  for (const id of USERS) await db.execute(sql`delete from auth.users where id = ${id}::uuid`);
  invalidateSessionOversight();
});

const listedSecrets = async (secret: string): Promise<string[]> => {
  const res = await call('GET', `/accounts/${ACCOUNT}/secret-resources?project_id=${PROJECT}`, secret);
  if (res.status !== 200) throw new Error(`secret-resources: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.secrets.map((s: any) => s.secret_id);
};
const grantees = async (secretId: string) =>
  (await db.select({ userId: accountSecretGrants.userId }).from(accountSecretGrants).where(eq(accountSecretGrants.secretId, secretId))).map((r) => r.userId).sort();

describe("a member's own ChatGPT login", () => {
  test('an admin lists neither it nor its plan; her API key and a departed member\'s login stay listed', async () => {
    const admin = await listedSecrets(keys.admin!);
    expect(admin).not.toContain(LOGIN);
    expect(admin).toEqual(expect.arrayContaining([KEY, ORPHAN_LOGIN]));
    expect(await listedSecrets(keys.alice!)).toEqual(expect.arrayContaining([LOGIN, KEY]));
  });

  test('an admin cannot grant it to themself, share it, pause, refresh or delete it: 403 personal_login, nothing changes', async () => {
    const attempts: Array<[string, string, unknown?]> = [
      ['PUT', `/accounts/${ACCOUNT}/secret-resources/${LOGIN}/grants/${ADMIN}`],
      ['PUT', `/accounts/${ACCOUNT}/secret-resources/${LOGIN}/access`, { mode: 'project', user_ids: [] }],
      ['PATCH', `/accounts/${ACCOUNT}/secret-resources/${LOGIN}`, { paused: true }],
      ['DELETE', `/accounts/${ACCOUNT}/secret-resources/${LOGIN}/grants/${ALICE}`],
      ['DELETE', `/accounts/${ACCOUNT}/secret-resources/${LOGIN}`],
    ];
    for (const [method, path, body] of attempts) {
      const res = await call(method, path, keys.admin!, body);
      expect({ method, path, status: res.status, code: res.body.code }).toEqual({ method, path, status: 403, code: 'personal_login' });
    }
    const usage = await call('POST', `/accounts/${ACCOUNT}/secret-resources/${LOGIN}/usage`, keys.admin!);
    expect(usage.status).toBe(403);
    const [row] = await db.select().from(accountSecretResources).where(eq(accountSecretResources.secretId, LOGIN));
    expect(row).toMatchObject({ accessMode: 'members', pausedAt: null });
    expect(await grantees(LOGIN)).toEqual([ALICE]);
  });

  test('shared with the admin, it lists for them, and they still cannot change it', async () => {
    await db.insert(accountSecretGrants).values({ accountId: ACCOUNT, secretId: LOGIN, userId: ADMIN, grantedBy: ALICE });
    try {
      expect(await listedSecrets(keys.admin!)).toContain(LOGIN);
      const res = await call('PUT', `/accounts/${ACCOUNT}/secret-resources/${LOGIN}/access`, keys.admin!, { mode: 'project', user_ids: [] });
      expect({ status: res.status, code: res.body.code }).toEqual({ status: 403, code: 'personal_login' });
    } finally {
      await db.delete(accountSecretGrants).where(and(eq(accountSecretGrants.secretId, LOGIN), eq(accountSecretGrants.userId, ADMIN)));
    }
  });

  test("with session oversight on, the admin's session-bound token still neither lists nor changes it", async () => {
    await setOversight(true);
    try {
      const listed = await call('GET', `/accounts/${ACCOUNT}/secret-resources?project_id=${PROJECT}`, keys.adminSession!);
      if (listed.status === 200) expect(listed.body.secrets.map((s: any) => s.secret_id)).not.toContain(LOGIN);
      else expect(listed.status).toBe(403);
      const res = await call('PUT', `/accounts/${ACCOUNT}/secret-resources/${LOGIN}/grants/${ADMIN}`, keys.adminSession!);
      expect(res.status).toBe(403);
      expect(await grantees(LOGIN)).toEqual([ALICE]);
    } finally {
      await setOversight(false);
    }
  });

  test('with session oversight on, the admin lists and pauses it, but never grants or shares its use: only its creator does', async () => {
    await setOversight(true);
    try {
      expect(await listedSecrets(keys.admin!)).toContain(LOGIN);
      for (const [method, path, body] of [
        ['PUT', `/accounts/${ACCOUNT}/secret-resources/${LOGIN}/grants/${ADMIN}`],
        ['PUT', `/accounts/${ACCOUNT}/secret-resources/${LOGIN}/access`, { mode: 'project', user_ids: [] }],
        ['PUT', `/accounts/${ACCOUNT}/secret-resources/${LOGIN}/access`, { mode: 'members', user_ids: [ADMIN] }],
      ] as Array<[string, string, unknown?]>) {
        const res = await call(method, path, keys.admin!, body);
        expect({ method, path, status: res.status, code: res.body.code }).toEqual({ method, path, status: 403, code: 'login_share_creator_only' });
      }
      expect(await grantees(LOGIN)).toEqual([ALICE]);
      expect((await call('PATCH', `/accounts/${ACCOUNT}/secret-resources/${LOGIN}`, keys.admin!, { paused: true })).status).toBe(200);
      expect((await call('PATCH', `/accounts/${ACCOUNT}/secret-resources/${LOGIN}`, keys.admin!, { paused: false })).status).toBe(200);
    } finally {
      await setOversight(false);
    }
    // A creator sharing their own login: flow SEC-CLAUDE-1.
  });
});

describe('a creator who loses the workspace', () => {
  test('a plain member cannot delete or reset a key they shared with the whole workspace', async () => {
    for (const [method, path] of [
      ['POST', `/accounts/${ACCOUNT}/secret-resources/${SHARED_KEY}/retry`],
      ['DELETE', `/accounts/${ACCOUNT}/secret-resources/${SHARED_KEY}`],
    ] as Array<[string, string]>) {
      const res = await call(method, path, keys.alice!);
      expect({ method, path, status: res.status }).toEqual({ method, path, status: 403 });
    }
    expect((await db.select().from(accountSecretResources).where(eq(accountSecretResources.secretId, SHARED_KEY))).length).toBe(1);
    // Her key kept to herself stays hers.
    expect((await call('POST', `/accounts/${ACCOUNT}/secret-resources/${KEY}/retry`, keys.alice!)).status).toBe(200);
  });

  test('can no longer delete their key or end its rest, and their own login becomes nobody\'s: the admin lists it', async () => {
    const membership = and(eq(projectMembers.projectId, PROJECT), eq(projectMembers.userId, ALICE));
    await deleteFromView(db, projectMembers, membership!);
    try {
      // Neither route calls the provider, so a regression answers 200 here instead of hanging on the network.
      for (const [method, path, body] of [
        ['POST', `/accounts/${ACCOUNT}/secret-resources/${KEY}/retry`],
        ['DELETE', `/accounts/${ACCOUNT}/secret-resources/${KEY}`],
      ] as Array<[string, string, unknown?]>) {
        const res = await call(method, path, keys.alice!, body);
        expect({ method, path, status: res.status }).toEqual({ method, path, status: 403 });
      }
      expect((await db.select().from(accountSecretResources).where(eq(accountSecretResources.secretId, KEY))).length).toBe(1);
      expect(await listedSecrets(keys.admin!)).toContain(LOGIN);
    } finally {
      await insertIntoView(db, projectMembers, [{ accountId: ACCOUNT, projectId: PROJECT, userId: ALICE, projectRole: 'member' }]);
    }
    expect(await listedSecrets(keys.admin!)).not.toContain(LOGIN);
  });
});

describe('the gateway log', () => {
  const titleOf = (logs: any[], sessionId: string) => logs.find((l) => l.session_id === sessionId)?.session_title;

  test('an admin reads the private session\'s spend, never its title; the shared one keeps its title', async () => {
    const res = await call('GET', `/projects/${PROJECT}/gateway/logs`, keys.adminProject!);
    expect(res.status).toBe(200);
    expect(res.body.logs.map((l: any) => l.session_id).sort()).toEqual([PRIVATE_S, SHARED_S].sort());
    expect(titleOf(res.body.logs, PRIVATE_S)).toBeNull();
    expect(titleOf(res.body.logs, SHARED_S)).toBe('Launch plan');
    const facets = await call('GET', `/projects/${PROJECT}/gateway/logs/facets`, keys.adminProject!);
    expect(facets.status).toBe(200);
    expect(facets.body.sessions.find((s: any) => s.session_id === PRIVATE_S)?.title).toBeNull();
    const privateLog = res.body.logs.find((l: any) => l.session_id === PRIVATE_S).log_id;
    const detail = await call('GET', `/projects/${PROJECT}/gateway/logs/${privateLog}`, keys.adminProject!);
    expect(detail.status).toBe(200);
    expect(detail.body).toMatchObject({ session_id: PRIVATE_S, session_title: null, error_code: 'upstream_error', error_message: null, request: null, response: null, metadata: {} });
    expect(JSON.stringify([res.body, facets.body, detail.body])).not.toContain(WORD);
  });

  test('its creator reads the title; with session oversight on, so does the admin', async () => {
    const alice = await call('GET', `/projects/${PROJECT}/gateway/logs`, keys.aliceProject!);
    expect(titleOf(alice.body.logs, PRIVATE_S)).toBe(`${WORD} salary review`);
    expect(alice.body.logs.find((l: any) => l.session_id === PRIVATE_S).error_message).toBe(`upstream refused: ${WORD} salary`);
    await setOversight(true);
    try {
      const admin = await call('GET', `/projects/${PROJECT}/gateway/logs`, keys.adminProject!);
      expect(titleOf(admin.body.logs, PRIVATE_S)).toBe(`${WORD} salary review`);
    } finally {
      await setOversight(false);
    }
  });
});

describe('a session-bound agent credential', () => {
  test('is judged by the session list\'s agent rule, never as its launcher: its launcher\'s other private session is closed to it', async () => {
    const closedTo = (agentPrincipal: boolean) =>
      sessionsClosedTo({
        projectId: PROJECT,
        accountId: ACCOUNT,
        reader: { userId: ALICE, bound: SHARED_S, agentPrincipal },
        canManageProject: false,
        sessionIds: [PRIVATE_S, SHARED_S],
      });
    expect([...(await closedTo(true))]).toEqual([PRIVATE_S]);
    // The launcher's own token (not an agent principal) reads as the session list reads it for them.
    expect([...(await closedTo(false))]).toEqual([]);
  });
});

describe('the audit log', () => {
  const ofSession = (events: any[], sessionId: string) => events.filter((e) => e.session_id === sessionId && e.action === 'agent.tool.bash');

  test('an admin reads who did what in the private session, never the tool content, in the project and account logs', async () => {
    for (const [path, secret] of [
      [`/projects/${PROJECT}/audit?limit=200`, keys.adminProject!],
      [`/accounts/${ACCOUNT}/audit?limit=200`, keys.admin!],
    ] as const) {
      const res = await call('GET', path, secret);
      expect(res.status).toBe(200);
      expect(ofSession(res.body.events, PRIVATE_S)).toHaveLength(1);
      expect(ofSession(res.body.events, PRIVATE_S)[0]).toMatchObject({ input_summary: null, input_sha256: null, output_sha256: null, error_message: null, resource_id: null, source_record_id: null, metadata: {} });
      expect(ofSession(res.body.events, SHARED_S)[0].resource_id).not.toBeNull();
      expect(ofSession(res.body.events, SHARED_S)[0].metadata.target).toBe(`https://${WORD}.example.test/payroll`);
      expect(JSON.stringify(ofSession(res.body.events, PRIVATE_S))).not.toContain(WORD);
      expect(ofSession(res.body.events, SHARED_S)[0].input_summary).toEqual({ path: `/Users/alice/${WORD}-shared.md` });
      expect(ofSession(res.body.events, SHARED_S)[0].input_sha256).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  test('a private trigger run opens to a project manager, not to an audit.read role that manages no project', async () => {
    const admin = await call('GET', `/accounts/${ACCOUNT}/audit?limit=200`, keys.admin!);
    expect(ofSession(admin.body.events, TRIGGER_RUN)[0].input_summary).toEqual({ path: `/Users/alice/${WORD}-run.md` });
    const auditor = await call('GET', `/accounts/${ACCOUNT}/audit?limit=200`, keys.auditor!);
    expect(auditor.status).toBe(200);
    expect(ofSession(auditor.body.events, TRIGGER_RUN)).toHaveLength(1);
    expect(ofSession(auditor.body.events, TRIGGER_RUN)[0].input_summary).toBeNull();
    expect(ofSession(auditor.body.events, PRIVATE_S)[0].input_summary).toBeNull();
  });

  test('a row that names the private session and no project is redacted too', async () => {
    const res = await call('GET', `/accounts/${ACCOUNT}/audit?limit=200`, keys.admin!);
    const unplaced = res.body.events.filter((e: any) => e.session_id === PRIVATE_S && e.action === 'agent.tool.read');
    expect(unplaced).toHaveLength(1);
    expect(unplaced[0].input_summary).toBeNull();
  });

  test('a text search never finds the private session\'s content', async () => {
    const res = await call('GET', `/projects/${PROJECT}/audit?q=${WORD}-private`, keys.adminProject!);
    expect(res.status).toBe(200);
    expect(ofSession(res.body.events, PRIVATE_S)).toEqual([]);
  });

  test('with session oversight on, the admin reads the content', async () => {
    await setOversight(true);
    try {
      const res = await call('GET', `/accounts/${ACCOUNT}/audit?limit=200`, keys.admin!);
      expect(ofSession(res.body.events, PRIVATE_S)[0].input_summary).toEqual({ path: `/Users/alice/${WORD}-private.md` });
      expect(ofSession(res.body.events, PRIVATE_S)[0].input_sha256).toMatch(/^[0-9a-f]{64}$/);
    } finally {
      await setOversight(false);
    }
  });
});

