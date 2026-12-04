/**
 * The writers of the config write path suites (real Postgres): on one
 * workspace, an owner, an editor without `project.connector.write` and
 * `project.config.automerge`, a filer who also lacks `project.agent.write`, an
 * agent writer who lacks `project.file.write` instead, a governed agent
 * session of `worker` that holds `project.agent.write` and
 * `project.file.write`, no connector, no secret, and a second governed
 * session of `worker` that holds `project.agent.write` and
 * `project.config.automerge` only. Synthetic names and `@example.test`
 * addresses only.
 */
import { sql } from 'drizzle-orm';
import { accountMembers, projectSessions, sessionSandboxes } from '@kortix/db';
import { db } from '../../shared/db';
import { clearAuthorizeCaches } from '../../iam/authorize';
import { tokenCredential, type Actor } from '../../iam/actor';
import { createAccountToken } from '../../repositories/account-tokens';
import { ensureAgentServiceAccount } from '../../repositories/service-accounts';
import { insertIntoView } from './compat-views';

export async function seedConfigWriters(projectId: string, accountId: string, prefix: string) {
  const owner = crypto.randomUUID();
  const editor = crypto.randomUUID();
  const filer = crypto.randomUUID();
  const agentWriter = crypto.randomUUID();
  for (const [id, name] of [[owner, 'Synthetic Owner'], [editor, 'Synthetic Editor'], [filer, 'Synthetic Filer'], [agentWriter, 'Synthetic Agent Writer']] as const) {
    await db.execute(sql`
      insert into auth.users (id, email, instance_id, aud, role, raw_user_meta_data)
      values (${id}::uuid, ${`${prefix}-${id.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', ${JSON.stringify({ name })}::jsonb)`);
  }
  await insertIntoView(db, accountMembers, [
    { userId: owner, accountId, accountRole: 'owner' },
    { userId: editor, accountId, accountRole: 'member', isSuperAdmin: false },
    { userId: filer, accountId, accountRole: 'member', isSuperAdmin: false },
    { userId: agentWriter, accountId, accountRole: 'member', isSuperAdmin: false },
  ]);
  // The editor: every Manager action except project.connector.write and project.config.automerge.
  const role = crypto.randomUUID();
  await db.execute(sql`
    insert into kortix.roles (role_id, account_id, key, name, scope_type, is_system)
    values (${role}, ${accountId}, ${`${prefix}-editor-${role.slice(0, 8)}`}, 'Editor without connectors', 'project', false)`);
  await db.execute(sql`
    insert into kortix.role_permissions (role_id, action)
    select ${role}::uuid, rp.action from kortix.role_permissions rp
      join kortix.roles r on r.role_id = rp.role_id
     where r.account_id is null and r.key = 'manager' and rp.action not in ('project.connector.write', 'project.config.automerge')`);
  await db.execute(sql`
    insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id)
    values (${accountId}, 'user', ${editor}, ${role}, 'project', ${projectId})`);
  // The filer: the editor's actions without project.agent.write (it keeps project.file.write and project.skill.write).
  const filerRole = crypto.randomUUID();
  await db.execute(sql`
    insert into kortix.roles (role_id, account_id, key, name, scope_type, is_system)
    values (${filerRole}, ${accountId}, ${`${prefix}-filer-${filerRole.slice(0, 8)}`}, 'Files without agents', 'project', false)`);
  await db.execute(sql`
    insert into kortix.role_permissions (role_id, action)
    select ${filerRole}::uuid, action from kortix.role_permissions where role_id = ${role}::uuid and action <> 'project.agent.write'`);
  await db.execute(sql`
    insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id)
    values (${accountId}, 'user', ${filer}, ${filerRole}, 'project', ${projectId})`);
  // The agent writer: the editor's actions without project.file.write (it keeps project.agent.write; no project.connector.write).
  const agentWriterRole = crypto.randomUUID();
  await db.execute(sql`
    insert into kortix.roles (role_id, account_id, key, name, scope_type, is_system)
    values (${agentWriterRole}, ${accountId}, ${`${prefix}-agents-${agentWriterRole.slice(0, 8)}`}, 'Agents without files', 'project', false)`);
  await db.execute(sql`
    insert into kortix.role_permissions (role_id, action)
    select ${agentWriterRole}::uuid, action from kortix.role_permissions where role_id = ${role}::uuid and action <> 'project.file.write'`);
  await db.execute(sql`
    insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id)
    values (${accountId}, 'user', ${agentWriter}, ${agentWriterRole}, 'project', ${projectId})`);
  // A governed agent session of `worker`: it holds project.agent.write and project.file.write, no connector, no secret.
  const sessionId = crypto.randomUUID();
  await db.insert(projectSessions).values({ sessionId, accountId, projectId, branchName: `session-${sessionId.slice(0, 8)}`, agentName: 'worker', createdBy: owner });
  await db.insert(sessionSandboxes).values({ sandboxId: sessionId, sessionId, accountId, projectId, status: 'active', externalId: `${prefix}-${sessionId.slice(0, 8)}` });
  const serviceAccountId = await ensureAgentServiceAccount({ accountId, projectId, agentName: 'worker' });
  const token = await createAccountToken({
    accountId,
    userId: owner,
    projectId,
    sessionId,
    name: 'synthetic-session',
    agentGrant: { agent: 'worker', permissions: ['project.agent.write', 'project.file.write'], connectors: [], env: [], apps: [] },
    serviceAccountId,
  });
  // A second governed session of `worker`: it holds project.agent.write and project.config.automerge, nothing else.
  const automergeSessionId = crypto.randomUUID();
  await db.insert(projectSessions).values({
    sessionId: automergeSessionId,
    accountId,
    projectId,
    branchName: `session-${automergeSessionId.slice(0, 8)}`,
    agentName: 'worker',
    createdBy: owner,
  });
  await db.insert(sessionSandboxes).values({
    sandboxId: automergeSessionId,
    sessionId: automergeSessionId,
    accountId,
    projectId,
    status: 'active',
    externalId: `${prefix}-${automergeSessionId.slice(0, 8)}`,
  });
  const automergeToken = await createAccountToken({
    accountId,
    userId: owner,
    projectId,
    sessionId: automergeSessionId,
    name: 'synthetic-automerge-session',
    agentGrant: { agent: 'worker', permissions: ['project.agent.write', 'project.config.automerge'], connectors: [], env: [], apps: [] },
    serviceAccountId,
  });
  clearAuthorizeCaches();
  const person = (userId: string): Actor => ({ userId, accountId, credential: { kind: 'jwt' }, ctx: {} });
  const agent: Actor = { userId: owner, accountId, credential: await tokenCredential(token.tokenId, accountId, sessionId), ctx: {} };
  const automerger: Actor = { userId: owner, accountId, credential: await tokenCredential(automergeToken.tokenId, accountId, automergeSessionId), ctx: {} };
  return {
    owner: person(owner),
    editor: person(editor),
    filer: person(filer),
    agentWriter: person(agentWriter),
    agent,
    automerger,
    sessionId,
    ownerId: owner,
    filerId: filer,
    /** The governed session's bearer, for a request over HTTP. */
    agentToken: token.secretKey,
  };
}
