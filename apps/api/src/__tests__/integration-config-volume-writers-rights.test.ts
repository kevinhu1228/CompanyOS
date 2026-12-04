/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`,
 * git from local bare repositories): who may write, flag `config_volume` on
 * (Config Volume Plan P4.2). The volume runs its section checks
 * (`applyConfigChange`); git runs none of them. Each difference the
 * writers' header lists (`projects/lib/config-save.ts`) is pinned here with
 * its status and code, except "a person past a secret finding", which
 * `integration-config-volume-writers-direct.test.ts` pins:
 *
 * - connector delete and policy-set rename that rewrite
 *   `agents[].policy_sets`: `project.agent.write` (a policy-set delete
 *   rewrites no agent: a set in use is refused on both stores);
 * - the in-request connector move that rewrites Composio triggers:
 *   `project.trigger.update`;
 * - a `prompt_file` outside `agents/`: `project.file.write`;
 * - the account rename: `project.settings.write`;
 * - a skill folder over 500 paths: 400 `config_change_too_large`.
 *
 * Also: a governed session writes the default branch through the file
 * editor (403); a served workspace resolves no git credential (connector
 * create, App create); the in-request move saves on the volume (read-back).
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { MANIFEST, call, writeRefusalFixtures } = await import('./helpers/config-volume-write-refusal');
const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { createLocalGitUpstream } = await import('./helpers/local-git-upstream');
const { seedConfigWriters } = await import('./helpers/config-change-writers');
const { insertIntoView } = await import('./helpers/compat-views');
const { createHash } = await import('node:crypto');
const { sql } = await import('drizzle-orm');
const { accountMembers, connectionCredentials, connectors, projectTriggerRuntime } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { config } = await import('../config');
const { clearAuthorizeCaches } = await import('../iam/authorize');
const { createAccountToken } = await import('../repositories/account-tokens');
const { ensureAgentServiceAccount } = await import('../repositories/service-accounts');
const gitAuth = await import('../projects/lib/git');

const fake = fakePlatinum();
const cache = createLocalGitUpstream('config-volume-writers-rights');
const { tipOf, workspace, remove } = writeRefusalFixtures(fake, { prefix: 'kortix-cv-writers-rights-' });
const previousLocalDev = process.env.KORTIX_LOCAL_DEV;
const previousClients = config.KORTIX_OAUTH_CLIENTS;
// The save retries wait 0.5 s and 1 s: a fake clock, no real sleep.
const sleep = spyOn(Bun, 'sleep').mockImplementation(async () => undefined);

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-config-volume-writers-rights');
  fake.install();
  process.env.KORTIX_LOCAL_DEV = '1';
  // A synthetic Google client: the Gmail app is a move target on this deployment.
  (config as { KORTIX_OAUTH_CLIENTS?: string }).KORTIX_OAUTH_CLIENTS = JSON.stringify({ google: { client_id: 'synthetic-client', client_secret: 'synthetic-secret' } });
});
afterEach(() => {
  fake.beforeCommit = null;
  fake.clearFaults();
});
afterAll(() => {
  if (previousLocalDev === undefined) delete process.env.KORTIX_LOCAL_DEV;
  else process.env.KORTIX_LOCAL_DEV = previousLocalDev;
  (config as { KORTIX_OAUTH_CLIENTS?: string }).KORTIX_OAUTH_CLIENTS = previousClients;
  sleep.mockRestore();
  fake.uninstall();
  cache.remove();
  remove();
});

const volumeOf = (w: Workspace) => fake.volumes.get(`vol_${w.label.replace(/[^a-z0-9]/g, '')}`)!;
const headOf = (w: Workspace) => [...volumeOf(w).keys()].at(-1)!;
const fileAtHead = (w: Workspace, path: string) => {
  const content = volumeOf(w).get(headOf(w))!.get(path);
  return typeof content === 'string' ? content : content === undefined ? null : new TextDecoder().decode(content);
};
const as = (w: Workspace, token: string): Workspace => ({ ...w, token });
const plansSince = (mark: number) => fake.writes.slice(mark).filter((x) => x.op === 'plan');
const commitsSince = (mark: number) => fake.writes.slice(mark).filter((x) => x.op === 'commit');
const blobSha = (content: string) => {
  const bytes = Buffer.from(content, 'utf8');
  return createHash('sha1').update(`blob ${bytes.byteLength}\0`).update(bytes).digest('hex');
};

/**
 * A new member of `w`'s account and its bearer. `project`: the Manager's
 * actions on `w`'s project without `without`. `account`: only `actions`, at
 * account scope.
 */
async function member(w: Workspace, role: { project: { without: string } } | { account: string[] }): Promise<string> {
  const userId = crypto.randomUUID();
  await db.execute(sql`
    insert into auth.users (id, email, instance_id, aud, role)
    values (${userId}::uuid, ${`cvwr-${userId.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`);
  await insertIntoView(db, accountMembers, [{ userId, accountId: w.accountId, accountRole: 'member', isSuperAdmin: false }]);
  const roleId = crypto.randomUUID();
  const scope = 'project' in role ? 'project' : 'account';
  await db.execute(sql`
    insert into kortix.roles (role_id, account_id, key, name, scope_type, is_system)
    values (${roleId}, ${w.accountId}, ${`cvwr-${roleId.slice(0, 8)}`}, 'Synthetic role', ${scope}, false)`);
  if ('project' in role) {
    await db.execute(sql`
      insert into kortix.role_permissions (role_id, action)
      select ${roleId}::uuid, rp.action from kortix.role_permissions rp
        join kortix.roles r on r.role_id = rp.role_id
       where r.account_id is null and r.key = 'manager' and rp.action <> ${role.project.without}`);
    await db.execute(sql`
      insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id)
      values (${w.accountId}, 'user', ${userId}, ${roleId}, 'project', ${w.projectId})`);
  } else {
    for (const action of role.account) await db.execute(sql`insert into kortix.role_permissions (role_id, action) values (${roleId}::uuid, ${action})`);
    await db.execute(sql`
      insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id)
      values (${w.accountId}, 'user', ${userId}, ${roleId}, 'account', null)`);
  }
  clearAuthorizeCaches();
  return (await createAccountToken({ accountId: w.accountId, userId, name: 'synthetic-member' })).secretKey;
}

/** The 403 a section check answers (`buildDenialError`): the action the role lacks. */
const denied = (action: string) => ({ status: 403, body: { error: true, code: 'project_role_insufficient', action } });

describe('who may write, flag on: the volume runs its section checks', () => {
  const WITH_SETS = MANIFEST.replace('    secrets: [SIDE_KEY]\n', '    secrets: [SIDE_KEY]\n    policy_sets:\n      side-conn: synthetic\n').replace(
    '    url: http://127.0.0.1:9/mcp\n',
    '    url: http://127.0.0.1:9/mcp\n    policy_sets:\n      synthetic:\n        description: Synthetic policy\n',
  );
  const connector = (w: Workspace, rest = '') => `/v1/connectors/projects/${w.projectId}/connectors/side-conn${rest}`;

  test('connector delete and policy-set rename that rewrite agents[].policy_sets: 403 project.agent.write for a member without it, nothing saved', async () => {
    const w = await workspace('on', { volume: { 'kortix.yaml': WITH_SETS } });
    const writer = as(w, await member(w, { project: { without: 'project.agent.write' } }));
    const base = headOf(w);
    expect(await call(writer, 'DELETE', connector(w))).toMatchObject(denied('project.agent.write'));
    expect(await call(writer, 'PUT', connector(w, '/policy-sets/synthetic/name'), { name: 'renamed' })).toMatchObject(denied('project.agent.write'));
    // A policy-set delete rewrites no agent: a set an agent uses is refused on both stores.
    expect(await call(writer, 'DELETE', connector(w, '/policy-sets/synthetic'))).toMatchObject({ status: 409, body: { code: 'policy_set_in_use' } });
    expect(headOf(w)).toBe(base);
  });

  test('a prompt_file outside agents/: 403 project.file.write for a member who holds project.agent.write only, nothing saved', async () => {
    const PROMPTED = MANIFEST.replace('    secrets: [SIDE_KEY]\n', '    secrets: [SIDE_KEY]\n    prompt_file: prompts/worker.md\n');
    const w = await workspace('on', { volume: { 'kortix.yaml': PROMPTED, 'prompts/worker.md': 'Synthetic prompt.\n' } });
    const writers = await seedConfigWriters(w.projectId, w.accountId, 'cvwr');
    const agentWriter = as(w, (await createAccountToken({ accountId: w.accountId, userId: writers.agentWriter.userId, name: 'synthetic-agent-writer' })).secretKey);
    const read = await call(w, 'GET', `/v1/projects/${w.projectId}/agents/worker/config`);
    expect(read.status).toBe(200);
    const block = read.body.block as Record<string, unknown>;
    const base = headOf(w);
    const r = await call(agentWriter, 'PUT', `/v1/projects/${w.projectId}/agents/worker/config`, {
      ...block,
      behavior: { ...(block.behavior as Record<string, unknown>), prompt: 'A new synthetic prompt.' },
    });
    expect(r).toMatchObject(denied('project.file.write'));
    expect(headOf(w)).toBe(base);
    expect(fileAtHead(w, 'prompts/worker.md')).toBe('Synthetic prompt.\n');
  });

  test('the account rename: 403 project.settings.write for a member who holds account.write only (the route checks account.write), nothing renamed', async () => {
    const w = await workspace('on');
    const renamer = as(w, await member(w, { account: ['account.write'] }));
    const base = headOf(w);
    const r = await call(renamer, 'PATCH', `/v1/accounts/${w.accountId}`, { name: 'Synthetic Renamed' });
    expect(r).toMatchObject(denied('project.settings.write'));
    expect(headOf(w)).toBe(base);
  });

  test('a skill folder over 500 paths: removal answers 400 config_change_too_large, nothing saved', async () => {
    const files: Record<string, string> = {
      'kortix.yaml': `${MANIFEST}skills:\n  big-skill: skills/big-skill\n`,
      'skills/big-skill/SKILL.md': '---\nname: big-skill\ndescription: synthetic\n---\n\n# big-skill\n',
    };
    for (let i = 0; i < 500; i++) files[`skills/big-skill/refs/ref-${String(i).padStart(3, '0')}.md`] = `synthetic ${i}\n`;
    const w = await workspace('on', { volume: files });
    const base = headOf(w);
    const r = await call(w, 'POST', `/v1/projects/${w.projectId}/skills/remove`, { folder: 'skills/big-skill', confirm: true });
    expect(r).toMatchObject({ status: 400, body: { code: 'config_change_too_large' } });
    expect(headOf(w)).toBe(base);
  });
});

const MOVABLE = `${MANIFEST}  - slug: mail-in\n    type: event\n    connector: mail\n    event: GMAIL_NEW_GMAIL_MESSAGE\n    prompt: synthetic\n`.replace(
  'connectors:\n',
  'connectors:\n  - slug: mail\n    provider: composio\n    app: gmail\n',
);

/** A served workspace whose `mail` connector started a move and signed in: the next move call finishes it in the request. */
async function signedInMove() {
  const w = await workspace('on', { volume: { 'kortix.yaml': MOVABLE } });
  const [row] = await db
    .insert(connectors)
    .values({ accountId: w.accountId, projectId: w.projectId, slug: 'mail', name: 'mail', providerType: 'composio', config: { app: 'gmail' } })
    .returning({ connectorId: connectors.connectorId });
  await db.insert(projectTriggerRuntime).values({
    projectId: w.projectId,
    slug: 'mail-in',
    triggerType: 'event',
    scheduleSpec: { event: { connector: 'mail', type: 'GMAIL_NEW_GMAIL_MESSAGE', config: {} } },
  });
  const started = await call(w, 'POST', `/v1/projects/${w.projectId}/connectors/mail/move`, {});
  expect(started).toMatchObject({ status: 200, body: { status: 'sign_in' } });
  await db.insert(connectionCredentials).values({
    connectorId: row!.connectorId,
    connectionId: String(started.body.connection_id),
    kind: 'oauth2_delegated',
    valueEnc: 'synthetic',
  });
  return w;
}

describe('the in-request connector move (a Composio connector with an event trigger)', () => {
  test('a member without project.trigger.update: 403 project.trigger.update, nothing saved', async () => {
    const w = await signedInMove();
    const mover = as(w, await member(w, { project: { without: 'project.trigger.update' } }));
    const base = headOf(w);
    expect(await call(mover, 'POST', `/v1/projects/${w.projectId}/connectors/mail/move`, {})).toMatchObject(denied('project.trigger.update'));
    expect(headOf(w)).toBe(base);
  });

  test('the owner: 200 moved, the connector and its trigger rewritten on the volume, git unchanged', async () => {
    const w = await signedInMove();
    const gitBefore = tipOf(w.bare);
    const base = headOf(w);
    expect(await call(w, 'POST', `/v1/projects/${w.projectId}/connectors/mail/move`, {})).toMatchObject({ status: 200, body: { status: 'moved' } });
    expect(headOf(w)).not.toBe(base);
    const yaml = fileAtHead(w, 'kortix.yaml')!;
    expect(yaml).toContain('event: gmail.message.received');
    expect(yaml).not.toContain('provider: composio');
    expect(tipOf(w.bare)).toBe(gitBefore);
  });
});

describe('the in-request connector move: a refused save keeps its status, code and body', () => {
  test('every commit call answers 503: 503 config_save_unknown, the save not sent again', async () => {
    const w = await signedInMove();
    for (let i = 0; i < 3; i++) fake.failCommit(503, 'storage_unavailable');
    const mark = fake.writes.length;
    const r = await call(w, 'POST', `/v1/projects/${w.projectId}/connectors/mail/move`, {});
    expect(r).toMatchObject({ status: 503, body: { code: 'config_save_unknown', error: expect.any(String) } });
    // One save: one plan, and its three commit calls (P4.1's own repeats) all for that one upload.
    const plans = plansSince(mark);
    expect(plans.length).toBe(1);
    expect(commitsSince(mark).map((x) => x.upload)).toEqual([plans[0]!.upload, plans[0]!.upload, plans[0]!.upload]);
  });
});

describe('the file editor, a governed session', () => {
  test('flag on: a session token writes the default branch: without project.gitops.push 403 agent_scope_insufficient; with it 403, a session writes only its own branch; nothing saved', async () => {
    const w = await workspace('on');
    const writers = await seedConfigWriters(w.projectId, w.accountId, 'cvwr');
    const pusher = await createAccountToken({
      accountId: w.accountId,
      userId: writers.ownerId,
      projectId: w.projectId,
      sessionId: writers.sessionId,
      name: 'synthetic-pushing-session',
      agentGrant: { agent: 'worker', permissions: ['project.agent.write', 'project.file.write', 'project.gitops.push'], connectors: [], env: [], apps: [] },
      serviceAccountId: await ensureAgentServiceAccount({ accountId: w.accountId, projectId: w.projectId, agentName: 'worker' }),
    });
    const base = headOf(w);
    const edit = (token: string) =>
      call(as(w, token), 'PUT', `/v1/projects/${w.projectId}/files/content`, {
        path: 'kortix.yaml',
        ref: 'main',
        content: `${MANIFEST}# synthetic edit\n`,
        expected_revision: blobSha(MANIFEST),
      });
    expect(await edit(writers.agentToken)).toMatchObject({ status: 403, body: { code: 'agent_scope_insufficient', action: 'project.gitops.push' } });
    expect(await edit(pusher.secretKey)).toEqual({ status: 403, body: { error: 'A session may only write its own branch; use a change request for other branches' } });
    expect(headOf(w)).toBe(base);
  });
});

describe('a served workspace resolves no git credential', () => {
  test('connector create and App create save on the volume while the git credential fails; with the flag off, connector create answers the credential failure', async () => {
    const failing = spyOn(gitAuth, 'withProjectGitAuth').mockImplementation(async () => {
      throw new Error('synthetic: no git credential');
    });
    try {
      const w = await workspace('on');
      const gitBefore = tipOf(w.bare);
      const created = await call(w, 'POST', `/v1/connectors/projects/${w.projectId}/connectors`, { slug: 'side-two', provider: 'mcp', url: 'http://127.0.0.1:9/two', auth: { type: 'none' } });
      expect([200, 201]).toContain(created.status);
      expect(fileAtHead(w, 'kortix.yaml')).toContain('slug: side-two');
      const app = await call(w, 'POST', `/v1/projects/${w.projectId}/apps`, { slug: 'web', name: 'Web', cpu: 2 });
      expect(app.status).toBe(201);
      // App create read-back: the declared field saved under apps.web on the volume.
      expect(fileAtHead(w, 'kortix.yaml')).toMatch(/apps:\n {2}web:\n(.*\n)*? {6}cpu: 2/);
      // Both saved while every git credential resolve throws (the connector sync after the save tries it and moves on).
      expect(tipOf(w.bare)).toBe(gitBefore);

      const off = await workspace('off');
      const refused = await call(off, 'POST', `/v1/connectors/projects/${off.projectId}/connectors`, { slug: 'side-two', provider: 'mcp', url: 'http://127.0.0.1:9/two', auth: { type: 'none' } });
      expect(refused).toMatchObject({ status: 400, body: { error: 'synthetic: no git credential' } });
      expect(failing).toHaveBeenCalled();
    } finally {
      failing.mockRestore();
    }
  });
});
