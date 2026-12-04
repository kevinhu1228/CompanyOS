/**
 * When does a failed push of a base move count as known not landed
 * (`pushKnownNotLanded`)? A merge clears its stored move only then, so a
 * wrong "known" loses a merge that landed, and a wrong "unknown" records a
 * later direct push of the same commit as the merge.
 *
 * Every row of the truth table in `settleFailedPush` (merge.ts): the last
 * attempt's error (git's refusal, or a text no rule knows) × an earlier
 * attempt with an unknown outcome or none × the remote tip the read after
 * the push answered. And the failures before any push, which cannot land.
 *
 * Real git: a partial store and a `file://` upstream (partial-store-fixture).
 * Only the push and the tip read are scripted: the push never reaches the
 * upstream, and the tip read answers the row's tip. The ancestry checks run
 * on the real store, which holds the tips fetched before the move and not the
 * ones pushed after it.
 */
import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createPartialStoreFixture, type PartialStoreFixture } from './__tests__/partial-store-fixture';
import { GitOperationError } from './mirror';

type Failure = 'refusal' | 'unknown' | 'transient';

/** The failure of each push attempt, in order. */
let attempts: Failure[] = [];
/** What the tip read after the push answers: a commit, null (no branch), undefined (no answer). */
let tipAnswer: string | null | undefined;
let pushes = 0;

const STDERR: Record<Failure, string> = {
  // git's words for a push the remote refused (`isPushRefusal`).
  refusal: 'remote: Permission to example/repo.git denied to example-bot.\nfatal: unable to access the repository',
  // A text no rule knows, and not transient: the push may have landed.
  unknown: 'send-pack: unexpected disconnect while reading sideband packet',
  // A transient failure with an unknown outcome: the push retries.
  transient: 'fatal: the remote end hung up unexpectedly',
};

const realCommitWriter = { ...(await import('./commit-writer')) };
mock.module('./commit-writer', () => ({
  ...realCommitWriter,
  authGitPush: async (_project: unknown, _repoPath: string, args: string[]) => {
    const failure = attempts[pushes] ?? 'unknown';
    pushes += 1;
    throw new GitOperationError({ kind: 'failed', message: 'git push failed', gitArgs: args, exitCode: 128, stderr: STDERR[failure] });
  },
  readRemoteBranchTip: async () => tipAnswer,
}));
const { HeadMovedError, moveBaseBranch, pushKnownNotLanded, setBasePushClockForTests } = await import('./merge');
const { refreshMirror } = await import('./mirror');

const IDENTITY = {
  GIT_AUTHOR_NAME: 'Fixture',
  GIT_AUTHOR_EMAIL: 'fixture@kortix.invalid',
  GIT_COMMITTER_NAME: 'Fixture',
  GIT_COMMITTER_EMAIL: 'fixture@kortix.invalid',
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env: { ...process.env, ...IDENTITY }, stdio: 'pipe' }).toString().trim();
}

type Tip =
  | 'no answer'
  | 'fromSha'
  | 'another tip that lacks the move, in the store'
  | 'another tip that lacks the move, not in the store'
  | 'a tip that contains the move, in the store'
  | 'a tip that contains the move, not in the store'
  | 'no branch'
  | 'toSha';

/**
 * `landed`: the move returns. `known`: the error is tagged; `HeadMovedError`
 * when the tip is another commit, else git's refusal. `unknown`: untagged,
 * and the error of the earlier attempt with an unknown outcome when there is
 * one, else the last one.
 */
type Outcome = 'landed' | 'known: HeadMovedError' | 'known: refusal' | 'unknown';

/** [the last attempt's failure, an earlier attempt with an unknown outcome, the tip, the outcome]. */
const TRUTH_TABLE: Array<[last: 'refusal' | 'unknown', earlierUnknown: boolean, tip: Tip, outcome: Outcome]> = [
  ['refusal', false, 'no answer', 'known: refusal'],
  ['refusal', false, 'fromSha', 'known: refusal'],
  ['refusal', false, 'another tip that lacks the move, in the store', 'known: HeadMovedError'],
  ['refusal', false, 'another tip that lacks the move, not in the store', 'known: HeadMovedError'],
  ['refusal', false, 'a tip that contains the move, in the store', 'known: HeadMovedError'],
  ['refusal', false, 'a tip that contains the move, not in the store', 'known: HeadMovedError'],
  ['refusal', false, 'no branch', 'known: HeadMovedError'],
  ['refusal', false, 'toSha', 'landed'],

  ['unknown', false, 'no answer', 'unknown'],
  // The remote may still commit a pack it received: the lease on fromSha passes.
  ['unknown', false, 'fromSha', 'unknown'],
  ['unknown', false, 'another tip that lacks the move, in the store', 'known: HeadMovedError'],
  ['unknown', false, 'another tip that lacks the move, not in the store', 'unknown'],
  ['unknown', false, 'a tip that contains the move, in the store', 'unknown'],
  ['unknown', false, 'a tip that contains the move, not in the store', 'unknown'],
  ['unknown', false, 'no branch', 'known: HeadMovedError'],
  ['unknown', false, 'toSha', 'landed'],

  ['refusal', true, 'no answer', 'unknown'],
  ['refusal', true, 'fromSha', 'unknown'],
  ['refusal', true, 'another tip that lacks the move, in the store', 'known: HeadMovedError'],
  ['refusal', true, 'another tip that lacks the move, not in the store', 'unknown'],
  ['refusal', true, 'a tip that contains the move, in the store', 'unknown'],
  ['refusal', true, 'a tip that contains the move, not in the store', 'unknown'],
  ['refusal', true, 'no branch', 'known: HeadMovedError'],
  ['refusal', true, 'toSha', 'landed'],

  ['unknown', true, 'no answer', 'unknown'],
  ['unknown', true, 'fromSha', 'unknown'],
  ['unknown', true, 'another tip that lacks the move, in the store', 'known: HeadMovedError'],
  ['unknown', true, 'another tip that lacks the move, not in the store', 'unknown'],
  ['unknown', true, 'a tip that contains the move, in the store', 'unknown'],
  ['unknown', true, 'a tip that contains the move, not in the store', 'unknown'],
  ['unknown', true, 'no branch', 'known: HeadMovedError'],
  ['unknown', true, 'toSha', 'landed'],
];

let fx: PartialStoreFixture;
let repoPath = '';
let fromSha = '';
let toSha = '';
const tips = {} as Record<Tip, string | null | undefined>;
let now = 0;

beforeAll(async () => {
  fx = await createPartialStoreFixture({ 'base.txt': 'v0\n' });
  const seed = join(fx.root, 'seed');
  /** A commit adding `file` on top of `base`, pushed to `branch`. */
  const commitOn = (base: string, branch: string, file: string) => {
    git(seed, 'checkout', '-q', base);
    return fx.push({ [file]: `${file}\n` }, `add ${file}`, branch);
  };
  fromSha = git(fx.upstream, 'rev-parse', 'refs/heads/main');
  toSha = await commitOn('main', 'feature', 'feature.txt');
  const other = await commitOn('main', 'other', 'other.txt');
  const stack = await commitOn('feature', 'stack', 'stack.txt');
  repoPath = await refreshMirror(fx.project, true);
  // Pushed after the refresh: the store does not hold them.
  const otherLate = await commitOn('main', 'other-late', 'other-late.txt');
  const stackLate = await commitOn('feature', 'stack-late', 'stack-late.txt');
  expect(await fx.storeHas(stack)).toBe(true);
  expect(await fx.storeHas(stackLate)).toBe(false);
  expect(await fx.storeHas(otherLate)).toBe(false);
  Object.assign(tips, {
    'no answer': undefined,
    fromSha,
    'another tip that lacks the move, in the store': other,
    'another tip that lacks the move, not in the store': otherLate,
    'a tip that contains the move, in the store': stack,
    'a tip that contains the move, not in the store': stackLate,
    'no branch': null,
    toSha,
  } satisfies Record<Tip, string | null | undefined>);
  // The pause between attempts moves a fake clock.
  setBasePushClockForTests({
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
  });
});

afterAll(async () => {
  setBasePushClockForTests(null);
  await fx?.cleanup();
});

describe('a failed push of a base move: known not landed, unknown, or landed', () => {
  for (const [last, earlierUnknown, tip, outcome] of TRUTH_TABLE) {
    test(`${last}${earlierUnknown ? ' after an attempt with an unknown outcome' : ''}, tip ${tip}: ${outcome}`, async () => {
      attempts = earlierUnknown ? ['transient', last] : [last];
      pushes = 0;
      tipAnswer = tips[tip];
      now = 0;
      expect(git(repoPath, 'rev-parse', 'refs/heads/main')).toBe(fromSha);

      const failed = await moveBaseBranch(fx.project, repoPath, 'main', fromSha, toSha).then(
        () => null,
        (error: unknown) => error,
      );
      expect(pushes).toBe(attempts.length);
      if (outcome === 'landed') {
        expect(failed).toBeNull();
        expect(git(repoPath, 'rev-parse', 'refs/heads/main')).toBe(toSha);
        // The next row starts from the base again.
        git(repoPath, 'update-ref', 'refs/heads/main', fromSha, toSha);
        return;
      }
      expect(failed).not.toBeNull();
      // Not landed: the store's ref is back on the base.
      expect(git(repoPath, 'rev-parse', 'refs/heads/main')).toBe(fromSha);
      if (outcome === 'unknown') {
        expect(pushKnownNotLanded(failed)).toBe(false);
        // Never HeadMovedError: nothing merges the same head again.
        expect(failed).not.toBeInstanceOf(HeadMovedError);
        expect((failed as GitOperationError).stderr).toBe(STDERR[earlierUnknown ? 'transient' : last]);
        return;
      }
      expect(pushKnownNotLanded(failed)).toBe(true);
      if (outcome === 'known: HeadMovedError') {
        expect(failed).toBeInstanceOf(HeadMovedError);
        expect((failed as InstanceType<typeof HeadMovedError>).expected).toBe(fromSha);
      } else {
        expect((failed as GitOperationError).stderr).toBe(STDERR.refusal);
      }
    });
  }
});

describe('a failure before any push: known not landed', () => {
  test('the ancestry check cannot run (the store does not hold the move): no push, tagged, the ref stays', async () => {
    pushes = 0;
    const missing = '0123456789abcdef0123456789abcdef01234567';
    const failed = await moveBaseBranch(fx.project, repoPath, 'main', fromSha, missing).then(
      () => null,
      (error: unknown) => error,
    );
    expect(failed).toBeInstanceOf(Error);
    expect(failed).not.toBeInstanceOf(HeadMovedError);
    expect(pushes).toBe(0);
    expect(pushKnownNotLanded(failed)).toBe(true);
    expect(git(repoPath, 'rev-parse', 'refs/heads/main')).toBe(fromSha);
  });

  test("the store's compare-and-set loses a race (its ref already moved): no push, HeadMovedError, tagged", async () => {
    pushes = 0;
    const moved = tips['another tip that lacks the move, in the store'] as string;
    git(repoPath, 'update-ref', 'refs/heads/main', moved, fromSha);
    try {
      const failed = await moveBaseBranch(fx.project, repoPath, 'main', fromSha, toSha).then(
        () => null,
        (error: unknown) => error,
      );
      expect(failed).toBeInstanceOf(HeadMovedError);
      expect(pushes).toBe(0);
      expect(pushKnownNotLanded(failed)).toBe(true);
      expect(git(repoPath, 'rev-parse', 'refs/heads/main')).toBe(moved);
    } finally {
      git(repoPath, 'update-ref', 'refs/heads/main', fromSha, moved);
    }
  });

  test("the store's compare-and-set fails for a reason other than a race (a held ref lock): no push, tagged, the ref stays", async () => {
    pushes = 0;
    const lock = join(git(repoPath, 'rev-parse', '--absolute-git-dir'), 'refs', 'heads', 'main.lock');
    writeFileSync(lock, '');
    try {
      const failed = await moveBaseBranch(fx.project, repoPath, 'main', fromSha, toSha).then(
        () => null,
        (error: unknown) => error,
      );
      expect((failed as GitOperationError).stderr).toContain('main.lock');
      expect(failed).not.toBeInstanceOf(HeadMovedError);
      expect(pushes).toBe(0);
      expect(pushKnownNotLanded(failed)).toBe(true);
    } finally {
      rmSync(lock, { force: true });
    }
    expect(git(repoPath, 'rev-parse', 'refs/heads/main')).toBe(fromSha);
  });
});
