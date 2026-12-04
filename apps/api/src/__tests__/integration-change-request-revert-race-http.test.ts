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
 * the revert commit, so a retry builds nothing. It finds that commit by its
 * message, writes the record, and answers 409 `CR_ALREADY_REVERTED`.
 * `recordChangeRequestRevert` is wrapped only to fail once.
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

const realMerge = { ...(await import('../projects/git/merge')) };
// Captured before mock.module: the module namespace is live and would point
// at the wrapper itself.
const realMoveBaseBranch = realMerge.moveBaseBranch;
/** How many concurrent pushes to `main` the next moves race against. */
let racingPushes = 0;
let moves = 0;
let pushes = 0;
mock.module('../projects/git/merge', () => ({
  ...realMerge,
  moveBaseBranch: async (...args: Parameters<typeof realMoveBaseBranch>) => {
    moves += 1;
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
/** How many of the next record writes fail. */
let failingRecordWrites = 0;
mock.module('../projects/change-requests', () => ({
  ...realChangeRequests,
  recordChangeRequestRevert: async (...args: Parameters<typeof realRecordRevert>) => {
    if (failingRecordWrites > 0) {
      failingRecordWrites -= 1;
      throw new Error('synthetic record write failure');
    }
    return realRecordRevert(...args);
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

/** Push a branch with `file`, open a request for it and merge it through the route. */
async function mergedRequest(number: number, file: string): Promise<void> {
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
  test('the record write fails after the push: a retry finds the revert commit, records it and answers CR_ALREADY_REVERTED', async () => {
    await mergedRequest(3, 'feature-3.txt');
    failingRecordWrites = 1;
    const failed = await post('3/revert');
    expect(failed.status, await failed.text()).toBe(500);
    // The commit landed; the record did not.
    const landed = mainTip();
    expect(git(upstream.repoUrl, 'log', '-1', '--format=%B', 'main')).toContain('of change request #3.');
    expect(filesOnMain()).not.toContain('feature-3.txt');
    expect((await rowOf(3)).revertCommitSha).toBeNull();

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
  });
});
