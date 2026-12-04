/**
 * A merge whose base branch moves between the merge's read and its push.
 *
 * `mergeBranches` reads the base tip, builds what it lands (the head on a
 * fast-forward, a merge commit otherwise), then pushes it with a lease on the
 * tip it read. A base that moved meanwhile makes the push lose: nothing lands,
 * and the route checks and merges again on the new tip, as it does for a base
 * that moved before the merge (3 attempts). Without the lease the remote took
 * the push whenever its new tip was an ancestor of the pushed commit, and the
 * request recorded a base it never merged into: its revert then undid the
 * other commit too (Config Volume P1.6).
 *
 * Real HTTP route, real Postgres, real git: `authGitPush` is wrapped only to
 * move the upstream's `main` right before the merge's push, which is the race
 * exactly.
 */
import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { accountMembers, accounts, changeRequests, projectMembers, projects } from '@kortix/db';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '../shared/db';
import { createAccountToken } from '../repositories/account-tokens';
import { insertIntoView } from './helpers/compat-views';
import { createLocalGitUpstream, type LocalGitUpstream } from './helpers/local-git-upstream';

const realCommitWriter = { ...(await import('../projects/git/commit-writer')) };
// Captured before mock.module: the module namespace is live and would point
// at the wrapper itself.
const realAuthGitPush = realCommitWriter.authGitPush;
/** Runs once, right before the next push to `main`. */
let beforeMainPush: (() => void) | null = null;
let mainPushes = 0;
mock.module('../projects/git/commit-writer', () => ({
  ...realCommitWriter,
  authGitPush: async (...args: Parameters<typeof realAuthGitPush>) => {
    if (args[2].at(-1)?.endsWith(':refs/heads/main')) {
      mainPushes += 1;
      const race = beforeMainPush;
      beforeMainPush = null;
      race?.();
    }
    return realAuthGitPush(...args);
  },
}));
const { app } = await import('../index');

const ACCOUNT = crypto.randomUUID();
const PROJECT = crypto.randomUUID();
const MANAGER = crypto.randomUUID();

const minted: string[] = [];
const workDirs: string[] = [];
let upstream: LocalGitUpstream;
let token = '';

interface MergeBody {
  merge: { merge_commit_sha: string; fast_forward: boolean; base_sha_before: string };
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=Kortix Test', '-c', 'user.email=test@kortix.invalid', ...args], {
    cwd,
    stdio: 'pipe',
  }).toString();
}

/** Commits `file` on top of branch `from`, pushes it to `branch` and returns the commit. */
function pushCommit(from: string, branch: string, file: string): string {
  const work = mkdtempSync(join(tmpdir(), 'kortix-cr-merge-push-race-'));
  workDirs.push(work);
  git(work, 'clone', '-q', '--branch', from, upstream.repoUrl, '.');
  writeFileSync(join(work, file), `${file}\n`);
  git(work, 'add', '.');
  git(work, 'commit', '-q', '-m', `add ${file}`);
  git(work, 'push', '-q', 'origin', `HEAD:refs/heads/${branch}`);
  return git(work, 'rev-parse', 'HEAD').trim();
}

/** Points the upstream's `main` at `sha`: a fast-forward, or a force push when `sha` is no descendant. */
const moveMain = (sha: string) => git(upstream.repoUrl, 'update-ref', 'refs/heads/main', sha);
const mainTip = () => git(upstream.repoUrl, 'rev-parse', 'main').trim();
const filesOnMain = () => git(upstream.repoUrl, 'ls-tree', '--name-only', 'main').trim().split('\n');

const post = (path: string) =>
  app.request(`/v1/projects/${PROJECT}/change-requests/${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: '{}',
  });

async function openRequest(number: number, headRef: string): Promise<void> {
  await db.insert(changeRequests).values({
    accountId: ACCOUNT,
    projectId: PROJECT,
    number,
    title: `Change ${number}`,
    baseRef: 'main',
    headRef,
    status: 'open',
    createdBy: MANAGER,
  });
}

async function rowOf(number: number) {
  const [row] = await db
    .select()
    .from(changeRequests)
    .where(and(eq(changeRequests.projectId, PROJECT), eq(changeRequests.number, number)));
  return row!;
}

beforeAll(async () => {
  upstream = createLocalGitUpstream('cr-merge-push-race');
  await db.execute(sql`alter table kortix.account_tokens add column if not exists agent_grant jsonb`);
  await db.execute(sql`alter table kortix.account_tokens add column if not exists session_id text`);
  await db.execute(sql`alter table kortix.account_tokens add column if not exists service_account_id uuid`);
  await db.insert(accounts).values({ accountId: ACCOUNT, name: 'cr-merge-push-race-test' });
  await db.insert(projects).values({ projectId: PROJECT, accountId: ACCOUNT, name: 'cr-merge-push-race-test-project', repoUrl: upstream.repoUrl });
  await insertIntoView(db, accountMembers, [{ userId: MANAGER, accountId: ACCOUNT, accountRole: 'member', isSuperAdmin: false }]);
  await insertIntoView(db, projectMembers, [{ accountId: ACCOUNT, projectId: PROJECT, userId: MANAGER, projectRole: 'manager' }]);
  const t = await createAccountToken({ accountId: ACCOUNT, userId: MANAGER, projectId: PROJECT, name: 'cr-merge-push-race-test' });
  minted.push(t.tokenId);
  token = t.secretKey;
});

afterAll(async () => {
  for (const tokenId of minted) await db.execute(sql`delete from kortix.account_tokens where token_id = ${tokenId}`);
  await db.delete(projects).where(eq(projects.accountId, ACCOUNT));
  await db.delete(accounts).where(eq(accounts.accountId, ACCOUNT));
  upstream.remove();
  for (const dir of workDirs) rmSync(dir, { recursive: true, force: true });
});

describe('a merge whose base branch moves between its read and its push', () => {
  let under = '';
  let head = '';

  test('main fast-forwards to the commit under the head: the push loses its lease, and the merge records that commit as the base', async () => {
    // Another request's head, and this request's head on top of it.
    under = pushCommit('main', 'cr-1-under', 'under-1.txt');
    head = pushCommit('cr-1-under', 'cr-1', 'feature-1.txt');
    await openRequest(1, 'cr-1');
    mainPushes = 0;
    // The other request merges by fast-forward while this merge runs.
    beforeMainPush = () => moveMain(under);
    const res = await post('1/merge');
    const body = (await res.json()) as MergeBody;
    expect(res.status, JSON.stringify(body)).toBe(200);
    expect(body.merge.base_sha_before).toBe(under);
    expect(body.merge.merge_commit_sha).toBe(head);
    expect(mainPushes).toBe(2);
    expect(mainTip()).toBe(head);
    expect((await rowOf(1)).baseCommitSha).toBe(under);
  });

  test('a revert of that merge keeps the commit under the head', async () => {
    const res = await post('1/revert');
    const body = (await res.json()) as { revert?: { base_sha_before: string } };
    expect(res.status, JSON.stringify(body)).toBe(200);
    expect(body.revert?.base_sha_before).toBe(head);
    expect(filesOnMain()).toContain('under-1.txt');
    expect(filesOnMain()).not.toContain('feature-1.txt');
  });

  test('a commit lands on main before a merge commit is pushed: the merge builds again on the new tip and keeps it', async () => {
    pushCommit('main', 'cr-2', 'feature-2.txt');
    // main moves on: the merge needs a merge commit.
    pushCommit('main', 'main', 'base-2.txt');
    await openRequest(2, 'cr-2');
    mainPushes = 0;
    let concurrent = '';
    beforeMainPush = () => {
      concurrent = pushCommit('main', 'main', 'concurrent-2.txt');
    };
    const res = await post('2/merge');
    const body = (await res.json()) as MergeBody;
    expect(res.status, JSON.stringify(body)).toBe(200);
    expect(body.merge.fast_forward).toBe(false);
    expect(body.merge.base_sha_before).toBe(concurrent);
    expect(mainPushes).toBe(2);
    expect(git(upstream.repoUrl, 'rev-parse', `${body.merge.merge_commit_sha}^1`).trim()).toBe(concurrent);
    expect(filesOnMain()).toEqual(expect.arrayContaining(['base-2.txt', 'concurrent-2.txt', 'feature-2.txt']));
  });

  test('main is force-moved to the commit under the head before a merge commit is pushed: the push loses its lease, and the merge records that commit as the base', async () => {
    const under3 = pushCommit('main', 'cr-3-under', 'under-3.txt');
    const head3 = pushCommit('cr-3-under', 'cr-3', 'feature-3.txt');
    // main moves on: the merge needs a merge commit.
    pushCommit('main', 'main', 'base-3.txt');
    await openRequest(3, 'cr-3');
    mainPushes = 0;
    beforeMainPush = () => moveMain(under3);
    const res = await post('3/merge');
    const body = (await res.json()) as MergeBody;
    expect(res.status, JSON.stringify(body)).toBe(200);
    expect(body.merge.base_sha_before).toBe(under3);
    expect(body.merge.fast_forward).toBe(true);
    expect(body.merge.merge_commit_sha).toBe(head3);
    expect(mainPushes).toBe(2);
    expect((await rowOf(3)).baseCommitSha).toBe(under3);
  });
});
