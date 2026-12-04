/**
 * Integration test (in-process app, real Postgres, Platinum faked at `fetch`):
 * the config archive route for a release built from a config volume version
 * (Config Volume Plan P3.6), called with a session sandbox credential.
 *
 * A session without repository access receives only its own agent's
 * one-agent tree (`?version=<vc_…>&agent=<its agent>`): 200. The project
 * tree, another agent's tree and a repo-scoped tree answer 403. While the
 * build of its own tree is busy (a deferred release: no free build slot), it
 * answers 503 busy, never 403, and 200 once the build runs.
 *
 * An outage of the config volume while the route builds that tree answers
 * `503 config_volume_unavailable` with `Retry-After: 10`, never the 403 of a
 * refusal: the box retries a 503 (P3.7 follow-up 2). That holds in both
 * phases of the build: the governance compile (a replica with no compile
 * memo of the agent: every replica but the one that built it, and every
 * replica after a restart) and the file reads. The session's descriptor
 * route answers the same outage with the same 503, never a descriptor with
 * no release.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { sql } from 'drizzle-orm';

const { eq } = await import('drizzle-orm');
const { accountMembers, projectMembers, projectSessions, projects, sessionSandboxes } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { projectsView } = await import('../workspaces/rows');
const { insertIntoView } = await import('./helpers/compat-views');
const { fakePlatinum, workspaceWithVolume } = await import('./helpers/fake-config-volume');
const { app } = await import('../index');
const { createAccountToken } = await import('../repositories/account-tokens');
const { __clearConfigReleaseCachesForTests, buildConfigRelease, TreeJobBusyError } = await import('../config-releases/builder');
const { __clearVolumeTreesForTests, __setVolumeBuildBoundsForTests } = await import('../config-releases/volume-release');
const { __resetCompiledAtCommitForTests } = await import('../projects/lib/compile-agent-config');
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
let sessionId = '';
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
  sessionId = crypto.randomUUID();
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

/**
 * Waits until `gate` holds a Platinum call. It fails after `turns` event-loop
 * turns, with a message that says so: a build that never reaches the volume
 * fails the test instead of spinning until the runner's timeout.
 */
async function untilHeld(gate: { pending(): number }, turns = 1_000): Promise<void> {
  for (let turn = 0; gate.pending() === 0; turn++) {
    if (turn === turns) throw new Error(`no Platinum call was held after ${turns} event-loop turns: the build never reached the config volume`);
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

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

  // Every volume build slot of this replica is taken: a build of the agent's files answers deferred
  // (busy). The route answers busy, as it answers a session with repository access on a store
  // miss, and the box retries; it never refuses the tree. Once a slot is free it serves it.
  test("its own agent's tree while every build slot is taken: 503 busy, never 403; with a free slot, 200", async () => {
    const tree = await treeOf('agent:helper');
    // The project release compiles its governance now: the held build below holds only file reads.
    await treeOf('project');
    __clearConfigReleaseCachesForTests();
    __clearVolumeTreesForTests();
    __setVolumeBuildBoundsForTests({ builds: 1, maxWaiting: 0 });
    const gate = fake.gate();
    try {
      const held = treeOf('project');
      await untilHeld(gate);
      const busy = await get(tree, '&agent=helper');
      expect([busy.status, await busy.json()]).toEqual([503, { error: new TreeJobBusyError(projectId).message }]);
      gate.release();
      await held;
      const served = await get(tree, '&agent=helper');
      expect([served.status, served.headers.get('content-type')]).toEqual([200, 'application/gzip']);
    } finally {
      gate.release();
      __setVolumeBuildBoundsForTests();
    }
  });

  // Warm: this replica compiled the agent's governance already, so the outage meets the file reads.
  // Cold: no compile memo of the agent here (another replica, or a restart), so it meets the compile first.
  for (const memo of ['warm', 'cold'] as const) {
    test(`its own agent's tree during a config volume outage, compile memo ${memo}: 503 config_volume_unavailable, never 403`, async () => {
      const tree = await treeOf('agent:helper');
      __clearConfigReleaseCachesForTests();
      __clearVolumeTreesForTests();
      if (memo === 'cold') __resetCompiledAtCommitForTests();
      // Every Platinum call answers 503; the client's waits between retries are skipped.
      const sleep = spyOn(Bun, 'sleep').mockResolvedValue(undefined);
      fake.inject(/./, 503, 'unavailable', Number.MAX_SAFE_INTEGER);
      try {
        const res = await get(tree, '&agent=helper');
        const body = (await res.json()) as { code?: string };
        expect([res.status, res.headers.get('Retry-After'), body.code]).toEqual([503, '10', 'config_volume_unavailable']);
      } finally {
        fake.clearFaults();
        sleep.mockRestore();
      }
    });
  }
});

describe('the descriptor route, the same session', () => {
  test("an outage while its agent's governance compiles (no compile memo): 503 config_volume_unavailable, never a descriptor with no release", async () => {
    __clearConfigReleaseCachesForTests();
    __clearVolumeTreesForTests();
    __resetCompiledAtCommitForTests();
    const sleep = spyOn(Bun, 'sleep').mockResolvedValue(undefined);
    // Only the agent's prompt file fails: the volume head, the roster and the agent's grants still read.
    fake.inject(/^content \/agents\/helper\.md$/, 503, 'unavailable', Number.MAX_SAFE_INTEGER);
    try {
      const res = await app.request(`/v1/projects/${projectId}/sessions/${sessionId}/config-release`, { method: 'POST', headers: { Authorization: `Bearer ${secret}` } });
      const body = (await res.json()) as { code?: string; release_id?: unknown; reason?: unknown };
      expect({ status: res.status, retryAfter: res.headers.get('Retry-After'), code: body.code, release_id: body.release_id, reason: body.reason }).toEqual({
        status: 503,
        retryAfter: '10',
        code: 'config_volume_unavailable',
        release_id: undefined,
        reason: undefined,
      });
    } finally {
      fake.clearFaults();
      sleep.mockRestore();
    }
  });
});
