/**
 * An automatic merge whose push has an unknown outcome (review d4 L1): git
 * failed after the remote may have taken the push, and the tip read after it
 * gave no answer. The merge answers the retryable 503 `git_mirror_unavailable`
 * and keeps the move it stored before the push. The run checks again after
 * `PUSH_RETRY_DELAYS_MS[0]`, also on the create route, which retries no other
 * hold: that check finds the move on the base and records it. Before, the
 * request stayed open while its change was on the base.
 *
 * At most `MAX_RUNS` checks per holder: a remote that stays down leaves the
 * request open with a retryable hold and its stored moves, and the next run
 * merges it once. A durable retry is plan task P1.5.
 *
 * Real HTTP routes, real PostgreSQL, real git. `authGitPush` and
 * `readRemoteBranchTip` are scripted; the waits between checks are recorded,
 * not slept.
 */
import { afterAll, afterEach, beforeAll, describe, expect, mock, test } from 'bun:test';
import { GitOperationError } from '../projects/git/mirror';

/**
 * `took-unknown-once`: the next push lands, then git loses the connection,
 * and the tip read after it gives no answer; later pushes and reads reach the
 * remote. `fails-unknown`: every push fails with a text no rule knows and
 * lands nothing, and no tip read answers.
 */
let remote: 'answers' | 'took-unknown-once' | 'fails-unknown' = 'answers';
let silentTipReads = 0;
let pushCalls = 0;

const unknownOutcome = (args: readonly string[]) =>
  new GitOperationError({
    kind: 'failed',
    message: 'git push failed',
    gitArgs: args,
    exitCode: 128,
    stderr: 'send-pack: unexpected disconnect while reading sideband packet',
  });

const realCommitWriter = { ...(await import('../projects/git/commit-writer')) };
// Captured before mock.module: the module namespace is live.
const realAuthGitPush = realCommitWriter.authGitPush;
const realReadRemoteBranchTip = realCommitWriter.readRemoteBranchTip;
mock.module('../projects/git/commit-writer', () => ({
  ...realCommitWriter,
  authGitPush: async (...args: Parameters<typeof realAuthGitPush>) => {
    pushCalls += 1;
    if (remote === 'fails-unknown') throw unknownOutcome(args[2]);
    if (remote === 'took-unknown-once') {
      remote = 'answers';
      await realAuthGitPush(...args);
      silentTipReads += 1;
      throw unknownOutcome(args[2]);
    }
    return realAuthGitPush(...args);
  },
  readRemoteBranchTip: async (...args: Parameters<typeof realReadRemoteBranchTip>) => {
    if (remote === 'fails-unknown') return undefined;
    if (silentTipReads > 0) {
      silentTipReads -= 1;
      return undefined;
    }
    return realReadRemoteBranchTip(...args);
  },
}));

const { loadProjectRow } = await import('../projects/lib/project-access');
const { autoMergeAfterPush, setAutoMergeSleepForTests } = await import('../projects/change-request-automerge');
const { createAutomergeWorld } = await import('./helpers/automerge-world');

let world: Awaited<ReturnType<typeof createAutomergeWorld>>;
const waits: number[] = [];
const crs = () => `/v1/projects/${world.project.project_id}/change-requests`;

interface CrBody {
  number: number;
  status: string;
  auto_merge?: Record<string, unknown>;
}

beforeAll(async () => {
  world = await createAutomergeWorld('cr-automerge-push-unknown');
  await world.setFlag(true);
  setAutoMergeSleepForTests(async (ms) => void waits.push(ms));
});

afterEach(() => {
  remote = 'answers';
  silentTipReads = 0;
  waits.length = 0;
});

afterAll(async () => {
  setAutoMergeSleepForTests(null);
  await world.remove();
});

const storedMoves = async (number: number) => {
  const stored = ((await world.row(number)).metadata as Record<string, unknown> | null)?.merge_pending;
  return Array.isArray(stored) ? (stored as Array<Record<string, unknown>>) : [];
};

describe('an automatic merge whose push has an unknown outcome', () => {
  test('the create route checks once more: the move landed, so the request is recorded merged with no second push', async () => {
    const builder = await world.session('builder', world.MANAGER);
    expect(builder.credential.kind).toBe('agent_session');
    const serviceAccountId = (builder.credential as { serviceAccountId: string }).serviceAccountId;
    const head = await world.pushBranch(builder.branch, { 'notes/unknown-outcome.md': 'landed\n' });
    const before = world.tip('main');
    remote = 'took-unknown-once';
    pushCalls = 0;
    const res = await world.post(crs(), builder.secret, { title: 'Push outcome unknown', head_ref: builder.branch });
    const body = (await res.json()) as CrBody;
    expect(res.status, JSON.stringify(body)).toBe(201);
    // One push: the second check found the move on the base and recorded it.
    expect(pushCalls).toBe(1);
    expect(waits).toEqual([1_000]);
    expect(body.status).toBe('merged');
    expect(body.auto_merge).toMatchObject({ status: 'merged', code: null });
    expect(world.tip('main')).toBe(head);
    const row = await world.row(body.number);
    expect(row.status).toBe('merged');
    expect(row.mergeCommitSha).toBe(head);
    expect(row.baseCommitSha).toBe(before);
    expect(row.mergedBy).toBe(serviceAccountId);
    expect(await storedMoves(body.number)).toEqual([]);
  });

  test('a remote that stays down: 3 checks, then the request stays open with a retryable hold and its stored moves; the next run merges it once', async () => {
    const builder = await world.session('builder', world.MANAGER);
    const head = await world.pushBranch(builder.branch, { 'notes/remote-down.md': 'later\n' });
    const before = world.tip('main');
    remote = 'fails-unknown';
    pushCalls = 0;
    const res = await world.post(crs(), builder.secret, { title: 'Remote down', head_ref: builder.branch });
    const body = (await res.json()) as CrBody;
    expect(res.status, JSON.stringify(body)).toBe(201);
    expect(pushCalls).toBe(3);
    expect(waits).toEqual([1_000, 1_000]);
    expect(body.status).toBe('open');
    expect(body.auto_merge).toMatchObject({ status: 'held', code: 'git_mirror_unavailable', retryable: true, head_commit_sha: head });
    expect(world.tip('main')).toBe(before);
    expect((await storedMoves(body.number)).map((move) => move.commit_sha)).toEqual([head, head, head]);

    remote = 'answers';
    pushCalls = 0;
    const rows = await autoMergeAfterPush({
      project: (await loadProjectRow(world.project.project_id))!,
      sessionId: builder.sessionId,
      tokenId: builder.tokenId,
      updates: [{ ref: `refs/heads/${builder.branch}`, newSha: head }],
    });
    expect(rows.map((row) => row.status)).toEqual(['merged']);
    expect(pushCalls).toBe(1);
    expect(world.tip('main')).toBe(head);
    const row = await world.row(body.number);
    expect(row.mergeCommitSha).toBe(head);
    expect(await storedMoves(body.number)).toEqual([]);
  });
});
