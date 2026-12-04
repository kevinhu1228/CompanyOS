/**
 * Auto-merge hands a pushed head over when it is noted late in a lease
 * holder's life (fix round 3 of the auto-merge pull request): a head the
 * holder did not check gets one more holder, with a fresh budget. Here: a head
 * noted during the holder's last check, and several pushes that each land
 * during the check of the one before. The release itself and the other ways a
 * holder stops are in integration-change-request-automerge-handoff-exits-http.test.ts.
 *
 * Real HTTP routes, real PostgreSQL, a real local git upstream, and session
 * tokens minted by the production mint. Hook: the hold write, which runs late
 * in a check.
 */
import { afterAll, afterEach, beforeAll, describe, expect, mock, test } from 'bun:test';

const realStore = { ...(await import('../projects/change-requests')) };
/** Runs late in a check, right before its hold is stored. Receives the 1-based number of the hold. */
let beforeHold: ((call: number) => Promise<void>) | null = null;
let holdCalls = 0;
mock.module('../projects/change-requests', () => ({
  ...realStore,
  recordAutoMergeHeld: async (...args: Parameters<typeof realStore.recordAutoMergeHeld>) => {
    holdCalls += 1;
    const hook = beforeHold;
    if (hook) await hook(holdCalls);
    return realStore.recordAutoMergeHeld(...args);
  },
}));

const { autoMergeAfterPush, setAutoMergeSleepForTests } = await import('../projects/change-request-automerge');
const { loadProjectRow } = await import('../projects/lib/project-access');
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

beforeAll(async () => {
  world = await createAutomergeWorld('cr-automerge-handoff');
  await world.setFlag(true);
});

afterEach(() => {
  setAutoMergeSleepForTests(null);
  beforeHold = null;
  holdCalls = 0;
});

afterAll(async () => {
  await world.remove();
});

describe('a holder never gives up the lease without learning the head noted in it', () => {
  test('the fix is pushed during the third check of a holder: it gets its own run and the request merges', async () => {
    const builder = await world.session('builder', world.MANAGER);
    const cr = await openBroken(builder);
    holdCalls = 0;
    const waits: number[] = [];
    setAutoMergeSleepForTests(async (ms) => void waits.push(ms));
    let fix = '';
    let rowsOfFix = null as unknown[] | null;
    let notedInLease: unknown = null;
    beforeHold = async (call) => {
      if (call !== 3) return;
      fix = await world.pushBranch(builder.branch, { 'kortix.yaml': MANIFEST, 'notes/fix.md': 'fix\n' }, builder.branch);
      rowsOfFix = await afterPush(builder, fix);
      notedInLease = (await metadataOf(cr.number)).auto_merge_lease?.pending_head;
    };

    // The first push was refused by the upstream: its commit never reached the branch.
    const rows = await afterPush(builder, 'f'.repeat(40));
    // The push of the fix found the lease taken, left its head and ran nothing.
    expect(rowsOfFix).toEqual([]);
    expect(notedInLease).toBe(fix);
    // The holder made its 3 checks, then the fix got a holder of its own.
    expect(waits).toEqual([1_000, 3_000]);
    expect(holdCalls).toBe(3);
    expect(rows.map((r) => r.status)).toEqual(['merged']);
    const row = await world.row(cr.number);
    expect(row.status).toBe('merged');
    expect(row.headCommitSha).toBe(fix);
    expect((row.metadata as Record<string, unknown>).auto_merge_lease).toBeUndefined();
    expect(world.tip('main')).toBe(row.mergeCommitSha!);
    expect(world.fileOnMain('notes/fix.md')).toBe('fix\n');
  });

  test('four pushes, each during the check of the one before, the fourth is the fix: the request merges', async () => {
    const builder = await world.session('builder', world.MANAGER);
    const cr = await openBroken(builder);
    holdCalls = 0;
    const first = await world.pushBranch(builder.branch, { 'notes/push-1.md': '1\n' }, builder.branch);
    const later: string[] = [];
    const rowsOfLater: unknown[] = [];
    beforeHold = async (call) => {
      if (call > 3) return;
      const files: Record<string, string> = call === 3 ? { 'kortix.yaml': MANIFEST, 'notes/push-4.md': '4\n' } : { [`notes/push-${call + 1}.md`]: `${call + 1}\n` };
      const sha = await world.pushBranch(builder.branch, files, builder.branch);
      later.push(sha);
      rowsOfLater.push(await afterPush(builder, sha));
    };
    const waits: number[] = [];
    setAutoMergeSleepForTests(async (ms) => void waits.push(ms));

    const rows = await afterPush(builder, first);
    expect(later).toHaveLength(3);
    expect(rowsOfLater).toEqual([[], [], []]);
    // Pushes 2 and 3 are adopted by the first holder; its 3 checks hold on the
    // invalid kortix.yaml. Push 4 is noted during the third check.
    expect(holdCalls).toBe(3);
    expect(waits).toEqual([]);
    expect(rows.map((r) => r.status)).toEqual(['merged']);
    const row = await world.row(cr.number);
    expect(row.status).toBe('merged');
    expect(row.headCommitSha).toBe(later[2]!);
    expect(world.tip('main')).toBe(row.mergeCommitSha!);
    expect(world.fileOnMain('notes/push-4.md')).toBe('4\n');
  });
});
