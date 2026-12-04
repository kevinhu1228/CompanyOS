/**
 * After a push, auto-merge judges the session token as it stands when the run
 * starts: the person a turn rebinds it to (`bindSessionTurnIdentity`), its
 * grant, and whether it is still valid. The git proxy authorizes a push from
 * a memo of up to 30 s; that copy never decides a merge.
 *
 * A real `git push` through the real API app to the workspace's bare
 * repository, served over smart HTTP by `git http-backend`; real PostgreSQL;
 * My Kortix session tokens minted by the production mint (they act as the
 * person the session runs for). Seams: the upstream URL (a bare repository on
 * disk is not an HTTP origin), and a wrapper that lets the test await the run
 * a push starts.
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

const { sql } = await import('drizzle-orm');
const { app } = await import('../index');
const { setAutoMergeSleepForTests } = await import('../projects/change-request-automerge');
const { bindSessionTurnIdentity } = await import('../projects/lib/on-behalf-of');
const { revokeAccountToken } = await import('../repositories/account-tokens');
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
const GATE_REASON = 'The person who started this session, or its grant, does not hold "project.config.automerge".';

interface CrBody {
  number: number;
  status: string;
  auto_merge?: { status: string; code: string | null; reason: string | null; retryable?: boolean };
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

/** Awaits the after-push runs the proxy started since the last call: the rows each returned, in order. */
async function afterPushRuns(): Promise<Array<Array<{ status: string }>>> {
  return (await Promise.all(runs.splice(0))) as Array<Array<{ status: string }>>;
}

async function open(session: Session): Promise<CrBody> {
  const res = await world.post(crs(), session.secret, { title: 'Change', head_ref: session.branch });
  const body = (await res.json()) as CrBody;
  expect(res.status, JSON.stringify(body)).toBe(201);
  return body;
}

/** A session other members of the project see and may prompt. */
async function share(session: Session): Promise<void> {
  await db.execute(sql`update kortix.project_sessions set visibility = 'project' where session_id = ${session.sessionId}`);
}

/** A person prompts the session: its token now acts as that person. */
async function prompts(session: Session, userId: string): Promise<void> {
  expect(await bindSessionTurnIdentity({ accountId: world.project.account_id, sessionId: session.sessionId, prompterUserId: userId })).toBe(true);
}

const autoMergeOf = async (number: number) => ((await world.row(number)).metadata as Record<string, unknown>).auto_merge;

beforeAll(async () => {
  world = await createAutomergeWorld('cr-automerge-identity');
  await world.setFlag(true);
  upstream = serveBareRepository(world.upstream.repoUrl);
  upstreamUrl = upstream.url;
  proxy = serveApi((req, server) => app.fetch(req, server));
  setAutoMergeSleepForTests(async () => {});
});

afterEach(() => {
  upstream.onNextPush(null);
  runs.splice(0);
});

afterAll(async () => {
  setAutoMergeSleepForTests(null);
  proxy?.stop(true);
  upstream?.server.stop(true);
  await world.remove();
  for (const dir of workDirs) rmSync(dir, { recursive: true, force: true });
});

describe('after a push, auto-merge reads who the session token acts as now', () => {
  test('a person without project.config.automerge prompts between two pushes: the second push holds the request with the gate reason, and nothing merges', async () => {
    const mine = await world.session('mykortix', world.MANAGER);
    expect(mine.credential.kind).toBe('pat');
    await share(mine);
    // Push 1, as the manager. No request yet: its run merges nothing.
    await pushThroughProxy(mine, { 'kortix.yaml': BROKEN });
    expect(await afterPushRuns()).toEqual([[]]);
    const cr = await open(mine);
    expect(cr.auto_merge).toMatchObject({ status: 'held', code: 'MANIFEST_INVALID', retryable: false });
    const mainBefore = world.tip('main');

    await prompts(mine, world.EDITOR);
    await pushThroughProxy(mine, { 'kortix.yaml': MANIFEST, 'notes/editor.md': 'asked by the editor\n' }, mine.branch);
    const started = await afterPushRuns();
    expect(started).toHaveLength(1);
    expect(started[0]!.map((row) => row.status)).toEqual(['open']);
    const row = await world.row(cr.number);
    expect(row.status).toBe('open');
    expect(row.mergedBy).toBeNull();
    expect(await autoMergeOf(cr.number)).toMatchObject({
      status: 'held',
      code: 'CR_AUTOMERGE_NOT_PERMITTED',
      reason: GATE_REASON,
      retryable: false,
    });
    expect(world.tip('main')).toBe(mainBefore);
  });

  test('a person who holds project.config.automerge prompts between two pushes: the second push merges, as that person', async () => {
    const mine = await world.session('mykortix', world.EDITOR);
    await share(mine);
    // Push 1, as the editor. The create route's run holds on the gate.
    await pushThroughProxy(mine, { 'notes/first.md': 'asked by the editor\n' });
    expect(await afterPushRuns()).toEqual([[]]);
    const cr = await open(mine);
    expect(cr.auto_merge).toMatchObject({ status: 'held', code: 'CR_AUTOMERGE_NOT_PERMITTED', reason: GATE_REASON });

    await prompts(mine, world.MANAGER);
    const next = await pushThroughProxy(mine, { 'notes/second.md': 'asked by the manager\n' }, mine.branch);
    const started = await afterPushRuns();
    expect(started).toHaveLength(1);
    expect(started[0]!.map((row) => row.status)).toEqual(['merged']);
    const row = await world.row(cr.number);
    expect(row.status).toBe('merged');
    expect(row.mergedBy).toBe(world.MANAGER);
    expect(row.headCommitSha).toBe(next);
    expect(await autoMergeOf(cr.number)).toMatchObject({ status: 'merged' });
    expect(world.fileOnMain('notes/second.md')).toBe('asked by the manager\n');
  });

  test('the token is revoked after the proxy authorized the push and before the run: nothing merges', async () => {
    const mine = await world.session('mykortix', world.MANAGER);
    await pushThroughProxy(mine, { 'kortix.yaml': BROKEN });
    expect(await afterPushRuns()).toEqual([[]]);
    const cr = await open(mine);
    expect(cr.auto_merge).toMatchObject({ status: 'held', code: 'MANIFEST_INVALID' });
    const mainBefore = world.tip('main');

    let revoked = false;
    upstream.onNextPush(async () => {
      revoked = await revokeAccountToken(mine.tokenId, world.project.account_id);
    });
    await pushThroughProxy(mine, { 'kortix.yaml': MANIFEST, 'notes/revoked.md': 'after the revoke\n' }, mine.branch);
    expect(revoked).toBe(true);
    expect(await afterPushRuns()).toEqual([[]]);
    const row = await world.row(cr.number);
    expect(row.status).toBe('open');
    expect(await autoMergeOf(cr.number)).toMatchObject({ status: 'held', code: 'MANIFEST_INVALID' });
    expect(world.tip('main')).toBe(mainBefore);
  });
});
