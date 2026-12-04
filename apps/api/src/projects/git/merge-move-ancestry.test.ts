/**
 * A base branch moves only forward.
 *
 * `moveBaseBranch` pushes with a lease on the old tip, and a lease checks only
 * the remote's old value: on its own the push would replace the base with a
 * commit that does not contain it and drop the commits it replaced. So the
 * move refuses a commit that does not descend from the old tip with the
 * retryable `HeadMovedError`, before it moves any ref.
 *
 * `mergeBranches` decides a fast-forward on the commits it resolved, never on
 * the refs again: a head ref that moves between two reads (a fetch between
 * them) must not turn the older head into a fast-forward of the base.
 *
 * Real git: a partial store and a `file://` upstream (partial-store-fixture).
 * `resolveBranchTip` is wrapped only to move the head ref right after the
 * head read, which is the race exactly.
 */
import { afterEach, describe, expect, mock, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { createPartialStoreFixture, type PartialStoreFixture } from './__tests__/partial-store-fixture';

const realCommits = { ...(await import('./commits')) };
// Captured before mock.module: the module namespace is live and would point
// at the wrapper itself.
const realResolveBranchTip = realCommits.resolveBranchTip;
/** The next read of `ref`'s tip answers the tip as it stands, then runs `move`. */
let raceOn: { ref: string; move: () => void } | null = null;
mock.module('./commits', () => ({
  ...realCommits,
  resolveBranchTip: (...args: Parameters<typeof realResolveBranchTip>) => {
    const race = raceOn;
    if (!race || args[1] !== race.ref) return realResolveBranchTip(...args);
    raceOn = null;
    // Synchronous, before any other read of this merge can run: the head
    // resolves to the commit it holds now, and the ref moves at once.
    const resolved = git(fx!.storePath(), 'rev-parse', `refs/heads/${race.ref}`);
    race.move();
    return Promise.resolve(resolved);
  },
}));
const { HeadMovedError, mergeBranches, moveBaseBranch, pushKnownNotLanded } = await import('./merge');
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

let fx: PartialStoreFixture | null = null;
afterEach(async () => {
  raceOn = null;
  await fx?.cleanup();
  fx = null;
});

const upstreamTip = (ref: string) => git(fx!.upstream, 'rev-parse', `refs/heads/${ref}`);
const isAncestor = (ancestor: string, of: string) => {
  try {
    git(fx!.upstream, 'merge-base', '--is-ancestor', ancestor, of);
    return true;
  } catch {
    return false;
  }
};

describe('a base branch moves only forward', () => {
  test('moveBaseBranch refuses a commit that does not descend from the base tip: HeadMovedError, and neither the remote nor the store moves', async () => {
    fx = await createPartialStoreFixture({ 'base.txt': 'v0\n' });
    const sideways = await fx.push({ 'other.txt': 'other\n' }, 'beside the base', 'other');
    const tip = await fx.push({ 'base.txt': 'v1\n' }, 'the base moves on', 'main');
    const repoPath = await refreshMirror(fx.project, true);

    const refused = await moveBaseBranch(fx.project, repoPath, 'main', tip, sideways).then(() => null, (error: unknown) => error);
    expect(refused).toBeInstanceOf(HeadMovedError);
    // Refused before any push: known not to have landed, so a merge clears the move it stored.
    expect(pushKnownNotLanded(refused)).toBe(true);
    expect(upstreamTip('main')).toBe(tip);
    expect(git(repoPath, 'rev-parse', 'refs/heads/main')).toBe(tip);

    // A descendant still moves the base.
    const next = await fx.push({ 'base.txt': 'v2\n' }, 'on top of the base', 'next');
    const fresh = await refreshMirror(fx.project, true);
    await moveBaseBranch(fx.project, fresh, 'main', tip, next);
    expect(upstreamTip('main')).toBe(next);
  });

  test('mergeBranches with a head ref that moves between the reads: it merges the head it resolved, and the base keeps its commits', async () => {
    fx = await createPartialStoreFixture({ 'base.txt': 'v0\n' });
    const head = await fx.push({ 'feature.txt': 'feature\n' }, 'the feature', 'feature');
    const base = await fx.push({ 'base.txt': 'v1\n' }, 'the base moves on', 'main');
    // Right after the head read, someone merges the base into the head and
    // pushes, and a fetch brings the new head ref into the store.
    raceOn = {
      ref: 'feature',
      move: () => {
        const seed = join(fx!.root, 'seed');
        git(seed, 'checkout', '-q', 'feature');
        git(seed, 'merge', '-q', '--no-edit', 'main');
        git(seed, 'push', '-q', 'origin', 'HEAD:refs/heads/feature');
        git(fx!.storePath(), 'fetch', '-q', '--no-tags', 'origin', '+refs/heads/feature:refs/heads/feature');
      },
    };

    const result = await mergeBranches(fx.project, 'main', 'feature');
    expect(raceOn).toBeNull();
    expect(isAncestor(base, upstreamTip('feature'))).toBe(true);
    const tip = upstreamTip('main');
    // The base keeps the commit it had: nothing was replaced.
    expect(isAncestor(base, tip)).toBe(true);
    expect(result.fast_forward).toBe(false);
    expect(result.base_sha_before).toBe(base);
    expect(tip).toBe(result.base_sha_after);
    expect(git(fx.upstream, 'rev-list', '--parents', '-n', '1', tip).split(' ').slice(1)).toEqual([base, head]);
    expect(git(fx.upstream, 'show', `${tip}:base.txt`)).toBe('v1');
    expect(git(fx.upstream, 'show', `${tip}:feature.txt`)).toBe('feature');
  });
});
