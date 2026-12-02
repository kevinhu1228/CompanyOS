/**
 * A git failure during an automatic merge (fix round 1 of the auto-merge pull
 * request): the request stays open with a retryable record whose reason is
 * our own sentence, never git's message (it can name the remote URL). The
 * create route makes one attempt; a push makes 2 more, 1 s and 3 s apart.
 *
 * Real HTTP routes and PostgreSQL; `mergeBranches` fails while `failing` is on.
 */
import { afterAll, beforeAll, expect, mock, test } from 'bun:test';

const realGit = { ...(await import('../projects/git')) };
// Captured before mock.module: the module namespace is live.
const realMergeBranches = realGit.mergeBranches;
const GIT_MESSAGE = 'fatal: unable to access https://token-user:example-secret@git.example.test/org/repo.git/: 502';
let failing = false;
let mergeCalls = 0;
/** One-shot: runs inside the next merge attempt, before it fails or merges. */
let duringMerge: (() => Promise<void>) | null = null;
mock.module('../projects/git', () => ({
  ...realGit,
  mergeBranches: async (...args: Parameters<typeof realMergeBranches>) => {
    mergeCalls += 1;
    const hook = duringMerge;
    duringMerge = null;
    if (hook) await hook();
    if (failing) throw new Error(GIT_MESSAGE);
    return realMergeBranches(...args);
  },
}));

const { accountTokens, changeRequests, readStoredAgentGrant } = await import('@kortix/db');
const { and, eq } = await import('drizzle-orm');
const { db } = await import('../shared/db');
const { loadProjectRow } = await import('../projects/lib/project-access');
const { autoMergeAfterPush, setAutoMergeRenewForTests, setAutoMergeSleepForTests } = await import('../projects/change-request-automerge');
const { noteAutoMergePendingHead } = await import('../projects/change-requests');
const { createAutomergeWorld } = await import('./helpers/automerge-world');

let world: Awaited<ReturnType<typeof createAutomergeWorld>>;

beforeAll(async () => {
  world = await createAutomergeWorld('cr-automerge-git-failure');
  await world.setFlag(true);
});

afterAll(async () => {
  setAutoMergeSleepForTests(null);
  setAutoMergeRenewForTests(null);
  await world.remove();
});

test('a git failure: held, retryable, no URL in the stored record; create tries once, a push 3 times 1 s and 3 s apart', async () => {
  const builder = await world.session('builder', world.MANAGER);
  expect(builder.credential.kind).toBe('agent_session');
  const head = world.pushBranch(builder.branch, { 'notes/git-failure.md': 'retry me\n' });
  failing = true;
  mergeCalls = 0;
  const res = await world.post(`/v1/projects/${world.project.project_id}/change-requests`, builder.secret, { title: 'Git fails', head_ref: builder.branch });
  const body = (await res.json()) as { number: number; status: string; auto_merge?: Record<string, unknown> };
  expect(res.status).toBe(201);
  expect(mergeCalls).toBe(1);
  expect(body.status).toBe('open');
  expect(body.auto_merge).toMatchObject({ status: 'held', code: 'CR_MERGE_FAILED', retryable: true, head_commit_sha: head });
  const stored = JSON.stringify((await world.row(body.number)).metadata);
  expect(stored).not.toContain('example-secret');
  expect(stored).not.toContain('git.example.test');

  const waits: number[] = [];
  setAutoMergeSleepForTests(async (ms) => void waits.push(ms));
  mergeCalls = 0;
  const [token] = await db.select().from(accountTokens).where(eq(accountTokens.tokenId, builder.tokenId));
  const rows = await autoMergeAfterPush({
    project: (await loadProjectRow(world.project.project_id))!,
    sessionId: builder.sessionId,
    userId: token!.userId,
    tokenId: builder.tokenId,
    agentGrant: readStoredAgentGrant(token!.agentGrant),
    updates: [{ ref: `refs/heads/${builder.branch}`, newSha: head }],
  });
  expect(mergeCalls).toBe(3);
  expect(waits).toEqual([1_000, 3_000]);
  expect(rows.map((r) => r.status)).toEqual(['open']);
  expect(JSON.stringify((await world.row(body.number)).metadata)).not.toContain('example-secret');

  // git recovers: the next push merges it.
  failing = false;
  const again = await autoMergeAfterPush({
    project: (await loadProjectRow(world.project.project_id))!,
    sessionId: builder.sessionId,
    userId: token!.userId,
    tokenId: builder.tokenId,
    agentGrant: readStoredAgentGrant(token!.agentGrant),
    updates: [{ ref: `refs/heads/${builder.branch}`, newSha: head }],
  });
  expect(again.map((r) => r.status)).toEqual(['merged']);
  expect(world.fileOnMain('notes/git-failure.md')).toBe('retry me\n');
});

test('a database error in the lease renewal: the run stops, and the create route answers 201', async () => {
  const builder = await world.session('builder', world.MANAGER);
  world.pushBranch(builder.branch, { 'notes/renewal.md': 'a\n' });
  failing = true;
  // A push lands during the create's run: the run adopts it, and its lease
  // renewal fails in the database.
  duringMerge = async () => {
    const [open] = await db.select().from(changeRequests).where(and(eq(changeRequests.projectId, world.project.project_id), eq(changeRequests.headRef, builder.branch)));
    const next = world.pushBranch(builder.branch, { 'notes/renewal-2.md': 'b\n' }, builder.branch);
    expect(await noteAutoMergePendingHead(open!.crId, next)).toBe(true);
  };
  setAutoMergeRenewForTests(async () => {
    throw new Error('connection terminated');
  });
  mergeCalls = 0;
  const res = await world.post(`/v1/projects/${world.project.project_id}/change-requests`, builder.secret, { title: 'Renewal fails', head_ref: builder.branch });
  const body = (await res.json()) as { number: number; status: string; auto_merge?: Record<string, unknown> };
  expect(res.status, JSON.stringify(body)).toBe(201);
  expect(mergeCalls).toBe(1);
  expect(body.status).toBe('open');
  expect(body.auto_merge).toMatchObject({ status: 'held', code: 'CR_MERGE_FAILED', retryable: true });
  // The run released its lease on the way out.
  expect(((await world.row(body.number)).metadata as Record<string, unknown>).auto_merge_lease).toBeUndefined();
  failing = false;
  setAutoMergeRenewForTests(null);
});
