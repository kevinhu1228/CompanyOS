/**
 * The first push a session records (P1.3). The platform never creates a
 * session's branch: the session's first push does. So only a first push that
 * creates the branch (old commit all zeros) is the session's own:
 *
 *   - a branch that held someone else's commit before the session's first
 *     push through Kortix: the push marks the session, and the request holds;
 *   - a branch the session never pushed through Kortix: nothing is recorded,
 *     and the request holds;
 *   - no client writes the recorded tip: `POST` and `PATCH /sessions` refuse it.
 *
 * A real `git push` through the real API app to the workspace's bare
 * repository, served by `git http-backend`; real PostgreSQL; My Kortix session
 * tokens minted by the production mint. A commit "straight to the provider" is
 * written into the bare repository directly. Seams: the upstream URL, and a
 * wrapper that lets the test await the run a push starts.
 */
import { afterAll, afterEach, beforeAll, describe, expect, mock, test } from 'bun:test';
import { rmSync } from 'node:fs';
import { commitAndPushThroughProxy, serveApi, serveBareRepository, type BareRepositoryServer } from './helpers/git-http-upstream';

let upstreamUrl = '';
const realProjects = { ...(await import('../projects')) };
mock.module('../projects', () => ({
  ...realProjects,
  resolveProjectUpstream: async () => ({ url: upstreamUrl, headers: {} }),
}));
const realSurface = { ...(await import('../projects/surface')) };
/** The after-push runs the proxy started and the test has not awaited yet. */
const runs: Promise<unknown>[] = [];
mock.module('../projects/surface', () => ({
  ...realSurface,
  autoMergeAfterPush: (...args: Parameters<typeof realSurface.autoMergeAfterPush>) => {
    const run = realSurface.autoMergeAfterPush(...args);
    runs.push(run);
    return run;
  },
}));

const { projectSessions } = await import('@kortix/db');
const { eq } = await import('drizzle-orm');
const { app } = await import('../index');
const { setAutoMergeSleepForTests } = await import('../projects/change-request-automerge');
const { db } = await import('../shared/db');
const { createAutomergeWorld } = await import('./helpers/automerge-world');

type World = Awaited<ReturnType<typeof createAutomergeWorld>>;
type Session = Awaited<ReturnType<World['session']>>;
let world: World;
let upstream: BareRepositoryServer;
let proxy: ReturnType<typeof Bun.serve>;
const workDirs: string[] = [];
const crs = () => `/v1/projects/${world.project.project_id}/change-requests`;
const TIP_KEY = 'auto_merge_pushed_tip';
const MARK_KEY = 'auto_merge_foreign_push';

interface AutoMerge {
  status: string;
  code: string | null;
  reason: string | null;
  retryable?: boolean;
  head_commit_sha?: string | null;
}
interface CrBody {
  number: number;
  status: string;
  auto_merge?: AutoMerge;
}

/** Commit `files` on top of `from` and push them to the session's branch through the git proxy, as the session. Returns the new tip. */
function pushThroughProxy(session: Session, files: Record<string, string>, from: string): Promise<string> {
  return commitAndPushThroughProxy({
    repo: world.upstream.repoUrl,
    remote: `http://127.0.0.1:${proxy.port}/v1/git/${world.project.project_id}.git`,
    secret: session.secret,
    branch: session.branch,
    files,
    from,
    workDirs,
  });
}

async function open(session: Session): Promise<CrBody> {
  const res = await world.post(crs(), session.secret, { title: 'Change', head_ref: session.branch });
  const body = (await res.json()) as CrBody;
  expect(res.status, JSON.stringify(body)).toBe(201);
  return body;
}

async function sessionMetadata(sessionId: string): Promise<Record<string, unknown>> {
  const [row] = await db.select({ metadata: projectSessions.metadata }).from(projectSessions).where(eq(projectSessions.sessionId, sessionId));
  return (row?.metadata ?? {}) as Record<string, unknown>;
}

function expectForeignHold(autoMerge: AutoMerge | undefined, branch: string, commits: string[]): void {
  expect(autoMerge).toMatchObject({ status: 'held', code: 'CR_AUTOMERGE_FOREIGN_PUSH', retryable: false, head_commit_sha: null });
  expect(autoMerge!.reason).toBe(`Branch "${branch}" moved outside this session's own pushes through Kortix.`);
  for (const sha of commits) expect(JSON.stringify(autoMerge)).not.toContain(sha.slice(0, 7));
}

beforeAll(async () => {
  world = await createAutomergeWorld('cr-automerge-first-push');
  await world.setFlag(true);
  upstream = serveBareRepository(world.upstream.repoUrl);
  upstreamUrl = upstream.url;
  proxy = serveApi((req, server) => app.fetch(req, server));
  setAutoMergeSleepForTests(async () => {});
});

afterEach(async () => {
  await Promise.all(runs.splice(0));
});

afterAll(async () => {
  setAutoMergeSleepForTests(null);
  proxy?.stop(true);
  upstream?.server.stop(true);
  await world.remove();
  for (const dir of workDirs) rmSync(dir, { recursive: true, force: true });
});

describe("a session's branch that did not start with its own push", () => {
  test("T3: the branch held someone else's commit before the session's first push through Kortix: the push marks the session, and the request holds", async () => {
    const mine = await world.session('mykortix', world.MANAGER);
    const before = world.providerPush(mine.branch, { 'notes/t3-before.md': 'there before the session\n' });
    const first = await pushThroughProxy(mine, { 'notes/t3-first.md': 'first\n' }, mine.branch);
    expect(await Promise.all(runs.splice(0))).toEqual([[]]);
    const metadata = await sessionMetadata(mine.sessionId);
    expect(metadata[MARK_KEY]).toEqual({ at: expect.any(String) });
    expect((metadata[TIP_KEY] as { sha?: string } | undefined)?.sha).toBe(first);
    const mainBefore = world.tip('main');

    const cr = await open(mine);
    expect(cr.status).toBe('open');
    expectForeignHold(cr.auto_merge, mine.branch, [before, first]);
    expect(world.tip('main')).toBe(mainBefore);
    expect(world.fileOnMain('notes/t3-before.md')).toBeNull();
  });

  test('a branch the session never pushed through Kortix: nothing is recorded, and the request holds', async () => {
    const mine = await world.session('mykortix', world.MANAGER);
    const direct = world.providerPush(mine.branch, { 'notes/never.md': 'never through Kortix\n' });
    const mainBefore = world.tip('main');

    const cr = await open(mine);
    expect(cr.status).toBe('open');
    expectForeignHold(cr.auto_merge, mine.branch, [direct]);
    const metadata = await sessionMetadata(mine.sessionId);
    expect(metadata[TIP_KEY]).toBeUndefined();
    expect(metadata[MARK_KEY]).toBeUndefined();
    expect(world.tip('main')).toBe(mainBefore);
  });
});

describe('the recorded tip is server-managed', () => {
  test('POST and PATCH /sessions refuse it, as the session and as a person', async () => {
    const mine = await world.session('mykortix', world.MANAGER);
    const person = await world.personToken(world.MANAGER);
    const forged = { metadata: { [TIP_KEY]: { sha: 'f'.repeat(40), at: new Date().toISOString() } } };
    const refusal = { error: `metadata key is server-managed: ${TIP_KEY}` };
    for (const token of [mine.secret, person]) {
      const res = await app.request(`/v1/projects/${world.project.project_id}/sessions/${mine.sessionId}`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(forged),
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual(refusal);
    }
    const created = await world.post(`/v1/projects/${world.project.project_id}/sessions`, person, forged);
    expect(created.status).toBe(400);
    expect(await created.json()).toEqual(refusal);
    expect((await sessionMetadata(mine.sessionId))[TIP_KEY]).toBeUndefined();
  });
});
