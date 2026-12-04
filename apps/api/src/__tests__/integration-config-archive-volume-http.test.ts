/**
 * Integration test (in-process app, real Postgres, Platinum faked at `fetch`):
 * the config archive route for a release built from a config volume version
 * (Config Volume Plan P3.6), called with a session sandbox credential.
 *
 * A session without repository access receives only its own agent's
 * one-agent tree (`?version=<vc_…>&agent=<its agent>`): 200. The project
 * tree, another agent's tree and a repo-scoped tree answer 403.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';

const { eq } = await import('drizzle-orm');
const { accountMembers, projectMembers, projectSessions, projects, sessionSandboxes } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { projectsView } = await import('../workspaces/rows');
const { insertIntoView } = await import('./helpers/compat-views');
const { fakePlatinum, workspaceWithVolume } = await import('./helpers/fake-config-volume');
const { app } = await import('../index');
const { createAccountToken } = await import('../repositories/account-tokens');
const { buildConfigRelease } = await import('../config-releases/builder');
const { MemoryConfigArchiveStore } = await import('../config-releases/__tests__/fakes');

const V = (n: number) => `vc_${String(n).padStart(26, '0')}`;
const MANIFEST = `default_agent: helper
agents:
  helper:
    primary: true
    description: The session's agent.
    prompt_file: agents/helper.md
  other:
    description: Another agent.
    prompt_file: agents/other.md
`;
const VERSION = {
  'kortix.yaml': MANIFEST,
  'agents/helper.md': 'You help.\n',
  'agents/other.md': 'You do other work.\n',
  'AGENTS.md': '# Rules\n',
  'skills/private/SKILL.md': 'Not for this session.\n',
};

const fake = fakePlatinum();
const USER = crypto.randomUUID();
let projectId = '';
let secret = '';

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-config-archive-volume-http');
  fake.install();
  const w = await workspaceWithVolume(fake, 'cav-http', { [V(1)]: VERSION });
  projectId = w.projectId;
  await db.update(projects).set({ metadata: { experimental: { config_volume: true } } }).where(eq(projects.projectId, projectId));
  const [row] = await db.select({ accountId: projectsView.accountId }).from(projectsView).where(eq(projectsView.projectId, projectId));
  const accountId = row!.accountId;
  await db.execute(sql`
    insert into auth.users (id, email, instance_id, aud, role, raw_user_meta_data)
    values (${USER}::uuid, ${`${USER.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', '{}'::jsonb)`);
  await insertIntoView(db, accountMembers, [{ userId: USER, accountId, accountRole: 'member' as const, isSuperAdmin: false }]);
  await insertIntoView(db, projectMembers, [{ accountId, projectId, userId: USER, projectRole: 'member' as const }]);
  // A running session of agent `helper` without repository access, on an active sandbox (sandbox id = session id).
  const sessionId = crypto.randomUUID();
  await db.insert(projectSessions).values({
    sessionId,
    accountId,
    projectId,
    branchName: sessionId,
    agentName: 'helper',
    createdBy: USER,
    status: 'running',
    metadata: { repository_access: false },
  });
  await db.insert(sessionSandboxes).values({ sandboxId: sessionId, sessionId, accountId, projectId, externalId: `ext-${sessionId}`, status: 'active' });
  secret = (await createAccountToken({ accountId, userId: USER, projectId, name: 'config-archive-volume-http', agentGrant: null as never, sessionId })).secretKey;
});
afterAll(() => fake.uninstall());

async function treeOf(variant: 'project' | `agent:${string}` | `repo-agent:${string}`): Promise<string> {
  const [row] = await db.select().from(projectsView).where(eq(projectsView.projectId, projectId));
  const project = { projectId, repoUrl: row!.repoUrl!, defaultBranch: row!.defaultBranch, manifestPath: row!.manifestPath ?? 'kortix.yaml', gitAuthToken: null, metadata: row!.metadata };
  const release = await buildConfigRelease(project, V(1), variant, { store: new MemoryConfigArchiveStore(), noCache: true });
  return release.config_tree_id!;
}

const get = (treeId: string, query: string) =>
  app.request(`/v1/projects/${projectId}/config-archives/${treeId}?version=${V(1)}${query}`, { headers: { Authorization: `Bearer ${secret}` } });

describe('the archive route, a session sandbox without repository access', () => {
  test("its own agent's tree: 200, the archive of that agent's files", async () => {
    const res = await get(await treeOf('agent:helper'), '&agent=helper');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('gzip');
  });

  test('the project tree: 403, also when the request names its own agent', async () => {
    const project = await treeOf('project');
    for (const query of ['', '&agent=helper']) {
      const res = await get(project, query);
      expect([res.status, await res.json()]).toEqual([403, { error: 'repository access withheld' }]);
    }
  });

  test("another agent's tree: 403", async () => {
    const res = await get(await treeOf('agent:other'), '&agent=other');
    expect(res.status).toBe(403);
  });

  test('a repo-scoped tree of its own agent: 403', async () => {
    const res = await get(await treeOf('repo-agent:helper'), '&agent=helper&scope=repo');
    expect([res.status, await res.json()]).toEqual([403, { error: 'repository access withheld' }]);
  });
});
