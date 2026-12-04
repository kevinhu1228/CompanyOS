/**
 * Integration test (the app over HTTP, real Postgres, Platinum faked at
 * `fetch`): the config version routes (Config Volume Plan P4.3) against the
 * caller's agent and skill scope and IAM.
 *
 * Versions: V1 holds the `writer` agent's prompt at `prompts/writer.md` and
 * the `notes` skill at `lib/skills/notes/`; V2 moves them to
 * `agents/writer.md` and `skills/notes/` and edits `docs/guide.md`; V3 (the
 * head) edits `docs/guide.md` and `agents/writer.md` again. The head config
 * names the V2 paths only. IN is granted `writer` and `notes`; OUT is not.
 *
 * - Reads hide a path by the scope at the head AND at the version read (and
 *   its parent): OUT never sees the V1 paths in the detail of V1 or V2 or in
 *   the list, nor the head paths; IN and OWNER see them.
 * - Writes that touch a hidden path answer 404 naming no path; a restore of
 *   every path leaves hidden paths out.
 * - IAM: a member without `project.file.read` reads and writes nothing; a
 *   member without `project.gitops.push` saves nothing; an agent whose grant
 *   names `project.config.automerge` under a bound role that lacks it gets
 *   409 `config_change_needs_review`; an agent without `project.gitops.read`
 *   gets 403 `session_repository_access_denied`.
 * - A restore whose already-equal path another write moves before the save:
 *   409 `config_conflict`, nothing saved.
 * - Fail closed: when the config at a version (or its parent) cannot be read,
 *   OUT sees none of that version's paths in the list or the detail, and a
 *   write that touches a path answers 404; OWNER reads as before.
 * - A session token of another workspace of the same account: 403 on every
 *   route, from the credential fence (`credential_fence_refused`,
 *   `cross-workspace`) before IAM runs.
 *
 * Synthetic names and `@example.test` only.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

const { eq, sql } = await import('drizzle-orm');
const { accountMembers, projectMembers, projectSessions, projects, sessionSandboxes } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { app } = await import('../index');
const { createAccountToken } = await import('../repositories/account-tokens');
const { ensureAgentServiceAccount } = await import('../repositories/service-accounts');
const { upsertResourceGrant } = await import('../iam/resource-grants');
const { clearAuthorizeCaches } = await import('../iam/authorize');
const { insertIntoView } = await import('./helpers/compat-views');
const { seedProject } = await import('./helpers/integration-fixtures');
const { fakePlatinum, workspaceWithVolume } = await import('./helpers/fake-config-volume');
const { resetConfigVersionMemo } = await import('../projects/config-versions/service');

const V = (n: number) => `vc_${String(n).padStart(26, '0')}`;
const [V1, V2, V3] = [V(1), V(2), V(3)];
const skill = `---\nname: notes\ndescription: Keep private notes.\n---\nBody.\n`;
const AGENT_PERMS = '[project.read, project.file.read, project.file.write, project.gitops.read, project.gitops.push, project.config.automerge]';
const manifest = (writerPrompt: string, notes: string) =>
  [
    'default_agent: editor',
    'agents:',
    '  writer:',
    `    prompt_file: ${writerPrompt}`,
    '  editor:',
    '    prompt_file: agents/editor.md',
    '  bound:',
    `    kortix_permissions: ${AGENT_PERMS}`,
    '  free:',
    `    kortix_permissions: ${AGENT_PERMS}`,
    '  sealed:',
    '    kortix_permissions: [project.read, project.file.read, project.file.write, project.gitops.push, project.config.automerge]',
    'skills:',
    `  notes: ${notes}`,
    '',
  ].join('\n');
const OLD_PROMPT = 'You write. Old private prompt.\n';
const V1_FILES = {
  'kortix.yaml': manifest('prompts/writer.md', 'lib/skills/notes'),
  'prompts/writer.md': OLD_PROMPT,
  'agents/editor.md': 'You edit.\n',
  'lib/skills/notes/SKILL.md': skill,
  'docs/guide.md': 'A guide.\n',
};
const V2_FILES = {
  'kortix.yaml': manifest('agents/writer.md', 'skills/notes'),
  'agents/writer.md': 'You write. New private prompt.\n',
  'agents/editor.md': 'You edit.\n',
  'skills/notes/SKILL.md': skill,
  'docs/guide.md': 'A guide.\nA second line.\n',
};
const V3_FILES = { ...V2_FILES, 'docs/guide.md': 'A guide.\nA third line.\n', 'agents/writer.md': 'You write. Head private prompt.\n' };
/** Paths only the V1 manifest names as `writer`'s and `notes`'s. */
const OLD_PATHS = ['lib/skills/notes/SKILL.md', 'prompts/writer.md'];
/** Paths the head manifest names as `writer`'s and `notes`'s. */
const HEAD_PATHS = ['agents/writer.md', 'skills/notes/SKILL.md'];
const HIDDEN = [...OLD_PATHS, ...HEAD_PATHS];

type Who = 'OWNER' | 'IN' | 'OUT' | 'NOREAD' | 'NOPUSH' | 'BOUND' | 'FREE' | 'SEALED';
const fake = fakePlatinum();
const created: string[] = [];
let labels = 0;

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-config-versions-http');
  fake.install();
});

afterAll(async () => {
  fake.uninstall();
  for (const projectId of created) {
    await db.execute(sql`delete from kortix.account_tokens where project_id = ${projectId}`);
    await db.execute(sql`delete from kortix.role_assignments where scope_id = ${projectId}`);
    await db.delete(projects).where(eq(projects.projectId, projectId));
  }
});

/** A role of `accountId` with the built-in Manager's actions except `without`. */
async function managerRoleWithout(accountId: string, without: string[], name: string): Promise<string> {
  const role = crypto.randomUUID();
  await db.execute(sql`
    insert into kortix.roles (role_id, account_id, key, name, scope_type, is_system)
    values (${role}, ${accountId}, ${`cfgv-${name}-${role.slice(0, 8)}`}, ${name}, 'project', false)`);
  await db.execute(sql`
    insert into kortix.role_permissions (role_id, action)
    select ${role}::uuid, rp.action from kortix.role_permissions rp
      join kortix.roles r on r.role_id = rp.role_id
     where r.account_id is null and r.key = 'manager' and not (rp.action = any(${`{${without.join(',')}}`}::text[]))`);
  return role;
}

/** An agent session of `agent` started by `ownerId`, its token holding `permissions`. */
async function agentSession(accountId: string, projectId: string, ownerId: string, agent: string, permissions: string[], metadata?: Record<string, unknown>) {
  const sessionId = crypto.randomUUID();
  await db.insert(projectSessions).values({ sessionId, accountId, projectId, branchName: `session-${sessionId.slice(0, 8)}`, agentName: agent, createdBy: ownerId, ...(metadata ? { metadata } : {}) });
  await db.insert(sessionSandboxes).values({ sandboxId: sessionId, sessionId, accountId, projectId, status: 'active', externalId: `cfgv-${sessionId.slice(0, 8)}` });
  const serviceAccountId = await ensureAgentServiceAccount({ accountId, projectId, agentName: agent });
  const token = await createAccountToken({
    accountId,
    userId: ownerId,
    projectId,
    sessionId,
    name: `cfgv-${agent}`,
    agentGrant: { agent, permissions, connectors: [], env: [], apps: [] },
    serviceAccountId,
  });
  return { secret: token.secretKey, serviceAccountId };
}

/** One workspace served from its config volume (V1, V2, V3, or `versions`), its members, and agent sessions. */
async function workspace(opts: { automerge?: boolean; versions?: Record<string, Record<string, string>> } = {}) {
  const label = `cfgv-http-${++labels}-${crypto.randomUUID().slice(0, 6)}`;
  const { projectId, cv } = await workspaceWithVolume(fake, label, opts.versions ?? { [V1]: V1_FILES, [V2]: V2_FILES, [V3]: V3_FILES });
  created.push(projectId);
  await db
    .update(projects)
    .set({ manifestPath: 'kortix.yaml', metadata: { experimental: { config_volume: true, ...(opts.automerge ? { change_request_automerge: true } : {}) } } })
    .where(eq(projects.projectId, projectId));
  const [row] = await db.select().from(projects).where(eq(projects.projectId, projectId));
  const accountId = row!.accountId;
  const users = Object.fromEntries((['OWNER', 'IN', 'OUT', 'NOREAD', 'NOPUSH'] as const).map((who) => [who, crypto.randomUUID()])) as Record<'OWNER' | 'IN' | 'OUT' | 'NOREAD' | 'NOPUSH', string>;
  await insertIntoView(db, accountMembers, [
    { userId: users.OWNER, accountId, accountRole: 'owner', isSuperAdmin: false },
    ...(['IN', 'OUT', 'NOREAD', 'NOPUSH'] as const).map((who) => ({ userId: users[who], accountId, accountRole: 'member' as const, isSuperAdmin: false })),
  ]);
  await insertIntoView(db, projectMembers, (['OWNER', 'IN', 'OUT'] as const).map((who) => ({ accountId, projectId, userId: users[who], projectRole: 'manager' })));
  for (const [who, without] of [['NOREAD', ['project.file.read']], ['NOPUSH', ['project.gitops.push']]] as const) {
    const role = await managerRoleWithout(accountId, [...without], who.toLowerCase());
    await db.execute(sql`
      insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id)
      values (${accountId}, 'user', ${users[who]}, ${role}, 'project', ${projectId})`);
  }
  const secrets = {} as Record<Who, string>;
  for (const who of Object.keys(users) as Array<keyof typeof users>) {
    secrets[who] = (await createAccountToken({ accountId, userId: users[who], projectId, name: `cfgv-${who}`, agentGrant: null as any })).secretKey;
  }
  for (const [resourceType, resourceId] of [['agent', 'writer'], ['skill', 'notes']] as const) {
    await upsertResourceGrant({ accountId, projectId, resourceType, resourceId, principalType: 'member', principalId: users.IN, grantedBy: users.OWNER });
  }
  const perms = ['project.read', 'project.file.read', 'project.file.write', 'project.gitops.read', 'project.gitops.push', 'project.config.automerge'];
  const bound = await agentSession(accountId, projectId, users.OWNER, 'bound', perms);
  // `bound`'s service account is bound to a role with every Manager action except project.config.automerge: its IAM ceiling lacks it.
  const ceiling = await managerRoleWithout(accountId, ['project.config.automerge'], 'bound-ceiling');
  await db.execute(sql`
    insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id)
    values (${accountId}, 'service_account', ${bound.serviceAccountId}, ${ceiling}, 'project', ${projectId})`);
  secrets.BOUND = bound.secret;
  secrets.FREE = (await agentSession(accountId, projectId, users.OWNER, 'free', perms)).secret;
  // As session create stores it for an agent without project.gitops.read: no repository access.
  secrets.SEALED = (await agentSession(accountId, projectId, users.OWNER, 'sealed', perms.filter((p) => p !== 'project.gitops.read'), { repository_access: false })).secret;
  clearAuthorizeCaches();
  resetConfigVersionMemo();
  const callWith = async (secret: string, method: 'GET' | 'POST', path: string, body?: unknown) => {
    const res = await app.request(`/v1/projects/${projectId}${path}`, {
      method,
      headers: { Authorization: `Bearer ${secret}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    return { status: res.status, text, body: (text ? JSON.parse(text) : null) as any };
  };
  const call = (who: Who, method: 'GET' | 'POST', path: string, body?: unknown) => callWith(secrets[who], method, path, body);
  const head = () => [...fake.volumes.get(cv.volume.name)!.keys()].at(-1)!;
  const fileAtHead = (path: string) => {
    const bytes = fake.volumes.get(cv.volume.name)!.get(head())!.get(path);
    return bytes === undefined ? null : typeof bytes === 'string' ? bytes : new TextDecoder().decode(bytes);
  };
  return { projectId, accountId, ownerId: users.OWNER, volumeId: cv.volume.name, call, callWith, head, fileAtHead };
}

const sha256 = (text: string) => new Bun.CryptoHasher('sha256').update(text).digest('hex');
const pathsOf = (entries: Array<{ path: string }>) => entries.map((e) => e.path).sort();

describe('reads hide a path by the scope at the version, not only at the head', () => {
  test('detail of V1: OUT sees no V1 path of writer or notes, nor their sha256; IN and OWNER see them', async () => {
    const w = await workspace();
    const out = await w.call('OUT', 'GET', `/config/versions/${V1}`);
    expect(out.status).toBe(200);
    expect(pathsOf(out.body.files)).toEqual(['agents/editor.md', 'docs/guide.md', 'kortix.yaml']);
    expect(out.text).not.toContain(sha256(OLD_PROMPT));
    for (const who of ['IN', 'OWNER'] as const) {
      const r = await w.call(who, 'GET', `/config/versions/${V1}`);
      expect([who, pathsOf(r.body.files)]).toEqual([who, ['agents/editor.md', 'docs/guide.md', 'kortix.yaml', ...OLD_PATHS].sort()]);
    }
  });

  test('detail of V2: OUT sees neither the V1 paths it removed nor the head paths, in paths, files or diff, and no patch of them', async () => {
    const w = await workspace();
    const out = await w.call('OUT', 'GET', `/config/versions/${V2}`);
    expect(out.status).toBe(200);
    expect(out.body.version.paths).toEqual(['docs/guide.md', 'kortix.yaml']);
    expect(pathsOf(out.body.diff)).toEqual(['docs/guide.md', 'kortix.yaml']);
    expect(pathsOf(out.body.files)).toEqual(['agents/editor.md', 'docs/guide.md', 'kortix.yaml']);
    expect(out.text).not.toContain('private prompt');
    const owner = await w.call('OWNER', 'GET', `/config/versions/${V2}`);
    expect(owner.body.version.paths).toEqual([...HIDDEN, 'docs/guide.md', 'kortix.yaml'].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))));
    expect(owner.body.diff.find((d: { path: string }) => d.path === 'prompts/writer.md')).toMatchObject({ status: 'removed' });
    expect(owner.body.files_truncated).toBe(false);
  });

  test('the list: OUT sees no hidden path in any version; IN sees them; every page names the head', async () => {
    const w = await workspace();
    const out = await w.call('OUT', 'GET', '/config/versions');
    expect(out.status).toBe(200);
    expect(out.body.head).toBe(V3);
    const byId = Object.fromEntries(out.body.versions.map((v: { id: string; paths: string[] }) => [v.id, v.paths]));
    expect(byId).toEqual({ [V3]: ['docs/guide.md'], [V2]: ['docs/guide.md', 'kortix.yaml'], [V1]: [] });
    const inside = await w.call('IN', 'GET', '/config/versions');
    expect(inside.body.versions.find((v: { id: string }) => v.id === V2).paths).toEqual(expect.arrayContaining(HIDDEN));
    expect(inside.body.versions.find((v: { id: string }) => v.id === V3).paths).toEqual(['agents/writer.md', 'docs/guide.md']);
  });
});

describe('writes respect the scope', () => {
  test('OUT: a change, a restore and a revert that touch a hidden path answer 404 naming no path; nothing saved', async () => {
    const w = await workspace();
    const attempts = [
      await w.call('OUT', 'POST', '/config/changes', { files: [{ path: 'agents/writer.md', content: 'Mine.\n' }], removes: [], base: V3, message: 'x' }),
      await w.call('OUT', 'POST', '/config/changes', { files: [], removes: ['skills/notes/SKILL.md'], base: V3, message: 'x' }),
      await w.call('OUT', 'POST', '/config/restore', { version: V1, paths: ['prompts/writer.md'] }),
      // The V1 skill path: neither side holds it at the head, so a visible path would answer 400 config_path_not_found.
      await w.call('OUT', 'POST', '/config/restore', { version: V1, paths: ['lib/skills/notes/SKILL.md'] }),
      await w.call('OUT', 'POST', `/config/versions/${V3}/revert`, {}),
    ];
    for (const r of attempts) {
      expect(r.status).toBe(404);
      expect(r.body).toMatchObject({ status: 'refused', http_status: 404, code: 'config_file_not_found' });
      for (const path of HIDDEN) expect(r.text).not.toContain(path);
    }
    expect(w.head()).toBe(V3);
  });

  test('OUT restores every path to V2: the visible paths are restored, the hidden ones left as they are', async () => {
    const w = await workspace();
    const r = await w.call('OUT', 'POST', '/config/restore', { version: V2 });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ status: 'applied', noop: false, version: { message: `Restore all to ${V2}` } });
    expect(w.fileAtHead('docs/guide.md')).toBe(V2_FILES['docs/guide.md']);
    expect(w.fileAtHead('agents/writer.md')).toBe(V3_FILES['agents/writer.md']);
  });

  test('IN restores every path to V2: the writer prompt is restored too', async () => {
    const w = await workspace();
    expect((await w.call('IN', 'POST', '/config/restore', { version: V2 })).status).toBe(200);
    expect(w.fileAtHead('agents/writer.md')).toBe(V2_FILES['agents/writer.md']);
  });
});

describe('IAM', () => {
  test('a member without project.file.read: the list, the detail, a restore and a revert answer 403; nothing saved', async () => {
    const w = await workspace();
    for (const r of [
      await w.call('NOREAD', 'GET', '/config/versions'),
      await w.call('NOREAD', 'GET', `/config/versions/${V2}`),
      await w.call('NOREAD', 'POST', '/config/restore', { version: V2, paths: ['docs/guide.md'] }),
      await w.call('NOREAD', 'POST', `/config/versions/${V3}/revert`, {}),
    ]) {
      expect(r.status).toBe(403);
    }
    expect(w.head()).toBe(V3);
  });

  test('a member with project.file.write and no project.gitops.push: 403 naming project.gitops.push; nothing saved', async () => {
    const w = await workspace();
    const r = await w.call('NOPUSH', 'POST', '/config/changes', { files: [{ path: 'docs/guide.md', content: 'Edited.\n' }], removes: [], base: V3, message: 'x' });
    expect(r.status).toBe(403);
    expect(r.body).toMatchObject({ status: 'refused', http_status: 403, action: 'project.gitops.push' });
    expect(w.head()).toBe(V3);
  });

  test('an agent whose grant names project.config.automerge under a bound role that lacks it: 409 config_change_needs_review; the same grant with the default ceiling: applied', async () => {
    const w = await workspace({ automerge: true });
    const change = { files: [{ path: 'docs/guide.md', content: 'Edited by an agent.\n' }], removes: [], base: V3, message: 'agent edit' };
    const bound = await w.call('BOUND', 'POST', '/config/changes', change);
    expect(bound.status).toBe(409);
    expect(bound.body).toMatchObject({ status: 'refused', code: 'config_change_needs_review' });
    expect(w.head()).toBe(V3);
    const free = await w.call('FREE', 'POST', '/config/changes', change);
    expect(free.status).toBe(200);
    expect(free.body).toMatchObject({ status: 'applied', version: { author: { kind: 'agent', label: 'free' } } });
  });

  test('an agent session whose agent lacks project.gitops.read: 403 session_repository_access_denied; nothing saved', async () => {
    const w = await workspace({ automerge: true });
    const r = await w.call('SEALED', 'POST', '/config/changes', { files: [{ path: 'docs/guide.md', content: 'Sealed.\n' }], removes: [], base: V3, message: 'x' });
    expect(r.status).toBe(403);
    expect(r.body).toMatchObject({ code: 'session_repository_access_denied' });
    expect(w.head()).toBe(V3);
  });
});

describe('the restore race', () => {
  test('a path the restore found equal that another write moves before the save: 409 config_conflict naming it, nothing saved', async () => {
    const w = await workspace();
    // kortix.yaml equals at V2 and V3: the restore writes docs/guide.md only and guards kortix.yaml.
    let other: string | null = null;
    fake.beforeCommit = (volumeId) => {
      if (other || volumeId !== w.volumeId) return;
      other = fake.land(volumeId, { 'kortix.yaml': `${V3_FILES['kortix.yaml']}# moved by another write\n` });
    };
    try {
      const r = await w.call('OWNER', 'POST', '/config/restore', { version: V2, paths: ['docs/guide.md', 'kortix.yaml'] });
      expect(r.status).toBe(409);
      expect(r.body).toMatchObject({ status: 'refused', http_status: 409, code: 'config_conflict', files: ['kortix.yaml'] });
      expect(w.head()).toBe(other!);
      expect(w.fileAtHead('docs/guide.md')).toBe(V3_FILES['docs/guide.md']);
    } finally {
      fake.beforeCommit = null;
    }
  });
});

describe('fail closed: the config at a version cannot be read', () => {
  /** Platinum fails every read of the manifest at V2: the config at V2 cannot be read, and so neither can V3's parent. */
  const breakConfigAtV2 = () => fake.inject(/^content \/kortix\.yaml$/, 500, 'internal_error', 1_000, { at: V2 });

  test('detail: OUT sees no path, file, hash or patch of V2, nor of V3; a restore to V2 answers 404; OWNER reads as before', async () => {
    const w = await workspace();
    // OWNER first: the scope does not apply to OWNER, and the detail's files and diff stay in the memo.
    const before = { [V2]: await w.call('OWNER', 'GET', `/config/versions/${V2}`), [V3]: await w.call('OWNER', 'GET', `/config/versions/${V3}`) };
    breakConfigAtV2();
    try {
      for (const id of [V2, V3]) {
        const out = await w.call('OUT', 'GET', `/config/versions/${id}`);
        expect([id, out.status]).toEqual([id, 200]);
        expect([id, out.body.version.paths, out.body.files, out.body.diff]).toEqual([id, [], [], []]);
        for (const file of before[id]!.body.files as Array<{ sha256: string }>) expect(out.text).not.toContain(file.sha256);
        const owner = await w.call('OWNER', 'GET', `/config/versions/${id}`);
        expect(owner.status).toBe(200);
        expect(owner.body).toEqual(before[id]!.body);
      }
      const restore = await w.call('OUT', 'POST', '/config/restore', { version: V2, paths: ['docs/guide.md'] });
      expect(restore.status).toBe(404);
      expect(restore.body).toMatchObject({ status: 'refused', code: 'config_file_not_found' });
      expect(w.head()).toBe(V3);
    } finally {
      fake.clearFaults();
    }
  });

  test('list: OUT sees no path of V2, nor of V3; OWNER sees them', async () => {
    const w = await workspace();
    breakConfigAtV2();
    try {
      const out = await w.call('OUT', 'GET', '/config/versions');
      expect(out.status).toBe(200);
      expect(Object.fromEntries(out.body.versions.map((v: { id: string; paths: string[] }) => [v.id, v.paths]))).toEqual({ [V3]: [], [V2]: [], [V1]: [] });
      const owner = await w.call('OWNER', 'GET', '/config/versions');
      expect(owner.body.versions.find((v: { id: string }) => v.id === V2).paths).toEqual(expect.arrayContaining(['docs/guide.md', 'kortix.yaml', ...HIDDEN]));
      expect(owner.body.versions.find((v: { id: string }) => v.id === V3).paths).toEqual(['agents/writer.md', 'docs/guide.md']);
    } finally {
      fake.clearFaults();
    }
  });
});

describe('the page size of a scoped list', () => {
  test('OUT asks for 100 versions of 25 and gets 20 and a cursor; OWNER gets all 25', async () => {
    const versions = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [V(i + 1), { ...V3_FILES, 'docs/guide.md': `A guide, version ${i + 1}.\n` }]));
    const w = await workspace({ versions });
    const out = await w.call('OUT', 'GET', '/config/versions?limit=100');
    expect(out.status).toBe(200);
    expect(out.body.versions.map((v: { id: string }) => v.id)).toEqual(Array.from({ length: 20 }, (_, i) => V(25 - i)));
    expect(out.body.next_cursor).toBe(V(6));
    const owner = await w.call('OWNER', 'GET', '/config/versions?limit=100');
    expect(owner.body.versions).toHaveLength(25);
    expect(owner.body.next_cursor).toBeNull();
  });
});

describe('a session token of another workspace', () => {
  test('a session token of another workspace of the same account: 403 credential_fence_refused (cross-workspace) on all 5 routes, nothing saved', async () => {
    const w = await workspace({ automerge: true });
    const other = await seedProject(`cfgv-other-${crypto.randomUUID().slice(0, 6)}`, { accountId: w.accountId });
    created.push(other.project_id);
    const perms = ['project.read', 'project.file.read', 'project.file.write', 'project.gitops.read', 'project.gitops.push', 'project.config.automerge'];
    const { secret } = await agentSession(w.accountId, other.project_id, w.ownerId, 'free', perms);
    clearAuthorizeCaches();
    const routes: Array<['GET' | 'POST', string, unknown]> = [
      ['POST', '/config/changes', { files: [{ path: 'docs/guide.md', content: 'From another workspace.\n' }], removes: [], base: V3, message: 'x' }],
      ['GET', '/config/versions', undefined],
      ['GET', `/config/versions/${V2}`, undefined],
      ['POST', '/config/restore', { version: V2, paths: ['docs/guide.md'] }],
      ['POST', `/config/versions/${V3}/revert`, {}],
    ];
    for (const [method, path, body] of routes) {
      const r = await w.callWith(secret, method, path, body);
      expect([method, path, r.status, r.body?.code, r.body?.check]).toEqual([method, path, 403, 'credential_fence_refused', 'cross-workspace']);
      expect(r.text).not.toContain('A guide');
    }
    expect(w.head()).toBe(V3);
  });
});
