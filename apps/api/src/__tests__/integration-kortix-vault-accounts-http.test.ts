/**
 * Kortix Vault: one vault is one connector account, shared like any other.
 *
 * Drives the REAL app and PostgreSQL through `POST .../call` (the route the
 * CLI, the SDK and the web page all reach), with the in-process Vault server:
 *
 *   - an agent's first call creates its own vault account, shared with that
 *     agent only, and runs in it without naming an account;
 *   - another agent never reaches that vault, whatever it names;
 *   - a person gets a private vault, and reaches an agent's vault only once it
 *     is shared with them (the Share dialog's grant), then by naming it;
 *   - the account an older install shared with everyone is retired;
 *   - a vault a person revoked is never brought back.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  accountMembers,
  accountTokens,
  connectorActions,
  connectorConnections,
  connectors,
  projectSessions,
  projects,
  roleAssignments,
  serviceAccounts,
  sessionSandboxes,
} from '@kortix/db';
import { and, eq, inArray } from 'drizzle-orm';
import { kortixAgentTools, toolListing } from '../connectors/kortix-agent/catalog';
import { kortixAgentMcpUrl } from '../connectors/kortix-agent/host';
import { normalizeMcp } from '../connectors/normalize';
import { clearAuthorizeCaches } from '../iam/authorize';
import { app } from '../index';
import { createAccountToken } from '../repositories/account-tokens';
import { ensureAgentServiceAccount } from '../repositories/service-accounts';
import { db } from '../shared/db';
import { deleteFromView, insertIntoView } from './helpers/compat-views';
import { localTestDatabaseUrl, removeSeeded, seedProject, seedSession, type SeededProject } from './helpers/integration-fixtures';

const ADMIN = crypto.randomUUID();
const SLUG = 'kortix-vault';

let project: SeededProject;
let connectorId = '';
let legacyShared = '';
const tokens = { sales: '', support: '', admin: '' };
const serviceAccountOf = new Map<string, string>();
const sessions: string[] = [];

function request(method: string, path: string, token: string, body?: unknown) {
  return app.request(path, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function call(token: string, action: string, args: Record<string, unknown> = {}, account?: string) {
  const response = await request('POST', `/v1/connectors/projects/${project.project_id}/call`, token, {
    connector: SLUG,
    action,
    args,
    ...(account ? { account } : {}),
  });
  return (await response.json()) as {
    ok?: boolean;
    reason?: string;
    account?: { label?: string; owner_type?: string };
    output?: { items?: Array<{ label: string }>; caller_only?: Record<string, string> };
  };
}

async function agentToken(agent: string): Promise<string> {
  const sessionId = await seedSession(project, ADMIN);
  await db.update(projectSessions).set({ agentName: agent }).where(eq(projectSessions.sessionId, sessionId));
  await db.insert(sessionSandboxes).values({
    sandboxId: crypto.randomUUID(),
    sessionId,
    accountId: project.account_id,
    projectId: project.project_id,
    status: 'active',
    externalId: `vault-${sessionId.slice(0, 8)}`,
  });
  sessions.push(sessionId);
  const serviceAccountId = await ensureAgentServiceAccount({ accountId: project.account_id, projectId: project.project_id, agentName: agent });
  serviceAccountOf.set(agent, serviceAccountId);
  const token = await createAccountToken({
    accountId: project.account_id,
    userId: ADMIN,
    projectId: project.project_id,
    sessionId,
    name: `${agent} session`,
    agentGrant: { agent, permissions: 'all', connectors: ['github'], env: 'all' },
    serviceAccountId,
  });
  return token.secretKey;
}

const vaultRows = () =>
  db
    .select({ connectionId: connectorConnections.connectionId, label: connectorConnections.label, ownerType: connectorConnections.ownerType, status: connectorConnections.status })
    .from(connectorConnections)
    .where(eq(connectorConnections.connectorId, connectorId));

beforeAll(async () => {
  localTestDatabaseUrl();
  project = await seedProject('kortix-vault-accounts');
  await db
    .update(projects)
    .set({ repoUrl: 'file:///nonexistent/kortix-vault-accounts.git', metadata: { experimental: { agent_vault: true } } })
    .where(eq(projects.projectId, project.project_id));
  await insertIntoView(db, accountMembers, { accountId: project.account_id, userId: ADMIN, accountRole: 'owner' });

  const [connector] = await db
    .insert(connectors)
    .values({
      accountId: project.account_id,
      projectId: project.project_id,
      slug: SLUG,
      name: 'Kortix Vault',
      providerType: 'mcp',
      config: { url: kortixAgentMcpUrl('vault'), auth: { in: 'header', name: 'Authorization', type: 'bearer', prefix: 'Bearer' }, transport: 'http' },
    })
    .returning({ connectorId: connectors.connectorId });
  connectorId = connector!.connectorId;
  await db.insert(connectorActions).values(
    normalizeMcp(kortixAgentTools('vault').map(toolListing) as never[]).map((a) => ({
      connectorId,
      path: a.path,
      name: a.name,
      description: a.description,
      inputSchema: a.inputSchema,
      outputSchema: a.outputSchema,
      risk: a.risk,
      binding: a.binding as unknown as Record<string, unknown>,
    })),
  );
  // The account an older install created for everyone.
  const [shared] = await db
    .insert(connectorConnections)
    .values({ accountId: project.account_id, projectId: project.project_id, connectorId, ownerType: 'project', ownerId: null, label: 'Kortix Vault', status: 'active', metadata: { default_slot: 'project' } })
    .returning({ connectionId: connectorConnections.connectionId });
  legacyShared = shared!.connectionId;

  tokens.sales = await agentToken('sales');
  tokens.support = await agentToken('support');
  tokens.admin = (await createAccountToken({ accountId: project.account_id, userId: ADMIN, projectId: project.project_id, name: 'admin', agentGrant: null })).secretKey;
  clearAuthorizeCaches();
});

afterAll(async () => {
  await db.delete(roleAssignments).where(eq(roleAssignments.accountId, project.account_id));
  await db.delete(accountTokens).where(eq(accountTokens.projectId, project.project_id));
  await db.delete(connectorConnections).where(eq(connectorConnections.connectorId, connectorId));
  await db.delete(connectors).where(eq(connectors.connectorId, connectorId));
  // A sandbox identity is deletable once its session is marked deleted.
  await db.update(projectSessions).set({ metadata: { deletedAt: 'cleanup' } }).where(inArray(projectSessions.sessionId, sessions));
  await db.delete(sessionSandboxes).where(inArray(sessionSandboxes.sessionId, sessions));
  await db.delete(projectSessions).where(inArray(projectSessions.sessionId, sessions));
  await db.delete(serviceAccounts).where(eq(serviceAccounts.accountId, project.account_id));
  await deleteFromView(db, accountMembers, eq(accountMembers.accountId, project.account_id));
  await removeSeeded([project]);
});

describe('Kortix Vault: one vault per account, migrated PostgreSQL, real /call', () => {
  test("an agent's first call creates its own vault, shared with it alone, and runs there", async () => {
    const saved = await call(tokens.sales, 'save_item', { url: 'https://shop.example.test', login: 'sales@example.test', password: 'sales-secret' });
    expect(saved, JSON.stringify(saved)).toMatchObject({ ok: true, account: { label: 'sales', owner_type: 'project' } });

    const rows = await vaultRows();
    const sales = rows.find((r) => r.label === 'sales')!;
    expect(sales).toMatchObject({ ownerType: 'project', status: 'active' });
    const grants = await db
      .select({ principalType: roleAssignments.principalType, principalId: roleAssignments.principalId })
      .from(roleAssignments)
      .where(and(eq(roleAssignments.objectType, 'connection'), eq(roleAssignments.objectId, sales.connectionId)));
    expect(grants).toEqual([{ principalType: 'service_account', principalId: serviceAccountOf.get('sales')! }]);
    // The account an older install shared with everyone is retired.
    expect(rows.find((r) => r.connectionId === legacyShared)?.status).toBe('revoked');

    // Again: the same vault, no second account.
    expect((await call(tokens.sales, 'get_item', { url: 'https://shop.example.test' })).output?.caller_only?.password).toBe('sales-secret');
    expect((await vaultRows()).filter((r) => r.label.startsWith('sales'))).toHaveLength(1);
  });

  test('another agent works in its own vault and never reaches the first one', async () => {
    const own = await call(tokens.support, 'list_items');
    expect(own, JSON.stringify(own)).toMatchObject({ ok: true, account: { label: 'support' } });
    expect(own.output?.items).toEqual([]);
    for (const named of ['sales', (await vaultRows()).find((r) => r.label === 'sales')!.connectionId]) {
      const refused = await call(tokens.support, 'get_item', { url: 'https://shop.example.test' }, named);
      expect(refused.ok).not.toBe(true);
    }
  });

  test('a person has a private vault, and reaches an agent vault once it is shared with them', async () => {
    const own = await call(tokens.admin, 'list_items');
    expect(own, JSON.stringify(own)).toMatchObject({ ok: true, account: { owner_type: 'member', label: 'Personal vault' } });
    expect((await call(tokens.admin, 'list_items', {}, 'sales')).ok).not.toBe(true);

    const sales = (await vaultRows()).find((r) => r.label === 'sales')!;
    const share = await request('POST', `/v1/workspaces/${project.project_id}/iam/assignments`, tokens.admin, {
      principal_type: 'user',
      principal_id: ADMIN,
      role_key: 'agent-user',
      scope_type: 'project',
      scope_id: project.project_id,
      object_type: 'connection',
      object_id: sales.connectionId,
    });
    expect(share.status, await share.clone().text()).toBeLessThan(300);
    clearAuthorizeCaches();

    const shared = await call(tokens.admin, 'list_items', {}, 'sales');
    expect(shared).toMatchObject({ ok: true, account: { label: 'sales' } });
    expect(shared.output?.items?.map((i) => i.label)).toEqual(['shop.example.test (sales@example.test)']);
    // With two vaults reachable, the person's own stays the default.
    expect(await call(tokens.admin, 'list_items')).toMatchObject({ ok: true, account: { label: 'Personal vault' } });
    // And the agent keeps running in its own vault, though the person now reaches it too.
    expect(await call(tokens.sales, 'list_items')).toMatchObject({ ok: true, account: { label: 'sales' } });
  });

  test('a vault a person revoked is never brought back', async () => {
    const support = (await vaultRows()).find((r) => r.label === 'support')!;
    await db.update(connectorConnections).set({ status: 'revoked' }).where(eq(connectorConnections.connectionId, support.connectionId));
    expect((await call(tokens.support, 'list_items')).ok).not.toBe(true);
    expect((await vaultRows()).find((r) => r.connectionId === support.connectionId)?.status).toBe('revoked');
    expect((await vaultRows()).filter((r) => r.label.startsWith('support'))).toHaveLength(1);
  });
});
