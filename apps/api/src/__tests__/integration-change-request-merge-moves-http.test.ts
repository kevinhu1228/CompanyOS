/**
 * The moves a merge stores before its push (`metadata.merge_pending`), with
 * the remote scripted at the two edges the truth table of `settleFailedPush`
 * cannot show alone (merge.ts):
 *
 * - The remote tip after a push with an unknown outcome contains the move, and
 *   the store holds that tip: git can tell the move is on the base, not that
 *   this push put it there. The move stays, the merge answers the retryable
 *   503, and the next merge records it once. The tip is a push on top of the
 *   head made before the merge: the merge's forced refresh fetched it.
 * - Two merges of one request at once: each attempt clears only the move it
 *   stored. A merge whose push landed and whose record write failed keeps its
 *   move when the other merge is refused, and the next merge records it once,
 *   as the person who started it.
 * - The stored list itself: appended per attempt, cleared per attempt, the
 *   newest `MERGE_PENDING_MAX` kept; a later merge reads every move, and the
 *   oldest one on the base wins.
 *
 * Real HTTP routes, real PostgreSQL, real git. `authGitPush` is scripted per
 * call; `recordChangeRequestMerge` fails once when `failNextRecord` is set.
 */
import { afterAll, afterEach, beforeAll, describe, expect, mock, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { accountMembers, accounts, changeRequests, projectMembers, projects } from '@kortix/db';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '../shared/db';
import { createAccountToken } from '../repositories/account-tokens';
import { GitOperationError } from '../projects/git/mirror';
import { insertIntoView } from './helpers/compat-views';
import { createLocalGitUpstream, type LocalGitUpstream } from './helpers/local-git-upstream';

/** Called for each push the merge service makes, with its 1-based number; null: every push reaches the remote. */
let onPush: ((call: number, push: () => Promise<unknown>, args: readonly string[]) => Promise<unknown>) | null = null;
let pushCalls = 0;

const realCommitWriter = { ...(await import('../projects/git/commit-writer')) };
// Captured before mock.module: the module namespace is live and would point
// at the wrapper itself.
const realAuthGitPush = realCommitWriter.authGitPush;
mock.module('../projects/git/commit-writer', () => ({
  ...realCommitWriter,
  authGitPush: async (...args: Parameters<typeof realAuthGitPush>) => {
    pushCalls += 1;
    const script = onPush;
    if (!script) return realAuthGitPush(...args);
    return script(pushCalls, () => realAuthGitPush(...args), args[2]);
  },
}));
/** One-shot: the next merge record write fails, after the push landed. */
let failNextRecord = false;
const realChangeRequests = { ...(await import('../projects/change-requests')) };
const realRecordChangeRequestMerge = realChangeRequests.recordChangeRequestMerge;
mock.module('../projects/change-requests', () => ({
  ...realChangeRequests,
  recordChangeRequestMerge: async (...args: Parameters<typeof realRecordChangeRequestMerge>) => {
    if (failNextRecord) {
      failNextRecord = false;
      throw new Error('the merge record could not be written');
    }
    return realRecordChangeRequestMerge(...args);
  },
}));
const { app } = await import('../index');

const ACCOUNT = crypto.randomUUID();
const PROJECT = crypto.randomUUID();
const MANAGER = crypto.randomUUID();
const OTHER_MANAGER = crypto.randomUUID();

const minted: string[] = [];
const workDirs: string[] = [];
let upstream: LocalGitUpstream;
let token = '';
let otherToken = '';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=Kortix Test', '-c', 'user.email=test@kortix.invalid', ...args], {
    cwd,
    stdio: 'pipe',
  }).toString();
}

/** Commits `file` on top of `from` and pushes it to `branch`; returns the new commit. */
function pushCommit(from: string, branch: string, file: string): string {
  const work = mkdtempSync(join(tmpdir(), 'kortix-cr-merge-moves-'));
  workDirs.push(work);
  git(work, 'clone', '-q', '--branch', from, upstream.repoUrl, '.');
  writeFileSync(join(work, file), `${file}\n`);
  git(work, 'add', '.');
  git(work, 'commit', '-q', '-m', `add ${file}`);
  git(work, 'push', '-q', 'origin', `HEAD:refs/heads/${branch}`);
  return git(work, 'rev-parse', 'HEAD').trim();
}

const mainTip = () => git(upstream.repoUrl, 'rev-parse', 'main').trim();
const commitsOnMainSince = (before: string) => git(upstream.repoUrl, 'rev-list', '--count', `${before}..main`).trim();
const unknownOutcome = (args: readonly string[]) =>
  new GitOperationError({
    kind: 'failed',
    message: 'git push failed',
    gitArgs: args,
    exitCode: 128,
    stderr: 'send-pack: unexpected disconnect while reading sideband packet',
  });
const branchRuleRefusal = (args: readonly string[]) =>
  new GitOperationError({
    kind: 'failed',
    message: 'git push failed',
    gitArgs: args,
    exitCode: 1,
    stderr: ' ! [remote rejected] main -> main (protected branch hook declined)',
  });

const post = (path: string, as = token) =>
  app.request(`/v1/projects/${PROJECT}/change-requests/${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${as}`, 'content-type': 'application/json' },
    body: '{}',
  });

async function rowOf(number: number) {
  const [row] = await db
    .select()
    .from(changeRequests)
    .where(and(eq(changeRequests.projectId, PROJECT), eq(changeRequests.number, number)));
  return row!;
}

/** The stored moves of request `number`, oldest first. */
async function storedMoves(number: number): Promise<Array<Record<string, unknown>>> {
  const stored = ((await rowOf(number)).metadata as Record<string, unknown> | null)?.merge_pending;
  return Array.isArray(stored) ? (stored as Array<Record<string, unknown>>) : [];
}

/** Opens request `number` from a branch with one commit on top of main; returns the head. */
async function openRequest(number: number): Promise<string> {
  const head = pushCommit('main', `cr-${number}`, `feature-${number}.txt`);
  await db.insert(changeRequests).values({
    accountId: ACCOUNT,
    projectId: PROJECT,
    number,
    title: `Change ${number}`,
    baseRef: 'main',
    headRef: `cr-${number}`,
    status: 'open',
    createdBy: MANAGER,
  });
  return head;
}

beforeAll(async () => {
  upstream = createLocalGitUpstream('cr-merge-moves');
  await db.execute(sql`alter table kortix.account_tokens add column if not exists agent_grant jsonb`);
  await db.execute(sql`alter table kortix.account_tokens add column if not exists session_id text`);
  await db.execute(sql`alter table kortix.account_tokens add column if not exists service_account_id uuid`);
  await db.insert(accounts).values({ accountId: ACCOUNT, name: 'cr-merge-moves-test' });
  await db.insert(projects).values({ projectId: PROJECT, accountId: ACCOUNT, name: 'cr-merge-moves-test-project', repoUrl: upstream.repoUrl });
  for (const userId of [MANAGER, OTHER_MANAGER]) {
    await insertIntoView(db, accountMembers, [{ userId, accountId: ACCOUNT, accountRole: 'member', isSuperAdmin: false }]);
    await insertIntoView(db, projectMembers, [{ accountId: ACCOUNT, projectId: PROJECT, userId, projectRole: 'manager' }]);
  }
  const mine = await createAccountToken({ accountId: ACCOUNT, userId: MANAGER, projectId: PROJECT, name: 'cr-merge-moves-test' });
  minted.push(mine.tokenId);
  token = mine.secretKey;
  const other = await createAccountToken({ accountId: ACCOUNT, userId: OTHER_MANAGER, projectId: PROJECT, name: 'cr-merge-moves-test-other' });
  minted.push(other.tokenId);
  otherToken = other.secretKey;
});

afterEach(() => {
  onPush = null;
  failNextRecord = false;
});

afterAll(async () => {
  for (const tokenId of minted) await db.execute(sql`delete from kortix.account_tokens where token_id = ${tokenId}`);
  await db.delete(projects).where(eq(projects.accountId, ACCOUNT));
  await db.delete(accounts).where(eq(accounts.accountId, ACCOUNT));
  upstream.remove();
  for (const dir of workDirs) rmSync(dir, { recursive: true, force: true });
});

describe('a push with an unknown outcome, and a remote tip the store holds that contains the move', () => {
  test('the move stays and the merge answers 503; the next merge records it once, at the head that landed', async () => {
    const head = await openRequest(1);
    const before = mainTip();
    // A push on top of the head, before the merge: the merge's forced refresh fetches it.
    const stacked = pushCommit('cr-1', 'stack-1', 'stack-1.txt');
    onPush = async (call, push, args) => {
      if (call > 1) return push();
      // The push lands; someone pushes the commit on top of it to main; git loses the connection.
      await push();
      git(upstream.repoUrl, 'update-ref', 'refs/heads/main', stacked, head);
      throw unknownOutcome(args);
    };
    pushCalls = 0;
    const res = await post('1/merge');
    const body = (await res.json()) as { code?: string };
    expect(res.status, JSON.stringify(body)).toBe(503);
    expect(body.code).toBe('git_mirror_unavailable');
    expect(res.headers.get('retry-after')).not.toBeNull();
    expect(pushCalls).toBe(1);
    expect(mainTip()).toBe(stacked);
    expect((await rowOf(1)).status).toBe('open');
    expect((await storedMoves(1)).map((move) => move.commit_sha)).toEqual([head]);

    onPush = null;
    pushCalls = 0;
    const retry = await post('1/merge');
    const merged = (await retry.json()) as { merge: { merge_commit_sha: string; fast_forward: boolean; base_sha_before: string } };
    expect(retry.status, JSON.stringify(merged)).toBe(200);
    expect(merged.merge).toMatchObject({ merge_commit_sha: head, fast_forward: true, base_sha_before: before });
    // Recorded, not merged again: no push, no new commit on the base.
    expect(pushCalls).toBe(0);
    expect(mainTip()).toBe(stacked);
    expect(commitsOnMainSince(before)).toBe('2');
    const row = await rowOf(1);
    expect(row.status).toBe('merged');
    expect(row.mergeCommitSha).toBe(head);
    expect(row.baseCommitSha).toBe(before);
    expect(await storedMoves(1)).toEqual([]);
  });
});

describe('two merges of one request at once', () => {
  test("B is refused and clears only its own move; A's push landed and its record failed; the next merge records A's merge once, as A's person", async () => {
    const head = await openRequest(2);
    const before = mainTip();
    let answerOfB: Response | null = null;
    onPush = async (call, push, args) => {
      if (call === 1) {
        // A stored its move and pushes. Before A's push reaches the remote,
        // B's merge of the same request runs to its end: a branch rule
        // refuses B's push (call 2).
        answerOfB = await post('2/merge', otherToken);
        return push();
      }
      if (call === 2) throw branchRuleRefusal(args);
      return push();
    };
    failNextRecord = true;
    pushCalls = 0;
    const answerOfA = await post('2/merge', token);
    expect(answerOfA.status, await answerOfA.text()).toBe(500);
    expect(answerOfB).not.toBeNull();
    expect(answerOfB!.status, await answerOfB!.text()).toBe(409);
    expect(pushCalls).toBe(2);
    // A's push landed and nothing recorded it. B's refusal left A's move stored.
    expect(mainTip()).toBe(head);
    const open = await rowOf(2);
    expect(open.status).toBe('open');
    expect(Object.keys(open.metadata ?? {})).toContain('merge_pending');
    const moves = await storedMoves(2);
    expect(moves.map((move) => [move.commit_sha, move.merged_by])).toEqual([[head, MANAGER]]);

    onPush = null;
    pushCalls = 0;
    const next = await post('2/merge', otherToken);
    const merged = (await next.json()) as { merge: { merge_commit_sha: string; base_sha_before: string } };
    expect(next.status, JSON.stringify(merged)).toBe(200);
    expect(merged.merge).toMatchObject({ merge_commit_sha: head, base_sha_before: before });
    expect(pushCalls).toBe(0);
    expect(mainTip()).toBe(head);
    expect(commitsOnMainSince(before)).toBe('1');
    const row = await rowOf(2);
    expect(row.status).toBe('merged');
    expect(row.mergeCommitSha).toBe(head);
    // The person whose push landed, not the one who asked last.
    expect(row.mergedBy).toBe(MANAGER);
    expect(await storedMoves(2)).toEqual([]);
  });
});

describe('the stored moves of one request', () => {
  const sha = (n: number) => n.toString(16).padStart(40, '0');
  const move = (n: number, commit = sha(n), mergedBy = MANAGER) => ({
    attempt: `attempt-${n}`,
    commit_sha: commit,
    base_sha_before: sha(1000),
    head_sha: commit,
    fast_forward: true,
    merged_by: mergedBy,
  });

  test('each attempt appends its move; a clear removes only its own attempt; the newest MERGE_PENDING_MAX stay; the key goes with the last move', async () => {
    const { MERGE_PENDING_MAX, clearMergePending, recordMergePending } = await import('../projects/change-requests');
    await openRequest(3);
    const { crId } = await rowOf(3);
    await db.update(changeRequests).set({ metadata: { kept: 'yes' } }).where(eq(changeRequests.crId, crId));
    await recordMergePending(crId, move(1));
    await recordMergePending(crId, move(2));
    expect((await storedMoves(3)).map((stored) => stored.attempt)).toEqual(['attempt-1', 'attempt-2']);
    for (let n = 3; n <= MERGE_PENDING_MAX + 2; n += 1) await recordMergePending(crId, move(n));
    // The two oldest dropped first; every other metadata key stays.
    const attempts = Array.from({ length: MERGE_PENDING_MAX }, (_, i) => `attempt-${i + 3}`);
    expect((await storedMoves(3)).map((stored) => stored.attempt)).toEqual(attempts);
    expect(((await rowOf(3)).metadata as Record<string, unknown>).kept).toBe('yes');

    await clearMergePending(crId, 'attempt-5');
    expect((await storedMoves(3)).map((stored) => stored.attempt)).toEqual(attempts.filter((attempt) => attempt !== 'attempt-5'));
    // An attempt no longer stored clears nothing.
    await clearMergePending(crId, 'attempt-1');
    expect(await storedMoves(3)).toHaveLength(MERGE_PENDING_MAX - 1);

    for (const attempt of attempts) await clearMergePending(crId, attempt);
    expect(Object.keys((await rowOf(3)).metadata ?? {}).sort()).toEqual(['kept']);
  });

  test('a later merge reads every stored move: the oldest one on the base is recorded, as the person who started it', async () => {
    const { recordMergePending } = await import('../projects/change-requests');
    const head = await openRequest(4);
    const before = mainTip();
    const elsewhere = pushCommit('main', 'elsewhere-4', 'elsewhere-4.txt');
    const { crId } = await rowOf(4);
    // Stored by three attempts: the first two moved the base to the same
    // commit, which is on the base now; the newest one did not land.
    await recordMergePending(crId, move(1, head, MANAGER));
    await recordMergePending(crId, move(2, head, OTHER_MANAGER));
    await recordMergePending(crId, move(3, elsewhere, OTHER_MANAGER));
    git(upstream.repoUrl, 'update-ref', 'refs/heads/main', head, before);

    pushCalls = 0;
    const res = await post('4/merge', otherToken);
    const merged = (await res.json()) as { merge: { merge_commit_sha: string } };
    expect(res.status, JSON.stringify(merged)).toBe(200);
    expect(merged.merge.merge_commit_sha).toBe(head);
    expect(pushCalls).toBe(0);
    const row = await rowOf(4);
    expect(row.status).toBe('merged');
    expect(row.mergeCommitSha).toBe(head);
    expect(row.mergedBy).toBe(MANAGER);
    expect(await storedMoves(4)).toEqual([]);
  });
});
