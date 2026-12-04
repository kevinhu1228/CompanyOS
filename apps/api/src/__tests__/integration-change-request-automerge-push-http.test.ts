/**
 * Auto-merge after a push (fix rounds 1, 2 and 4 of the auto-merge pull
 * request):
 *
 *   - a refused push leaves a hold that needs a person as it is; over a
 *     transient hold it records CR_HEAD_NOT_PUSHED; 2 more attempts 1 s and
 *     3 s apart;
 *   - one automatic run per request: a run that finds the lease taken leaves
 *     its head for the holder and records nothing;
 *   - only a request the session's own credential opened: a person who names
 *     the session as origin never gets it merged as the agent;
 *   - a request an automatic merge carried keeps its own record: no check
 *     decided it, so it never serves `merge_mode: auto`.
 *
 * Real HTTP routes, real PostgreSQL, a real local git upstream, and session
 * tokens minted by the production mint.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { changeRequests } from '@kortix/db';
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
  return autoMergeAfterPush({
    project: (await loadProjectRow(world.project.project_id))!,
    sessionId: session.sessionId,
    tokenId: session.tokenId,
    updates: [{ ref: `refs/heads/${branch}`, newSha }],
  });
}

beforeAll(async () => {
  world = await createAutomergeWorld('cr-automerge-push');
  await world.setFlag(true);
});

afterEach(() => setAutoMergeSleepForTests(null));

afterAll(async () => {
  await world.remove();
});

describe('the run checks the pushed commit', () => {
  test('a refused push (the tip stays at the held commit): 2 more attempts 1 s and 3 s apart, the MANIFEST_INVALID hold stays', async () => {
    const builder = await world.session('builder', world.MANAGER);
    expect(builder.credential.kind).toBe('agent_session');
    await world.pushBranch(builder.branch, { 'kortix.yaml': BROKEN });
    const cr = await open(builder.secret, { head_ref: builder.branch });
    expect(cr.auto_merge).toMatchObject({ code: 'MANIFEST_INVALID', retryable: false });
    const before = ((await world.row(cr.number)).metadata as { auto_merge: unknown }).auto_merge;
    const waits: number[] = [];
    setAutoMergeSleepForTests(async (ms) => void waits.push(ms));

    const rows = await afterPush(builder, builder.branch, 'f'.repeat(40));
    expect(waits).toEqual([1_000, 3_000]);
    expect(rows.map((r) => r.status)).toEqual(['open']);
    expect(((await world.row(cr.number)).metadata as { auto_merge: unknown }).auto_merge).toEqual(before);
  });

  test('a pushed commit that is not on the branch, over a transient hold: CR_HEAD_NOT_PUSHED, retryable, the head the check read', async () => {
    const builder = await world.session('builder', world.MANAGER);
    const head = await world.pushBranch(builder.branch, { 'kortix.yaml': BROKEN });
    const cr = await open(builder.secret, { head_ref: builder.branch });
    // A transient hold stored before (synthetic): the new outcome replaces it.
    await db
      .update(changeRequests)
      .set({ metadata: sql`jsonb_set(${changeRequests.metadata}, '{auto_merge,retryable}', 'true'::jsonb)` })
      .where(eq(changeRequests.crId, cr.cr_id));
    setAutoMergeSleepForTests(async () => {});

    await afterPush(builder, builder.branch, 'f'.repeat(40));
    const record = ((await world.row(cr.number)).metadata as { auto_merge: Record<string, unknown> }).auto_merge;
    expect(record).toMatchObject({ status: 'held', code: 'CR_HEAD_NOT_PUSHED', retryable: true, head_commit_sha: head });
  });

  test('a run that finds the lease taken records nothing and leaves its head for the holder', async () => {
    const builder = await world.session('builder', world.MANAGER);
    await world.pushBranch(builder.branch, { 'kortix.yaml': BROKEN });
    const cr = await open(builder.secret, { head_ref: builder.branch });
    const before = (await world.row(cr.number)).metadata as Record<string, unknown>;
    const lease = { token: 'another-run', expires_at: new Date(Date.now() + 60_000).toISOString() };
    await db
      .update(changeRequests)
      .set({ metadata: sql`${changeRequests.metadata} || ${JSON.stringify({ auto_merge_lease: lease })}::jsonb` })
      .where(eq(changeRequests.crId, cr.cr_id));

    const fixed = await world.pushBranch(builder.branch, { 'kortix.yaml': MANIFEST }, builder.branch);
    expect(await afterPush(builder, builder.branch, fixed)).toEqual([]);
    const after = await world.row(cr.number);
    expect(after.status).toBe('open');
    expect((after.metadata as Record<string, unknown>).auto_merge).toEqual(before.auto_merge);
    expect((after.metadata as { auto_merge_lease: Record<string, unknown> }).auto_merge_lease).toMatchObject({ token: 'another-run', pending_head: fixed });
  });
});

describe('only a request the session opened', () => {
  test('a person opens a request naming the session: the session push does not check it; the session opens its own, which merges and carries the person one, not as auto', async () => {
    const builder = await world.session('builder', world.MANAGER);
    const head = await world.pushBranch(builder.branch, { 'notes/carried.md': 'carried\n' });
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
    // The merge carried the person's request: merged, and no check decided it.
    const carried = ((await world.get(`${crs()}/${person.cr_id}`, await world.personToken(world.MANAGER))) as { change_request: CrBody }).change_request;
    expect(carried.status).toBe('merged');
    expect(carried.merge_mode).toBeUndefined();
    expect(carried.auto_merge).toBeUndefined();
  });
});

describe('a request an automatic merge carried', () => {
  test('keeps its own hold and does not serve merge_mode auto', async () => {
    const builder = await world.session('builder', world.MANAGER);
    await world.pushBranch(builder.branch, { 'kortix.yaml': BROKEN });
    const held = await open(builder.secret, { head_ref: builder.branch });
    expect(held.auto_merge).toMatchObject({ status: 'held', code: 'MANIFEST_INVALID', retryable: false });
    const hold = ((await world.row(held.number)).metadata as { auto_merge: Record<string, unknown> }).auto_merge;
    // The fix, straight to the upstream: no run starts for it.
    await world.pushBranch(builder.branch, { 'kortix.yaml': MANIFEST }, builder.branch);

    const own = await open(builder.secret, { head_ref: builder.branch });
    expect(own.status).toBe('merged');
    expect(own.merge_mode).toBe('auto');
    const row = await world.row(held.number);
    expect(row.status).toBe('merged');
    expect((row.metadata as { auto_merge: unknown }).auto_merge).toEqual(hold);
    const served = ((await world.get(`${crs()}/${held.cr_id}`, await world.personToken(world.MANAGER))) as { change_request: CrBody }).change_request;
    expect(served.status).toBe('merged');
    expect(served.merge_mode).toBeUndefined();
    expect(served.auto_merge).toBeUndefined();
  });
});
