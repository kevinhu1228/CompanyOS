/**
 * Integration test (real Postgres, Platinum faked at `fetch`): the one config
 * write path, `applyConfigChange` (Config Volume Plan P4.1), on a workspace
 * served from its config volume.
 *
 * - Two writers of different files both land, the second after one
 *   `head_moved` (the API's pre-check, or Platinum's commit answer); two
 *   writers of one file: the second answers 409 naming it. A rename is one
 *   version.
 * - Every refusal saves nothing: an invalid `kortix.yaml` (422), a member
 *   without the section's permission (403), a governed agent that grants
 *   what it does not hold (403), a secret in an added line (422; a person
 *   with `allowSecrets` saves it), a Platinum without the P2.3 contract (fails
 *   closed, the plan cancelled), three `head_moved` in a row (503 `config_busy`).
 * - After a save: the compile record of the new version is stored, and the
 *   new-version notify ran once with its id.
 *
 * The git store (flag off) is covered by
 * projects/config-source/apply-change-git.test.ts. No real sleep: the clock of
 * the stored record is passed in.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';

const { and, eq, sql } = await import('drizzle-orm');
const { accountMembers, configCompiled, configVersionPaths, projectSessions, projects, sessionSandboxes } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { fakePlatinum, workspaceWithVolume } = await import('./helpers/fake-config-volume');
const { insertIntoView } = await import('./helpers/compat-views');
const { applyConfigChange } = await import('../projects/config-source/apply-change');
const { resetConfigSourceWarnings } = await import('../projects/config-source');
const { ConfigBaseUnsupportedError, ConfigRemovesUnsupportedError, findConfigVolume, readConfigFile } = await import('../projects/config-volume');
const { readCompiledConfig, resetCompiledMemo } = await import('../projects/config-volume/compiled');
const triggers = await import('../projects/lib/config-convergence-triggers');
const { loadProjectRow } = await import('../projects/lib/project-access');
const { clearAuthorizeCaches } = await import('../iam/authorize');
const { tokenCredential } = await import('../iam/actor');
const { createAccountToken } = await import('../repositories/account-tokens');
const { ensureAgentServiceAccount } = await import('../repositories/service-accounts');
type Actor = import('../iam/actor').Actor;

const fake = fakePlatinum();
const notify = spyOn(triggers, 'notifyConfigVersionSaved').mockImplementation(() => undefined);
beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-config-change-apply');
  fake.install();
});
afterEach(() => {
  fake.beforeCommit = null;
  fake.legacy.noBaseEcho = false;
  fake.legacy.noRemovesCount = false;
  notify.mockClear();
});
afterAll(() => {
  fake.uninstall();
  notify.mockRestore();
});

const V1 = `vc_${'1'.padStart(26, '0')}`;
const NOW = new Date(Date.UTC(2026, 11, 1));
const MANIFEST = [
  'default_agent: worker',
  'agents:',
  '  worker:',
  '    tools: "*"',
  '    kortix_permissions: [project.agent.write]',
  '    connectors: []',
  '    secrets: []',
  '',
].join('\n');
const HELPER = 'agents:\n  helper:\n    tools: "*"\n';
/** Synthetic, assembled at runtime: no literal a secret scanner flags. */
const FAKE_GITHUB_TOKEN = ['ghp', Array.from({ length: 36 }, (_, i) => 'aB3dE5gH7jK9mN2pQ4sT6vW8yZ'[(i * 7) % 26]).join('')].join('_');

let labels = 0;

/** A workspace served from its config volume (V1: the manifest and two agent prompts), with an owner, an editor without `project.connector.write` and `project.config.automerge`, and a governed agent session. */
async function workspace() {
  const label = `cvap-${++labels}`;
  const { projectId, cv } = await workspaceWithVolume(fake, label, {
    [V1]: { 'kortix.yaml': MANIFEST, 'agents/a.md': 'Agent A.\n', 'agents/b.md': 'Agent B.\n', 'team/helper.yaml': HELPER },
  });
  await db.update(projects).set({ metadata: { experimental: { config_volume: true } } }).where(eq(projects.projectId, projectId));
  resetConfigSourceWarnings();
  const project = (await loadProjectRow(projectId))!;
  const accountId = project.accountId;
  const owner = crypto.randomUUID();
  const editor = crypto.randomUUID();
  for (const [id, name] of [[owner, 'Synthetic Owner'], [editor, 'Synthetic Editor']] as const) {
    await db.execute(sql`
      insert into auth.users (id, email, instance_id, aud, role, raw_user_meta_data)
      values (${id}::uuid, ${`cvap-${id.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', ${JSON.stringify({ name })}::jsonb)`);
  }
  await insertIntoView(db, accountMembers, [
    { userId: owner, accountId, accountRole: 'owner' },
    { userId: editor, accountId, accountRole: 'member', isSuperAdmin: false },
  ]);
  // The editor: every Manager action except project.connector.write and project.config.automerge.
  const role = crypto.randomUUID();
  await db.execute(sql`
    insert into kortix.roles (role_id, account_id, key, name, scope_type, is_system)
    values (${role}, ${accountId}, ${`cvap-editor-${role.slice(0, 8)}`}, 'Editor without connectors', 'project', false)`);
  await db.execute(sql`
    insert into kortix.role_permissions (role_id, action)
    select ${role}::uuid, rp.action from kortix.role_permissions rp
      join kortix.roles r on r.role_id = rp.role_id
     where r.account_id is null and r.key = 'manager' and rp.action not in ('project.connector.write', 'project.config.automerge')`);
  await db.execute(sql`
    insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id)
    values (${accountId}, 'user', ${editor}, ${role}, 'project', ${projectId})`);
  // A governed agent session of `worker`: it holds project.agent.write, no connector, no secret.
  const sessionId = crypto.randomUUID();
  await db.insert(projectSessions).values({ sessionId, accountId, projectId, branchName: `session-${sessionId.slice(0, 8)}`, agentName: 'worker', createdBy: owner });
  await db.insert(sessionSandboxes).values({ sandboxId: sessionId, sessionId, accountId, projectId, status: 'active', externalId: `cvap-${sessionId.slice(0, 8)}` });
  const serviceAccountId = await ensureAgentServiceAccount({ accountId, projectId, agentName: 'worker' });
  const token = await createAccountToken({
    accountId,
    userId: owner,
    projectId,
    sessionId,
    name: 'synthetic-session',
    agentGrant: { agent: 'worker', permissions: ['project.agent.write'], connectors: [], env: [], apps: [] },
    serviceAccountId,
  });
  clearAuthorizeCaches();
  const person = (userId: string): Actor => ({ userId, accountId, credential: { kind: 'jwt' }, ctx: {} });
  const agent: Actor = { userId: owner, accountId, credential: await tokenCredential(token.tokenId, accountId, sessionId), ctx: {} };
  const volumeId = cv.volume.name;
  return { projectId, project, volumeId, owner: person(owner), editor: person(editor), agent, sessionId, ownerId: owner };
}

type W = Awaited<ReturnType<typeof workspace>>;
const change = (files: Record<string, string>, extra: { removes?: string[]; base?: string; message?: string; allowSecrets?: boolean } = {}) => ({
  files: Object.entries(files).map(([path, content]) => ({ path, content })),
  removes: extra.removes ?? [],
  base: extra.base ?? V1,
  message: extra.message ?? 'synthetic change',
  ...(extra.allowSecrets !== undefined ? { allowSecrets: extra.allowSecrets } : {}),
});
const headOf = (w: W) => [...fake.volumes.get(w.volumeId)!.keys()].at(-1)!;
const fileAtHead = (w: W, path: string) => fake.volumes.get(w.volumeId)!.get(headOf(w))!.get(path) ?? null;
const writesSince = (mark: number) => fake.writes.slice(mark);
const apply = (w: W, actor: Actor, c: ReturnType<typeof change>, authType?: string) =>
  applyConfigChange(actor, w.project, c, { now: NOW, ...(authType ? { authType } : {}) });

/** Platinum writes since `mark` show no commit and no staged plan left open. */
function savedNothing(mark: number) {
  const since = writesSince(mark);
  expect(since.filter((x) => x.op === 'commit')).toEqual([]);
  for (const plan of since.filter((x) => x.op === 'plan')) expect(since.some((x) => x.op === 'cancel' && x.upload === plan.upload)).toBe(true);
}

describe('two writers', () => {
  test('different files: both land, the second after one head_moved; both files read back at the head; two versions with authors and messages', async () => {
    const w = await workspace();
    const a = await apply(w, w.owner, change({ 'agents/a.md': 'Agent A, edited by a person.\n' }, { message: 'edit a' }));
    const mark = fake.writes.length;
    const b = await apply(w, w.agent, change({ 'agents/b.md': 'Agent B, edited by an agent.\n' }, { message: 'edit b' }));
    expect(a.status).toBe('applied');
    expect(b.status).toBe('applied');
    if (a.status !== 'applied' || b.status !== 'applied') return;
    // The second writer read V1: the API's base check answered head_moved, then it saved once on the first writer's version.
    expect(writesSince(mark).filter((x) => x.op === 'plan').map((x) => x.base_id)).toEqual([a.version.id]);
    expect(headOf(w)).toBe(b.version.id);
    const cv = (await findConfigVolume(w.projectId))!;
    expect(cv.head).toBe(b.version.id);
    expect(await readConfigFile(cv, 'agents/a.md')).toBe('Agent A, edited by a person.\n');
    expect(await readConfigFile(cv, 'agents/b.md')).toBe('Agent B, edited by an agent.\n');
    expect(a.version.author).toEqual({ kind: 'person', id: w.ownerId, label: 'Synthetic Owner' });
    expect(b.version.author).toEqual({ kind: 'agent', id: w.sessionId, label: 'worker' });
    expect([fake.messages.get(a.version.id), fake.messages.get(b.version.id)]).toEqual(['edit a', 'edit b']);
    expect([fake.onBehalfOf.get(a.version.id)?.kind, fake.onBehalfOf.get(b.version.id)?.kind]).toEqual(['person', 'agent']);
    const index = await db
      .select({ versionId: configVersionPaths.versionId, path: configVersionPaths.path, kind: configVersionPaths.authorKind, message: configVersionPaths.message })
      .from(configVersionPaths)
      .where(eq(configVersionPaths.projectId, w.projectId));
    expect(index.sort((x, y) => x.path.localeCompare(y.path))).toEqual([
      { versionId: a.version.id, path: 'agents/a.md', kind: 'person', message: 'edit a' },
      { versionId: b.version.id, path: 'agents/b.md', kind: 'agent', message: 'edit b' },
    ]);
  });

  test('different files, the other write lands between plan and commit: Platinum answers head_moved, the change saves on the new head', async () => {
    const w = await workspace();
    let other: string | null = null;
    fake.beforeCommit = (volumeId) => {
      if (other) return;
      other = fake.land(volumeId, { 'agents/a.md': 'Agent A, from another replica.\n' });
    };
    const mark = fake.writes.length;
    const b = await apply(w, w.owner, change({ 'agents/b.md': 'Agent B, second.\n' }));
    expect(b.status).toBe('applied');
    const commits = writesSince(mark).filter((x) => x.op === 'commit');
    expect(commits.map((x) => [x.base_id, x.outcome])).toEqual([
      [V1, 'head_moved'],
      [other!, 'fast'],
    ]);
    expect(fileAtHead(w, 'agents/a.md')).toBe('Agent A, from another replica.\n');
    expect(new TextDecoder().decode(fileAtHead(w, 'agents/b.md') as Uint8Array)).toBe('Agent B, second.\n');
  });

  test('a retry validates again on the new head: a change whose import the other write removed answers 422', async () => {
    const w = await workspace();
    const a = await apply(w, w.owner, change({}, { removes: ['team/helper.yaml'] }));
    expect(a.status).toBe('applied');
    const mark = fake.writes.length;
    // Valid on V1 (team/helper.yaml is there); on the new head the import names nothing.
    const b = await apply(w, w.owner, change({ 'kortix.yaml': `imports: [team]\n${MANIFEST}` }));
    expect(b).toMatchObject({ status: 'refused', http_status: 422, code: 'MANIFEST_INVALID' });
    expect(b.status === 'refused' ? b.issues?.[0]?.path : null).toBe('imports');
    expect(writesSince(mark)).toEqual([]);
  });

  test('the same file: the second answers 409 naming it; the head and the file are the first writer\'s', async () => {
    const w = await workspace();
    const a = await apply(w, w.owner, change({ 'agents/a.md': 'First.\n' }));
    if (a.status !== 'applied') throw new Error(JSON.stringify(a));
    const mark = fake.writes.length;
    const b = await apply(w, w.agent, change({ 'agents/a.md': 'Second.\n', 'agents/b.md': 'Untouched by the first.\n' }));
    expect(b).toMatchObject({ status: 'refused', http_status: 409, code: 'config_conflict', files: ['agents/a.md'] });
    savedNothing(mark);
    expect(headOf(w)).toBe(a.version.id);
    expect(new TextDecoder().decode(fileAtHead(w, 'agents/a.md') as Uint8Array)).toBe('First.\n');
    expect(fileAtHead(w, 'agents/b.md')).toBe('Agent B.\n');
  });
});

describe('one version per change', () => {
  test('a rename (one remove plus one write) is one version', async () => {
    const w = await workspace();
    const mark = fake.writes.length;
    const r = await apply(w, w.owner, change({ 'agents/c.md': 'Agent A.\n' }, { removes: ['agents/a.md'] }));
    expect(r.status).toBe('applied');
    expect(writesSince(mark).filter((x) => x.op === 'commit').length).toBe(1);
    expect([...fake.volumes.get(w.volumeId)!.get(headOf(w))!.keys()].sort()).toEqual(['agents/b.md', 'agents/c.md', 'kortix.yaml', 'team/helper.yaml']);
  });

  test('after a save: the compile record of the new version is stored and the notify ran once with its id', async () => {
    const w = await workspace();
    const r = await apply(w, w.owner, change({ 'kortix.yaml': `${MANIFEST}env: {}\n` }));
    if (r.status !== 'applied') throw new Error(JSON.stringify(r));
    const [row] = await db
      .select({ createdAt: configCompiled.createdAt })
      .from(configCompiled)
      .where(and(eq(configCompiled.projectId, w.projectId), eq(configCompiled.versionId, r.version.id)));
    expect(row?.createdAt.toISOString()).toBe(NOW.toISOString());
    resetCompiledMemo();
    const reads = fake.calls.length;
    const read = await readCompiledConfig(w.projectId, { manifestPath: w.project.manifestPath ?? null, at: r.version.id });
    expect(read).toMatchObject({ status: 'compiled', versionId: r.version.id });
    expect(read?.status === 'compiled' ? read.manifest?.content : null).toBe(`${MANIFEST}env: {}\n`);
    expect(fake.calls.length).toBe(reads);
    expect(notify.mock.calls).toEqual([[w.projectId, r.version.id, 'config-change']]);
  });
});

describe('refusals save nothing', () => {
  test('an invalid kortix.yaml: 422 MANIFEST_INVALID with issues', async () => {
    const w = await workspace();
    const mark = fake.writes.length;
    const syntax = await apply(w, w.owner, change({ 'kortix.yaml': 'default_agent: [\n' }));
    expect(syntax).toMatchObject({ status: 'refused', http_status: 422, code: 'MANIFEST_INVALID', issue_count: 1 });
    expect(syntax.status === 'refused' ? syntax.issues?.[0] : null).toMatchObject({ path: '<yaml>', line: 2 });
    const schema = await apply(w, w.owner, change({ 'kortix.yaml': `${MANIFEST}bogus_key: 1\n` }));
    expect(schema).toMatchObject({ status: 'refused', http_status: 422, code: 'MANIFEST_INVALID' });
    expect(schema.status === 'refused' ? schema.issues?.map((i) => i.path) : null).toEqual(['bogus_key']);
    savedNothing(mark);
    expect(writesSince(mark)).toEqual([]);
    expect(headOf(w)).toBe(V1);
  });

  test('a member without the section\'s permission: 403 naming the action', async () => {
    const w = await workspace();
    const mark = fake.writes.length;
    const r = await apply(w, w.editor, change({ 'kortix.yaml': MANIFEST.replace('connectors: []', 'connectors: [side-conn]') + 'connectors:\n  - slug: side-conn\n    provider: mcp\n    url: http://127.0.0.1:9/mcp\n' }));
    expect(r).toMatchObject({ status: 'refused', http_status: 403, action: 'project.connector.write' });
    expect(writesSince(mark)).toEqual([]);
    // The same member changes a prompt: no section moves, it lands.
    expect((await apply(w, w.editor, change({ 'agents/a.md': 'Edited.\n' }))).status).toBe('applied');
  });

  test('a change after which an agent newly holds project.config.automerge needs a writer who holds it: 403 naming it', async () => {
    const w = await workspace();
    const mark = fake.writes.length;
    const grant = change({ 'kortix.yaml': MANIFEST.replace('[project.agent.write]', '[project.agent.write, project.config.automerge]') });
    expect(await apply(w, w.editor, grant)).toMatchObject({ status: 'refused', http_status: 403, action: 'project.config.automerge' });
    expect(writesSince(mark)).toEqual([]);
    expect((await apply(w, w.owner, grant)).status).toBe('applied');
  });

  test('a governed agent adds a grant it does not hold: 403 agent_grant_escalation', async () => {
    const w = await workspace();
    const mark = fake.writes.length;
    const r = await apply(w, w.agent, change({ 'kortix.yaml': MANIFEST.replace('secrets: []', 'secrets: [OTHER_KEY]') }));
    expect(r).toMatchObject({ status: 'refused', http_status: 403, code: 'agent_grant_escalation' });
    expect(writesSince(mark)).toEqual([]);
  });

  test('a secret in an added line: refused for an agent session; a person with allowSecrets saves it', async () => {
    const w = await workspace();
    const mark = fake.writes.length;
    const secret = change({ 'agents/a.md': `Agent A.\ntoken: ${FAKE_GITHUB_TOKEN}\n` });
    const r = await apply(w, w.agent, secret);
    expect(r).toMatchObject({ status: 'refused', http_status: 422, code: 'config_secret_detected', findings_total: 1 });
    expect(r.status === 'refused' ? r.findings : null).toEqual([{ file: 'agents/a.md', line: 2, rule: 'github_token', label: 'GitHub token' }]);
    expect(JSON.stringify(r)).not.toContain(FAKE_GITHUB_TOKEN);
    const override = await apply(w, w.agent, { ...secret, allowSecrets: true });
    expect(override).toMatchObject({ status: 'refused', http_status: 403, code: 'config_secret_override_refused' });
    // A person without the flag, and a person with it but no full identity (no authType), are refused too.
    expect(await apply(w, w.owner, secret, 'supabase')).toMatchObject({ code: 'config_secret_detected' });
    expect(await apply(w, w.owner, { ...secret, allowSecrets: true })).toMatchObject({ code: 'config_secret_override_refused' });
    expect(writesSince(mark)).toEqual([]);
    expect((await apply(w, w.owner, { ...secret, allowSecrets: true }, 'supabase')).status).toBe('applied');
  });

  test('a Platinum without the base_id echo, or without the removes count: fails closed, the plan cancelled', async () => {
    const w = await workspace();
    let mark = fake.writes.length;
    fake.legacy.noBaseEcho = true;
    await expect(apply(w, w.owner, change({ 'agents/a.md': 'Never saved.\n' }))).rejects.toBeInstanceOf(ConfigBaseUnsupportedError);
    expect(writesSince(mark).map((x) => x.op)).toEqual(['plan', 'cancel']);
    fake.legacy.noBaseEcho = false;
    fake.legacy.noRemovesCount = true;
    mark = fake.writes.length;
    await expect(apply(w, w.owner, change({ 'agents/c.md': 'Agent A.\n' }, { removes: ['agents/a.md'] }))).rejects.toBeInstanceOf(ConfigRemovesUnsupportedError);
    expect(writesSince(mark).map((x) => x.op)).toEqual(['plan', 'cancel']);
    expect(headOf(w)).toBe(V1);
  });

  test('three head_moved in a row with no file conflict: 503 config_busy', async () => {
    const w = await workspace();
    let n = 0;
    fake.beforeCommit = (volumeId) => void fake.land(volumeId, { [`notes/other-${++n}.md`]: 'Another writer.\n' });
    const mark = fake.writes.length;
    const r = await apply(w, w.owner, change({ 'agents/a.md': 'Never saved.\n' }));
    expect(r).toMatchObject({ status: 'refused', http_status: 503, code: 'config_busy', retryable: true });
    expect(writesSince(mark).filter((x) => x.op === 'commit').map((x) => x.outcome)).toEqual(['head_moved', 'head_moved', 'head_moved']);
    expect(fileAtHead(w, 'agents/a.md')).toBe('Agent A.\n');
  });

  test('a bad path, a remove of a missing file, an unknown or malformed base: 400', async () => {
    const w = await workspace();
    const mark = fake.writes.length;
    expect(await apply(w, w.owner, change({ '../escape.md': 'x' }))).toMatchObject({ http_status: 400, code: 'config_path_invalid', paths: ['../escape.md'] });
    expect(await apply(w, w.owner, change({}, { removes: ['agents/none.md'] }))).toMatchObject({ http_status: 400, code: 'config_path_not_found', paths: ['agents/none.md'] });
    const unknown = `vc_${'7'.padStart(26, '0')}`;
    expect(await apply(w, w.owner, change({ 'agents/a.md': 'x' }, { base: unknown }))).toMatchObject({ http_status: 400, code: 'config_base_unknown', base: unknown });
    expect(await apply(w, w.owner, change({ 'agents/a.md': 'x' }, { base: 'main' }))).toMatchObject({ http_status: 400, code: 'config_base_invalid' });
    expect(writesSince(mark)).toEqual([]);
  });
});
