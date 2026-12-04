/**
 * What an automatic run stores when it holds a request (fix rounds 3 and 4 of
 * the auto-merge pull request):
 *
 *   - a refused push on a request with no stored record stores its own
 *     retryable record;
 *   - a branch tip newer than the pushed commit, which no push noted, merges
 *     nothing: the check is for the pushed commit only, the hold is retryable,
 *     and no stored reason names either commit;
 *   - a run that lost its lease right before its hold write writes nothing,
 *     and reads no head from the new holder's lease.
 *
 * Real HTTP routes, real PostgreSQL, a real local git upstream, and session
 * tokens minted by the production mint. Hook: the hold write.
 */
import { afterAll, afterEach, beforeAll, describe, expect, mock, test } from 'bun:test';

const realStore = { ...(await import('../projects/change-requests')) };
/** One-shot: runs right before the next hold write. */
let beforeHold: (() => Promise<void>) | null = null;
mock.module('../projects/change-requests', () => ({
  ...realStore,
  recordAutoMergeHeld: async (...args: Parameters<typeof realStore.recordAutoMergeHeld>) => {
    const hook = beforeHold;
    beforeHold = null;
    if (hook) await hook();
    return realStore.recordAutoMergeHeld(...args);
  },
}));

const { changeRequests } = await import('@kortix/db');
const { eq, sql } = await import('drizzle-orm');
const { autoMergeAfterPush, setAutoMergeSleepForTests } = await import('../projects/change-request-automerge');
const { loadProjectRow } = await import('../projects/lib/project-access');
const { db } = await import('../shared/db');
const { createAutomergeWorld, MANIFEST } = await import('./helpers/automerge-world');

type World = Awaited<ReturnType<typeof createAutomergeWorld>>;
type Session = Awaited<ReturnType<World['session']>>;
let world: World;
const crs = () => `/v1/projects/${world.project.project_id}/change-requests`;
const BROKEN = MANIFEST.replace('  reviewer:\n', '  reviewer:\n    model: 42\n');

interface CrBody {
  cr_id: string;
  number: number;
  status: string;
  auto_merge?: { status: string; code: string | null; reason: string | null; retryable?: boolean };
}

async function openBroken(session: Session): Promise<CrBody> {
  await world.pushBranch(session.branch, { 'kortix.yaml': BROKEN });
  const res = await world.post(crs(), session.secret, { title: 'Change', head_ref: session.branch });
  const body = (await res.json()) as CrBody;
  expect(res.status).toBe(201);
  expect(body.auto_merge).toMatchObject({ status: 'held', code: 'MANIFEST_INVALID', retryable: false });
  return body;
}

async function afterPush(session: Session, newSha: string) {
  return autoMergeAfterPush({
    project: (await loadProjectRow(world.project.project_id))!,
    sessionId: session.sessionId,
    tokenId: session.tokenId,
    updates: [{ ref: `refs/heads/${session.branch}`, newSha }],
  });
}

const metadataOf = async (number: number) => (await world.row(number)).metadata as Record<string, any>;
const read = async (crId: string) =>
  ((await world.get(`${crs()}/${crId}`, await world.personToken(world.MANAGER))) as { change_request: { status: string; auto_merge?: Record<string, unknown> } })
    .change_request;

beforeAll(async () => {
  world = await createAutomergeWorld('cr-automerge-hold-record');
  await world.setFlag(true);
});

afterEach(() => {
  setAutoMergeSleepForTests(null);
  beforeHold = null;
});

afterAll(async () => {
  await world.remove();
});

describe('what a run stores when it holds', () => {
  test('a refused push on a request with no stored record: CR_HEAD_NOT_PUSHED is stored and served', async () => {
    const builder = await world.session('builder', world.MANAGER);
    const cr = await openBroken(builder);
    // A request whose first run left no record (its process stopped during it).
    await db
      .update(changeRequests)
      .set({ metadata: sql`${changeRequests.metadata} - 'auto_merge'` })
      .where(eq(changeRequests.crId, cr.cr_id));
    expect((await read(cr.cr_id)).auto_merge).toBeUndefined();
    setAutoMergeSleepForTests(async () => {});

    await afterPush(builder, 'f'.repeat(40));
    const refused = { status: 'held', code: 'CR_HEAD_NOT_PUSHED', retryable: true };
    expect((await metadataOf(cr.number)).auto_merge).toMatchObject(refused);
    expect((await read(cr.cr_id)).auto_merge).toMatchObject(refused);
  });

  test('a tip newer than the pushed commit that no push noted: nothing merges, the hold is retryable, and no stored reason names either commit', async () => {
    const builder = await world.session('builder', world.MANAGER);
    const cr = await openBroken(builder);
    // The pushed commit fixes kortix.yaml: a check of the tip would merge it.
    const older = await world.pushBranch(builder.branch, { 'kortix.yaml': MANIFEST, 'notes/older.md': 'older\n' }, builder.branch);
    // Straight to the upstream, not through the proxy: no run starts for it and nothing notes it.
    const tip = await world.pushBranch(builder.branch, { 'notes/newer.md': 'newer\n' }, builder.branch);
    const mainBefore = world.tip('main');
    const waits: number[] = [];
    setAutoMergeSleepForTests(async (ms) => void waits.push(ms));

    const rows = await afterPush(builder, older);
    // Each check is for the pushed commit and finds the tip past it: a transient hold, on the push budget.
    expect(rows.map((r) => r.status)).toEqual(['open']);
    expect(waits).toEqual([1_000, 3_000]);
    expect(world.tip('main')).toBe(mainBefore);
    const stored = await metadataOf(cr.number);
    expect(stored.auto_merge).toMatchObject({ status: 'held', code: 'CR_HEAD_MOVED', retryable: true, head_commit_sha: null });
    expect(JSON.stringify(stored)).not.toContain(older.slice(0, 12));
    expect(JSON.stringify(stored)).not.toContain(tip.slice(0, 12));
  });

  test('the lease is lost right before the hold write: nothing is written, and a head noted for the new holder stays', async () => {
    const builder = await world.session('builder', world.MANAGER);
    const cr = await openBroken(builder);
    const before = (await metadataOf(cr.number)).auto_merge;
    // A new head with the same invalid kortix.yaml: its check ends in a hold write.
    const next = await world.pushBranch(builder.branch, { 'notes/next.md': 'next\n' }, builder.branch);
    const notedForNewHolder = 'b'.repeat(40);
    let lostAt: unknown = null;
    beforeHold = async () => {
      const stolen = { token: 'another-run', expires_at: new Date(Date.now() + 60_000).toISOString(), pending_head: notedForNewHolder };
      await db
        .update(changeRequests)
        .set({ metadata: sql`${changeRequests.metadata} || ${JSON.stringify({ auto_merge_lease: stolen })}::jsonb` })
        .where(eq(changeRequests.crId, cr.cr_id));
      lostAt = (await metadataOf(cr.number)).auto_merge;
    };

    await afterPush(builder, next);
    expect(lostAt).toEqual(before);
    const after = await metadataOf(cr.number);
    expect(after.auto_merge).toEqual(before);
    expect(JSON.stringify(after.auto_merge)).not.toContain(next);
    // The run that lost the lease reads no head from it and releases nothing.
    expect(after.auto_merge_lease).toMatchObject({ token: 'another-run', pending_head: notedForNewHolder });
  });
});
