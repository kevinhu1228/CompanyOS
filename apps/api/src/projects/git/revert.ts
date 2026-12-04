// Undo one merge on its base branch (the change-request revert,
// change-request-revert.ts): one new commit whose tree takes back exactly what
// the merge brought in, applied three-way on the base tip, so later commits
// stay. No working tree: `git merge-tree --write-tree` and `git commit-tree`
// in the mirror, then a compare-and-set move of the base ref and a push with
// a lease, so a base that moved meanwhile loses the race and nothing lands.

import { validateRef, validateSha } from '../git-ref';
import { authGitPush, isExpectedFileRevisionRace, readRemoteBranchTip } from './commit-writer';
import { ensureMergeObjects, HeadMovedError, mergedPaths, parseMergeTreeConflictPaths, runMergeTree } from './merge';
import {
  hostFromRepoUrl,
  invalidateProjectMirror,
  isRemotePushPolicyRejection,
  retryTransientGitMirror,
  runGit,
  runGitCapture,
} from './mirror';
import type { GitBackedProject } from './types';

/** What the merge recorded on its change request: the base tip before it, the commit it left, the head it landed. */
export interface MergeRecord {
  baseBefore: string;
  mergeCommit: string;
  head: string;
}

/** `git merge-base --is-ancestor`: exit 0 yes, 1 no; anything else is a failure. */
async function isAncestor(repoPath: string, ancestor: string, descendant: string): Promise<boolean> {
  const result = await runGitCapture(['merge-base', '--is-ancestor', ancestor, descendant], repoPath);
  if (result.exitCode === 0) return true;
  if (result.exitCode === 1) return false;
  throw new Error(`git merge-base --is-ancestor failed (exit ${result.exitCode})`);
}

/**
 * Is `commit` part of the base branch at `tip`? False when the mirror does
 * not know `commit`: the caller refreshed the base, so a commit a force-push
 * dropped is not on it.
 */
export async function commitOnTip(repoPath: string, commit: string, tip: string): Promise<boolean> {
  validateSha(commit);
  validateSha(tip);
  const known = await runGitCapture(['cat-file', '-e', `${commit}^{commit}`], repoPath);
  if (known.exitCode !== 0) return false;
  return isAncestor(repoPath, commit, tip);
}

/**
 * Does the record describe one merge of its own head, in one of the two
 * shapes `mergeBranches` lands?
 *  - a fast-forward: the merge commit is the head, and the base before it is a
 *    strict ancestor of it;
 *  - a merge commit whose parents are exactly [base before, head].
 * False for a request another request's merge carried (its head is neither),
 * and for a record git does not confirm.
 */
export async function mergeOfOwnHead(repoPath: string, record: MergeRecord): Promise<boolean> {
  validateSha(record.baseBefore);
  validateSha(record.mergeCommit);
  validateSha(record.head);
  if (record.baseBefore === record.mergeCommit) return false;
  if (record.head === record.mergeCommit) return isAncestor(repoPath, record.baseBefore, record.mergeCommit);
  const line = (await runGit(['rev-list', '--parents', '-n', '1', record.mergeCommit], repoPath, false)).stdout.trim();
  const parents = line.split(/\s+/).slice(1);
  return parents.length === 2 && parents[0] === record.baseBefore && parents[1] === record.head;
}

export type RevertCommit =
  | { kind: 'commit'; commitSha: string }
  /** Later commits on the base changed these files where the merge did: nothing was built. */
  | { kind: 'conflict'; conflicts: string[] }
  /** The base already holds none of the merge's changes: nothing to revert. */
  | { kind: 'empty' };

/**
 * Build, without moving any ref, the commit that takes back what the merge
 * `record.mergeCommit` brought in, on top of `tipSha`: a three-way merge with
 * the merge commit as the merge base, the tip as ours and the base before the
 * merge as theirs. A fast-forward and a merge commit undo the same way, and
 * what the base gained since stays. The commit's only parent is `tipSha`.
 */
export async function buildRevertCommit(
  project: GitBackedProject,
  repoPath: string,
  input: { tipSha: string; record: Pick<MergeRecord, 'baseBefore' | 'mergeCommit'>; message: string },
): Promise<RevertCommit> {
  const { tipSha } = input;
  const { baseBefore, mergeCommit } = input.record;
  validateSha(tipSha);
  validateSha(baseBefore);
  validateSha(mergeCommit);
  await ensureMergeObjects(repoPath, mergeCommit, tipSha, baseBefore);
  const merged = await runMergeTree(project, repoPath, tipSha, baseBefore, mergeCommit);
  if (merged.exitCode === 1) return { kind: 'conflict', conflicts: parseMergeTreeConflictPaths(merged.stdout) };
  const treeSha = merged.stdout.split('\n')[0]?.trim();
  if (!treeSha || !/^[0-9a-f]{40}$/.test(treeSha)) throw new Error('merge-tree did not return a valid tree SHA');
  const tipTree = (await runGit(['rev-parse', `${tipSha}^{tree}`], repoPath, false)).stdout.trim();
  if (treeSha === tipTree) return { kind: 'empty' };
  const identity = { GIT_AUTHOR_NAME: 'Kortix', GIT_AUTHOR_EMAIL: 'noreply@kortix.ai', GIT_COMMITTER_NAME: 'Kortix', GIT_COMMITTER_EMAIL: 'noreply@kortix.ai' };
  const commitSha = (
    await runGit(['commit-tree', treeSha, '-p', tipSha, '-m', input.message], repoPath, false, null, identity)
  ).stdout.trim();
  if (!/^[0-9a-f]{40}$/.test(commitSha)) throw new Error('commit-tree did not return a valid commit SHA');
  return { kind: 'commit', commitSha };
}

/** The paths the revert commit changes over its parent. */
export function revertedPaths(repoPath: string, tipSha: string, commitSha: string): Promise<string[]> {
  return mergedPaths(repoPath, tipSha, commitSha);
}

/**
 * Move `baseRef` from `fromSha` to `toSha` (a child of it): compare-and-set
 * the mirror's ref, then push with a lease on `fromSha`. A base that moved
 * meanwhile, in the mirror or on the remote, throws `HeadMovedError` and
 * nothing lands. A push that failed after the remote took the commit counts
 * as landed. A remote branch rule rejection rethrows as is.
 */
export async function moveBaseBranch(
  project: GitBackedProject,
  repoPath: string,
  baseRef: string,
  fromSha: string,
  toSha: string,
): Promise<void> {
  validateRef(baseRef);
  validateSha(fromSha);
  validateSha(toSha);
  try {
    await runGit(['update-ref', `refs/heads/${baseRef}`, toSha, fromSha], repoPath, false);
  } catch (error) {
    invalidateProjectMirror(project.projectId);
    if (isExpectedFileRevisionRace(error)) throw new HeadMovedError(fromSha, 'unknown');
    throw error;
  }
  // `--no-thin`: see commit-writer.ts. A thin pack reads the previous version
  // of each file the revert restores to delta against it.
  const pushArgs = ['push', '--no-thin', `--force-with-lease=refs/heads/${baseRef}:${fromSha}`, 'origin', `${toSha}:refs/heads/${baseRef}`];
  try {
    await retryTransientGitMirror({ run: () => authGitPush(project, repoPath, pushArgs) });
  } catch (error) {
    invalidateProjectMirror(project.projectId);
    if (isRemotePushPolicyRejection(error)) {
      await restoreRef(repoPath, baseRef, fromSha, toSha);
      throw error;
    }
    const remoteTip = await readRemoteBranchTip(project, repoPath, baseRef, hostFromRepoUrl(project.repoUrl)).catch(() => undefined);
    if (remoteTip === toSha) return;
    await restoreRef(repoPath, baseRef, fromSha, toSha);
    if ((remoteTip !== undefined && remoteTip !== fromSha) || isExpectedFileRevisionRace(error)) {
      throw new HeadMovedError(fromSha, remoteTip ?? 'unknown');
    }
    throw error;
  }
}

/** Put the mirror's ref back on `fromSha` when the push did not land `toSha`. */
async function restoreRef(repoPath: string, baseRef: string, fromSha: string, toSha: string): Promise<void> {
  await runGit(['update-ref', `refs/heads/${baseRef}`, fromSha, toSha], repoPath, false).catch(() => {});
}
