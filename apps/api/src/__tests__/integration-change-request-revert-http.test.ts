/**
 * Revert a merged change request (Config Volume P1.6): `POST
 * /v1/projects/:id/change-requests/:crId/revert` adds one commit to the base
 * branch that takes back exactly what the merge brought in, on top of the
 * branch as it is now. Later commits stay.
 *
 * Real HTTP route, real Postgres, real git (a bare upstream on disk): each
 * request merges through the merge route, so the row records what a real
 * merge records. Covers a fast-forward merge, a merge commit, a second
 * revert, a request another request's merge carried, a request that is not
 * merged, and the audit row.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { accountMembers, accounts, auditEvents, changeRequests, projectMembers, projects } from '@kortix/db';
import { and, eq, sql } from 'drizzle-orm';
import { app } from '../index';
import { createAccountToken } from '../repositories/account-tokens';
import { flushAuditEvents } from '../shared/audit';
import { db } from '../shared/db';
import { insertIntoView } from './helpers/compat-views';
import { createLocalGitUpstream, type LocalGitUpstream } from './helpers/local-git-upstream';

const ACCOUNT = crypto.randomUUID();
const PROJECT = crypto.randomUUID();
const MANAGER = crypto.randomUUID();
const SEED_README = '# cr-revert\n';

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

/** Commits `files` (path → content, null deletes) on top of `from` and pushes the commit to `branch`. */
function pushCommit(branch: string, files: Record<string, string | null>, from = 'main'): string {
  const work = mkdtempSync(join(tmpdir(), 'kortix-cr-revert-'));
  workDirs.push(work);
  git(work, 'clone', '-q', '--branch', from, upstream.repoUrl, '.');
  for (const [path, content] of Object.entries(files)) {
    if (content === null) git(work, 'rm', '-q', path);
    else writeFileSync(join(work, path), content);
  }
  git(work, 'add', '-A');
  git(work, 'commit', '-q', '-m', `change ${Object.keys(files).join(', ')}`);
  git(work, 'push', '-q', 'origin', `HEAD:refs/heads/${branch}`);
  return git(work, 'rev-parse', 'HEAD').trim();
}

const mainTip = () => git(upstream.repoUrl, 'rev-parse', 'main').trim();
const filesOnMain = () => git(upstream.repoUrl, 'ls-tree', '--name-only', 'main').trim().split('\n');
const fileOnMain = (path: string) => git(upstream.repoUrl, 'show', `main:${path}`);
const parentOf = (sha: string) => git(upstream.repoUrl, 'rev-parse', `${sha}^`).trim();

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

const post = (path: string, body: Record<string, unknown> = {}) =>
  app.request(`/v1/projects/${PROJECT}/change-requests/${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

async function rowOf(number: number) {
  const [row] = await db
    .select()
    .from(changeRequests)
    .where(and(eq(changeRequests.projectId, PROJECT), eq(changeRequests.number, number)));
  return row!;
}

interface RevertBody {
  change_request: { status: string; revert?: { commit_sha: string; reverted_by: string; reverted_at: string } };
  revert: { commit_sha: string; merge_commit_sha: string; base_sha_before: string; base_sha_after: string };
  also_reverted: Array<{ cr_id: string; number: number }>;
  code?: string;
}

beforeAll(async () => {
  upstream = createLocalGitUpstream('cr-revert');
  await db.execute(sql`alter table kortix.account_tokens add column if not exists agent_grant jsonb`);
  await db.execute(sql`alter table kortix.account_tokens add column if not exists session_id text`);
  await db.execute(sql`alter table kortix.account_tokens add column if not exists service_account_id uuid`);
  await db.insert(accounts).values({ accountId: ACCOUNT, name: 'cr-revert-test' });
  await db.insert(projects).values({ projectId: PROJECT, accountId: ACCOUNT, name: 'cr-revert-test-project', repoUrl: upstream.repoUrl });
  await insertIntoView(db, accountMembers, [{ userId: MANAGER, accountId: ACCOUNT, accountRole: 'member', isSuperAdmin: false }]);
  await insertIntoView(db, projectMembers, [{ accountId: ACCOUNT, projectId: PROJECT, userId: MANAGER, projectRole: 'manager' }]);
  const t = await createAccountToken({ accountId: ACCOUNT, userId: MANAGER, projectId: PROJECT, name: 'cr-revert-test' });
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

describe('revert a merged change request', () => {
  let firstRevert = '';
  let firstMerge = '';

  test('a fast-forward merge: one commit on top of a later commit takes back both files; the later commit stays', async () => {
    pushCommit('ff', { 'README.md': `${SEED_README}changed by the request\n`, 'ff.txt': 'ff\n' });
    await openRequest(1, 'ff');
    const merged = await post('1/merge');
    const mergeBody = (await merged.json()) as { merge: { fast_forward: boolean; merge_commit_sha: string } };
    expect(merged.status, JSON.stringify(mergeBody)).toBe(200);
    expect(mergeBody.merge.fast_forward).toBe(true);
    firstMerge = mergeBody.merge.merge_commit_sha;
    const later = pushCommit('main', { 'later.txt': 'later\n' });

    const res = await post('1/revert');
    const body = (await res.json()) as RevertBody;
    expect(res.status, JSON.stringify(body)).toBe(200);
    firstRevert = body.revert.commit_sha;
    expect(body.revert).toEqual({ commit_sha: firstRevert, merge_commit_sha: firstMerge, base_sha_before: later, base_sha_after: firstRevert });
    expect(body.also_reverted).toEqual([]);
    expect(body.change_request.status).toBe('merged');
    expect(body.change_request.revert?.commit_sha).toBe(firstRevert);
    expect(body.change_request.revert?.reverted_by).toBe(MANAGER);

    // The base branch, read back: the revert sits on the later commit.
    expect(mainTip()).toBe(firstRevert);
    expect(parentOf(firstRevert)).toBe(later);
    expect(fileOnMain('README.md')).toBe(SEED_README);
    expect(filesOnMain()).not.toContain('ff.txt');
    expect(filesOnMain()).toContain('later.txt');

    const row = await rowOf(1);
    expect(row.status).toBe('merged');
    expect(row.revertCommitSha).toBe(firstRevert);
    expect(row.revertedBy).toBe(MANAGER);
    expect(row.revertedAt).toBeInstanceOf(Date);

    const read = await app.request(`/v1/projects/${PROJECT}/change-requests/1`, { headers: { Authorization: `Bearer ${token}` } });
    const readBody = (await read.json()) as { change_request: RevertBody['change_request'] };
    expect(read.status).toBe(200);
    expect(readBody.change_request.revert).toEqual({
      commit_sha: firstRevert,
      reverted_by: MANAGER,
      reverted_at: row.revertedAt!.toISOString(),
    });
  });

  test('a second revert answers 409 CR_ALREADY_REVERTED and writes nothing', async () => {
    const tip = mainTip();
    const res = await post('1/revert');
    const body = (await res.json()) as { code?: string; error?: string };
    expect(res.status, JSON.stringify(body)).toBe(409);
    expect(body.code).toBe('CR_ALREADY_REVERTED');
    expect(mainTip()).toBe(tip);
    expect((await rowOf(1)).revertCommitSha).toBe(firstRevert);
  });

  test('the audit row: change_request.revert names the actor, the request and both commits', async () => {
    await flushAuditEvents({ waitMs: 2_000 });
    const rows = await db
      .select()
      .from(auditEvents)
      .where(and(eq(auditEvents.projectId, PROJECT), eq(auditEvents.action, 'change_request.revert'), eq(auditEvents.outcome, 'success')));
    expect(rows).toHaveLength(1);
    const [row] = rows;
    expect(row!.actorUserId).toBe(MANAGER);
    expect(row!.resourceType).toBe('project');
    expect(row!.httpStatus).toBe(200);
    expect(row!.metadata).toMatchObject({
      change_request: { number: 1 },
      merge_commit_sha: firstMerge,
      revert_commit_sha: firstRevert,
    });
  });

  test('a merge commit: the revert takes back the request and keeps what the base gained', async () => {
    pushCommit('mc', { 'mc.txt': 'mc\n' });
    const moved = pushCommit('main', { 'moved.txt': 'moved\n' });
    await openRequest(2, 'mc');
    const merged = await post('2/merge');
    const mergeBody = (await merged.json()) as { merge: { fast_forward: boolean; merge_commit_sha: string } };
    expect(merged.status, JSON.stringify(mergeBody)).toBe(200);
    expect(mergeBody.merge.fast_forward).toBe(false);
    expect(parentOf(mergeBody.merge.merge_commit_sha)).toBe(moved);

    const res = await post('2/revert');
    const body = (await res.json()) as RevertBody;
    expect(res.status, JSON.stringify(body)).toBe(200);
    expect(body.revert.merge_commit_sha).toBe(mergeBody.merge.merge_commit_sha);
    expect(parentOf(body.revert.commit_sha)).toBe(mergeBody.merge.merge_commit_sha);
    expect(mainTip()).toBe(body.revert.commit_sha);
    expect(filesOnMain()).not.toContain('mc.txt');
    expect(filesOnMain()).toEqual(expect.arrayContaining(['moved.txt', 'later.txt', 'README.md']));
  });

  test("a request another request's merge carried answers 409 CR_REVERT_CARRIED; the carrier's revert undoes and records both", async () => {
    const low = pushCommit('stack-a', { 'a.txt': 'a\n' });
    pushCommit('stack-b', { 'b.txt': 'b\n' }, 'stack-a');
    await openRequest(3, 'stack-a');
    await openRequest(4, 'stack-b');
    const merged = await post('4/merge');
    const mergeBody = (await merged.json()) as { also_merged: Array<{ number: number }> };
    expect(merged.status, JSON.stringify(mergeBody)).toBe(200);
    expect(mergeBody.also_merged.map((cr) => cr.number)).toEqual([3]);
    expect((await rowOf(3)).headCommitSha).toBe(low);

    const tip = mainTip();
    const carried = await post('3/revert');
    const carriedBody = (await carried.json()) as { code?: string; carried_by?: { number: number } };
    expect(carried.status, JSON.stringify(carriedBody)).toBe(409);
    expect(carriedBody.code).toBe('CR_REVERT_CARRIED');
    expect(carriedBody.carried_by?.number).toBe(4);
    expect(mainTip()).toBe(tip);

    const res = await post('4/revert');
    const body = (await res.json()) as RevertBody;
    expect(res.status, JSON.stringify(body)).toBe(200);
    expect(body.also_reverted.map((cr) => cr.number)).toEqual([3]);
    expect(filesOnMain()).not.toContain('a.txt');
    expect(filesOnMain()).not.toContain('b.txt');
    expect((await rowOf(3)).revertCommitSha).toBe(body.revert.commit_sha);
    expect((await rowOf(4)).revertCommitSha).toBe(body.revert.commit_sha);
  });

  test("a request whose head was on the base before a merge is not carried by it; that merge's revert leaves it as it was", async () => {
    // Request 20's head reached main outside Kortix (a direct push): the
    // request stays open, as it does today outside any merge.
    const pushedDirectly = pushCommit('direct', { 'direct.txt': 'direct\n' });
    git(upstream.repoUrl, 'update-ref', 'refs/heads/main', pushedDirectly);
    await openRequest(20, 'direct');
    pushCommit('after-direct', { 'after-direct.txt': 'after\n' });
    await openRequest(21, 'after-direct');
    const merged = await post('21/merge');
    const mergeBody = (await merged.json()) as { also_merged: Array<{ number: number }> };
    expect(merged.status, JSON.stringify(mergeBody)).toBe(200);
    expect(mergeBody.also_merged).toEqual([]);
    const direct = await rowOf(20);
    expect(direct.status).toBe('open');
    expect(direct.mergeCommitSha).toBeNull();

    const res = await post('21/revert');
    const body = (await res.json()) as RevertBody;
    expect(res.status, JSON.stringify(body)).toBe(200);
    expect(body.also_reverted).toEqual([]);
    expect(filesOnMain()).not.toContain('after-direct.txt');
    // The direct push stays on main, and its request's row is unchanged.
    expect(filesOnMain()).toContain('direct.txt');
    expect(await rowOf(20)).toEqual(direct);
  });

  test('a request that is not merged answers 409 CR_NOT_MERGED', async () => {
    pushCommit('open', { 'open.txt': 'open\n' });
    await openRequest(5, 'open');
    const tip = mainTip();
    const res = await post('5/revert');
    const body = (await res.json()) as { code?: string };
    expect(res.status, JSON.stringify(body)).toBe(409);
    expect(body.code).toBe('CR_NOT_MERGED');
    expect(mainTip()).toBe(tip);
    expect((await rowOf(5)).status).toBe('open');
  });
});
