/**
 * What the git proxy writes for a push, by the upstream's answer and the
 * project flag `change_request_automerge` (P1.3):
 *
 *   - flag on, the upstream refuses the session's push to its own branch:
 *     nothing is recorded or marked, no run starts, and the session's next
 *     accepted push merges;
 *   - flag off: a session's push records nothing and starts no run; the one
 *     write left is the existing mark a push by anyone else to a session's
 *     branch leaves. Every answer git gets is the upstream's, byte for byte.
 *
 * A real `git push` through the real API app to the workspace's bare
 * repository, served by `git http-backend`; real PostgreSQL; My Kortix session
 * tokens minted by the production mint. The upstream refuses a ref with an
 * `update` hook in the bare repository, as a provider's branch rule would.
 * Seams: the upstream URL, and a wrapper that lets the test await the run a
 * push starts.
 */
import { afterAll, afterEach, beforeAll, describe, expect, mock, test } from 'bun:test';
import { chmodSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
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
const { __resetGitProxyAuthzMemoForTests } = await import('../projects/lib/git');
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

interface CrBody {
  number: number;
  status: string;
  auto_merge?: { status: string; code: string | null };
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

/** The answer git got for the last push is the upstream's, byte for byte. */
function expectUpstreamAnswer(): void {
  expect(proxyAnswer).not.toBeNull();
  expect(Buffer.from(proxyAnswer!).equals(Buffer.from(upstream.lastPushAnswer()!))).toBe(true);
}

/** The upstream refuses `ref` from now on (null: refuses nothing), through the bare repository's `update` hook. */
function upstreamRefuses(ref: string | null): void {
  const file = join(world.upstream.repoUrl, 'refuse-ref');
  if (ref) writeFileSync(file, ref);
  else rmSync(file, { force: true });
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

async function setFlag(on: boolean): Promise<void> {
  await world.setFlag(on);
  // The proxy reads the flag from its authorization memo: start from the row.
  __resetGitProxyAuthzMemoForTests();
}

beforeAll(async () => {
  world = await createAutomergeWorld('cr-automerge-push-answer');
  await setFlag(true);
  // The hook a provider's branch rule stands for. It runs in the bare repository.
  const hook = join(world.upstream.repoUrl, 'hooks', 'update');
  writeFileSync(hook, '#!/bin/sh\nif [ -f refuse-ref ] && [ "$1" = "$(cat refuse-ref)" ]; then\n  echo "refused by a branch rule" >&2\n  exit 1\nfi\nexit 0\n');
  chmodSync(hook, 0o755);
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
  upstreamRefuses(null);
  await Promise.all(runs.splice(0));
  await setFlag(true);
});

afterAll(async () => {
  setAutoMergeSleepForTests(null);
  proxy?.stop(true);
  upstream?.server.stop(true);
  await world.remove();
  for (const dir of workDirs) rmSync(dir, { recursive: true, force: true });
});

describe('flag on: a push the upstream refuses', () => {
  test("T5: records nothing, marks nothing and starts no run; the session's next accepted push merges", async () => {
    const mine = await world.session('mykortix', world.MANAGER);
    const broken = await pushAs(mine.secret, mine.branch, { 'kortix.yaml': BROKEN });
    expect(await Promise.all(runs.splice(0))).toEqual([[]]);
    const cr = await open(mine);
    expect(cr.auto_merge).toMatchObject({ status: 'held', code: 'MANIFEST_INVALID' });
    const before = await sessionMetadata(mine.sessionId);
    expect((before[TIP_KEY] as { sha?: string } | undefined)?.sha).toBe(broken);

    upstreamRefuses(`refs/heads/${mine.branch}`);
    const refused = await pushAs(mine.secret, mine.branch, { 'kortix.yaml': MANIFEST, 'notes/refused.md': 'refused\n' }, mine.branch).then(
      () => null,
      (error: Error) => error.message,
    );
    expect(refused).toContain('hook declined');
    expectUpstreamAnswer();
    expect(world.tip(mine.branch)).toBe(broken);
    expect(await sessionMetadata(mine.sessionId)).toEqual(before);
    expect(runs).toHaveLength(0);

    upstreamRefuses(null);
    const accepted = await pushAs(mine.secret, mine.branch, { 'kortix.yaml': MANIFEST, 'notes/accepted.md': 'accepted\n' }, mine.branch);
    expectUpstreamAnswer();
    expect(await Promise.all(runs.splice(0))).toMatchObject([[{ status: 'merged' }]]);
    const row = await world.row(cr.number);
    expect(row.status).toBe('merged');
    expect(row.headCommitSha).toBe(accepted);
    expect(world.fileOnMain('notes/accepted.md')).toBe('accepted\n');
    expect(world.fileOnMain('notes/refused.md')).toBeNull();
    const after = await sessionMetadata(mine.sessionId);
    expect((after[TIP_KEY] as { sha?: string } | undefined)?.sha).toBe(accepted);
    expect(after[MARK_KEY]).toBeUndefined();
  });
});

describe('flag off', () => {
  test("T7: a session's push records nothing and starts no run; a person's push to the session's branch writes only the existing mark; git gets the upstream's answer", async () => {
    await setFlag(false);
    const mine = await world.session('mykortix', world.MANAGER);
    const own = await pushAs(mine.secret, mine.branch, { 'notes/off-own.md': 'own\n' });
    expect(world.tip(mine.branch)).toBe(own);
    expectUpstreamAnswer();
    expect(runs).toHaveLength(0);
    expect(await sessionMetadata(mine.sessionId)).toEqual({});
    // Create stays as it was: no auto-merge.
    const cr = await open(mine);
    expect(cr.status).toBe('open');
    expect(cr.auto_merge).toBeUndefined();

    const foreign = await pushAs(await world.personToken(world.MANAGER), mine.branch, { 'notes/off-person.md': 'person\n' }, mine.branch);
    expect(world.tip(mine.branch)).toBe(foreign);
    expectUpstreamAnswer();
    expect(runs).toHaveLength(0);
    const metadata = await sessionMetadata(mine.sessionId);
    expect(Object.keys(metadata)).toEqual([MARK_KEY]);
    expect(metadata[MARK_KEY]).toEqual({ at: expect.any(String) });
  });
});
