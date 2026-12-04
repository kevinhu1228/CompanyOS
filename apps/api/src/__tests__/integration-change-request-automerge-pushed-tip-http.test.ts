/**
 * Auto-merge merges only the head the session itself pushed through Kortix
 * (P1.3). The git proxy records the tip of each push to the session's own
 * branch that the upstream accepted; a push whose old commit is not the
 * recorded tip marks the branch as moved outside the session's pushes.
 *
 *   - a commit written straight into the repository on top of the session's
 *     push holds the request at create: the head is not the recorded tip;
 *   - the session fetches such a commit and pushes on top of it through
 *     Kortix: the push is accepted as before, the session is marked, and the
 *     run after the push holds the request;
 *   - the session's own pushes through Kortix still merge.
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
const { createAutomergeWorld, MANIFEST } = await import('./helpers/automerge-world');

type World = Awaited<ReturnType<typeof createAutomergeWorld>>;
type Session = Awaited<ReturnType<World['session']>>;
let world: World;
let upstream: BareRepositoryServer;
let proxy: ReturnType<typeof Bun.serve>;
/** The bytes git got for the last push through the proxy. */
let proxyAnswer: Uint8Array | null = null;
const workDirs: string[] = [];
const crs = () => `/v1/projects/${world.project.project_id}/change-requests`;
const BROKEN = MANIFEST.replace('  reviewer:\n', '  reviewer:\n    model: 42\n');
const TIP_KEY = 'auto_merge_pushed_tip';
const MARK_KEY = 'auto_merge_foreign_push';
/** The name and email of every test commit (helpers/automerge-world.ts, helpers/git-http-upstream.ts). */
const COMMIT_AUTHOR = ['Kortix Test', 'test@kortix.invalid'];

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
function pushThroughProxy(session: Session, files: Record<string, string>, from = 'main'): Promise<string> {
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

/** Awaits the after-push runs the proxy started since the last call: the statuses of the rows each returned, in order. */
async function afterPushRuns(): Promise<string[][]> {
  const rows = (await Promise.all(runs.splice(0))) as Array<Array<{ status: string }>>;
  return rows.map((run) => run.map((row) => row.status));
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

const recordedTip = async (sessionId: string) => ((await sessionMetadata(sessionId))[TIP_KEY] as { sha?: string } | undefined)?.sha;

/** The hold for a branch that moved outside the session's own pushes. It names the branch, and no person, commit or commit author. */
function expectForeignHold(autoMerge: AutoMerge | undefined, branch: string, commits: string[]): void {
  expect(autoMerge).toMatchObject({ status: 'held', code: 'CR_AUTOMERGE_FOREIGN_PUSH', retryable: false, head_commit_sha: null });
  expect(autoMerge!.reason).toBe(`Branch "${branch}" moved outside this session's own pushes through Kortix.`);
  for (const named of [...commits.map((sha) => sha.slice(0, 7)), ...COMMIT_AUTHOR, world.MANAGER]) {
    expect(JSON.stringify(autoMerge)).not.toContain(named);
  }
}

beforeAll(async () => {
  world = await createAutomergeWorld('cr-automerge-pushed-tip');
  await world.setFlag(true);
  upstream = serveBareRepository(world.upstream.repoUrl);
  upstreamUrl = upstream.url;
  proxy = serveApi(
    (req, server) => app.fetch(req, server),
    (bytes) => {
      proxyAnswer = bytes;
    },
  );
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

describe('a commit that reached the session branch past Kortix', () => {
  test("T1: written straight into the repository on top of the session's push: the create run holds the request, and nothing merges", async () => {
    const mine = await world.session('mykortix', world.MANAGER);
    const own = await pushThroughProxy(mine, { 'notes/t1-own.md': 'own\n' });
    // Recorded before git got the answer's end: no wait needed.
    expect(await recordedTip(mine.sessionId)).toBe(own);
    expect(await afterPushRuns()).toEqual([[]]);
    const direct = world.providerPush(mine.branch, { 'notes/t1-direct.md': 'written past Kortix\n' }, mine.branch);
    const mainBefore = world.tip('main');

    const cr = await open(mine);
    expect(cr.status).toBe('open');
    expectForeignHold(cr.auto_merge, mine.branch, [own, direct]);
    const row = await world.row(cr.number);
    expect(row.status).toBe('open');
    expect(row.mergedBy).toBeNull();
    expect(world.tip('main')).toBe(mainBefore);
    expect(world.fileOnMain('notes/t1-direct.md')).toBeNull();
    // The recorded tip holds it: no push through Kortix saw the commit, so nothing marked the session.
    expect((await sessionMetadata(mine.sessionId))[MARK_KEY]).toBeUndefined();
    expect(await recordedTip(mine.sessionId)).toBe(own);
  });

  test('T2: the session fetches it and pushes on top through Kortix: the push is accepted as before, the session is marked, and the run after the push holds the request', async () => {
    const mine = await world.session('mykortix', world.MANAGER);
    await pushThroughProxy(mine, { 'kortix.yaml': BROKEN });
    expect(await afterPushRuns()).toEqual([[]]);
    const cr = await open(mine);
    expect(cr.auto_merge).toMatchObject({ status: 'held', code: 'MANIFEST_INVALID' });
    const direct = world.providerPush(mine.branch, { 'notes/t2-direct.md': 'written past Kortix\n' }, mine.branch);
    const mainBefore = world.tip('main');

    // A fresh clone of the branch: the session's commit sits on top of the direct one.
    const fix = await pushThroughProxy(mine, { 'kortix.yaml': MANIFEST }, mine.branch);
    expect(world.tip(mine.branch)).toBe(fix);
    expect(Buffer.from(proxyAnswer!).equals(Buffer.from(upstream.lastPushAnswer()!))).toBe(true);
    const metadata = await sessionMetadata(mine.sessionId);
    expect(metadata[MARK_KEY]).toEqual({ at: expect.any(String) });
    expect((metadata[TIP_KEY] as { sha?: string } | undefined)?.sha).toBe(fix);

    expect(await afterPushRuns()).toEqual([['open']]);
    const row = await world.row(cr.number);
    expect(row.status).toBe('open');
    expect(row.mergedBy).toBeNull();
    expectForeignHold((row.metadata as Record<string, unknown>).auto_merge as AutoMerge, mine.branch, [direct, fix]);
    expect(world.tip('main')).toBe(mainBefore);
    expect(world.fileOnMain('notes/t2-direct.md')).toBeNull();
  });
});

describe("the session's own pushes through Kortix", () => {
  test('two pushes, each on top of the last: no mark, and the create run merges the recorded tip', async () => {
    const mine = await world.session('mykortix', world.MANAGER);
    await pushThroughProxy(mine, { 'notes/own-1.md': '1\n' });
    const second = await pushThroughProxy(mine, { 'notes/own-2.md': '2\n' }, mine.branch);
    expect(await afterPushRuns()).toEqual([[], []]);
    expect(await recordedTip(mine.sessionId)).toBe(second);

    const cr = await open(mine);
    expect(cr.status, JSON.stringify(cr.auto_merge)).toBe('merged');
    const row = await world.row(cr.number);
    expect(row.headCommitSha).toBe(second);
    expect(row.mergedBy).toBe(world.MANAGER);
    expect(world.fileOnMain('notes/own-2.md')).toBe('2\n');
    expect((await sessionMetadata(mine.sessionId))[MARK_KEY]).toBeUndefined();
  });
});
