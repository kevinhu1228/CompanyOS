/**
 * Auto-merge and pushes that land while a run holds the lease (fix round 2 of
 * the auto-merge pull request):
 *
 *   - a run checks the commit it was started for, or a newer tip that
 *     contains it;
 *   - a head noted during the run or its wait is checked next, also after a
 *     force-push that dropped the run's commit;
 *   - a push that finds the holder gone gets its own run.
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

const { accountTokens, changeRequests, readStoredAgentGrant } = await import('@kortix/db');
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
  world.pushBranch(session.branch, { 'kortix.yaml': BROKEN });
  const res = await world.post(crs(), session.secret, { title: 'Change', head_ref: session.branch });
  const body = (await res.json()) as CrBody;
  expect(res.status).toBe(201);
  expect(body.auto_merge).toMatchObject({ status: 'held', code: 'MANIFEST_INVALID', retryable: false });
  return body;
}

async function afterPush(session: Session, newSha: string) {
  const [token] = await db.select().from(accountTokens).where(eq(accountTokens.tokenId, session.tokenId));
  return autoMergeAfterPush({
    project: (await loadProjectRow(world.project.project_id))!,
    sessionId: session.sessionId,
    userId: token!.userId,
    tokenId: session.tokenId,
    agentGrant: readStoredAgentGrant(token!.agentGrant),
    updates: [{ ref: `refs/heads/${session.branch}`, newSha }],
  });
}

const metadataOf = async (number: number) => (await world.row(number)).metadata as Record<string, any>;
const read = async (crId: string) =>
  ((await world.get(`${crs()}/${crId}`, await world.personToken(world.MANAGER))) as { change_request: { status: string; auto_merge?: Record<string, unknown> } })
    .change_request;

beforeAll(async () => {
  world = await createAutomergeWorld('cr-automerge-lease');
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

describe('a push that lands during a run is checked', () => {
  test('A, then B pushed and noted during the run for A: B is checked and merges; no reason names A', async () => {
    const builder = await world.session('builder', world.MANAGER);
    const cr = await openBroken(builder);
    const a = world.pushBranch(builder.branch, { 'notes/a.md': 'a\n' }, builder.branch);
    let b = '';
    let rowsOfB = null as unknown[] | null;
    duringRun = async () => {
      b = world.pushBranch(builder.branch, { 'kortix.yaml': MANIFEST }, builder.branch);
      rowsOfB = await afterPush(builder, b);
    };
    const waits: number[] = [];
    setAutoMergeSleepForTests(async (ms) => void waits.push(ms));

    const rows = await afterPush(builder, a);
    expect(rowsOfB).toEqual([]);
    expect(rows.map((r) => r.status)).toEqual(['merged']);
    expect(waits).toEqual([]);
    expect(world.tip('main')).toBe((await world.row(cr.number)).mergeCommitSha!);
    expect(JSON.stringify(await metadataOf(cr.number))).not.toContain(a.slice(0, 12));
  });

  test('A, then B pushed and noted while the run for A waits: B is checked and merges', async () => {
    const builder = await world.session('builder', world.MANAGER);
    const cr = await openBroken(builder);
    const a = 'a'.repeat(40);
    const waits: number[] = [];
    let rowsOfB = null as unknown[] | null;
    setAutoMergeSleepForTests(async (ms) => {
      waits.push(ms);
      if (waits.length === 1) {
        const b = world.pushBranch(builder.branch, { 'kortix.yaml': MANIFEST, 'notes/b.md': 'b\n' }, builder.branch);
        rowsOfB = await afterPush(builder, b);
      }
    });

    const rows = await afterPush(builder, a);
    expect(rowsOfB).toEqual([]);
    expect(waits).toEqual([1_000]);
    expect(rows.map((r) => r.status)).toEqual(['merged']);
    expect(world.fileOnMain('notes/b.md')).toBe('b\n');
    expect(JSON.stringify(await metadataOf(cr.number))).not.toContain(a.slice(0, 12));
  });

  test('A, then a force-push to C that does not contain A, noted during the run: C is checked and merges', async () => {
    const builder = await world.session('builder', world.MANAGER);
    await openBroken(builder);
    const a = world.pushBranch(builder.branch, { 'notes/force-a.md': 'a\n' }, builder.branch);
    duringRun = async () => {
      const c = world.pushBranch(builder.branch, { 'notes/force-c.md': 'c\n' }, 'main', true);
      expect(await afterPush(builder, c)).toEqual([]);
    };
    const waits: number[] = [];
    setAutoMergeSleepForTests(async (ms) => void waits.push(ms));

    const rows = await afterPush(builder, a);
    expect(rows.map((r) => r.status)).toEqual(['merged']);
    expect(waits).toEqual([]);
    expect(world.fileOnMain('notes/force-c.md')).toBe('c\n');
    expect(world.fileOnMain('notes/force-a.md')).toBeNull();
  });

  test('a push that finds the holder gone gets its own run', async () => {
    const builder = await world.session('builder', world.MANAGER);
    const cr = await openBroken(builder);
    const lease = { token: 'another-run', expires_at: new Date(Date.now() + 60_000).toISOString() };
    await db
      .update(changeRequests)
      .set({ metadata: sql`${changeRequests.metadata} || ${JSON.stringify({ auto_merge_lease: lease })}::jsonb` })
      .where(eq(changeRequests.crId, cr.cr_id));
    // The holder releases between this push's failed take and its note.
    beforeNote = async () => {
      await db
        .update(changeRequests)
        .set({ metadata: sql`${changeRequests.metadata} - 'auto_merge_lease'` })
        .where(eq(changeRequests.crId, cr.cr_id));
    };
    const fixed = world.pushBranch(builder.branch, { 'kortix.yaml': MANIFEST }, builder.branch);

    expect((await afterPush(builder, fixed)).map((r) => r.status)).toEqual(['merged']);
  });
});
