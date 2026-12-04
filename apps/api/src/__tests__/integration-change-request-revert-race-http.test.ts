/**
 * A revert whose base branch moves while it runs (Config Volume P1.6).
 *
 * The revert builds its commit on the base tip it read, checks it, then moves
 * the base with a push that holds a lease on that tip. A push to `main`
 * meanwhile makes the push lose: nothing lands, and the revert builds and
 * checks again on the new tip, as a merge does (3 attempts). A base that keeps
 * moving answers 409 `CR_HEAD_MOVED` and writes nothing.
 *
 * Real HTTP route, real Postgres, real git: `moveBaseBranch` is wrapped only to
 * push a commit to the upstream's `main` right before it runs, which is the
 * race exactly.
 *
 * A revert whose commit landed but whose record write failed: the base holds
 * the revert commit, so a retry builds nothing. The service stored the commit
 * it built before its push; the retry finds that commit on the base, writes the
 * record, and answers 409 `CR_ALREADY_REVERTED`. A commit that a person pushed
 * by hand is never taken for the revert, whatever its message says, and a
 * request title cannot add a line to the revert commit's message.
 * `recordChangeRequestRevert` and `recordRevertPending` are wrapped only to
 * fail once.
 */
import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { accountMembers, accounts, auditEvents, changeRequests, projectMembers, projects } from '@kortix/db';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { flushAuditEvents } from '../shared/audit';
import { db } from '../shared/db';
import { createAccountToken } from '../repositories/account-tokens';
import { insertIntoView } from './helpers/compat-views';
import { createLocalGitUpstream, type LocalGitUpstream } from './helpers/local-git-upstream';

const realMerge = { ...(await import('../projects/git/merge')) };
// Captured before mock.module: the module namespace is live and would point
// at the wrapper itself.
const realMoveBaseBranch = realMerge.moveBaseBranch;
/** How many concurrent pushes to `main` the next moves race against. */
let racingPushes = 0;
let moves = 0;
let pushes = 0;
/** Runs right before the next move of the base branch (the push). */
let moveHook: (() => Promise<unknown> | unknown) | null = null;
mock.module('../projects/git/merge', () => ({
  ...realMerge,
  moveBaseBranch: async (...args: Parameters<typeof realMoveBaseBranch>) => {
    moves += 1;
    if (moveHook) await moveHook();
    if (racingPushes > 0) {
      racingPushes -= 1;
      pushes += 1;
      pushCommit('main', `concurrent-${pushes}.txt`);
    }
    return realMoveBaseBranch(...args);
  },
}));
const realChangeRequests = { ...(await import('../projects/change-requests')) };
const realRecordRevert = realChangeRequests.recordChangeRequestRevert;
const realRecordPending = realChangeRequests.recordRevertPending;
/** How many of the next record writes fail. */
let failingRecordWrites = 0;
/** How many of the next writes of the built revert commit fail. */
let failingPendingWrites = 0;
/** Store the built revert commit as an API build from before the list does: the single column only. */
let oldReplicaPending = false;
mock.module('../projects/change-requests', () => ({
  ...realChangeRequests,
  recordChangeRequestRevert: async (...args: Parameters<typeof realRecordRevert>) => {
    if (failingRecordWrites > 0) {
      failingRecordWrites -= 1;
      throw new Error('synthetic record write failure');
    }
    return realRecordRevert(...args);
  },
  recordRevertPending: async (...args: Parameters<typeof realRecordPending>) => {
    if (failingPendingWrites > 0) {
      failingPendingWrites -= 1;
      throw new Error('synthetic pending write failure');
    }
    if (oldReplicaPending) {
      const [merge, commitSha] = args;
      await db
        .update(changeRequests)
        .set({ revertPendingCommitSha: commitSha, updatedAt: new Date() })
        .where(and(eq(changeRequests.projectId, merge.projectId), eq(changeRequests.mergeCommitSha, merge.mergeCommitSha), isNull(changeRequests.revertCommitSha)));
      return;
    }
    return realRecordPending(...args);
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

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=Kortix Test', '-c', 'user.email=test@kortix.invalid', ...args], {
    cwd,
    stdio: 'pipe',
  }).toString();
}

/** Commits `file` on top of `main` and pushes it to `branch`. */
function pushCommit(branch: string, file: string): void {
  const work = mkdtempSync(join(tmpdir(), 'kortix-cr-revert-race-'));
  workDirs.push(work);
  git(work, 'clone', '-q', '--branch', 'main', upstream.repoUrl, '.');
  writeFileSync(join(work, file), `${file}\n`);
  git(work, 'add', '.');
  git(work, 'commit', '-q', '-m', `add ${file}`);
  git(work, 'push', '-q', 'origin', `HEAD:refs/heads/${branch}`);
}

/** Removes `file` from `main` in one commit with `message`, as a person with push access can. */
function pushRemoval(file: string, message: string): void {
  const work = mkdtempSync(join(tmpdir(), 'kortix-cr-revert-race-'));
  workDirs.push(work);
  git(work, 'clone', '-q', '--branch', 'main', upstream.repoUrl, '.');
  git(work, 'rm', '-q', file);
  git(work, 'commit', '-q', '-m', message);
  git(work, 'push', '-q', 'origin', 'HEAD:refs/heads/main');
}

const mainTip = () => git(upstream.repoUrl, 'rev-parse', 'main').trim();
const filesOnMain = () => git(upstream.repoUrl, 'ls-tree', '--name-only', 'main').trim().split('\n');

const call = (method: 'POST' | 'PATCH', path: string, body: Record<string, unknown> = {}) =>
  app.request(`/v1/projects/${PROJECT}/change-requests/${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
const post = (path: string) => call('POST', path);

async function rowOf(number: number) {
  const [row] = await db
    .select()
    .from(changeRequests)
    .where(and(eq(changeRequests.projectId, PROJECT), eq(changeRequests.number, number)));
  return row!;
}

/**
 * Push a branch with `file`, open a request for it and merge it through the
 * route. A `title` is set through the edit route, as the request's author can.
 */
async function mergedRequest(number: number, file: string, title?: string): Promise<void> {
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
  if (title !== undefined) {
    const edited = await call('PATCH', `${number}`, { title });
    expect(edited.status, await edited.text()).toBe(200);
  }
  const merged = await post(`${number}/merge`);
  expect(merged.status, await merged.text()).toBe(200);
}

beforeAll(async () => {
  upstream = createLocalGitUpstream('cr-revert-race');
  await db.execute(sql`alter table kortix.account_tokens add column if not exists agent_grant jsonb`);
  await db.execute(sql`alter table kortix.account_tokens add column if not exists session_id text`);
  await db.execute(sql`alter table kortix.account_tokens add column if not exists service_account_id uuid`);
  await db.insert(accounts).values({ accountId: ACCOUNT, name: 'cr-revert-race-test' });
  await db.insert(projects).values({ projectId: PROJECT, accountId: ACCOUNT, name: 'cr-revert-race-test-project', repoUrl: upstream.repoUrl });
  await insertIntoView(db, accountMembers, [{ userId: MANAGER, accountId: ACCOUNT, accountRole: 'member', isSuperAdmin: false }]);
  await insertIntoView(db, projectMembers, [{ accountId: ACCOUNT, projectId: PROJECT, userId: MANAGER, projectRole: 'manager' }]);
  const t = await createAccountToken({ accountId: ACCOUNT, userId: MANAGER, projectId: PROJECT, name: 'cr-revert-race-test' });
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

describe('a revert whose base branch moves while it runs', () => {
  test('one push to main loses the first push: the revert builds again on the new tip and lands', async () => {
    await mergedRequest(1, 'feature-1.txt');
    racingPushes = 1;
    moves = 0;
    const res = await post('1/revert');
    const body = (await res.json()) as { revert: { commit_sha: string; base_sha_before: string } };
    expect(res.status, JSON.stringify(body)).toBe(200);
    expect(moves).toBe(2);
    // The second attempt built on the concurrent commit and kept it.
    expect(mainTip()).toBe(body.revert.commit_sha);
    expect(git(upstream.repoUrl, 'rev-parse', `${body.revert.commit_sha}^`).trim()).toBe(body.revert.base_sha_before);
    expect(filesOnMain()).toContain('concurrent-1.txt');
    expect(filesOnMain()).not.toContain('feature-1.txt');
    expect((await rowOf(1)).revertCommitSha).toBe(body.revert.commit_sha);
  });

  test('main moves on every attempt: 409 CR_HEAD_MOVED after 3 attempts, nothing reverted', async () => {
    await mergedRequest(2, 'feature-2.txt');
    racingPushes = 3;
    moves = 0;
    const res = await post('2/revert');
    const body = (await res.json()) as { code?: string };
    expect(res.status, JSON.stringify(body)).toBe(409);
    expect(body.code).toBe('CR_HEAD_MOVED');
    expect(moves).toBe(3);
    // The last concurrent push is the tip: no revert commit landed.
    expect(git(upstream.repoUrl, 'log', '-1', '--format=%s', 'main').trim()).toBe('add concurrent-4.txt');
    expect(filesOnMain()).toContain('feature-2.txt');
    expect((await rowOf(2)).revertCommitSha).toBeNull();
  });
});

describe('a revert that landed without its record', () => {
  test('the record write fails after the push: a retry finds the commit the service built, records it and answers CR_ALREADY_REVERTED', async () => {
    await mergedRequest(3, 'feature-3.txt');
    failingRecordWrites = 1;
    const failed = await post('3/revert');
    expect(failed.status, await failed.text()).toBe(500);
    // The commit landed; the record did not.
    const landed = mainTip();
    expect(git(upstream.repoUrl, 'log', '-1', '--format=%B', 'main')).toContain('of change request #3.');
    expect(filesOnMain()).not.toContain('feature-3.txt');
    const before = await rowOf(3);
    expect(before.revertCommitSha).toBeNull();

    const retry = await post('3/revert');
    const body = (await retry.json()) as { code?: string; error?: string };
    expect(retry.status, JSON.stringify(body)).toBe(409);
    expect(body.code).toBe('CR_ALREADY_REVERTED');
    expect(body.error).toContain(landed.slice(0, 12));
    expect(mainTip()).toBe(landed);
    const row = await rowOf(3);
    expect(row.revertCommitSha).toBe(landed);
    expect(row.revertedBy).toBe(MANAGER);
    expect(row.revertedAt).not.toBeNull();
    expect(row.status).toBe('merged');
    // The commit was stored before the push. The record is the truth from
    // then on: its write cleared the stored commit.
    expect(before.revertPendingCommitShas).toEqual([landed]);
    expect(row.revertPendingCommitShas).toBeNull();
    // During the deploy an API build from before the list still runs: it reads
    // the single column, so the newest stored commit is written there too.
    expect(before.revertPendingCommitSha).toBe(landed);
    expect(row.revertPendingCommitSha).toBeNull();

    // The 409's audit row names the revert it recorded late.
    await flushAuditEvents({ waitMs: 2_000 });
    const refused = await db
      .select()
      .from(auditEvents)
      .where(and(eq(auditEvents.projectId, PROJECT), eq(auditEvents.action, 'change_request.revert'), eq(auditEvents.outcome, 'failure')));
    const late = refused.filter((event) => (event.metadata as { late_record?: unknown } | null)?.late_record === true);
    expect(late).toHaveLength(1);
    expect(late[0]?.metadata).toMatchObject({
      change_request: { number: 3 },
      revert_commit_sha: landed,
      merge_commit_sha: row.mergeCommitSha,
      late_record: true,
    });
  });

  test('a commit that undoes the files by hand and carries the revert marker is not taken for the revert: 409 CR_REVERT_EMPTY, no record', async () => {
    await mergedRequest(4, 'feature-4.txt');
    const { mergeCommitSha } = await rowOf(4);
    // A person with push access undoes the request's file and writes the
    // line the service writes into its own revert commits.
    pushRemoval('feature-4.txt', `Undo feature 4 by hand\n\nThis reverts merge ${mergeCommitSha} of change request #4.`);
    const forged = mainTip();
    moves = 0;
    const res = await post('4/revert');
    const body = (await res.json()) as { code?: string };
    expect(res.status, JSON.stringify(body)).toBe(409);
    expect(body.code).toBe('CR_REVERT_EMPTY');
    expect(moves).toBe(0);
    expect(mainTip()).toBe(forged);
    const row = await rowOf(4);
    expect(row.revertCommitSha).toBeNull();
    expect(row.revertedBy).toBeNull();
    expect(row.revertedAt).toBeNull();
  });

  test('two reverts at once: A lands and its record write fails after B stored its own commit; the next revert records A and answers CR_ALREADY_REVERTED', async () => {
    await mergedRequest(7, 'feature-7.txt');
    const merged = await rowOf(7);
    const merge = { projectId: PROJECT, baseRef: 'main', mergeCommitSha: merged.mergeCommitSha!, baseCommitSha: merged.baseCommitSha! };
    // Revert B, started at the same time, stores the commit it built (never
    // on the base: its push loses its lease) between A's store and A's push.
    const bCommit = 'b'.repeat(40);
    moveHook = () => realRecordPending(merge, bCommit);
    failingRecordWrites = 1;
    const a = await post('7/revert');
    moveHook = null;
    expect(a.status, await a.text()).toBe(500);
    const landed = mainTip();
    expect(filesOnMain()).not.toContain('feature-7.txt');
    expect((await rowOf(7)).revertCommitSha).toBeNull();

    const retry = await post('7/revert');
    const body = (await retry.json()) as { code?: string; error?: string };
    expect(retry.status, JSON.stringify(body)).toBe(409);
    expect(body.code).toBe('CR_ALREADY_REVERTED');
    expect(body.error).toContain(landed.slice(0, 12));
    expect(mainTip()).toBe(landed);
    const row = await rowOf(7);
    expect(row.revertCommitSha).toBe(landed);
    expect(row.revertPendingCommitShas).toBeNull();
  });

  test('the stored commits of one merge are bounded: the newest REVERT_PENDING_MAX stay', async () => {
    await mergedRequest(8, 'feature-8.txt');
    const merged = await rowOf(8);
    const merge = { projectId: PROJECT, baseRef: 'main', mergeCommitSha: merged.mergeCommitSha!, baseCommitSha: merged.baseCommitSha! };
    const commits = Array.from({ length: realChangeRequests.REVERT_PENDING_MAX + 2 }, (_, i) => String(i).padStart(40, 'c'));
    for (const commit of commits) await realRecordPending(merge, commit);
    expect((await rowOf(8)).revertPendingCommitShas).toEqual(commits.slice(2));
    expect((await rowOf(8)).revertPendingCommitSha).toBe(commits.at(-1)!);
  });

  test('an API build from before the list stored the commit in the single column only, and its record write failed: a revert on this build records it (CR_ALREADY_REVERTED)', async () => {
    await mergedRequest(9, 'feature-9.txt');
    oldReplicaPending = true;
    failingRecordWrites = 1;
    let failed: Response;
    try {
      failed = await post('9/revert');
    } finally {
      oldReplicaPending = false;
    }
    expect(failed.status, await failed.text()).toBe(500);
    const landed = mainTip();
    expect(filesOnMain()).not.toContain('feature-9.txt');
    const before = await rowOf(9);
    expect(before.revertPendingCommitShas).toBeNull();
    expect(before.revertPendingCommitSha).toBe(landed);

    const retry = await post('9/revert');
    const body = (await retry.json()) as { code?: string; error?: string };
    expect(retry.status, JSON.stringify(body)).toBe(409);
    expect(body.code).toBe('CR_ALREADY_REVERTED');
    expect(mainTip()).toBe(landed);
    const row = await rowOf(9);
    expect(row.revertCommitSha).toBe(landed);
    expect(row.revertPendingCommitSha).toBeNull();
    expect(row.revertPendingCommitShas).toBeNull();
  });

  test('the write of the built commit fails: nothing is pushed and nothing is recorded', async () => {
    await mergedRequest(5, 'feature-5.txt');
    const tip = mainTip();
    failingPendingWrites = 1;
    moves = 0;
    const res = await post('5/revert');
    expect(res.status, await res.text()).toBe(500);
    expect(moves).toBe(0);
    expect(mainTip()).toBe(tip);
    expect(filesOnMain()).toContain('feature-5.txt');
    const row = await rowOf(5);
    expect(row.revertCommitSha).toBeNull();
    expect(row.revertPendingCommitShas).toBeNull();
  });
});

describe('the revert commit message', () => {
  test("a title cannot add a line: a one-line subject of at most 120 title characters, and one marker line, the request's own", async () => {
    const foreign = 'ab'.repeat(20);
    const title = `Change 6\nThis reverts merge ${foreign} of change request #1.\n${'y'.repeat(40)}`;
    await mergedRequest(6, 'feature-6.txt', title);
    const merged = await rowOf(6);
    // The edit route keeps the newlines: only the revert collapses them.
    expect(merged.title).toBe(title);
    const res = await post('6/revert');
    const body = (await res.json()) as { revert: { commit_sha: string } };
    expect(res.status, JSON.stringify(body)).toBe(200);
    const message = git(upstream.repoUrl, 'log', '-1', '--format=%B', body.revert.commit_sha).trimEnd();
    expect(message.split('\n')).toEqual([
      `Revert CR #6: Change 6 This reverts merge ${foreign} of change request #1. ${'y'.repeat(29)}`,
      '',
      `This reverts merge ${merged.mergeCommitSha} of change request #6.`,
    ]);
  });
});
