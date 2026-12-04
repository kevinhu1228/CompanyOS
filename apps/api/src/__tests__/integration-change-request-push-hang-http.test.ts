/**
 * A merge or a revert whose push reaches a remote that hangs (Config Volume
 * P1.6 follow-up). Each push attempt ran with git's 30 s timeout, 5 attempts
 * 2 s apart, and the remote tip read after them with another 30 s: about
 * 188 s, long after the 25 s request deadline answered. The push now has a
 * total budget inside the deadline. When it runs out, the existing rule
 * decides: the remote holds the pushed commit, so it landed; otherwise the
 * mirror's ref goes back and the route answers the retryable 503 of a git
 * mirror that is down. A retry against a remote that answers again lands once.
 *
 * Real HTTP route, real Postgres, real git. The hanging remote is fake:
 * `authGitPush` and `readRemoteBranchTip` move a fake clock by the timeout they
 * were given and fail as git's timeout does. The pause between attempts moves
 * the same clock. Nothing waits on the real clock.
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
import { GitOperationError } from '../projects/git/mirror';
import { insertIntoView } from './helpers/compat-views';
import { createLocalGitUpstream, type LocalGitUpstream } from './helpers/local-git-upstream';

/** The request deadline that covers the merge and revert routes (middleware/request-deadline.ts). */
const REQUEST_DEADLINE_MS = 25_000;
/** git's own timeout when the caller passes none (projects/git/mirror.ts). */
const GIT_TIMEOUT_MS = 30_000;

/** The fake clock: milliseconds the hanging remote and the pauses used. */
let fakeNow = 0;
/**
 * `hang`: every push and tip read times out. `took`: the push lands on the
 * remote, then times out. `took-silent`: the push lands, then times out, and
 * the tip read after it gives no answer either.
 */
let remote: 'answers' | 'hang' | 'took' | 'took-silent' = 'answers';
let pushes = 0;

const timedOut = (args: readonly string[]) =>
  new GitOperationError({ kind: 'timeout', message: `git ${args[0]} timed out`, gitArgs: args, signal: 'SIGTERM' });

const realCommitWriter = { ...(await import('../projects/git/commit-writer')) };
// Captured before mock.module: the module namespace is live and would point
// at the wrapper itself.
const realAuthGitPush = realCommitWriter.authGitPush;
const realReadRemoteBranchTip = realCommitWriter.readRemoteBranchTip;
mock.module('../projects/git/commit-writer', () => ({
  ...realCommitWriter,
  authGitPush: async (...args: Parameters<typeof realAuthGitPush>) => {
    if (remote === 'answers') return realAuthGitPush(...args);
    pushes += 1;
    if (remote === 'took' || remote === 'took-silent') await realAuthGitPush(...args);
    fakeNow += (args as unknown[])[3] === undefined ? GIT_TIMEOUT_MS : Number((args as unknown[])[3]);
    throw timedOut(args[2]);
  },
  readRemoteBranchTip: async (...args: Parameters<typeof realReadRemoteBranchTip>) => {
    if (remote !== 'hang' && remote !== 'took-silent') return realReadRemoteBranchTip(...args);
    fakeNow += (args as unknown[])[4] === undefined ? GIT_TIMEOUT_MS : Number((args as unknown[])[4]);
    return undefined;
  },
}));
const merge = await import('../projects/git/merge');
// The pause between push attempts moves the fake clock.
merge.setBasePushClockForTests({
  now: () => fakeNow,
  sleep: async (ms: number) => {
    fakeNow += ms;
  },
});
const { app } = await import('../index');
const { CR_LAND_WINDOW_MS } = await import('../projects/change-request-merge');
/** The push window and the tip read after it: the most a move may use (21 s). */
const MOVE_BOUND_MS = CR_LAND_WINDOW_MS + merge.BASE_PUSH_TIP_READ_MS;

const ACCOUNT = crypto.randomUUID();
const PROJECT = crypto.randomUUID();
const MANAGER = crypto.randomUUID();

const minted: string[] = [];
const workDirs: string[] = [];
let upstream: LocalGitUpstream;
let token = '';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=Kortix Test', '-c', 'user.email=test@kortix.invalid', ...args], {
    cwd,
    stdio: 'pipe',
  }).toString();
}

/** Commits `file` on top of `main` and pushes it to `branch`. */
function pushCommit(branch: string, file: string): void {
  const work = mkdtempSync(join(tmpdir(), 'kortix-cr-push-hang-'));
  workDirs.push(work);
  git(work, 'clone', '-q', '--branch', 'main', upstream.repoUrl, '.');
  writeFileSync(join(work, file), `${file}\n`);
  git(work, 'add', '.');
  git(work, 'commit', '-q', '-m', `add ${file}`);
  git(work, 'push', '-q', 'origin', `HEAD:refs/heads/${branch}`);
}

const mainTip = () => git(upstream.repoUrl, 'rev-parse', 'main').trim();
const filesOnMain = () => git(upstream.repoUrl, 'ls-tree', '--name-only', 'main').trim().split('\n');

const post = (path: string) =>
  app.request(`/v1/projects/${PROJECT}/change-requests/${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: '{}',
  });

async function rowOf(number: number) {
  const [row] = await db
    .select()
    .from(changeRequests)
    .where(and(eq(changeRequests.projectId, PROJECT), eq(changeRequests.number, number)));
  return row!;
}

async function openRequest(number: number, file: string): Promise<void> {
  pushCommit(`cr-${number}`, file);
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
}

/** Runs `request` against a hanging remote; returns the answer and the fake time the move used. */
async function againstHangingRemote(kind: 'hang' | 'took' | 'took-silent', request: () => Response | Promise<Response>) {
  remote = kind;
  pushes = 0;
  fakeNow = 0;
  try {
    const res = await request();
    return { res, used: fakeNow, pushes };
  } finally {
    remote = 'answers';
  }
}

beforeAll(async () => {
  upstream = createLocalGitUpstream('cr-push-hang');
  await db.execute(sql`alter table kortix.account_tokens add column if not exists agent_grant jsonb`);
  await db.execute(sql`alter table kortix.account_tokens add column if not exists session_id text`);
  await db.execute(sql`alter table kortix.account_tokens add column if not exists service_account_id uuid`);
  await db.insert(accounts).values({ accountId: ACCOUNT, name: 'cr-push-hang-test' });
  await db.insert(projects).values({ projectId: PROJECT, accountId: ACCOUNT, name: 'cr-push-hang-test-project', repoUrl: upstream.repoUrl });
  await insertIntoView(db, accountMembers, [{ userId: MANAGER, accountId: ACCOUNT, accountRole: 'member', isSuperAdmin: false }]);
  await insertIntoView(db, projectMembers, [{ accountId: ACCOUNT, projectId: PROJECT, userId: MANAGER, projectRole: 'manager' }]);
  const t = await createAccountToken({ accountId: ACCOUNT, userId: MANAGER, projectId: PROJECT, name: 'cr-push-hang-test' });
  minted.push(t.tokenId);
  token = t.secretKey;
});

afterAll(async () => {
  merge.setBasePushClockForTests(null);
  for (const tokenId of minted) await db.execute(sql`delete from kortix.account_tokens where token_id = ${tokenId}`);
  await db.delete(projects).where(eq(projects.accountId, ACCOUNT));
  await db.delete(accounts).where(eq(accounts.accountId, ACCOUNT));
  upstream.remove();
  for (const dir of workDirs) rmSync(dir, { recursive: true, force: true });
});

describe('a merge whose push reaches a remote that hangs', () => {
  test('answers 503 git_mirror_unavailable inside the request deadline; nothing is merged; a retry lands once', async () => {
    await openRequest(1, 'feature-1.txt');
    const before = mainTip();
    const { res, used, pushes: attempts } = await againstHangingRemote('hang', () => post('1/merge'));
    const body = (await res.json()) as { code?: string };
    expect(res.status, JSON.stringify(body)).toBe(503);
    expect(body.code).toBe('git_mirror_unavailable');
    expect(res.headers.get('retry-after')).not.toBeNull();
    // The push and the tip read after it fit inside the deadline.
    expect(used).toBeLessThanOrEqual(MOVE_BOUND_MS);
    expect(MOVE_BOUND_MS).toBeLessThan(REQUEST_DEADLINE_MS);
    expect(attempts).toBeGreaterThanOrEqual(1);
    // The record matches the remote: nothing landed, nothing is recorded.
    expect(mainTip()).toBe(before);
    const held = await rowOf(1);
    expect(held.status).toBe('open');
    expect(held.mergeCommitSha).toBeNull();

    const retry = await post('1/merge');
    const merged = (await retry.json()) as { merge: { merge_commit_sha: string } };
    expect(retry.status, JSON.stringify(merged)).toBe(200);
    expect(mainTip()).toBe(merged.merge.merge_commit_sha);
    expect(git(upstream.repoUrl, 'rev-list', '--count', `${before}..main`).trim()).toBe('1');
    const row = await rowOf(1);
    expect(row.status).toBe('merged');
    expect(row.mergeCommitSha).toBe(mainTip());
  });

  test('the remote took the push and then hung: the tip read finds the commit, so the merge landed and is recorded', async () => {
    await openRequest(2, 'feature-2.txt');
    const { res, used } = await againstHangingRemote('took', () => post('2/merge'));
    const body = (await res.json()) as { merge?: { merge_commit_sha: string } };
    expect(res.status, JSON.stringify(body)).toBe(200);
    expect(used).toBeLessThanOrEqual(MOVE_BOUND_MS);
    expect(mainTip()).toBe(body.merge!.merge_commit_sha);
    expect((await rowOf(2)).mergeCommitSha).toBe(mainTip());
  });
});

describe('a merge that landed on the remote while the route answered 503', () => {
  /**
   * The push lands, git times out, and the tip read after it gives no answer:
   * the route cannot know the move landed and answers 503. The retry finds the
   * commit the merge stored before its push on the base, records that merge
   * and answers it: no second merge commit, no 409.
   */
  async function landedWhileUnavailable(number: number) {
    const before = mainTip();
    const { res } = await againstHangingRemote('took-silent', () => post(`${number}/merge`));
    const body = (await res.json()) as { code?: string };
    expect(res.status, JSON.stringify(body)).toBe(503);
    expect(body.code).toBe('git_mirror_unavailable');
    const landed = mainTip();
    expect(landed).not.toBe(before);
    expect((await rowOf(number)).status).toBe('open');

    const retry = await post(`${number}/merge`);
    const merged = (await retry.json()) as { merge: { merge_commit_sha: string; fast_forward: boolean; base_sha_before: string } };
    expect(retry.status, JSON.stringify(merged)).toBe(200);
    expect(merged.merge.merge_commit_sha).toBe(landed);
    expect(merged.merge.base_sha_before).toBe(before);
    // Nothing new on the base: the retry recorded the move that landed.
    expect(mainTip()).toBe(landed);
    const row = await rowOf(number);
    expect(row.status).toBe('merged');
    expect(row.mergeCommitSha).toBe(landed);
    expect(row.baseCommitSha).toBe(before);
    expect(Object.keys(row.metadata ?? {})).not.toContain('merge_pending');
    return merged.merge;
  }

  test('a fast-forward: the retry answers 200 with the head that landed', async () => {
    await openRequest(4, 'feature-4.txt');
    const head = git(upstream.repoUrl, 'rev-parse', 'cr-4').trim();
    const merge = await landedWhileUnavailable(4);
    expect(merge.fast_forward).toBe(true);
    expect(merge.merge_commit_sha).toBe(head);
  });

  test('a merge commit: the retry answers 200 with the merge commit that landed, and no second one', async () => {
    await openRequest(5, 'feature-5.txt');
    // main moves after the branch was cut: the merge needs a merge commit.
    pushCommit('main', 'direct-5.txt');
    const merge = await landedWhileUnavailable(5);
    expect(merge.fast_forward).toBe(false);
    expect(git(upstream.repoUrl, 'log', '-1', '--format=%P', 'main').trim().split(' ')).toHaveLength(2);
  });
});

describe('a revert whose push reaches a remote that hangs', () => {
  test('answers 503 git_mirror_unavailable inside the request deadline; nothing is reverted; a retry lands once', async () => {
    await openRequest(3, 'feature-3.txt');
    const merged = await post('3/merge');
    expect(merged.status, await merged.text()).toBe(200);
    const before = mainTip();
    const { res, used } = await againstHangingRemote('hang', () => post('3/revert'));
    const body = (await res.json()) as { code?: string };
    expect(res.status, JSON.stringify(body)).toBe(503);
    expect(body.code).toBe('git_mirror_unavailable');
    expect(used).toBeLessThanOrEqual(MOVE_BOUND_MS);
    expect(mainTip()).toBe(before);
    expect(filesOnMain()).toContain('feature-3.txt');
    expect((await rowOf(3)).revertCommitSha).toBeNull();

    const retry = await post('3/revert');
    const reverted = (await retry.json()) as { revert: { commit_sha: string } };
    expect(retry.status, JSON.stringify(reverted)).toBe(200);
    expect(mainTip()).toBe(reverted.revert.commit_sha);
    expect(git(upstream.repoUrl, 'rev-list', '--count', `${before}..main`).trim()).toBe('1');
    expect(filesOnMain()).not.toContain('feature-3.txt');
    expect((await rowOf(3)).revertCommitSha).toBe(mainTip());
  });
});
