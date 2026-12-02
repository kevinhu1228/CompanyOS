/**
 * Auto-merge after a push (fix round 1 of the auto-merge pull request):
 *
 *   - the run checks the pushed commit, or holds with a retryable record and
 *     tries again 1 s and 3 s later;
 *   - one automatic run per request: a run that finds the lease taken leaves
 *     its head for the holder and records nothing;
 *   - only a request the session's own credential opened: a person who names
 *     the session as origin never gets it merged as the agent;
 *   - a request an automatic merge carried is `merge_mode: auto` too;
 *   - the origin session gets no merge notice when the create answer already
 *     says `merged`, and gets one for a merge after a push.
 *
 * Real HTTP routes, real PostgreSQL, a real local git upstream, and session
 * tokens minted by the production mint.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { accountTokens, changeRequests, readStoredAgentGrant, sessionLifecycleCommands } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import { autoMergeAfterPush, setAutoMergeSleepForTests } from '../projects/change-request-automerge';
import { loadProjectRow } from '../projects/lib/project-access';
import { db } from '../shared/db';
import { createAutomergeWorld, MANIFEST, type AutomergeWorld, type MintedSession } from './helpers/automerge-world';

let world: AutomergeWorld;
const crs = () => `/v1/projects/${world.project.project_id}/change-requests`;
const BROKEN = MANIFEST.replace('  reviewer:\n', '  reviewer:\n    model: 42\n');

interface CrBody {
  cr_id: string;
  number: number;
  status: string;
  origin_session_id: string | null;
  merge_mode?: string;
  auto_merge?: { status: string; code: string | null; reason: string | null; head_commit_sha: string | null; retryable?: boolean };
}

async function open(token: string, body: Record<string, unknown>): Promise<CrBody> {
  const res = await world.post(crs(), token, { title: 'Change', ...body });
  const json = (await res.json()) as CrBody;
  expect(res.status, JSON.stringify(json)).toBe(201);
  return json;
}

async function afterPush(session: MintedSession, branch: string, newSha: string) {
  const [token] = await db.select().from(accountTokens).where(eq(accountTokens.tokenId, session.tokenId));
  return autoMergeAfterPush({
    project: (await loadProjectRow(world.project.project_id))!,
    sessionId: session.sessionId,
    userId: token!.userId,
    tokenId: session.tokenId,
    agentGrant: readStoredAgentGrant(token!.agentGrant),
    updates: [{ ref: `refs/heads/${branch}`, newSha }],
  });
}

const noticesFor = async (sessionId: string) =>
  (await db.select({ id: sessionLifecycleCommands.idempotencyKey }).from(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.sessionId, sessionId))).length;

beforeAll(async () => {
  world = await createAutomergeWorld('cr-automerge-push');
  await world.setFlag(true);
});

afterEach(() => setAutoMergeSleepForTests(null));

afterAll(async () => {
  await db.delete(sessionLifecycleCommands).where(sql`${sessionLifecycleCommands.projectId} = ${world.project.project_id}`);
  await world.remove();
});

describe('the run checks the pushed commit', () => {
  test('a pushed commit that is not on the branch: held, retryable, the head the check read, 2 more attempts 1 s and 3 s apart', async () => {
    const builder = await world.session('builder', world.MANAGER);
    expect(builder.credential.kind).toBe('agent_session');
    const head = world.pushBranch(builder.branch, { 'kortix.yaml': BROKEN });
    const cr = await open(builder.secret, { head_ref: builder.branch });
    expect(cr.auto_merge?.code).toBe('MANIFEST_INVALID');
    expect(cr.auto_merge?.retryable).toBe(false);
    const waits: number[] = [];
    setAutoMergeSleepForTests(async (ms) => void waits.push(ms));

    const notPushed = 'f'.repeat(40);
    const rows = await afterPush(builder, builder.branch, notPushed);
    expect(waits).toEqual([1_000, 3_000]);
    expect(rows.map((r) => r.status)).toEqual(['open']);
    const record = (await world.row(cr.number)).metadata as { auto_merge: Record<string, unknown> };
    expect(record.auto_merge).toMatchObject({ status: 'held', code: 'CR_HEAD_NOT_PUSHED', retryable: true, head_commit_sha: head });
    expect(String(record.auto_merge.reason)).toContain('runs again on the next push');
    expect(String(record.auto_merge.reason)).not.toContain('for a person');
  });

  test('a run that finds the lease taken records nothing and leaves its head for the holder', async () => {
    const builder = await world.session('builder', world.MANAGER);
    world.pushBranch(builder.branch, { 'kortix.yaml': BROKEN });
    const cr = await open(builder.secret, { head_ref: builder.branch });
    const before = (await world.row(cr.number)).metadata as Record<string, unknown>;
    const lease = { token: 'another-run', expires_at: new Date(Date.now() + 60_000).toISOString() };
    await db
      .update(changeRequests)
      .set({ metadata: sql`${changeRequests.metadata} || ${JSON.stringify({ auto_merge_lease: lease })}::jsonb` })
      .where(eq(changeRequests.crId, cr.cr_id));

    const fixed = world.pushBranch(builder.branch, { 'kortix.yaml': MANIFEST }, builder.branch);
    expect(await afterPush(builder, builder.branch, fixed)).toEqual([]);
    const after = await world.row(cr.number);
    expect(after.status).toBe('open');
    expect((after.metadata as Record<string, unknown>).auto_merge).toEqual(before.auto_merge);
    expect((after.metadata as { auto_merge_lease: Record<string, unknown> }).auto_merge_lease).toMatchObject({ token: 'another-run', pending_head: fixed });
  });
});

describe('only a request the session opened', () => {
  test('a person opens a request naming the session: the session push does not check it; the session opens its own, which merges and carries the person one as auto', async () => {
    const builder = await world.session('builder', world.MANAGER);
    const head = world.pushBranch(builder.branch, { 'notes/carried.md': 'carried\n' });
    const person = await open(await world.personToken(world.MANAGER), { head_ref: builder.branch, session_id: builder.sessionId });
    expect(person.origin_session_id).toBe(builder.sessionId);
    expect(person.status).toBe('open');
    expect(person.auto_merge).toBeUndefined();
    const mainBefore = world.tip('main');

    expect(await afterPush(builder, builder.branch, head)).toEqual([]);
    const untouched = await world.row(person.number);
    expect(untouched.status).toBe('open');
    expect((untouched.metadata as Record<string, unknown>).auto_merge).toBeUndefined();
    expect(world.tip('main')).toBe(mainBefore);

    const own = await open(builder.secret, { head_ref: builder.branch });
    expect(own.status).toBe('merged');
    expect(own.merge_mode).toBe('auto');
    const carried = await world.get(`${crs()}/${person.cr_id}`, await world.personToken(world.MANAGER));
    expect(carried, JSON.stringify(carried)).toMatchObject({ change_request: { status: 'merged', merge_mode: 'auto', auto_merge: { status: 'merged' } } });
  });
});

describe('the merge notice', () => {
  test('no notice when the create answer says merged; one notice for a merge after a push', async () => {
    const created = await world.session('builder', world.MANAGER);
    world.pushBranch(created.branch, { 'notes/notice-create.md': 'create\n' });
    expect((await open(created.secret, { head_ref: created.branch })).status).toBe('merged');

    const pushed = await world.session('builder', world.MANAGER);
    world.pushBranch(pushed.branch, { 'kortix.yaml': BROKEN, 'notes/notice-push.md': 'push\n' });
    const cr = await open(pushed.secret, { head_ref: pushed.branch });
    expect(cr.status).toBe('open');
    const fixed = world.pushBranch(pushed.branch, { 'kortix.yaml': MANIFEST }, pushed.branch);
    expect((await afterPush(pushed, pushed.branch, fixed)).map((r) => r.status)).toEqual(['merged']);

    const deadline = Date.now() + 5_000;
    while ((await noticesFor(pushed.sessionId)) === 0 && Date.now() < deadline) await Bun.sleep(100);
    expect(await noticesFor(pushed.sessionId)).toBe(1);
    expect(await noticesFor(created.sessionId)).toBe(0);
  });
});
