/**
 * A lease holder stops, and what happens to a head a push noted in its lease
 * (fix rounds 3 and 4 of the auto-merge pull request):
 *
 *   - the holder stops after its last read of the noted head (a hold that
 *     needs a person): a head noted after that read gets its own run;
 *   - another run takes the lease between the release and the next take: the
 *     head is left for that run, and nothing is dropped;
 *   - a head the holder adopted and checked gets no second run.
 *
 * Real HTTP routes, real PostgreSQL, a real local git upstream, and session
 * tokens minted by the production mint. Hooks: the holder's read of the noted
 * head, and the release of the lease.
 */
import { afterAll, afterEach, beforeAll, describe, expect, mock, test } from 'bun:test';

const realStore = { ...(await import('../projects/change-requests')) };
/** One-shot: runs right before the holder's next read of the noted head. */
let beforeRead: (() => Promise<void>) | null = null;
/** One-shot: runs right after the holder's next read of the noted head. */
let afterRead: (() => Promise<void>) | null = null;
/** One-shot: runs right after the next release of the lease. */
let afterRelease: (() => Promise<void>) | null = null;
/** Reads of the noted head by a holder: one after each check that did not end the run. */
let reads = 0;
mock.module('../projects/change-requests', () => ({
  ...realStore,
  takeAutoMergePendingHead: async (...args: Parameters<typeof realStore.takeAutoMergePendingHead>) => {
    reads += 1;
    const before = beforeRead;
    beforeRead = null;
    if (before) await before();
    const noted = await realStore.takeAutoMergePendingHead(...args);
    const hook = afterRead;
    afterRead = null;
    if (hook) await hook();
    return noted;
  },
  releaseAutoMergeLease: async (...args: Parameters<typeof realStore.releaseAutoMergeLease>) => {
    const released = await realStore.releaseAutoMergeLease(...args);
    const hook = afterRelease;
    afterRelease = null;
    if (hook) await hook();
    return released;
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
const read = async (crId: string) =>
  ((await world.get(`${crs()}/${crId}`, await world.personToken(world.MANAGER))) as { change_request: { status: string; auto_merge?: Record<string, unknown> } })
    .change_request;

beforeAll(async () => {
  world = await createAutomergeWorld('cr-automerge-handoff-exits');
  await world.setFlag(true);
});

afterEach(() => {
  setAutoMergeSleepForTests(null);
  beforeRead = null;
  afterRead = null;
  afterRelease = null;
});

afterAll(async () => {
  await world.remove();
});

describe('a head noted in the lease when the holder stops', () => {
  test('noted after the last read of a holder whose hold needs a person: it gets its own run and the request merges', async () => {
    const builder = await world.session('builder', world.MANAGER);
    const cr = await openBroken(builder);
    // A second head with the same invalid kortix.yaml: its one check holds for a person.
    const second = await world.pushBranch(builder.branch, { 'notes/second.md': 'second\n' }, builder.branch);
    const waits: number[] = [];
    setAutoMergeSleepForTests(async (ms) => void waits.push(ms));
    let fix = '';
    let rowsOfFix = null as unknown[] | null;
    let notedInLease: unknown = null;
    afterRead = async () => {
      fix = await world.pushBranch(builder.branch, { 'kortix.yaml': MANIFEST, 'notes/fix.md': 'fix\n' }, builder.branch);
      rowsOfFix = await afterPush(builder, fix);
      notedInLease = (await metadataOf(cr.number)).auto_merge_lease?.pending_head;
    };

    const rows = await afterPush(builder, second);
    // The push of the fix found the lease taken, left its head and ran nothing.
    expect(rowsOfFix).toEqual([]);
    expect(notedInLease).toBe(fix);
    expect(waits).toEqual([]);
    expect(rows.map((r) => r.status)).toEqual(['merged']);
    const row = await world.row(cr.number);
    expect(row.status).toBe('merged');
    expect(row.headCommitSha).toBe(fix);
    expect((row.metadata as Record<string, unknown>).auto_merge_lease).toBeUndefined();
    expect(world.fileOnMain('notes/fix.md')).toBe('fix\n');
  });

  test('a head the holder adopted and checked gets no second run', async () => {
    const builder = await world.session('builder', world.MANAGER);
    const cr = await openBroken(builder);
    // Two more heads with the same invalid kortix.yaml: each check holds for a person.
    const first = await world.pushBranch(builder.branch, { 'notes/adopt-1.md': '1\n' }, builder.branch);
    let second = '';
    beforeRead = async () => {
      second = await world.pushBranch(builder.branch, { 'notes/adopt-2.md': '2\n' }, builder.branch);
      expect(await realStore.noteAutoMergePendingHead(cr.cr_id, second)).toBe(true);
    };
    reads = 0;

    const rows = await afterPush(builder, first);
    expect(rows.map((r) => r.status)).toEqual(['open']);
    // The check of the first head, a read that adopts the second, its check, a read that finds nothing: the end.
    expect(reads).toBe(2);
    const metadata = await metadataOf(cr.number);
    expect(metadata.auto_merge).toMatchObject({ status: 'held', code: 'MANIFEST_INVALID', head_commit_sha: second });
    expect(metadata.auto_merge_lease).toBeUndefined();
  });

  test('another run takes the lease between the release and the next take: the head is left for that run', async () => {
    const builder = await world.session('builder', world.MANAGER);
    const cr = await openBroken(builder);
    const second = await world.pushBranch(builder.branch, { 'notes/still-held.md': 'still held\n' }, builder.branch);
    const mainBefore = world.tip('main');
    let later = '';
    afterRead = async () => {
      later = await world.pushBranch(builder.branch, { 'kortix.yaml': MANIFEST, 'notes/later.md': 'later\n' }, builder.branch);
      expect(await realStore.noteAutoMergePendingHead(cr.cr_id, later)).toBe(true);
    };
    afterRelease = async () => {
      expect(await realStore.takeAutoMergeLease(cr.cr_id, 'another-run', 60_000)).toBe(true);
    };

    const rows = await afterPush(builder, second);
    // The other run holds the lease, and the head the release returned is noted in it.
    expect((await metadataOf(cr.number)).auto_merge_lease).toMatchObject({ token: 'another-run', pending_head: later });
    // The caller gets the row as it stands: open, with that run's lease, served as checking.
    expect(rows.map((r) => r.status)).toEqual(['open']);
    expect((rows[0]!.metadata as Record<string, any>).auto_merge_lease).toMatchObject({ token: 'another-run' });
    expect((await read(cr.cr_id)).auto_merge).toMatchObject({ status: 'checking' });
    expect(world.tip('main')).toBe(mainBefore);
  });
});
