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
 *
 * The move a merge stores before its push (`metadata.merge_pending`) is
 * recorded by the next merge only when it landed, always at the head it
 * pushed, by the caller who pushed it. A caller whose head is another answers
 * 409. A push the remote refused clears it. A push whose outcome is unknown
 * keeps it and answers the retryable 503.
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
 * the tip read after it gives no answer either. `rejects`: the remote refuses
 * the push with a branch rule. `refuses-5xx`: the remote refuses it with its
 * own server error. `took-unknown`: the push lands, git fails with a text no
 * rule knows, and the tip read gives no answer.
 *
 * `took-then-stale`: attempt 1 lands and git loses the connection (a
 * transient error with an unknown outcome; a timeout would use the whole
 * budget and leave no attempt 2), attempt 2 gets git's lease refusal (its
 * lease names the base attempt 1 moved), and the tip read gives no answer. `took-then-stale-ontop`: the same, but someone pushes on
 * top of the merge after attempt 1, and the tip read answers that later tip.
 * `refuses-text`: the remote refuses the push with `refusalText`, and the tip
 * read gives no answer (a remote that refuses the credentials refuses the
 * read too): only git's words say the push did not land.
 * `fails-unknown`: nothing lands, git fails with a text no rule knows, and the
 * tip read answers. `took-unknown-ontop`: the push lands, someone pushes on top
 * of it, git fails with a text no rule knows, and the tip read answers.
 */
let remote:
  | 'answers'
  | 'hang'
  | 'took'
  | 'took-silent'
  | 'rejects'
  | 'refuses-5xx'
  | 'took-unknown'
  | 'took-then-stale'
  | 'took-then-stale-ontop'
  | 'refuses-text'
  | 'fails-unknown'
  | 'took-unknown-ontop' = 'answers';
let pushes = 0;
/** What the remote answers in `refuses-text` mode. */
let refusalText = '';
/** The file the push on top of a merge adds (`*-ontop` modes). */
let ontopFile = '';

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
    if (remote === 'rejects') {
      throw new GitOperationError({
        kind: 'failed',
        message: 'git push failed',
        gitArgs: args[2],
        exitCode: 1,
        stderr: ' ! [remote rejected] main -> main (protected branch hook declined)',
      });
    }
    if (remote === 'refuses-5xx') {
      throw new GitOperationError({
        kind: 'failed',
        message: 'git push failed',
        gitArgs: args[2],
        exitCode: 1,
        stderr: ' ! [remote rejected] main -> main (internal server error)',
      });
    }
    const failed = (stderr: string, exitCode = 1) =>
      new GitOperationError({ kind: 'failed', message: 'git push failed', gitArgs: args[2], exitCode, stderr });
    if (remote === 'took-then-stale' || remote === 'took-then-stale-ontop') {
      if (pushes > 1) throw failed(' ! [rejected]        main -> main (stale info)');
      await realAuthGitPush(...args);
      if (remote === 'took-then-stale-ontop') pushOnto('main', ontopFile);
      throw failed('fatal: the remote end hung up unexpectedly', 128);
    }
    if (remote === 'refuses-text') throw failed(refusalText, 128);
    if (remote === 'fails-unknown') throw failed('send-pack: unexpected disconnect while reading sideband packet', 128);
    if (remote === 'took-unknown-ontop') {
      await realAuthGitPush(...args);
      pushOnto('main', ontopFile);
      throw failed('send-pack: unexpected disconnect while reading sideband packet', 128);
    }
    if (remote === 'took-unknown') {
      await realAuthGitPush(...args);
      throw new GitOperationError({
        kind: 'failed',
        message: 'git push failed',
        gitArgs: args[2],
        exitCode: 128,
        stderr: 'send-pack: unexpected disconnect while reading sideband packet',
      });
    }
    if (remote === 'took' || remote === 'took-silent') await realAuthGitPush(...args);
    fakeNow += (args as unknown[])[3] === undefined ? GIT_TIMEOUT_MS : Number((args as unknown[])[3]);
    throw timedOut(args[2]);
  },
  readRemoteBranchTip: async (...args: Parameters<typeof realReadRemoteBranchTip>) => {
    if (remote !== 'hang' && remote !== 'took-silent' && remote !== 'took-unknown' && remote !== 'took-then-stale' && remote !== 'refuses-text') {
      return realReadRemoteBranchTip(...args);
    }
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
const { CR_LAND_WINDOW_MS, mergeChangeRequest } = await import('../projects/change-request-merge');
/** The push window and the tip read after it: the most a move may use (21 s). */
const MOVE_BOUND_MS = CR_LAND_WINDOW_MS + merge.BASE_PUSH_TIP_READ_MS;

const ACCOUNT = crypto.randomUUID();
const PROJECT = crypto.randomUUID();
const MANAGER = crypto.randomUUID();
/** A second manager: retries a merge MANAGER started. */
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

/** Commits `file` on top of `branch` and pushes it there; returns the new tip. */
function pushOnto(branch: string, file: string): string {
  const work = mkdtempSync(join(tmpdir(), 'kortix-cr-push-hang-'));
  workDirs.push(work);
  git(work, 'clone', '-q', '--branch', branch, upstream.repoUrl, '.');
  writeFileSync(join(work, file), `${file}\n`);
  git(work, 'add', '.');
  git(work, 'commit', '-q', '-m', `add ${file}`);
  git(work, 'push', '-q', 'origin', `HEAD:refs/heads/${branch}`);
  return git(work, 'rev-parse', 'HEAD').trim();
}

/** Pushes `commit` to `main` directly, outside Kortix. */
function pushToMain(commit: string): void {
  const work = mkdtempSync(join(tmpdir(), 'kortix-cr-push-hang-'));
  workDirs.push(work);
  git(work, 'clone', '-q', upstream.repoUrl, '.');
  git(work, 'push', '-q', 'origin', `${commit}:refs/heads/main`);
}

const mainTip = () => git(upstream.repoUrl, 'rev-parse', 'main').trim();
const headOf = (branch: string) => git(upstream.repoUrl, 'rev-parse', branch).trim();
/** Is `commit` on main? */
function onMain(commit: string): boolean {
  try {
    git(upstream.repoUrl, 'merge-base', '--is-ancestor', commit, 'main');
    return true;
  } catch {
    return false;
  }
}
const filesOnMain = () => git(upstream.repoUrl, 'ls-tree', '--name-only', 'main').trim().split('\n');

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
async function againstHangingRemote(kind: Exclude<typeof remote, 'answers'>, request: () => Response | Promise<Response>) {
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
  for (const userId of [MANAGER, OTHER_MANAGER]) {
    await insertIntoView(db, accountMembers, [{ userId, accountId: ACCOUNT, accountRole: 'member', isSuperAdmin: false }]);
    await insertIntoView(db, projectMembers, [{ accountId: ACCOUNT, projectId: PROJECT, userId, projectRole: 'manager' }]);
  }
  const t = await createAccountToken({ accountId: ACCOUNT, userId: MANAGER, projectId: PROJECT, name: 'cr-push-hang-test' });
  minted.push(t.tokenId);
  token = t.secretKey;
  const other = await createAccountToken({ accountId: ACCOUNT, userId: OTHER_MANAGER, projectId: PROJECT, name: 'cr-push-hang-test-other' });
  minted.push(other.tokenId);
  otherToken = other.secretKey;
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
  /** The merge of request `number` lands on the remote while the route answers 503. Returns the landed tip. */
  async function landWhileUnavailable(number: number): Promise<string> {
    const before = mainTip();
    const { res } = await againstHangingRemote('took-silent', () => post(`${number}/merge`));
    const body = (await res.json()) as { code?: string };
    expect(res.status, JSON.stringify(body)).toBe(503);
    expect(body.code).toBe('git_mirror_unavailable');
    expect(mainTip()).not.toBe(before);
    expect((await rowOf(number)).status).toBe('open');
    return mainTip();
  }

  async function landedWhileUnavailable(number: number, retryAs = token) {
    const before = mainTip();
    const { res } = await againstHangingRemote('took-silent', () => post(`${number}/merge`));
    const body = (await res.json()) as { code?: string };
    expect(res.status, JSON.stringify(body)).toBe(503);
    expect(body.code).toBe('git_mirror_unavailable');
    const landed = mainTip();
    expect(landed).not.toBe(before);
    expect((await rowOf(number)).status).toBe('open');

    const retry = await post(`${number}/merge`, retryAs);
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
    const head = headOf('cr-5');
    const merge = await landedWhileUnavailable(5);
    expect(merge.fast_forward).toBe(false);
    expect(merge.merge_commit_sha).not.toBe(head);
    expect(git(upstream.repoUrl, 'log', '-1', '--format=%P', 'main').trim().split(' ')).toHaveLength(2);
    // The row names the head commit as the request's head, and the merge commit as the merge.
    const row = await rowOf(5);
    expect(row.headCommitSha).toBe(head);
    expect(row.mergeCommitSha).toBe(merge.merge_commit_sha);
  });

  test('another person retries: the row names the person whose push landed', async () => {
    await openRequest(8, 'feature-8.txt');
    await landedWhileUnavailable(8, otherToken);
    expect((await rowOf(8)).mergedBy).toBe(MANAGER);
  });

  test("a person's retry after the head moved: merged at the head that landed, 409 naming it; the new head is not on the base; a revert takes back what landed", async () => {
    await openRequest(6, 'feature-6.txt');
    const landed = headOf('cr-6');
    expect(await landWhileUnavailable(6)).toBe(landed);
    const moved = pushOnto('cr-6', 'feature-6b.txt');

    const retry = await post('6/merge');
    const body = (await retry.json()) as { code?: string; merged_head_sha?: string };
    expect(retry.status, JSON.stringify(body)).toBe(409);
    expect(body.code).toBe('CR_ALREADY_MERGED');
    expect(body.merged_head_sha).toBe(landed);
    expect(mainTip()).toBe(landed);
    expect(onMain(moved)).toBe(false);
    const row = await rowOf(6);
    expect(row.status).toBe('merged');
    expect(row.headCommitSha).toBe(landed);
    expect(row.mergeCommitSha).toBe(landed);
    // A person's merge writes no auto-merge record: its 409 says it.
    expect(Object.keys(row.metadata ?? {})).not.toContain('auto_merge');

    const reverted = await post('6/revert');
    expect(reverted.status, await reverted.text()).toBe(200);
    expect(filesOnMain()).not.toContain('feature-6.txt');
    expect(filesOnMain()).not.toContain('feature-6b.txt');
  });

  test('an automatic merge run for a later head: merged at the head that landed, 409; the auto-merge record says the later head did not merge', async () => {
    await openRequest(7, 'feature-7.txt');
    const landed = headOf('cr-7');
    expect(await landWhileUnavailable(7)).toBe(landed);
    const moved = pushOnto('cr-7', 'feature-7b.txt');

    const [project] = await db.select().from(projects).where(eq(projects.projectId, PROJECT));
    const result = await mergeChangeRequest({
      // The stored move is recorded before any check reads the caller.
      caller: { actor: {} as never, isSessionPrincipal: true, agentGrant: null, sessionId: null },
      project: project!,
      cr: await rowOf(7),
      mode: 'auto',
      mergedBy: OTHER_MANAGER,
      expectedHeadSha: moved,
      visibleTo: undefined,
      metadataPatch: { auto_merge: { status: 'merged', code: null, reason: null, agent: 'builder', head_commit_sha: null, checked_at: new Date().toISOString() } },
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.status).toBe(409);
    expect(result.code).toBe('CR_ALREADY_MERGED');
    expect(result.body.merged_head_sha).toBe(landed);
    expect(mainTip()).toBe(landed);
    expect(onMain(moved)).toBe(false);
    const row = await rowOf(7);
    expect(row.status).toBe('merged');
    expect(row.headCommitSha).toBe(landed);
    expect(row.mergedBy).toBe(MANAGER);
    // The agent reads that its later head did not merge.
    const record = (row.metadata as Record<string, Record<string, unknown>>).auto_merge!;
    expect(record).toMatchObject({ status: 'merged', code: 'CR_LATER_HEAD_NOT_MERGED', agent: 'builder', head_commit_sha: moved, retryable: false });
    expect(record.reason).toContain(landed.slice(0, 12));
    expect(record.reason).toContain(moved.slice(0, 12));
    expect(record.reason).toContain('not on');
  });

  test('the head branch is gone when a person retries: 200, recorded at the head that landed', async () => {
    await openRequest(12, 'feature-12.txt');
    const landed = headOf('cr-12');
    expect(await landWhileUnavailable(12)).toBe(landed);
    git(upstream.repoUrl, 'update-ref', '-d', 'refs/heads/cr-12');

    const retry = await post('12/merge');
    const body = (await retry.json()) as { merge?: { merge_commit_sha: string } };
    expect(retry.status, JSON.stringify(body)).toBe(200);
    expect(body.merge!.merge_commit_sha).toBe(landed);
    const row = await rowOf(12);
    expect(row.status).toBe('merged');
    expect(row.headCommitSha).toBe(landed);
  });
});

describe('a push attempt with an unknown outcome, then a lease refusal', () => {
  /**
   * Attempt 1 lands on the remote and git loses the connection. Attempt 2 gets git's lease
   * refusal, because attempt 1 moved the base. The refusal says nothing about
   * the move: the stored move stays, the route answers the retryable 503, and
   * the next merge records the move once.
   */
  async function landedThenRefused(number: number, mode: 'took-then-stale' | 'took-then-stale-ontop') {
    const before = mainTip();
    ontopFile = `ontop-${number}.txt`;
    const { res, pushes: attempts } = await againstHangingRemote(mode, () => post(`${number}/merge`));
    const body = (await res.json()) as { code?: string };
    expect(res.status, JSON.stringify(body)).toBe(503);
    expect(body.code).toBe('git_mirror_unavailable');
    expect(attempts).toBeGreaterThanOrEqual(2);
    const tip = mainTip();
    expect(tip).not.toBe(before);
    const held = await rowOf(number);
    expect(held.status).toBe('open');
    expect(Object.keys(held.metadata ?? {})).toContain('merge_pending');

    const retry = await post(`${number}/merge`);
    const merged = (await retry.json()) as { merge: { merge_commit_sha: string; fast_forward: boolean; base_sha_before: string } };
    expect(retry.status, JSON.stringify(merged)).toBe(200);
    expect(merged.merge.base_sha_before).toBe(before);
    // Nothing new on the base: no second merge commit.
    expect(mainTip()).toBe(tip);
    expect(onMain(merged.merge.merge_commit_sha)).toBe(true);
    const row = await rowOf(number);
    expect(row.status).toBe('merged');
    expect(row.mergeCommitSha).toBe(merged.merge.merge_commit_sha);
    expect(Object.keys(row.metadata ?? {})).not.toContain('merge_pending');
    return { merge: merged.merge, before, tip };
  }

  test('a fast-forward, tip read silent: the stored move stays; the next merge records it, 200', async () => {
    await openRequest(13, 'feature-13.txt');
    const head = headOf('cr-13');
    const { merge: m, tip } = await landedThenRefused(13, 'took-then-stale');
    expect(m.fast_forward).toBe(true);
    expect(m.merge_commit_sha).toBe(head);
    expect(tip).toBe(head);
  });

  test('a merge commit, tip read silent: recorded once, no second, empty merge commit', async () => {
    await openRequest(14, 'feature-14.txt');
    pushCommit('main', 'direct-14.txt');
    const { merge: m, before, tip } = await landedThenRefused(14, 'took-then-stale');
    expect(m.fast_forward).toBe(false);
    expect(m.merge_commit_sha).toBe(tip);
    // The merge commit and the request's one commit: nothing else.
    expect(git(upstream.repoUrl, 'rev-list', '--count', `${before}..main`).trim()).toBe('2');
  });

  test('a fast-forward with a later push on top of it: the stored move stays; the next merge records it, 200', async () => {
    await openRequest(15, 'feature-15.txt');
    const head = headOf('cr-15');
    const { merge: m, tip } = await landedThenRefused(15, 'took-then-stale-ontop');
    expect(m.fast_forward).toBe(true);
    expect(m.merge_commit_sha).toBe(head);
    expect(tip).not.toBe(head);
    expect(filesOnMain()).toContain('ontop-15.txt');
  });

  test('a merge commit with a later push on top of it: recorded once, no second, empty merge commit', async () => {
    await openRequest(16, 'feature-16.txt');
    pushCommit('main', 'direct-16.txt');
    const { merge: m, before } = await landedThenRefused(16, 'took-then-stale-ontop');
    expect(m.fast_forward).toBe(false);
    // The merge commit, the request's commit and the push on top: nothing else.
    expect(git(upstream.repoUrl, 'rev-list', '--count', `${before}..main`).trim()).toBe('3');
  });
});

/** The answer to a merge whose push has an unknown outcome: the retryable 503 of a git mirror that is down. */
async function expectUnknownOutcome(res: Response): Promise<void> {
  const body = (await res.json()) as { code?: string };
  expect(res.status, JSON.stringify(body)).toBe(503);
  expect(body.code).toBe('git_mirror_unavailable');
  expect(res.headers.get('retry-after')).not.toBeNull();
}

describe('a merge whose push failed with a text no rule knows', () => {
  test('the remote tip is the one the push started from: the remote may still take the pack, so the stored move stays and the answer is 503; the next merge lands it once', async () => {
    await openRequest(18, 'feature-18.txt');
    const head = headOf('cr-18');
    const before = mainTip();
    const { res } = await againstHangingRemote('fails-unknown', () => post('18/merge'));
    await expectUnknownOutcome(res);
    expect(mainTip()).toBe(before);
    const row = await rowOf(18);
    expect(row.status).toBe('open');
    expect(Object.keys(row.metadata ?? {})).toContain('merge_pending');

    // The remote answers again. The stored move is not on the base, so the merge runs and lands once.
    const retry = await post('18/merge');
    const merged = (await retry.json()) as { merge: { merge_commit_sha: string } };
    expect(retry.status, JSON.stringify(merged)).toBe(200);
    expect(merged.merge.merge_commit_sha).toBe(head);
    expect(git(upstream.repoUrl, 'rev-list', '--count', `${before}..main`).trim()).toBe('1');
    const done = await rowOf(18);
    expect(done.status).toBe('merged');
    expect(Object.keys(done.metadata ?? {})).not.toContain('merge_pending');
  });

  test('the remote tip contains the move (a push on top of it): the stored move stays; the next merge records it once', async () => {
    await openRequest(19, 'feature-19.txt');
    const head = headOf('cr-19');
    const before = mainTip();
    ontopFile = 'ontop-19.txt';
    const { res } = await againstHangingRemote('took-unknown-ontop', () => post('19/merge'));
    await expectUnknownOutcome(res);
    const tip = mainTip();
    expect(onMain(head)).toBe(true);
    expect(Object.keys((await rowOf(19)).metadata ?? {})).toContain('merge_pending');

    const retry = await post('19/merge');
    const merged = (await retry.json()) as { merge: { merge_commit_sha: string; base_sha_before: string } };
    expect(retry.status, JSON.stringify(merged)).toBe(200);
    expect(merged.merge.merge_commit_sha).toBe(head);
    expect(merged.merge.base_sha_before).toBe(before);
    expect(mainTip()).toBe(tip);
    expect((await rowOf(19)).status).toBe('merged');
  });


  test('keeps the stored move: the push landed, and the next merge records it', async () => {
    await openRequest(10, 'feature-10.txt');
    const head = headOf('cr-10');
    const before = mainTip();
    const { res } = await againstHangingRemote('took-unknown', () => post('10/merge'));
    await expectUnknownOutcome(res);
    expect(mainTip()).toBe(head);
    expect(Object.keys((await rowOf(10)).metadata ?? {})).toContain('merge_pending');

    const retry = await post('10/merge');
    const merged = (await retry.json()) as { merge: { merge_commit_sha: string; base_sha_before: string } };
    expect(retry.status, JSON.stringify(merged)).toBe(200);
    expect(merged.merge.merge_commit_sha).toBe(head);
    expect(merged.merge.base_sha_before).toBe(before);
    expect((await rowOf(10)).status).toBe('merged');
  });
});

describe('a merge whose push the remote refused', () => {
  test('with a branch rule text and no ref line: clears the stored move', async () => {
    await openRequest(17, 'feature-17.txt');
    const before = mainTip();
    refusalText = 'remote: error: GH013: Repository rule violations found for refs/heads/main.\nerror: failed to push some refs';
    const { res } = await againstHangingRemote('refuses-text', () => post('17/merge'));
    expect(res.status, await res.text()).toBe(409);
    expect(mainTip()).toBe(before);
    expect(Object.keys((await rowOf(17)).metadata ?? {})).not.toContain('merge_pending');
  });

  for (const [number, name, text] of [
    [20, 'HTTP 403', "fatal: unable to access 'https://git.example.test/acme/repo.git/': The requested URL returned error: 403"],
    [21, 'HTTP 401', "fatal: unable to access 'https://git.example.test/acme/repo.git/': The requested URL returned error: 401"],
    [22, 'Authentication failed', "remote: Invalid username or token.\nfatal: Authentication failed for 'https://git.example.test/acme/repo.git/'"],
    [23, 'Permission denied', 'remote: Permission to acme/repo.git denied to example-bot.\nfatal: unable to access the repository'],
    [24, 'repository not found', "remote: Repository not found.\nfatal: repository 'https://git.example.test/acme/repo.git/' not found"],
  ] as const) {
    test(`with ${name}: clears the stored move`, async () => {
      await openRequest(number, `feature-${number}.txt`);
      const before = mainTip();
      refusalText = text;
      const { res } = await againstHangingRemote('refuses-text', () => post(`${number}/merge`));
      expect(res.status, await res.text()).not.toBe(200);
      expect(mainTip()).toBe(before);
      const row = await rowOf(number);
      expect(row.status).toBe('open');
      expect(Object.keys(row.metadata ?? {})).not.toContain('merge_pending');
    });
  }

  test('with its own server error: clears the stored move', async () => {
    await openRequest(11, 'feature-11.txt');
    const before = mainTip();
    const { res } = await againstHangingRemote('refuses-5xx', () => post('11/merge'));
    expect(res.status, await res.text()).not.toBe(200);
    expect(mainTip()).toBe(before);
    const row = await rowOf(11);
    expect(row.status).toBe('open');
    expect(Object.keys(row.metadata ?? {})).not.toContain('merge_pending');
  });

  test('with a branch rule: clears the stored move; a later direct push of the head to the base is not recorded as this merge', async () => {
    await openRequest(9, 'feature-9.txt');
    const head = headOf('cr-9');
    const before = mainTip();
    const { res } = await againstHangingRemote('rejects', () => post('9/merge'));
    expect(res.status, await res.text()).toBe(409);
    expect(mainTip()).toBe(before);
    expect(Object.keys((await rowOf(9)).metadata ?? {})).not.toContain('merge_pending');

    pushToMain(head);
    const next = await post('9/merge');
    const text = await next.text();
    expect(next.status, text).not.toBe(200);
    const row = await rowOf(9);
    expect(row.status).toBe('open');
    expect(row.mergeCommitSha).toBeNull();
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
