/**
 * A push by anyone else to a session's own branch stops auto-merge for that
 * branch (fix round 4 of the auto-merge pull request):
 *
 *   - the git proxy marks the session before it forwards such a push, and a
 *     mark it cannot write refuses the push;
 *   - while the session is marked, no request from its branch merges by
 *     itself: it is held for a person;
 *   - a check merges only when the branch tip is exactly the head it was
 *     started for;
 *   - a request whose head is not the opening session's own branch never
 *     merges by itself.
 *
 * A real `git push` through the real API app (`/v1/git/<project>.git`) to the
 * workspace's bare repository, served by `git http-backend`; real PostgreSQL;
 * tokens minted by the production mint. Seams: the upstream URL, a gate that
 * holds each after-push run until the test releases it, and a switch that
 * makes the mark write fail. The sessions that push through the proxy are My
 * Kortix sessions: the repository needs `project.gitops.read`, which in this
 * workspace only their grant (`all`) holds.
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

type AfterPush = (typeof import('../projects/surface'))['autoMergeAfterPush'];
type Mark = (typeof import('../projects/surface'))['markForeignSessionBranchPush'];
const realSurface = { ...(await import('../projects/surface')) };
/** An after-push run the proxy started: it runs when the test releases it. */
interface HeldRun {
  sessionId: string;
  newSha: string;
  release(): Promise<Array<{ status: string }>>;
}
const started: HeldRun[] = [];
/** True: the mark write fails, as a database failure would. */
let markFails = false;
mock.module('../projects/surface', () => ({
  ...realSurface,
  autoMergeAfterPush: (...args: Parameters<AfterPush>) => {
    const gate = Promise.withResolvers<void>();
    const run = gate.promise.then(() => realSurface.autoMergeAfterPush(...args));
    started.push({
      sessionId: args[0].sessionId,
      newSha: args[0].updates[0]?.newSha ?? '',
      release: () => {
        gate.resolve();
        return run;
      },
    });
    return run;
  },
  markForeignSessionBranchPush: async (...args: Parameters<Mark>) => {
    if (markFails) throw new Error('the mark write failed');
    return realSurface.markForeignSessionBranchPush(...args);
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
const workDirs: string[] = [];
const crs = () => `/v1/projects/${world.project.project_id}/change-requests`;
const BROKEN = MANIFEST.replace('  reviewer:\n', '  reviewer:\n    model: 42\n');
const MARK_KEY = 'auto_merge_foreign_push';

interface CrBody {
  cr_id: string;
  number: number;
  status: string;
  auto_merge?: { status: string; code: string | null; reason: string | null; retryable?: boolean; head_commit_sha?: string | null };
}

/** Commit `files` on top of `from` and push them to `branch` through the git proxy, authenticated with `secret`. Returns the new tip. */
function pushAs(secret: string, branch: string, files: Record<string, string>, from = 'main'): Promise<string> {
  return commitAndPushThroughProxy({
    repo: world.upstream.repoUrl,
    remote: `http://127.0.0.1:${proxy.port}/v1/git/${world.project.project_id}.git`,
    secret,
    branch,
    files,
    from,
    workDirs,
  });
}

/** The one after-push run started since the last call, for `newSha`. */
function onlyRun(newSha: string): HeldRun {
  const runs = started.splice(0);
  expect(runs.map((run) => run.newSha)).toEqual([newSha]);
  return runs[0]!;
}

/** Opens the session's request on an invalid kortix.yaml: the create run holds it for a person. */
async function openBroken(session: Session): Promise<CrBody> {
  await world.pushBranch(session.branch, { 'kortix.yaml': BROKEN });
  const res = await world.post(crs(), session.secret, { title: 'Change', head_ref: session.branch });
  const body = (await res.json()) as CrBody;
  expect(res.status, JSON.stringify(body)).toBe(201);
  expect(body.auto_merge).toMatchObject({ status: 'held', code: 'MANIFEST_INVALID', retryable: false });
  return body;
}

const autoMergeOf = async (number: number) => ((await world.row(number)).metadata as Record<string, unknown>).auto_merge;
async function sessionMetadata(sessionId: string): Promise<Record<string, unknown>> {
  const [row] = await db.select({ metadata: projectSessions.metadata }).from(projectSessions).where(eq(projectSessions.sessionId, sessionId));
  return (row?.metadata ?? {}) as Record<string, unknown>;
}

const FOREIGN_HOLD = { status: 'held', code: 'CR_AUTOMERGE_FOREIGN_PUSH', retryable: false, head_commit_sha: null };

beforeAll(async () => {
  world = await createAutomergeWorld('cr-automerge-foreign-push');
  await world.setFlag(true);
  upstream = serveBareRepository(world.upstream.repoUrl);
  upstreamUrl = upstream.url;
  proxy = serveApi((req, server) => app.fetch(req, server));
  setAutoMergeSleepForTests(async () => {});
});

afterEach(async () => {
  markFails = false;
  // A run a failed test left held: let it finish before the next test.
  await Promise.all(started.splice(0).map((run) => run.release()));
});

afterAll(async () => {
  setAutoMergeSleepForTests(null);
  proxy?.stop(true);
  upstream?.server.stop(true);
  await world.remove();
  for (const dir of workDirs) rmSync(dir, { recursive: true, force: true });
});

describe('a push by anyone else to a session branch', () => {
  test("a person pushes on top of the session's pushed head before its run checks it: nothing merges, and the session's next push is held for a person", async () => {
    const mine = await world.session('mykortix', world.MANAGER);
    const bystander = await world.session('mykortix', world.MANAGER);
    const cr = await openBroken(mine);
    const mainBefore = world.tip('main');
    const fix = await pushAs(mine.secret, mine.branch, { 'kortix.yaml': MANIFEST, 'notes/fix.md': 'fix\n' }, mine.branch);
    const fixRun = onlyRun(fix);
    const person = await world.personToken(world.MANAGER);
    const foreign = await pushAs(person, mine.branch, { 'notes/person.md': 'added by a person\n' }, mine.branch);
    // A person's push starts no run.
    expect(started).toHaveLength(0);
    expect(world.tip(mine.branch)).toBe(foreign);

    expect((await fixRun.release()).map((row) => row.status)).toEqual(['open']);
    const held = await autoMergeOf(cr.number);
    expect(held).toMatchObject(FOREIGN_HOLD);
    expect((held as { reason: string }).reason).toContain('moved outside this session\'s own pushes');
    // The stored record names neither commit nor the person.
    for (const named of [fix.slice(0, 12), foreign.slice(0, 12), world.MANAGER]) expect(JSON.stringify(held)).not.toContain(named);
    expect(world.tip('main')).toBe(mainBefore);
    expect(world.fileOnMain('notes/person.md')).toBeNull();

    // The mark is on the session that owns the branch only, and names no one.
    const mark = (await sessionMetadata(mine.sessionId))[MARK_KEY] as Record<string, unknown>;
    expect(Object.keys(mark)).toEqual(['at']);
    expect((await sessionMetadata(bystander.sessionId))[MARK_KEY]).toBeUndefined();
    // No client clears it: the key is server-managed.
    for (const token of [mine.secret, person]) {
      const res = await app.request(`/v1/projects/${world.project.project_id}/sessions/${mine.sessionId}`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ metadata: { [MARK_KEY]: null } }),
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: `metadata key is server-managed: ${MARK_KEY}` });
    }
    expect((await sessionMetadata(mine.sessionId))[MARK_KEY]).toEqual(mark);

    // The session pushes again, on top of the person's commit: still held for a person.
    const next = await pushAs(mine.secret, mine.branch, { 'notes/next.md': 'next\n' }, mine.branch);
    expect((await onlyRun(next).release()).map((row) => row.status)).toEqual(['open']);
    expect(await autoMergeOf(cr.number)).toMatchObject(FOREIGN_HOLD);
    expect((await world.row(cr.number)).mergedBy).toBeNull();
    expect(world.tip('main')).toBe(mainBefore);
  });

  test('a person pushes to the session branch before the request opens: the create run holds it, nothing merges', async () => {
    const mine = await world.session('mykortix', world.MANAGER);
    const own = await pushAs(mine.secret, mine.branch, { 'notes/own.md': 'own\n' });
    expect(await onlyRun(own).release()).toEqual([]);
    const mainBefore = world.tip('main');
    await pushAs(await world.personToken(world.MANAGER), mine.branch, { 'notes/person-2.md': 'added by a person\n' }, mine.branch);

    const res = await world.post(crs(), mine.secret, { title: 'Change', head_ref: mine.branch });
    const body = (await res.json()) as CrBody;
    expect(res.status, JSON.stringify(body)).toBe(201);
    expect(body.status).toBe('open');
    expect(body.auto_merge).toMatchObject(FOREIGN_HOLD);
    expect(world.tip('main')).toBe(mainBefore);
    expect(world.fileOnMain('notes/person-2.md')).toBeNull();
  });

  test('a mark that cannot be written refuses the push; the session still pushes its own branch', async () => {
    const mine = await world.session('mykortix', world.MANAGER);
    const own = await pushAs(mine.secret, mine.branch, { 'notes/own-5.md': 'own\n' });
    expect(await onlyRun(own).release()).toEqual([]);
    markFails = true;

    const refused = await pushAs(await world.personToken(world.MANAGER), mine.branch, { 'notes/person-5.md': 'x\n' }, mine.branch).then(
      () => null,
      (error: Error) => error.message,
    );
    expect(refused).toContain('could not be recorded');
    expect(world.tip(mine.branch)).toBe(own);
    // A session's push to its own branch writes no mark, so it passes.
    const next = await pushAs(mine.secret, mine.branch, { 'notes/own-6.md': 'own\n' }, mine.branch);
    expect(world.tip(mine.branch)).toBe(next);
    expect(await onlyRun(next).release()).toEqual([]);
    expect((await sessionMetadata(mine.sessionId))[MARK_KEY]).toBeUndefined();
  });
});

describe('a check merges only the head it was started for', () => {
  test("the session's own later push lands before an earlier push's run checks: the earlier run holds, the later one merges its own head", async () => {
    const mine = await world.session('mykortix', world.MANAGER);
    const cr = await openBroken(mine);
    const mainBefore = world.tip('main');
    const second = await pushAs(mine.secret, mine.branch, { 'kortix.yaml': MANIFEST, 'notes/second.md': '2\n' }, mine.branch);
    const third = await pushAs(mine.secret, mine.branch, { 'notes/third.md': '3\n' }, mine.branch);
    const [secondRun, thirdRun] = started.splice(0);
    expect([secondRun!.newSha, thirdRun!.newSha]).toEqual([second, third]);

    expect((await secondRun!.release()).map((row) => row.status)).toEqual(['open']);
    const moved = await autoMergeOf(cr.number);
    expect(moved).toMatchObject({ status: 'held', code: 'CR_HEAD_MOVED', retryable: true, head_commit_sha: null });
    for (const named of [second.slice(0, 12), third.slice(0, 12)]) expect(JSON.stringify(moved)).not.toContain(named);
    expect(world.tip('main')).toBe(mainBefore);

    expect((await thirdRun!.release()).map((row) => row.status)).toEqual(['merged']);
    const row = await world.row(cr.number);
    expect(row.headCommitSha).toBe(third);
    // My Kortix merges as the person who started the session.
    expect(row.mergedBy).toBe(world.MANAGER);
    expect(await autoMergeOf(cr.number)).toMatchObject({ status: 'merged' });
    expect(world.fileOnMain('notes/third.md')).toBe('3\n');
  });

  test("a request whose head is not the session's own branch never merges by itself", async () => {
    const builder = await world.session('builder', world.MANAGER);
    const branch = `feature-${crypto.randomUUID().slice(0, 8)}`;
    await world.pushBranch(branch, { 'notes/feature.md': 'feature\n' });
    const mainBefore = world.tip('main');

    const res = await world.post(crs(), builder.secret, { title: 'Change', head_ref: branch });
    const body = (await res.json()) as CrBody;
    expect(res.status, JSON.stringify(body)).toBe(201);
    expect(body.status).toBe('open');
    expect(body.auto_merge).toBeUndefined();
    expect(((await world.row(body.number)).metadata as Record<string, unknown> | null)?.auto_merge_origin).toBeUndefined();
    expect(world.tip('main')).toBe(mainBefore);
  });
});
