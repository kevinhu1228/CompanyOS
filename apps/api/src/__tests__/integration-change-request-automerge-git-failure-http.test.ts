/**
 * A git failure during an automatic merge (fix rounds 1, 3 and 4 of the
 * auto-merge pull request): the request stays open with a retryable record
 * whose reason is our own sentence, never git's message (it can name the
 * remote URL). The create route makes one attempt; a push makes 2 more, 1 s
 * and 3 s apart, and so does a head a push noted that a later holder checks.
 * A git failure while the run asks whether the branch tip holds the pushed
 * commit is a failure to read, not "the commit is not on the branch".
 *
 * Real HTTP routes and PostgreSQL; `mergeBranches` fails while `failing` is
 * on, and `git merge-base --is-ancestor` times out while `ancestryFails` is on.
 */
import { afterAll, afterEach, beforeAll, expect, mock, test } from 'bun:test';

const realGit = { ...(await import('../projects/git')) };
const realMirror = { ...(await import('../projects/git/mirror')) };
// Captured before mock.module: the module namespace is live.
const realMergeBranches = realGit.mergeBranches;
const realRunGit = realMirror.runGit;
const GIT_MESSAGE = 'fatal: unable to access https://token-user:example-secret@git.example.test/org/repo.git/: 502';
let failing = false;
let mergeCalls = 0;
/** One-shot: runs inside the next merge attempt, before it fails or merges. */
let duringMerge: (() => Promise<void>) | null = null;
/** While on: git cannot say whether one commit contains another (its process timed out). */
let ancestryFails = false;
mock.module('../projects/git/mirror', () => ({
  ...realMirror,
  runGit: async (...args: Parameters<typeof realRunGit>) => {
    const gitArgs = args[0];
    if (ancestryFails && gitArgs[0] === 'merge-base' && gitArgs[1] === '--is-ancestor') {
      throw new realMirror.GitOperationError({ kind: 'timeout', message: GIT_MESSAGE, gitArgs });
    }
    return realRunGit(...args);
  },
}));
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

const { changeRequests } = await import('@kortix/db');
const { and, eq } = await import('drizzle-orm');
const { db } = await import('../shared/db');
const { loadProjectRow } = await import('../projects/lib/project-access');
const { autoMergeAfterPush, setAutoMergeRenewForTests, setAutoMergeSleepForTests } = await import('../projects/change-request-automerge');
const { noteAutoMergePendingHead, renewAutoMergeLease } = await import('../projects/change-requests');
const { createAutomergeWorld } = await import('./helpers/automerge-world');

let world: Awaited<ReturnType<typeof createAutomergeWorld>>;

beforeAll(async () => {
  world = await createAutomergeWorld('cr-automerge-git-failure');
  await world.setFlag(true);
});

// A failed test must not leave its failure switched on for the next one.
afterEach(() => {
  failing = false;
  ancestryFails = false;
  duringMerge = null;
  setAutoMergeSleepForTests(null);
  setAutoMergeRenewForTests(null);
});

afterAll(async () => {
  await world.remove();
});

test('a git failure: held, retryable, no URL in the stored record; create tries once, a push 3 times 1 s and 3 s apart', async () => {
  const builder = await world.session('builder', world.MANAGER);
  expect(builder.credential.kind).toBe('agent_session');
  const head = await world.pushBranch(builder.branch, { 'notes/git-failure.md': 'retry me\n' });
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
  const rows = await autoMergeAfterPush({
    project: (await loadProjectRow(world.project.project_id))!,
    sessionId: builder.sessionId,
    tokenId: builder.tokenId,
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
    tokenId: builder.tokenId,
    updates: [{ ref: `refs/heads/${builder.branch}`, newSha: head }],
  });
  expect(again.map((r) => r.status)).toEqual(['merged']);
  expect(world.fileOnMain('notes/git-failure.md')).toBe('retry me\n');
});

test('a database error in the lease renewal: the holder stops, the head it adopted gets its own run on the push budget, and the create route answers 201', async () => {
  const builder = await world.session('builder', world.MANAGER);
  await world.pushBranch(builder.branch, { 'notes/renewal.md': 'a\n' });
  failing = true;
  // A push lands during the create's run: the run adopts it, and its lease
  // renewal fails in the database. Later renewals reach the database.
  let next = '';
  duringMerge = async () => {
    const [open] = await db.select().from(changeRequests).where(and(eq(changeRequests.projectId, world.project.project_id), eq(changeRequests.headRef, builder.branch)));
    next = await world.pushBranch(builder.branch, { 'notes/renewal-2.md': 'b\n' }, builder.branch);
    expect(await noteAutoMergePendingHead(open!.crId, next)).toBe(true);
  };
  let renewals = 0;
  setAutoMergeRenewForTests(async (...args: Parameters<typeof renewAutoMergeLease>) => {
    renewals += 1;
    if (renewals === 1) throw new Error('connection terminated');
    return renewAutoMergeLease(...args);
  });
  const waits: number[] = [];
  setAutoMergeSleepForTests(async (ms) => void waits.push(ms));
  mergeCalls = 0;
  const res = await world.post(`/v1/projects/${world.project.project_id}/change-requests`, builder.secret, { title: 'Renewal fails', head_ref: builder.branch });
  const body = (await res.json()) as { number: number; status: string; auto_merge?: Record<string, unknown> };
  expect(res.status, JSON.stringify(body)).toBe(201);
  // One check by the holder that stopped. The adopted head came from a push:
  // its holder has the push budget, 3 checks 1 s and 3 s apart.
  expect(mergeCalls).toBe(4);
  expect(waits).toEqual([1_000, 3_000]);
  expect(body.status).toBe('open');
  expect(body.auto_merge).toMatchObject({ status: 'held', code: 'CR_MERGE_FAILED', retryable: true, head_commit_sha: next });
  // The last holder released its lease on the way out.
  expect(((await world.row(body.number)).metadata as Record<string, unknown>).auto_merge_lease).toBeUndefined();
});

test('git cannot say whether the tip holds the pushed commit: held as unread and retryable, never "not on the branch"', async () => {
  const builder = await world.session('builder', world.MANAGER);
  await world.pushBranch(builder.branch, { 'notes/ancestry.md': 'a\n' });
  // The create's merge fails in git, so the request stays open.
  failing = true;
  const res = await world.post(`/v1/projects/${world.project.project_id}/change-requests`, builder.secret, { title: 'Ancestry unread', head_ref: builder.branch });
  const body = (await res.json()) as { number: number; status: string; auto_merge?: Record<string, unknown> };
  expect(res.status, JSON.stringify(body)).toBe(201);
  expect(body.auto_merge).toMatchObject({ status: 'held', code: 'CR_MERGE_FAILED', retryable: true });
  failing = false;
  const pushed = await world.pushBranch(builder.branch, { 'notes/ancestry-2.md': 'b\n' }, builder.branch);
  // A newer tip on top: the run has to ask git whether it holds the pushed commit.
  await world.pushBranch(builder.branch, { 'notes/ancestry-3.md': 'c\n' }, builder.branch);
  ancestryFails = true;
  const waits: number[] = [];
  setAutoMergeSleepForTests(async (ms) => void waits.push(ms));
  mergeCalls = 0;
  const rows = await autoMergeAfterPush({
    project: (await loadProjectRow(world.project.project_id))!,
    sessionId: builder.sessionId,
    tokenId: builder.tokenId,
    updates: [{ ref: `refs/heads/${builder.branch}`, newSha: pushed }],
  });
  expect(mergeCalls).toBe(0);
  expect(waits).toEqual([1_000, 3_000]);
  expect(rows.map((r) => r.status)).toEqual(['open']);
  const stored = (await world.row(body.number)).metadata as { auto_merge: Record<string, unknown> };
  expect(stored.auto_merge).toMatchObject({ status: 'held', code: 'CR_GOVERNANCE_UNVERIFIED', retryable: true, head_commit_sha: null });
  const text = JSON.stringify(stored);
  expect(text).not.toContain(pushed.slice(0, 12));
  expect(text).not.toContain('example-secret');
  expect(text).not.toContain('git.example.test');
});
