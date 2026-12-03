/**
 * Integration test (in-process app, real Postgres, Platinum faked at `fetch`,
 * git from a local upstream): turning `config_volume` on or off through the
 * operator route republishes the default branch at once (Config Volume Plan
 * P3.6 follow-up), so a new box never boots the other config kind for up to
 * `REPUBLISH_AFTER_MS`.
 *
 * - Flag on: the `config_release_heads` row of the default branch names the
 *   volume head.
 * - Flag off: it names the git tip again.
 * - Both: every running session of the project converges, whatever its base ref.
 * - A write that leaves the effective state as it was triggers nothing.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';

const { eq } = await import('drizzle-orm');
const { accountMembers, platformUserRoles, projectSessions, projects, sessionSandboxes } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { config } = await import('../config');
const { projectsView } = await import('../workspaces/rows');
const { insertIntoView } = await import('./helpers/compat-views');
const { fakePlatinum, workspaceWithVolume } = await import('./helpers/fake-config-volume');
const { createLocalGitUpstream } = await import('./helpers/local-git-upstream');
const { app } = await import('../index');
const { createAccountToken } = await import('../repositories/account-tokens');
const { gitConfigSource } = await import('../projects/config-source/git');
const { buildConfigRelease } = await import('../config-releases/builder');
const publishModule = await import('../config-releases/publish');
const { publishConfigRelease, readReleaseHead } = publishModule;
const { loadAgentRosterAtCommit } = await import('../config-releases/agent-roster');
const { MemoryConfigArchiveStore, MemoryConfigReleaseLedger } = await import('../config-releases/__tests__/fakes');
const { toggleEffectsSettled } = await import('../feature-flags/toggle-effects');
const convergence = await import('../projects/lib/session-config-convergence');
const networkApply = await import('../projects/lib/session-network-apply');
const { BASE_MOVE_WINDOW_MS } = await import('../projects/lib/config-convergence-triggers');

const V = (n: number) => `vc_${String(n).padStart(26, '0')}`;
const manifest = (agent: string) => `default_agent: ${agent}\nagents:\n  ${agent}:\n    primary: true\n    description: ${agent} agent\n    prompt_file: agents/${agent}.md\n`;

const upstream = createLocalGitUpstream('config-volume-flag-flip', { 'kortix.yaml': manifest('from-git'), 'agents/from-git.md': 'You read git.\n' });
const fake = fakePlatinum();
const store = new MemoryConfigArchiveStore();
const OPERATOR = crypto.randomUUID();
const saved = { configVolumes: config.KORTIX_CONFIG_VOLUMES };
let projectId = '';
let operatorSecret = '';
let gitTip = '';
let runningSessions: string[] = [];

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-config-volume-flag-flip-http');
  fake.install();
  config.KORTIX_CONFIG_VOLUMES = '';
  const w = await workspaceWithVolume(fake, 'cvflip-http', { [V(1)]: { 'kortix.yaml': manifest('from-volume'), 'agents/from-volume.md': 'You read the config volume.\n' } });
  projectId = w.projectId;
  await db.update(projects).set({ repoUrl: upstream.repoUrl, metadata: {} }).where(eq(projects.projectId, projectId));
  const [row] = await db.select().from(projectsView).where(eq(projectsView.projectId, projectId));
  gitTip = await gitConfigSource(row!).head();
  const accountId = row!.accountId;
  await insertIntoView(db, accountMembers, [{ userId: OPERATOR, accountId, accountRole: 'member' as const, isSuperAdmin: false }]);
  await db.insert(platformUserRoles).values({ accountId: OPERATOR, role: 'admin' });
  operatorSecret = (await createAccountToken({ accountId, userId: OPERATOR, name: 'config-volume-flag-flip' })).secretKey;
  // Two running sessions on different base refs: a flip changes the config of both.
  runningSessions = [];
  for (const baseRef of ['main', 'feature']) {
    const sessionId = crypto.randomUUID();
    await db.insert(projectSessions).values({ sessionId, accountId, projectId, branchName: `session/${sessionId}`, createdBy: OPERATOR, baseRef, status: 'running' });
    await db.insert(sessionSandboxes).values({ sandboxId: crypto.randomUUID(), sessionId, accountId, projectId, externalId: `ext-${sessionId}`, status: 'active' });
    runningSessions.push(sessionId);
  }
});
afterAll(async () => {
  await db.delete(platformUserRoles).where(eq(platformUserRoles.accountId, OPERATOR));
  config.KORTIX_CONFIG_VOLUMES = saved.configVolumes;
  fake.uninstall();
  upstream.remove();
});

const put = (enabled: boolean | null) =>
  app.request(`/v1/admin/api/projects/${projectId}/features`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${operatorSecret}`, 'content-type': 'application/json' },
    body: JSON.stringify({ feature: 'config_volume', enabled }),
  });

/** Flip the flag and wait for the publish and the convergence fan-out it starts. */
async function flip(enabled: boolean | null, expectConverged = 0) {
  const publishes: Array<Promise<unknown>> = [];
  const scheduled: Array<[string, string | null]> = [];
  // The publish runs as `schedulePublish` would, with this test's store and the real tip rule.
  const publish = spyOn(publishModule, 'schedulePublish').mockImplementation((id, ref, commit) => {
    scheduled.push([ref, commit ?? null]);
    publishes.push(
      db
        .select()
        .from(projectsView)
        .where(eq(projectsView.projectId, id))
        .then(([row]) =>
          publishConfigRelease(
            { projectId: id, repoUrl: row!.repoUrl!, defaultBranch: row!.defaultBranch, manifestPath: row!.manifestPath ?? 'kortix.yaml', gitAuthToken: null, metadata: row!.metadata } as never,
            ref,
            commit ?? null,
            {
              build: (p, tip) => buildConfigRelease(p, tip, 'project', { store }),
              roster: loadAgentRosterAtCommit,
              resolveTip: (p, r) => publishModule.resolvePublishTip(p, r),
              store: () => store,
              ledger: new MemoryConfigReleaseLedger(),
              now: () => new Date(),
              schedule: () => {},
            },
          ),
        ),
    );
  });
  const converge = spyOn(convergence, 'convergeSessionConfig').mockImplementation(async () => 'current');
  const network = spyOn(networkApply, 'scheduleProjectNetworkApply').mockImplementation(() => {});
  try {
    const res = await put(enabled);
    expect(res.status).toBe(200);
    await toggleEffectsSettled();
    // The fan-out and the network re-apply run behind the effect: wait for them, at most 400 turns.
    for (let i = 0; i < 400 && (network.mock.calls.length === 0 || converge.mock.calls.length < expectConverged); i++) {
      await new Promise((r) => setTimeout(r, 0));
    }
    await Promise.all(publishes);
    return { scheduled, converged: converge.mock.calls.map(([sessionId]) => sessionId).sort() };
  } finally {
    publish.mockRestore();
    converge.mockRestore();
    network.mockRestore();
  }
}

describe('PUT /v1/admin/api/projects/:id/features config_volume republishes the default branch', () => {
  test('flag on: the head row names the volume head; flag off: it names the git tip; every running session converges', async () => {
    const on = await flip(true, runningSessions.length);
    expect(on.scheduled).toEqual([['main', null]]);
    expect((await readReleaseHead(projectId, 'main'))?.sourceCommit).toBe(V(1));
    expect(on.converged).toEqual([...runningSessions].sort());

    // A second fan-out inside the convergence window would wait for the window's end on a real
    // timer (`BASE_MOVE_WINDOW_MS`). The triggers read `Date.now`: move it past the window, so the
    // fan-out runs now and the test waits for it, and nothing of it runs after the test.
    const later = Date.now() + BASE_MOVE_WINDOW_MS + 1_000;
    const clock = spyOn(Date, 'now').mockImplementation(() => later);
    try {
      const off = await flip(false, runningSessions.length);
      expect(off.scheduled).toEqual([['main', null]]);
      expect((await readReleaseHead(projectId, 'main'))?.sourceCommit).toBe(gitTip);
      expect(off.converged).toEqual([...runningSessions].sort());
    } finally {
      clock.mockRestore();
    }
  });

  test('a write that leaves the effective state as it was triggers nothing', async () => {
    // Off, then cleared: the platform default is off too.
    const cleared = await flip(null);
    expect(cleared.scheduled).toEqual([]);
    expect(cleared.converged).toEqual([]);
  });
});
