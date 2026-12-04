/**
 * The auto-merge lease (fix round 2 of the auto-merge pull request):
 *
 *   - a run that lost its lease stops and writes nothing;
 *   - the request serves `auto_merge.status: "checking"` while a run holds
 *     the lease, and the stored record otherwise;
 *   - the next push takes an expired lease over.
 *
 * Real HTTP routes, real PostgreSQL, a real local git upstream, and session
 * tokens minted by the production mint. Hooks: the daily count (inside a
 * run), the pending-head note, and the wait between attempts.
 */
import { afterAll, afterEach, beforeAll, describe, expect, mock, test } from 'bun:test';

const realStore = { ...(await import('../projects/change-requests')) };
/** One-shot: runs inside the next run, before its merge is tried. */
let duringRun: (() => Promise<void>) | null = null;
/** One-shot: runs before the next pending-head note. */
let beforeNote: (() => Promise<void>) | null = null;
mock.module('../projects/change-requests', () => ({
  ...realStore,
  countAutoMergesSince: async (...args: Parameters<typeof realStore.countAutoMergesSince>) => {
    const hook = duringRun;
    duringRun = null;
    if (hook) await hook();
    return realStore.countAutoMergesSince(...args);
  },
  noteAutoMergePendingHead: async (...args: Parameters<typeof realStore.noteAutoMergePendingHead>) => {
    const hook = beforeNote;
    beforeNote = null;
    if (hook) await hook();
    return realStore.noteAutoMergePendingHead(...args);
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
  world = await createAutomergeWorld('cr-automerge-lease-state');
  await world.setFlag(true);
});

afterEach(() => {
  setAutoMergeSleepForTests(null);
  duringRun = null;
  beforeNote = null;
});

afterAll(async () => {
  await world.remove();
});

describe('the lease', () => {
  test('lost during the wait: the run stops at once and writes no record', async () => {
    const builder = await world.session('builder', world.MANAGER);
    const cr = await openBroken(builder);
    // A transient hold stored before (synthetic), which a run may replace.
    await db
      .update(changeRequests)
      .set({ metadata: sql`jsonb_set(${changeRequests.metadata}, '{auto_merge,retryable}', 'true'::jsonb)` })
      .where(eq(changeRequests.crId, cr.cr_id));
    let atLoss: unknown = null;
    const waits: number[] = [];
    setAutoMergeSleepForTests(async (ms) => {
      waits.push(ms);
      const stolen = { token: 'another-run', expires_at: new Date(Date.now() + 60_000).toISOString() };
      await db
        .update(changeRequests)
        .set({ metadata: sql`${changeRequests.metadata} || ${JSON.stringify({ auto_merge_lease: stolen })}::jsonb` })
        .where(eq(changeRequests.crId, cr.cr_id));
      atLoss = (await metadataOf(cr.number)).auto_merge;
    });

    await afterPush(builder, 'f'.repeat(40));
    expect(waits).toEqual([1_000]);
    const after = await metadataOf(cr.number);
    expect(after.auto_merge).toEqual(atLoss);
    expect(after.auto_merge_lease.token).toBe('another-run');
  });

  test('a run in flight serves checking; after it, the run record; an expired lease serves the stored record, and the next push takes it over', async () => {
    const builder = await world.session('builder', world.MANAGER);
    const cr = await openBroken(builder);
    let during: Record<string, unknown> | undefined;
    setAutoMergeSleepForTests(async () => {
      if (!during) during = (await read(cr.cr_id)).auto_merge;
    });

    await afterPush(builder, 'f'.repeat(40));
    expect(during).toMatchObject({ status: 'checking', code: null, reason: null });
    expect(during).not.toHaveProperty('retryable');
    expect((await read(cr.cr_id)).auto_merge).toMatchObject({ status: 'held', code: 'MANIFEST_INVALID', retryable: false });

    const expired = { token: 'dead-run', expires_at: new Date(Date.now() - 1_000).toISOString() };
    await db
      .update(changeRequests)
      .set({ metadata: sql`${changeRequests.metadata} || ${JSON.stringify({ auto_merge_lease: expired })}::jsonb` })
      .where(eq(changeRequests.crId, cr.cr_id));
    expect((await read(cr.cr_id)).auto_merge).toMatchObject({ status: 'held', code: 'MANIFEST_INVALID' });

    // A run that died frees the request on expiry: the next push takes the lease over and checks its head.
    const fix = await world.pushBranch(builder.branch, { 'kortix.yaml': MANIFEST, 'notes/after-expiry.md': 'after expiry\n' }, builder.branch);
    const rows = await afterPush(builder, fix);
    expect(rows.map((r) => r.status)).toEqual(['merged']);
    expect((await metadataOf(cr.number)).auto_merge_lease).toBeUndefined();
  });
});
