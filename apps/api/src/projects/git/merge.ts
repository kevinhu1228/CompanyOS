// Branch diffing & merging (powers the change-request layer) + diffStat.

import { validateRef, validateSha } from '../git-ref';
import {
  ensureCommitTrees,
  ensureStoreObjects,
  hostFromRepoUrl,
  invalidateProjectMirror,
  isPushRefusal,
  isRemotePushPolicyRejection,
  isTransientGitMirrorError,
  refreshMirror,
  runGit,
  runGitBuffer,
  runGitCapture,
} from './mirror';
import { isObjectFetchTooLargeError } from './object-store';
import { authGitPush, isExpectedFileRevisionRace, readRemoteBranchTip } from './commit-writer';
import {
  blobIdsOfChanges,
  DIFF_BLOB_FETCH_MAX_BYTES,
  ensureDiffBlobs,
  parseGitFileChanges,
  parseRawDiff,
  type RawChange,
  resolveBranchTip,
  resolveCommitShaAt,
} from './commits';
import type {
  BranchDiffSummary,
  GitBackedProject,
  MergeOptions,
  MergePreview,
  MergeResult,
} from './types';

/** Capture bound for a change-request's full `git diff` patch. The file list
 *  and the per-file counts stay tiny, but the unified diff itself scales with
 *  the change — runGit's 10 MiB default killed the patch command on large CRs
 *  while the swallow below kept serving the (empty) patch as if valid, so the
 *  review page listed files whose bodies could never render (KRTX-2010). */
const DIFF_PATCH_MAX_BUFFER_BYTES = 32 * 1024 * 1024;

/** Returns the merge-base SHA between two branches, or null if there is none. */
export async function getMergeBase(
  project: GitBackedProject,
  baseRef: string,
  headRef: string,
): Promise<string | null> {
  validateRef(baseRef);
  validateRef(headRef);
  return mergeBaseAt(await refreshMirror(project), baseRef, headRef);
}

/** The merge base of two commits, or null when they share none. */
async function mergeBaseOfCommits(repoPath: string, baseSha: string, headSha: string): Promise<string | null> {
  return runGit(['merge-base', baseSha, headSha], repoPath, false)
    .then((result) => result.stdout.trim() || null)
    .catch(() => null);
}

async function mergeBaseAt(repoPath: string, baseRef: string, headRef: string): Promise<string | null> {
  try {
    const result = await runGit(
      ['merge-base', `refs/heads/${baseRef}`, `refs/heads/${headRef}`],
      repoPath,
      false,
    );
    return result.stdout.trim() || null;
  } catch {
    return null;
  }
}

/**
 * The head refs whose tip is now part of `tipSha`, each with that tip: their
 * work landed through another merge (KRTX-3371). `notIn`: the base before that
 * merge; a tip it already held did not land through this merge and is left
 * out. Reads the mirror's refs as they stand, so a head pushed after the last
 * fetch reads as not landed and its request stays open.
 */
export async function headRefsLandedIn(
  project: GitBackedProject,
  tipSha: string,
  headRefs: readonly string[],
  options: { notIn?: string } = {},
): Promise<Map<string, string>> {
  validateSha(tipSha);
  if (options.notIn) validateSha(options.notIn);
  const landed = new Map<string, string>();
  if (headRefs.length === 0) return landed;
  const repoPath = await refreshMirror(project);
  // Git performs the ancestry walk once, rather than spawning two processes
  // per open request (up to 200), after the merge has already been pushed.
  // Both filters hold together (git 2.29+).
  const result = await runGitCapture(
    [
      'for-each-ref',
      `--merged=${tipSha}`,
      ...(options.notIn ? [`--no-merged=${options.notIn}`] : []),
      '--format=%(refname) %(objectname)',
      'refs/heads/',
    ],
    repoPath,
  );
  if (result.exitCode !== 0) throw new Error('Could not classify carried change-request heads');
  const merged = new Map(result.stdout.trim().split('\n').map((line) => {
    const [ref, sha] = line.split(' ');
    return [ref, sha];
  }));
  for (const ref of headRefs) {
    try {
      validateRef(ref);
    } catch {
      continue;
    }
    const sha = merged.get(`refs/heads/${ref}`);
    if (sha && /^[0-9a-f]{40}$/.test(sha)) landed.set(ref, sha);
  }
  return landed;
}

export interface BranchAheadState {
  /** True when headRef carries at least one commit baseRef doesn't — i.e. a
   *  CR from head into base would be non-empty. False covers BOTH failure
   *  shapes: head tip equal to base (committed-but-never-pushed session
   *  branch) and head strictly behind an advanced base (merge-base == head). */
  ahead: boolean;
  baseSha: string;
  headSha: string;
}

/**
 * The live tips of a change request's two branches. The head is asked of the
 * remote: a session branch push is noted only in the API process that
 * proxied it, so another process's mirror can hold the previous tip for one
 * refresh interval. The base needs only a tip proof: every base move Kortix
 * makes or proxies reaches every process.
 */
export async function resolveLiveBranchTips(
  project: GitBackedProject,
  baseRef: string,
  headRef: string,
): Promise<{ baseSha: string; headSha: string }> {
  const headSha = await resolveBranchTip(project, headRef, true);
  const baseSha = await resolveBranchTip(project, baseRef, 'tip-proof');
  return { baseSha, headSha };
}

/**
 * Resolve both branch tips (`resolveLiveBranchTips`) and decide whether head
 * is ahead of base. The caller (CR open) typically runs moments after the
 * author's `git push`. When the refs say "not ahead", force ONE full fetch
 * and re-check before answering: a just-pushed branch must never read as
 * empty.
 */
export async function resolveBranchAheadState(
  project: GitBackedProject,
  baseRef: string,
  headRef: string,
): Promise<BranchAheadState> {
  validateRef(baseRef);
  validateRef(headRef);
  const resolve = async (): Promise<BranchAheadState> => {
    const { baseSha, headSha } = await resolveLiveBranchTips(project, baseRef, headRef);
    if (baseSha === headSha) return { ahead: false, baseSha, headSha };
    const mergeBase = await getMergeBase(project, baseRef, headRef);
    return { ahead: mergeBase !== headSha, baseSha, headSha };
  };
  let cached: BranchAheadState;
  try {
    cached = await resolve();
  } catch {
    // A session branch can be pushed while another caller owns the project's
    // mirror-refresh lock. That refresh can finish before the push reaches the
    // remote, which leaves the warm mirror without the new ref. Re-fetch once
    // after the first lookup fails. Persistent missing refs and auth failures
    // still fail on the second lookup.
    await refreshMirror(project, true);
    return resolve();
  }
  if (cached.ahead) return cached;
  await refreshMirror(project, true);
  return resolve();
}

async function computeDiffByRange(
  project: GitBackedProject,
  baseRevish: string,
  headRevish: string,
): Promise<BranchDiffSummary> {
  const repoPath = await refreshMirror(project, true);

  // Resolve the input revs so we can also surface the SHAs and merge base.
  // For branch names we still hit refs/heads/<name> to disambiguate from any
  // accidentally same-named tag.
  const [baseSha, headSha, mergeBase] = await Promise.all([
    runGit(['rev-parse', baseRevish], repoPath, false).then((r) => r.stdout.trim()),
    runGit(['rev-parse', headRevish], repoPath, false).then((r) => r.stdout.trim()),
    runGit(['merge-base', baseRevish, headRevish], repoPath, false)
      .then((r) => r.stdout.trim() || null)
      .catch(() => null),
  ]);

  const range = `${baseRevish}...${headRevish}`;

  // On a partial store (object-store.ts) the file list reads the trees of the
  // merge base and the head. Line counts, rename detection and the patch also
  // read both versions of every changed file: fetch them in one request,
  // bounded by DIFF_BLOB_FETCH_MAX_BYTES. Over the bound the review lists the
  // files without renames, counts or patch (`patch_truncated`).
  await ensureCommitTrees(repoPath, [headSha, ...(mergeBase ? [mergeBase] : [])]);
  const withContent = await ensureDiffBlobs(repoPath, ['diff'], [range]);
  const renames = withContent ? '-M' : '--no-renames';

  // The file-list commands stay small (one short record per file) and are
  // allowed to fail into empty output; the PATCH command is the one that can
  // exceed runGit's 10 MiB exec cap on a big change (ERR_CHILD_PROCESS_STDIO_MAXBUFFER,
  // or the 30 s timeout). A patch in the 10–32 MiB band is captured with the
  // larger bound so the review page renders its real contents; only a patch
  // over the 32 MiB bound fails, and that failure is flagged (`patch_truncated`)
  // instead of silently empty — the review page then shows an explicit per-file
  // state (KRTX-2010).
  const noOutput = { stdout: '', stderr: '' };
  const readPatch = () =>
    runGitBuffer(
      ['diff', '--no-color', '-M', range],
      repoPath,
      false,
      null,
      undefined,
      'github.com',
      undefined,
      undefined,
      DIFF_PATCH_MAX_BUFFER_BYTES,
    )
      .then((r) => ({ stdout: r.stdout.toString(), truncated: false }))
      .catch(() => ({ stdout: '', truncated: true }));
  const [nameStatus, numstat, patchResult] = await Promise.all([
    runGit(['diff', '--name-status', '-z', renames, range], repoPath, false).catch(() => noOutput),
    withContent ? runGit(['diff', '--numstat', '-M', range], repoPath, false).catch(() => noOutput) : noOutput,
    withContent ? readPatch() : { stdout: '', truncated: true },
  ]);

  const { files, additions, deletions } = parseGitFileChanges(nameStatus.stdout, numstat.stdout);
  return {
    files,
    files_changed: files.length,
    additions,
    deletions,
    patch: patchResult.stdout,
    patch_truncated: patchResult.truncated,
    base_sha: baseSha,
    head_sha: headSha,
    merge_base: mergeBase,
  };
}

/**
 * Full diff of `headRef` against `baseRef`. Uses a three-dot range
 * (`base...head`) so commits on base that aren't on head don't show up — this
 * matches GitHub PR semantics.
 */
export async function getBranchDiff(
  project: GitBackedProject,
  baseRef: string,
  headRef: string,
): Promise<BranchDiffSummary> {
  validateRef(baseRef);
  validateRef(headRef);
  return computeDiffByRange(project, `refs/heads/${baseRef}`, `refs/heads/${headRef}`);
}

/**
 * Diff between two arbitrary SHAs (or any commit-ish revs). Used for showing
 * the "what was merged" diff on a CR whose head branch has already been merged
 * into base — at that point `base...head` is empty, but the snapshot SHAs
 * captured at merge time still resolve.
 */
export async function getDiffBetweenShas(
  project: GitBackedProject,
  baseSha: string,
  headSha: string,
): Promise<BranchDiffSummary> {
  validateSha(baseSha);
  validateSha(headSha);
  return computeDiffByRange(project, baseSha, headSha);
}

/**
 * Extract the conflicting paths from `git merge-tree --write-tree --name-only`.
 * Git writes the generated tree SHA first. It then writes one path per line
 * until the first blank line and the human-readable conflict diagnostics.
 */
export function parseMergeTreeConflictPaths(stdout: string): string[] {
  const conflicts: string[] = [];
  let started = false;
  for (const raw of stdout.split('\n')) {
    const line = raw.trim();
    if (!started) {
      if (/^[0-9a-f]{40}$/.test(line)) started = true;
      continue;
    }
    if (!line) break;
    if (line.startsWith('Auto-merging ') || line.startsWith('CONFLICT ')) break;
    conflicts.push(line);
  }
  return conflicts;
}

/** The head or the base branch moved after the merge was checked: nothing was merged. */
export class HeadMovedError extends Error {
  readonly code = 'CR_HEAD_MOVED';

  constructor(readonly expected: string, readonly actual: string) {
    super('The change request or its base branch moved after it was checked. Nothing was merged. Retry the merge.');
    this.name = 'HeadMovedError';
  }
}

/**
 * The commit `mergeBranches` would land for `baseSha` and `headSha`, built in
 * the store without moving any ref: `headSha` itself on a fast-forward, a new
 * merge commit otherwise, null when the merge conflicts (it would not land).
 * What a merge is allowed to do is decided on this commit, never on the
 * change request's own diff: a merge can also undo what the base did since the
 * branch point (a `kortix.yaml` added beside the base's `kortix.yml` wins).
 */
export async function wouldBeMergeCommit(
  project: GitBackedProject,
  repoPath: string,
  baseSha: string,
  headSha: string,
): Promise<string | null> {
  validateSha(baseSha);
  validateSha(headSha);
  const mergeBase = await mergeBaseOfCommits(repoPath, baseSha, headSha);
  if (mergeBase === baseSha) return headSha;
  await ensureMergeObjects(repoPath, mergeBase, baseSha, headSha);
  const result = await runMergeTree(project, repoPath, baseSha, headSha);
  if (result.exitCode !== 0) return null;
  const treeSha = result.stdout.split('\n')[0]?.trim();
  if (!treeSha || !/^[0-9a-f]{40}$/.test(treeSha)) throw new Error('merge-tree did not return a valid tree SHA');
  const identity = { GIT_AUTHOR_NAME: 'Kortix', GIT_AUTHOR_EMAIL: 'noreply@kortix.ai', GIT_COMMITTER_NAME: 'Kortix', GIT_COMMITTER_EMAIL: 'noreply@kortix.ai' };
  const commit = await runGit(['commit-tree', treeSha, '-p', baseSha, '-p', headSha, '-m', 'classify'], repoPath, false, null, identity);
  return commit.stdout.trim();
}

export class MergeConflictError extends Error {
  readonly code = 'MERGE_CONFLICT';

  constructor(readonly conflicts: string[]) {
    super('Merge conflicts detected. Solve them with an agent before applying this change.');
    this.name = 'MergeConflictError';
  }
}

/** One side of a merge: what changed from the merge base, by path. Reads trees only. */
async function changesFromBase(repoPath: string, mergeBase: string, tip: string): Promise<Map<string, RawChange>> {
  const listed = await runGit(
    ['diff-tree', '-r', '-z', '--no-renames', '--no-abbrev', mergeBase, tip],
    repoPath,
    false,
  );
  return new Map(parseRawDiff(listed.stdout).map((change) => [change.path, change]));
}

/** The paths a merge of `headSha` changes: its changes since the merge base, or every path when there is none. */
export async function mergedPaths(repoPath: string, mergeBase: string | null, headSha: string): Promise<string[]> {
  await ensureCommitTrees(repoPath, mergeBase ? [mergeBase, headSha] : [headSha]);
  if (mergeBase) return [...(await changesFromBase(repoPath, mergeBase, headSha)).keys()];
  const listed = await runGit(['ls-tree', '-r', '-z', '--name-only', headSha], repoPath, false);
  return listed.stdout.split('\0').filter(Boolean);
}

/**
 * Make the files `git merge-tree` reads present on a partial store
 * (object-store.ts): the trees of the three commits, and the blobs of every
 * path both sides changed (the base version and each side's version). A path
 * one side deleted and the other changed also needs the files the deleting
 * side added: merge-tree compares them to find a rename. Any other object it
 * reads arrives through the store's per-object fetch. Over
 * DIFF_BLOB_FETCH_MAX_BYTES nothing is prefetched.
 */
export async function ensureMergeObjects(repoPath: string, mergeBase: string | null, baseSha: string, headSha: string): Promise<void> {
  if (!mergeBase) return;
  await ensureCommitTrees(repoPath, [mergeBase, baseSha, headSha]);
  const [ours, theirs] = await Promise.all([
    changesFromBase(repoPath, mergeBase, baseSha),
    changesFromBase(repoPath, mergeBase, headSha),
  ]);
  const wanted: RawChange[] = [];
  let oursDeletedShared = false;
  let theirsDeletedShared = false;
  for (const [path, mine] of ours) {
    const other = theirs.get(path);
    if (!other) continue;
    wanted.push(mine, other);
    oursDeletedShared ||= mine.status === 'D';
    theirsDeletedShared ||= other.status === 'D';
  }
  // A rename target is a file the deleting side added.
  if (oursDeletedShared) wanted.push(...[...ours.values()].filter((change) => change.status === 'A'));
  if (theirsDeletedShared) wanted.push(...[...theirs.values()].filter((change) => change.status === 'A'));
  try {
    await ensureStoreObjects(repoPath, blobIdsOfChanges(wanted), { maxBytes: DIFF_BLOB_FETCH_MAX_BYTES });
  } catch (error) {
    if (!isObjectFetchTooLargeError(error)) throw error;
  }
}

/**
 * Run `git merge-tree --write-tree`. Exit 0 is a clean merge and exit 1 is a
 * conflict. Any other exit is a failure (an object the store could not
 * fetch, a bad ref) and must not read as "conflicts" with an empty list.
 * `mergeBase` replaces the computed merge base (the revert, git/revert.ts).
 */
export async function runMergeTree(
  project: GitBackedProject,
  repoPath: string,
  baseRev: string,
  headRev: string,
  mergeBase?: string,
) {
  const result = await runGitCapture(
    ['merge-tree', '--write-tree', '--name-only', ...(mergeBase ? [`--merge-base=${mergeBase}`] : []), baseRev, headRev],
    repoPath,
    project.gitAuthToken,
    undefined,
    hostFromRepoUrl(project.repoUrl),
    project.gitAuthHeaders,
  );
  if (result.exitCode !== 0 && result.exitCode !== 1) {
    throw new Error(`git merge-tree failed (exit ${result.exitCode}): ${result.stderr.trim().slice(0, 500)}`);
  }
  return result;
}

/**
 * Predict whether `headRef` can merge cleanly into `baseRef` without touching
 * either branch. Uses `git merge-tree --write-tree` (git 2.38+) which performs
 * a server-side 3-way merge entirely in the object DB. Non-zero exit means
 * conflicts; the conflicting paths are returned for the UI to render.
 */
export async function previewMerge(
  project: GitBackedProject,
  baseRef: string,
  headRef: string,
): Promise<MergePreview> {
  validateRef(baseRef);
  validateRef(headRef);
  // A burst of previews (one per open request) must not each fetch the whole
  // mirror: the head is fetched alone, the base is read inside its tip proof
  // (every base move Kortix makes drops it). Merging still forces a full fetch.
  const repoPath = await refreshMirror(project, true, { freshRef: headRef });
  await refreshMirror(project, 'tip-proof', { freshRef: baseRef });

  const [baseSha, headSha, mergeBase] = await Promise.all([
    resolveCommitShaAt(repoPath, `refs/heads/${baseRef}`),
    resolveCommitShaAt(repoPath, `refs/heads/${headRef}`),
    mergeBaseAt(repoPath, baseRef, headRef),
  ]);

  const isUpToDate = baseSha === headSha;
  const canFastForward = mergeBase === baseSha && !isUpToDate;

  await ensureMergeObjects(repoPath, mergeBase, baseSha, headSha);
  const result = await runMergeTree(project, repoPath, `refs/heads/${baseRef}`, `refs/heads/${headRef}`);

  let canMerge = true;
  if (result.exitCode !== 0) {
    canMerge = false;
  }
  const conflicts = canMerge ? [] : parseMergeTreeConflictPaths(result.stdout);

  return {
    base_sha: baseSha,
    head_sha: headSha,
    merge_base: mergeBase,
    can_fast_forward: canFastForward,
    can_merge: canMerge && !isUpToDate,
    conflicts,
    is_up_to_date: isUpToDate,
  };
}

/**
 * The longest the push of a base move takes, all attempts and the pauses
 * between them included, when the caller gives no budget. The merge and the
 * revert give their own (`CR_LAND_WINDOW_MS`, change-request-merge.ts): both
 * answer before the 25 s request deadline of their routes.
 */
export const BASE_PUSH_BUDGET_MS = 18_000;
/** The remote tip read after a push that failed: the rule that decides whether it landed. */
export const BASE_PUSH_TIP_READ_MS = 3_000;
/** The shortest push attempt worth starting; also the first attempt's floor. */
const BASE_PUSH_MIN_ATTEMPT_MS = 2_000;
/** Each attempt's own bound: git's default timeout. */
const BASE_PUSH_ATTEMPT_MS = 30_000;
const BASE_PUSH_ATTEMPTS = 5;
const BASE_PUSH_RETRY_DELAY_MS = 2_000;

/** The clock of the push budget. Tests replace it (`setBasePushClockForTests`). */
interface BasePushClock {
  now(): number;
  sleep(ms: number): Promise<void>;
}
const realClock: BasePushClock = { now: () => Date.now(), sleep: (ms) => Bun.sleep(ms) };
let basePushClock = realClock;

/** Test seam: the clock the push budget reads and waits on. Null restores the real one. */
export function setBasePushClockForTests(clock: BasePushClock | null): void {
  basePushClock = clock ?? realClock;
}

/**
 * Push with retries of a transient failure, inside `budgetMs`: each attempt's
 * git timeout is what the budget leaves (at least `BASE_PUSH_MIN_ATTEMPT_MS`
 * for the first), and no attempt starts with less than that left. A remote
 * that hangs ends the push when the budget does, with git's timeout error.
 *
 * `attempts.earlierUnknown` keeps the error of the first attempt, before the
 * one that throws, that failed without a refusal (`isPushRefusal`): that
 * attempt may have landed, so a later refusal (its lease names a base the
 * earlier attempt moved) says nothing about the move.
 */
async function pushWithinBudget(
  project: GitBackedProject,
  repoPath: string,
  args: string[],
  budgetMs: number,
  attempts: { earlierUnknown?: unknown },
): Promise<void> {
  const clock = basePushClock;
  const endsAt = clock.now() + budgetMs;
  for (let attempt = 1; ; attempt += 1) {
    const left = endsAt - clock.now();
    try {
      await authGitPush(project, repoPath, args, Math.min(BASE_PUSH_ATTEMPT_MS, Math.max(BASE_PUSH_MIN_ATTEMPT_MS, left)));
      return;
    } catch (error) {
      if (attempt >= BASE_PUSH_ATTEMPTS || !isTransientGitMirrorError(error)) throw error;
      const pause = Math.min(BASE_PUSH_RETRY_DELAY_MS, endsAt - clock.now() - BASE_PUSH_MIN_ATTEMPT_MS);
      if (pause < 0) throw error;
      if (!isPushRefusal(error)) attempts.earlierUnknown ??= error;
      await clock.sleep(pause);
    }
  }
}

/**
 * Move `baseRef` from `fromSha` to `toSha`, a descendant of it (a merge or a
 * revert): compare-and-set the mirror's ref, then push with a lease on
 * `fromSha`. The remote sees a fast-forward, so a protected branch still takes
 * it. A `toSha` that does not descend from `fromSha`, or a base that moved
 * meanwhile, in the mirror or on the remote, throws `HeadMovedError` and
 * nothing lands. A push that failed after the remote took the commit counts as
 * landed. A remote branch rule rejection rethrows as is. A push whose outcome
 * git cannot know (`settleFailedPush`) rethrows git's error, never
 * `HeadMovedError`.
 *
 * The push takes at most `pushBudgetMs` (`BASE_PUSH_BUDGET_MS` by default),
 * and the remote tip read after a failed push at most `BASE_PUSH_TIP_READ_MS`.
 * When a remote that hangs uses the budget up, the same rule decides: its tip
 * is `toSha`, so the move landed; otherwise the ref goes back and git's
 * timeout error rethrows (a transient git mirror error: a retryable 503).
 */
export async function moveBaseBranch(
  project: GitBackedProject,
  repoPath: string,
  baseRef: string,
  fromSha: string,
  toSha: string,
  options: { pushBudgetMs?: number } = {},
): Promise<void> {
  validateRef(baseRef);
  validateSha(fromSha);
  validateSha(toSha);
  // The lease checks only the remote's old tip: on its own, the push below
  // would replace the base with a commit that does not contain it and drop
  // the commits it replaced. Move only forward, checked here and not left to
  // the callers or to the remote's branch rules.
  const ancestry = await runGitCapture(
    ['merge-base', '--is-ancestor', fromSha, toSha],
    repoPath,
    project.gitAuthToken,
    undefined,
    hostFromRepoUrl(project.repoUrl),
    project.gitAuthHeaders,
  );
  // Every failure before the push below is known not to have landed.
  if (ancestry.exitCode === 1) {
    invalidateProjectMirror(project.projectId);
    throw knownNotLanded(new HeadMovedError(fromSha, toSha));
  }
  if (ancestry.exitCode !== 0) {
    throw knownNotLanded(
      new Error(`git merge-base --is-ancestor failed (exit ${ancestry.exitCode}): ${ancestry.stderr.trim().slice(0, 500)}`),
    );
  }
  try {
    await runGit(['update-ref', `refs/heads/${baseRef}`, toSha, fromSha], repoPath, false);
  } catch (error) {
    invalidateProjectMirror(project.projectId);
    // The mirror's compare-and-set lost: the base moved.
    if (isExpectedFileRevisionRace(error)) throw knownNotLanded(new HeadMovedError(fromSha, 'unknown'));
    throw knownNotLanded(error);
  }
  // `--no-thin`: see commit-writer.ts. A thin pack reads the previous version
  // of each file the move changes to delta against it.
  const pushArgs = ['push', '--no-thin', `--force-with-lease=refs/heads/${baseRef}:${fromSha}`, 'origin', `${toSha}:refs/heads/${baseRef}`];
  const attempts: { earlierUnknown?: unknown } = {};
  try {
    await pushWithinBudget(project, repoPath, pushArgs, options.pushBudgetMs ?? BASE_PUSH_BUDGET_MS, attempts);
  } catch (error) {
    invalidateProjectMirror(project.projectId);
    await settleFailedPush(project, repoPath, baseRef, fromSha, toSha, error, attempts.earlierUnknown);
  }
}

/** The errors of a base move git knows did not land (`pushKnownNotLanded`). */
const notLanded = new WeakSet<object>();

function knownNotLanded<T>(error: T): T {
  if (typeof error === 'object' && error !== null) notLanded.add(error);
  return error;
}

/**
 * True when git knows the base move behind `error` did not land and cannot
 * land later. Only `moveBaseBranch` says so: a failure before its push, or a
 * failed push that `settleFailedPush` judged known. Every other failure (a
 * timeout, a text no rule knows, a tip that is still the lease's, an unknown
 * tip, a tip that contains the move) may hide a push the remote took or will
 * still take.
 */
export function pushKnownNotLanded(error: unknown): boolean {
  return typeof error === 'object' && error !== null && notLanded.has(error);
}

/**
 * After a failed push: returns when the remote holds `toSha` (it landed),
 * else puts the mirror's ref back and throws.
 *
 * Every attempt pushed with a lease on `fromSha`. A remote tip that is not
 * `fromSha` and lacks the move ("closed") proves the move cannot land later:
 * the lease can no longer pass, and the move is not on the base. A tip that
 * is still `fromSha` proves nothing: the remote may still commit a pack it
 * received, and the lease passes. There only git's refusal of the last
 * attempt (`isPushRefusal`) proves it, and only when no earlier attempt had
 * an unknown outcome (`earlierUnknown`): that attempt may still land.
 *
 * | remote tip read after the failed push            | git refused the last attempt, no earlier unknown | any other failure |
 * |--------------------------------------------------|--------------------------------------------------|-------------------|
 * | `toSha`                                          | landed                                           | landed            |
 * | no branch (`null`)                               | known                                            | known             |
 * | not `fromSha`, the store shows it lacks the move | known                                            | known             |
 * | not `fromSha`, the store does not hold it        | known                                            | unknown           |
 * | not `fromSha`, contains the move                 | known                                            | unknown           |
 * | `fromSha`                                        | known                                            | unknown           |
 * | no answer                                        | known                                            | unknown           |
 *
 * Known: the error is tagged (`pushKnownNotLanded`). It is `HeadMovedError`
 * when the remote tip moved or git named a lease race (the merge checks
 * again), else git's own error; a branch rule's rejection always rethrows as
 * is. Unknown: the unknown-outcome git error rethrows (the earlier
 * attempt's, else this one), never `HeadMovedError`, so nothing merges the
 * head again and the stored move stays for the next merge of the request.
 * merge-push-outcome.test.ts runs every row. An accepted residual:
 * a base that returns to exactly `fromSha` after a closed read (ABA) lets a
 * pack the remote still holds land after all, with no move stored.
 */
async function settleFailedPush(
  project: GitBackedProject,
  repoPath: string,
  baseRef: string,
  fromSha: string,
  toSha: string,
  error: unknown,
  earlierUnknown: unknown,
): Promise<void> {
  const remoteTip = await readRemoteBranchTip(project, repoPath, baseRef, hostFromRepoUrl(project.repoUrl), BASE_PUSH_TIP_READ_MS).catch(
    () => undefined,
  );
  if (remoteTip === toSha) return;
  const closed = remoteTip !== undefined && remoteTip !== fromSha && (await tipLacks(project, repoPath, remoteTip, toSha));
  const known = closed || (earlierUnknown === undefined && isPushRefusal(error));
  await restoreRef(repoPath, baseRef, fromSha, toSha);
  if (!known) throw earlierUnknown ?? error;
  throw knownNotLanded(
    !isRemotePushPolicyRejection(error) && ((remoteTip !== undefined && remoteTip !== fromSha) || isExpectedFileRevisionRace(error))
      ? new HeadMovedError(fromSha, remoteTip ?? 'unknown')
      : error,
  );
}

/**
 * Does the remote tip `tip` lack `toSha`? True for a missing branch (`null`)
 * and for a tip the store holds that does not contain it. False when it
 * contains it, or when the store cannot say (it does not hold the tip).
 */
async function tipLacks(project: GitBackedProject, repoPath: string, tip: string | null, toSha: string): Promise<boolean> {
  if (tip === null) return true;
  const ancestry = await runGitCapture(
    ['merge-base', '--is-ancestor', toSha, tip],
    repoPath,
    project.gitAuthToken,
    undefined,
    hostFromRepoUrl(project.repoUrl),
    project.gitAuthHeaders,
  ).catch(() => null);
  return ancestry?.exitCode === 1;
}

/** Put the mirror's ref back on `fromSha` when the push did not land `toSha`. */
async function restoreRef(repoPath: string, baseRef: string, fromSha: string, toSha: string): Promise<void> {
  await runGit(['update-ref', `refs/heads/${baseRef}`, fromSha, toSha], repoPath, false).catch(() => {});
}

/**
 * Merge `headRef` into `baseRef` and push the result. Fast-forwards when the
 * topology allows it; otherwise creates a 3-way merge commit using
 * `git merge-tree --write-tree` + `git commit-tree` (no working tree required,
 * works against a bare mirror). Both decide on the two commits resolved once,
 * and both land through `moveBaseBranch`: a base that moved after it was read
 * throws `HeadMovedError` and nothing lands.
 *
 * Throws if there are conflicts; callers should call `previewMerge` first to
 * surface the conflict list in the UI.
 */
export async function mergeBranches(
  project: GitBackedProject,
  baseRef: string,
  headRef: string,
  options: MergeOptions = {},
): Promise<MergeResult> {
  validateRef(baseRef);
  validateRef(headRef);
  if (baseRef === headRef) throw new Error('Refusing to merge a branch into itself');

  const repoPath = await refreshMirror(project, true);

  const [baseShaBefore, headSha] = await Promise.all([
    resolveBranchTip(project, baseRef),
    resolveBranchTip(project, headRef),
  ]);

  if (options.expectedHeadSha && options.expectedHeadSha !== headSha) {
    throw new HeadMovedError(options.expectedHeadSha, headSha);
  }
  if (options.expectedBaseSha && options.expectedBaseSha !== baseShaBefore) {
    throw new HeadMovedError(options.expectedBaseSha, baseShaBefore);
  }
  if (baseShaBefore === headSha) {
    throw new Error('Branches already point at the same commit');
  }
  // The merge base of the commits resolved above, never of the refs again: a
  // head ref that moved between two reads would decide a fast-forward for a
  // commit that does not contain the base.
  const mergeBase = await mergeBaseOfCommits(repoPath, baseShaBefore, headSha);
  // A workspace served from its config volume refuses a merge into its default
  // branch that changes a config path (409 `served_from_config_volume`). The
  // change set is read only then: flag off costs no git call.
  // Dynamic import: `projects/lib` imports this module.
  const { assertNoServedConfigPaths, volumeServedWriteRule } = await import('../lib/config-volume-head');
  const rule = await volumeServedWriteRule(project, baseRef);
  if (rule) assertNoServedConfigPaths(rule, await mergedPaths(repoPath, mergeBase, headSha));

  // Fast-forward: just advance base to head and push.
  if (mergeBase === baseShaBefore) {
    await options.beforeMove?.({ commitSha: headSha, baseShaBefore, headSha, fastForward: true });
    await moveBaseBranch(project, repoPath, baseRef, baseShaBefore, headSha, { pushBudgetMs: options.pushBudgetMs });
    return {
      merge_commit_sha: headSha,
      fast_forward: true,
      base_sha_before: baseShaBefore,
      base_sha_after: headSha,
    };
  }

  // 3-way merge.
  await ensureMergeObjects(repoPath, mergeBase, baseShaBefore, headSha);
  // The commits resolved above, never the refs again: a fetch between the two
  // reads would merge a tree the caller did not check.
  const mergeTreeResult = await runMergeTree(project, repoPath, baseShaBefore, headSha);
  if (mergeTreeResult.exitCode !== 0) {
    throw new MergeConflictError(parseMergeTreeConflictPaths(mergeTreeResult.stdout));
  }
  const treeSha = mergeTreeResult.stdout.split('\n')[0]?.trim();
  if (!treeSha || !/^[0-9a-f]{40}$/.test(treeSha)) {
    throw new Error('merge-tree did not return a valid tree SHA');
  }

  const message = options.message || `Merge branch '${headRef}' into '${baseRef}'`;
  const authorName = options.authorName || 'Kortix';
  const authorEmail = options.authorEmail || 'noreply@kortix.ai';

  const commitResult = await runGit(
    ['commit-tree', treeSha, '-p', baseShaBefore, '-p', headSha, '-m', message],
    repoPath,
    false,
    null,
    {
      GIT_AUTHOR_NAME: authorName,
      GIT_AUTHOR_EMAIL: authorEmail,
      GIT_COMMITTER_NAME: authorName,
      GIT_COMMITTER_EMAIL: authorEmail,
    },
  );
  const mergeCommitSha = commitResult.stdout.trim();
  if (!/^[0-9a-f]{40}$/.test(mergeCommitSha)) {
    throw new Error('commit-tree did not return a valid commit SHA');
  }

  await options.beforeMove?.({ commitSha: mergeCommitSha, baseShaBefore, headSha, fastForward: false });
  await moveBaseBranch(project, repoPath, baseRef, baseShaBefore, mergeCommitSha, { pushBudgetMs: options.pushBudgetMs });

  return {
    merge_commit_sha: mergeCommitSha,
    fast_forward: false,
    base_sha_before: baseShaBefore,
    base_sha_after: mergeCommitSha,
  };
}
