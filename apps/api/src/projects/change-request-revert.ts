/**
 * Revert one merged change request (Config Volume P1.6): one new commit on its
 * base branch whose tree takes back exactly what the request's merge brought
 * in, on top of the base as it is now, so later commits stay. A fast-forward
 * merge and a merge commit revert the same way (git/revert.ts).
 *
 * The revert commit gets the checks a merge of that inverse change gets
 * (`checkChange` in change-request-merge.ts): the section permissions, the
 * grant ceiling, the secret check (a revert can bring back a key the merge
 * removed) and the manifest, plus the config volume write rule. When only the
 * base moves meanwhile, the push with a lease loses and the revert is built
 * and checked again, as a merge is (`CR_MERGE_ATTEMPTS`).
 *
 * The request keeps `status: 'merged'` and gains its revert record; so does
 * every request the same merge carried. After the commit lands this runs what
 * a moved base branch runs (`afterBaseBranchMoved`), never what only a merge
 * runs: no `change_request.merged` trigger, no goal wake.
 *
 * Each revert commit is added to the merge's rows before its push
 * (`recordRevertPending`). When a push lands and the record write after it
 * fails, the next revert builds nothing, finds that stored commit on the base,
 * records it then, and answers 409 `CR_ALREADY_REVERTED`. Two reverts at once
 * each add their own commit, so the one that landed is never lost. A commit message
 * never decides that a revert landed: anyone who can push can write one.
 *
 * The route (`routes/change-request-actions.ts`) owns what it owns for a
 * merge: `project.gitops.merge`, the agent scope, the self-merge rule, and a
 * request that is not merged or already reverted.
 */
import type { changeRequests } from '@kortix/db';
import type { ChangeRequest } from '@kortix/api-contract';
import type { SQL } from 'drizzle-orm';
import { PROJECT_ACTIONS } from '../iam/actions';
import { logger } from '../lib/logger';
import { rethrowDatabaseError } from '../shared/database-errors';
// Their own modules, not the `./git` barrel: several route suites replace the
// barrel wholesale with `mock.module`.
import { classifyCommits, type MergeClassification } from './change-request-governance';
import { HeadMovedError, moveBaseBranch } from './git/merge';
import { invalidateProjectMirror, isRemotePushPolicyRejection, isTransientGitMirrorError, refreshMirror, runGit } from './git/mirror';
import { buildRevertCommit, commitOnTip, mergeOfOwnHead, revertedPaths, type MergeRecord } from './git/revert';
import {
  afterBaseBranchMoved,
  checkChange,
  CR_MERGE_ATTEMPTS,
  CR_MERGE_RETRY_WINDOW_MS,
  landPushBudgetMs,
  refuse,
  secretCheckRecord,
  type MergeCaller,
  type MergeRefusal,
} from './change-request-merge';
import {
  changeRequestsOfMerge,
  getCrById,
  recordChangeRequestRevert,
  recordRevertPending,
  refsVisibleTo,
  revertPendingCommitsOf,
  serializeChangeRequest,
  type ChangeRequestRef,
  type MergeKey,
} from './change-requests';
import { ConfigServedFromVolumeError } from './manifest-io';
import { assertNoServedConfigPaths, volumeServedWriteRule } from './lib/config-volume-head';
import { withProjectGitAuth } from './lib/git';
import type { ProjectRow } from './lib/serializers';
import { recordServerBranchMove } from './lib/session-foreign-push';

type ChangeRequestRow = typeof changeRequests.$inferSelect;
type ProjectForGit = Awaited<ReturnType<typeof withProjectGitAuth>>;

export interface RevertChangeRequestInput {
  /** Who reverts, as the request authenticated it. The same as a merge's caller. */
  caller: MergeCaller;
  project: ProjectRow;
  /** The row, read and found `merged` and not reverted by the caller. */
  cr: ChangeRequestRow;
  /** A person reverts past the secret check, as on a merge. Ignored for anything but a person. */
  allowSecrets?: boolean;
  /** Stored as `reverted_by`. */
  revertedBy: string;
  /**
   * The caller's read filter (`ProjectReadView.where`): `also_reverted` and
   * the carrier of `CR_REVERT_CARRIED` name only requests it allows. Every
   * request the merge carried still gets the revert record. Undefined: the
   * full view. Required, so a new caller states what its answer may name.
   */
  visibleTo: SQL | undefined;
}

export interface RevertSuccessBody {
  change_request: ChangeRequest;
  revert: {
    /** The new commit on the base branch. */
    commit_sha: string;
    /** The merge commit it takes back. */
    merge_commit_sha: string;
    base_sha_before: string;
    base_sha_after: string;
  };
  /**
   * The other requests the same merge carried that the caller may read: the
   * revert undid them too, and each has the record.
   */
  also_reverted: ChangeRequestRef[];
}

/** A refusal, as a merge answers it. `audit` goes to the request's audit row when set. */
export type RevertRefusal = MergeRefusal & { audit?: Record<string, unknown> };

export type RevertChangeRequestResult =
  | {
      ok: true;
      body: RevertSuccessBody;
      row: ChangeRequestRow;
      /** For the request's audit row: both commits, the other requests, the secret check's record. */
      audit: Record<string, unknown>;
    }
  | RevertRefusal;

/** A revert ready to land: built and checked against `tipSha`. */
interface CheckedRevert {
  repoPath: string;
  tipSha: string;
  commitSha: string;
  change: MergeClassification;
}

/** The merge the row recorded; null when it recorded none to revert. */
function mergeRecordOf(cr: ChangeRequestRow): MergeRecord | null {
  if (!cr.mergeCommitSha || !cr.baseCommitSha || !cr.headCommitSha) return null;
  return { baseBefore: cr.baseCommitSha, mergeCommit: cr.mergeCommitSha, head: cr.headCommitSha };
}

/** 409 `CR_ALREADY_REVERTED` for a row that records its revert. */
export function alreadyRevertedRefusal(cr: ChangeRequestRow): MergeRefusal {
  const by = cr.revertCommitSha ? ` by commit ${cr.revertCommitSha.slice(0, 12)}` : '';
  return refuse(409, 'CR_ALREADY_REVERTED', {
    error: `Change request #${cr.number} is already reverted${by}. Nothing was reverted.`,
    code: 'CR_ALREADY_REVERTED',
  });
}

/** Revert `input.cr` on its base branch as `input.caller`. */
export async function revertChangeRequest(input: RevertChangeRequestInput): Promise<RevertChangeRequestResult> {
  const { cr } = input;
  const projectId = input.project.projectId;
  const record = mergeRecordOf(cr);
  if (!record) {
    return refuse(409, 'CR_REVERT_UNAVAILABLE', {
      error: `Change request #${cr.number} has no recorded merge to revert. Nothing was reverted.`,
      code: 'CR_REVERT_UNAVAILABLE',
    });
  }
  const merge: MergeKey = { projectId, baseRef: cr.baseRef, mergeCommitSha: record.mergeCommit, baseCommitSha: record.baseBefore };
  const projectForGit = await withProjectGitAuth(input.project);
  const landed = await landRevert(input, projectForGit, record, merge);
  if (!('commitSha' in landed)) return landed;

  // The base branch moved. When it is a session's own branch, the move is
  // recorded before anyone reads that session's next check.
  await recordServerBranchMove({
    project: input.project,
    branch: cr.baseRef,
    moverSessionId: input.caller.sessionId ?? null,
    oldSha: landed.tipSha,
    newSha: landed.commitSha,
  });
  // One write for the merge: this request and every request it carried.
  const rows = await recordChangeRequestRevert(merge, { revertCommitSha: landed.commitSha, revertedBy: input.revertedBy });
  let row = rows.find((candidate) => candidate.crId === cr.crId);
  if (!row) {
    // Only when the row changed between the route's read and this write.
    // The commit landed, and git is the truth: answer with the row as it is.
    logger.warn('[cr-revert] the revert landed but its record was not written', { projectId, cr: cr.number });
    row = (await getCrById(cr.crId, projectId)) ?? cr;
  }
  // The audit row records every request the revert undid; the answer names
  // only those the caller may read.
  const alsoReverted = rows.filter((other) => other.crId !== cr.crId).map((other) => ({ cr_id: other.crId, number: other.number }));
  const served = await refsVisibleTo(projectId, alsoReverted, input.visibleTo).catch((error: unknown) => {
    // The revert is durable: a failed read names none.
    logger.warn('[cr-revert] could not filter the carried requests by the caller\'s read view', {
      projectId,
      error: error instanceof Error ? error.name : typeof error,
    });
    return [] as ChangeRequestRef[];
  });

  invalidateProjectMirror(projectId);
  afterBaseBranchMoved(input.project, projectForGit, { baseRef: cr.baseRef, commitSha: landed.commitSha, operation: 'revert' });
  const secrets = secretCheckRecord(
    { by: input.revertedBy, projectId, crNumber: cr.number, operation: 'revert' },
    landed.change,
    new Date().toISOString(),
  );
  return {
    ok: true,
    row,
    body: {
      change_request: serializeChangeRequest(row),
      revert: {
        commit_sha: landed.commitSha,
        merge_commit_sha: record.mergeCommit,
        base_sha_before: landed.tipSha,
        base_sha_after: landed.commitSha,
      },
      also_reverted: served,
    },
    audit: {
      merge_commit_sha: record.mergeCommit,
      revert_commit_sha: landed.commitSha,
      ...(alsoReverted.length > 0 ? { also_reverted: alsoReverted } : {}),
      ...secrets,
    },
  };
}

/**
 * Build, check and land the revert, again while only the base moves: the push
 * with a lease loses to any other move of the base, and the next attempt
 * reads the new tip.
 */
async function landRevert(
  input: RevertChangeRequestInput,
  projectForGit: ProjectForGit,
  record: MergeRecord,
  merge: MergeKey,
): Promise<CheckedRevert | RevertRefusal> {
  const { cr } = input;
  const startedAt = Date.now();
  for (let attempt = 1; ; attempt += 1) {
    const checked = await checkRevertAttempt(input, projectForGit, record, merge);
    if (!('commitSha' in checked)) return checked;
    // Before the push: when it lands and the record write after it fails, the
    // next revert finds this commit on the base (`checkRevertAttempt`). A
    // failed write throws, and nothing is pushed.
    await recordRevertPending(merge, checked.commitSha);
    try {
      await moveBaseBranch(projectForGit, checked.repoPath, cr.baseRef, checked.tipSha, checked.commitSha, {
        pushBudgetMs: landPushBudgetMs(startedAt),
      });
      return checked;
    } catch (error) {
      if (error instanceof HeadMovedError) {
        if (attempt < CR_MERGE_ATTEMPTS && Date.now() - startedAt < CR_MERGE_RETRY_WINDOW_MS) {
          logger.info('[cr-revert] the base branch moved during the check; checking again', { cr: cr.number, attempt });
          continue;
        }
        return refuse(409, 'CR_HEAD_MOVED', {
          error: `Branch "${cr.baseRef}" moved while the revert was checked. Nothing was reverted. Retry the revert.`,
          code: 'CR_HEAD_MOVED',
        });
      }
      // A branch rule on the remote, or a mirror that is down for a moment:
      // the global error handler answers each with its own code.
      if (isRemotePushPolicyRejection(error) || isTransientGitMirrorError(error)) throw error;
      rethrowDatabaseError(error);
      // A git failure's message can name the remote URL: answer a fixed sentence.
      logger.warn('[cr-revert] the revert failed in git', { cr: cr.number, error: error instanceof Error ? error.name : typeof error });
      return refuse(409, 'CR_REVERT_FAILED', { error: 'The revert failed in git. Nothing was reverted.', code: 'CR_REVERT_FAILED' });
    }
  }
}

/** One attempt: read the base tip, build the revert commit on it, and run every check. */
async function checkRevertAttempt(
  input: RevertChangeRequestInput,
  projectForGit: ProjectForGit,
  record: MergeRecord,
  merge: MergeKey,
): Promise<CheckedRevert | RevertRefusal> {
  const { cr } = input;
  // One ls-remote when the base has not moved; a fetch when it has.
  const repoPath = await refreshMirror(projectForGit, true, { freshRef: cr.baseRef });
  const tipSha = (await runGit(['rev-parse', '--verify', `refs/heads/${cr.baseRef}^{commit}`], repoPath, false)).stdout.trim();
  if (!(await commitOnTip(repoPath, record.mergeCommit, tipSha))) {
    return refuse(409, 'CR_REVERT_NOT_ON_BASE', {
      error: `The merge of change request #${cr.number} is no longer on branch "${cr.baseRef}". Nothing was reverted.`,
      code: 'CR_REVERT_NOT_ON_BASE',
    });
  }
  if (!(await mergeOfOwnHead(repoPath, record))) return carriedOrUnavailable(cr, repoPath, record, merge, input.visibleTo);

  const built = await buildRevertCommit(projectForGit, repoPath, { tipSha, record, message: revertMessage(cr, record) });
  if (built.kind === 'conflict') {
    return refuse(409, 'CR_REVERT_CONFLICT', {
      error:
        `Later commits on branch "${cr.baseRef}" changed the files in \`conflicts\` after change request #${cr.number} merged. ` +
        'Nothing was reverted. Undo those files with a new change request.',
      code: 'CR_REVERT_CONFLICT',
      conflicts: built.conflicts,
    });
  }
  if (built.kind === 'empty') {
    // A revert that raced this one recorded itself meanwhile.
    const now = await getCrById(cr.crId, input.project.projectId);
    if (now?.revertCommitSha) return alreadyRevertedRefusal(now);
    // A commit a revert built and stored before its push is on the base: the
    // push landed, and the record write after it failed. Every stored commit
    // is read: two reverts at once each stored one, and only one landed.
    for (const pending of now ? revertPendingCommitsOf(now) : []) {
      if (await commitOnTip(repoPath, pending, tipSha)) {
        return recordLandedRevert(input, projectForGit, merge, { revertCommitSha: pending, tipSha });
      }
    }
    return refuse(409, 'CR_REVERT_EMPTY', {
      error: `Branch "${cr.baseRef}" no longer holds any change of change request #${cr.number}. Nothing was reverted.`,
      code: 'CR_REVERT_EMPTY',
    });
  }

  let change: MergeClassification;
  try {
    change = await classifyCommits(projectForGit, repoPath, { baseRef: cr.baseRef, baseSha: tipSha, headSha: built.commitSha });
  } catch (err) {
    // The error's name and code only: a manifest parse error quotes the line
    // it failed on, and that line can hold a key.
    logger.warn('[cr-revert] could not read the revert to classify it; refusing it', {
      cr: cr.number,
      error: err instanceof Error ? err.name : typeof err,
      code: (err as { code?: unknown } | null)?.code ?? null,
    });
    return {
      ...refuse(503, 'CR_GOVERNANCE_UNVERIFIED', {
        error: `Could not read the revert of change request #${cr.number} to check what it changes. Nothing was reverted. Retry it.`,
        code: 'CR_GOVERNANCE_UNVERIFIED',
        action: PROJECT_ACTIONS.PROJECT_GITOPS_MERGE,
      }),
      headers: { 'Retry-After': '5' },
    };
  }
  const refused = await checkChange(
    { caller: input.caller, project: input.project, cr, mode: 'manual', allowSecrets: input.allowSecrets, operation: 'revert' },
    projectForGit,
    change,
  );
  if (refused) return refused;

  // A workspace served from its config volume refuses a change of a config
  // path on its default branch, as it refuses that merge.
  try {
    const rule = await volumeServedWriteRule(projectForGit, cr.baseRef);
    if (rule) assertNoServedConfigPaths(rule, await revertedPaths(repoPath, tipSha, built.commitSha));
  } catch (error) {
    if (!(error instanceof ConfigServedFromVolumeError)) throw error;
    // The first five refused paths, as the message names them.
    return refuse(409, error.code, { error: error.message, code: error.code, paths: error.paths.slice(0, 5) });
  }
  return { repoPath, tipSha, commitSha: built.commitSha, change };
}

/**
 * The revert commit's message: one subject line, then the line that names the
 * merge it takes back, for people who read the history. Any project writer can
 * edit an open request's title, so the title is one bounded line: it cannot add
 * a line to the message.
 */
function revertMessage(cr: ChangeRequestRow, record: MergeRecord): string {
  const title = cr.title.replace(/\s+/g, ' ').trim().slice(0, 120);
  return `Revert CR #${cr.number}: ${title}\n\nThis reverts merge ${record.mergeCommit} of change request #${cr.number}.`;
}

/**
 * The revert commit this service built and stored before its push is on the
 * base, but its record was never written: the write failed after the push, or
 * the push failed after the remote took it. Write the record now, run what a
 * moved base runs (it never ran for that commit; it reads the base as it is
 * now), and answer as for a recorded revert, with an audit row that names the
 * commit. The commit names no person: the caller is recorded.
 */
async function recordLandedRevert(
  input: RevertChangeRequestInput,
  projectForGit: ProjectForGit,
  merge: MergeKey,
  landed: { revertCommitSha: string; tipSha: string },
): Promise<RevertRefusal> {
  const { cr } = input;
  const rows = await recordChangeRequestRevert(merge, { revertCommitSha: landed.revertCommitSha, revertedBy: input.revertedBy });
  // Empty: another request recorded it first, and ran the rest.
  if (rows.length > 0) {
    logger.warn('[cr-revert] recorded a revert that landed without its record', { projectId: input.project.projectId, cr: cr.number });
    afterBaseBranchMoved(input.project, projectForGit, { baseRef: cr.baseRef, commitSha: landed.tipSha, operation: 'revert' });
  }
  const row = rows.find((candidate) => candidate.crId === cr.crId) ?? (await getCrById(cr.crId, input.project.projectId));
  const revertCommitSha = row?.revertCommitSha ?? landed.revertCommitSha;
  return {
    ...alreadyRevertedRefusal({ ...cr, revertCommitSha }),
    audit: { revert_commit_sha: revertCommitSha, merge_commit_sha: merge.mergeCommitSha, late_record: true },
  };
}

/**
 * The record names a merge that did not land this request's own head: another
 * request's merge carried it (KRTX-3371). Its revert is that request's revert,
 * which undoes every request the merge carried: refused here. The refusal
 * names that request only when the caller may read it (`visibleTo`).
 */
async function carriedOrUnavailable(
  cr: ChangeRequestRow,
  repoPath: string,
  record: MergeRecord,
  merge: MergeKey,
  visibleTo: SQL | undefined,
): Promise<MergeRefusal> {
  for (const other of await changeRequestsOfMerge(merge)) {
    if (other.crId === cr.crId || !other.headCommitSha) continue;
    if (!(await mergeOfOwnHead(repoPath, { ...record, head: other.headCommitSha }))) continue;
    const carrier = { cr_id: other.crId, number: other.number };
    // A failed read names no request: the refusal stays the 409, never a 500.
    const visible = await refsVisibleTo(merge.projectId, [carrier], visibleTo).catch((error: unknown) => {
      logger.warn('[cr-revert] could not read whether the caller may read the carrying request', {
        projectId: merge.projectId,
        error: error instanceof Error ? error.name : typeof error,
      });
      return [] as ChangeRequestRef[];
    });
    if (visible.length === 0) {
      return refuse(409, 'CR_REVERT_CARRIED', {
        error:
          `Change request #${cr.number} landed through the merge of another change request. ` +
          'Nothing was reverted. Reverting that request undoes every change request its merge carried.',
        code: 'CR_REVERT_CARRIED',
      });
    }
    return refuse(409, 'CR_REVERT_CARRIED', {
      error:
        `Change request #${cr.number} landed through the merge of change request #${other.number}. ` +
        `Nothing was reverted. Revert #${other.number}: it undoes every change request that merge carried.`,
      code: 'CR_REVERT_CARRIED',
      carried_by: carrier,
    });
  }
  return refuse(409, 'CR_REVERT_UNAVAILABLE', {
    error: `The merge recorded on change request #${cr.number} does not match the history of branch "${cr.baseRef}". Nothing was reverted.`,
    code: 'CR_REVERT_UNAVAILABLE',
  });
}
