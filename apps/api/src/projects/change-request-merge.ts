/**
 * Merge one change request: every check that reads the change, the git merge,
 * the row write and what follows a merge. The merge route
 * (`routes/change-request-actions.ts`) and auto-merge
 * (`change-request-automerge.ts`) both call `mergeChangeRequest`, so the two
 * cannot run different checks.
 *
 * A refusal is a result with an HTTP status and a body, never a thrown error,
 * so auto-merge can record it and the route can answer it. A permission
 * denial carries `rethrow`: the route throws it and the global error handler
 * answers it exactly as before.
 *
 * The caller owns what only it knows: the route asserts `project.gitops.merge`,
 * the agent scope and the self-merge rule; auto-merge asserts
 * `project.config.automerge`. Both read the row and refuse one that is not open.
 */
import type { AgentGrant, changeRequests } from '@kortix/db';
import type { ChangeRequest } from '@kortix/api-contract';
import type { SQL } from 'drizzle-orm';
import { HTTPException } from 'hono/http-exception';
import { PROJECT_ACTIONS } from '../iam/actions';
import type { Actor } from '../iam/actor';
import { authorize } from '../iam/authorize';
import { buildDenialError } from '../iam/denial-message';
import { assertNoGrantEscalationBy } from '../iam/agent-grant-ceiling';
import { actsAsFullIdentity } from '../iam/person-credential';
import { logger } from '../lib/logger';
import { boundedIssues } from '../openapi';
import { kickProjectTemplatePrebuilds } from '../snapshots/builder';
import { kickPiPackageBundle } from '../pi-packages/bundle';
import { enqueueProjectSnapshot } from '../git-proxy/project-snapshot';
import { rethrowDatabaseError } from '../shared/database-errors';
import { secretMergeRefusal } from './change-request-policy';
// Its own module, not the `./git` barrel: several route suites replace the
// barrel wholesale with `mock.module`.
import { classifyMerge, type MergeClassification } from './change-request-governance';
import { grantNewlyHolds } from './agents/automerge-grant';
import {
  markChangeRequestsLanded,
  clearMergePending,
  laterHeadNotMergedRecord,
  mergePendingOf,
  recordChangeRequestMerge,
  recordMergePending,
  refsVisibleTo,
  serializeChangeRequest,
  type ChangeRequestRef,
  type LandedChangeRequest,
  type MergePending,
} from './change-requests';
import { ConfigServedFromVolumeError } from './manifest-io';
import { resolveManifestPiPackageLists } from './lib/compile-agent-config';
import { wakeGoalForMergedChangeRequest } from './lib/goal-wake';
import { CR_AUTOMERGE_FOREIGN_PUSH, foreignPushReason, recordServerBranchMove } from './lib/session-foreign-push';
import { withProjectGitAuth } from './lib/git';
import type { ProjectRow } from './lib/serializers';
import {
  HeadMovedError,
  headRefsLandedIn,
  invalidateProjectMirror,
  MergeConflictError,
  mergeBranches,
  readManifestFromRepo,
} from './git';
import { pushKnownNotLanded } from './git/merge';
import type { MergeResult } from './git/types';
import {
  existingProjectMirrorPath,
  GIT_MIRROR_RETRY_AFTER_S,
  GIT_MIRROR_UNAVAILABLE_BODY,
  GIT_MIRROR_UNAVAILABLE_CODE,
  isGitOperationError,
  isTransientGitMirrorError,
  refreshMirror,
  runGit,
} from './git/mirror';
import { commitOnTip } from './git/revert';

type ChangeRequestRow = typeof changeRequests.$inferSelect;

/** Checks and merges one request runs when only its base branch moves meanwhile. A revert runs as many. */
export const CR_MERGE_ATTEMPTS = 3;
/** No new attempt starts this late: the API answers every request within 25 s. */
export const CR_MERGE_RETRY_WINDOW_MS = 12_000;
/**
 * Every push of a merge or a revert ends this long after the first check
 * started, a hanging remote included (`moveBaseBranch`). With the remote tip
 * read after it (`BASE_PUSH_TIP_READ_MS`, 3 s), the route answers within
 * 21 s of that start: before its 25 s request deadline.
 */
export const CR_LAND_WINDOW_MS = 18_000;

/** What a push that starts now may take: the time `CR_LAND_WINDOW_MS` leaves since `startedAt`. */
export function landPushBudgetMs(startedAt: number, now = Date.now()): number {
  return Math.max(0, startedAt + CR_LAND_WINDOW_MS - now);
}

/** Who merges, as the request authenticated it. */
export interface MergeCaller {
  actor: Actor;
  /** `c.get('authType')`: decides whether the caller is the person (secret override). */
  authType?: string;
  /** A project session token (`isProjectSessionPrincipal`). */
  isSessionPrincipal: boolean;
  /** The agent grant the auth middleware read (`getAgentGrant`). */
  agentGrant: AgentGrant | null;
  /**
   * The Kortix session that merges (`callerKortixSessionId`); null or absent
   * for a person outside a session. A merge into this session's own branch is
   * recorded as its own move (lib/session-foreign-push.ts).
   */
  sessionId?: string | null;
}

export interface MergeChangeRequestInput {
  caller: MergeCaller;
  project: ProjectRow;
  /** The row, read and found `open` by the caller. */
  cr: ChangeRequestRow;
  /** The merge commit message; default `Merge CR #<n>: <title>`. */
  message?: string | null;
  /** A person merges past the secret check. Ignored for anything but a person. */
  allowSecrets?: boolean;
  /**
   * `auto`: no person clicked merge. The secret check has no override, and the
   * merge records `metadata.auto_merge` (`autoMergeRecord`).
   */
  mode: 'manual' | 'auto';
  /** Stored as `merged_by`: the person, or the agent for an automatic merge. */
  mergedBy: string;
  /** Merged into the row's metadata with the merge (auto-merge's record). */
  metadataPatch?: Record<string, unknown>;
  /**
   * Auto-merge: the head this check is for. It merges only when the branch tip
   * is exactly this commit. When the mirror shows another tip, it is refreshed
   * once; a tip still different refuses: `CR_HEAD_MOVED` when it contains the
   * commit (a later push wrote it, and that push has its own run),
   * `CR_HEAD_NOT_PUSHED` when it does not. When git cannot say whether the tip
   * contains it, the change counts as unread: `CR_GOVERNANCE_UNVERIFIED`.
   * Absent for a person's merge, which checks the tip as it is.
   */
  expectedHeadSha?: string | null;
  /**
   * Auto-merge: the tip the origin session's own latest push through Kortix
   * recorded on its branch; null when none is recorded. Once the branch tip is
   * the head this check is for, any head but this commit refuses
   * `CR_AUTOMERGE_FOREIGN_PUSH`: nobody vouches for it. Absent for a person's
   * merge.
   */
  ownPushedTip?: string | null;
  /**
   * Read when the merge lands: false skips the origin session's merge notice
   * (the create response already says `merged`). Default: notify.
   */
  notifyOriginSession?: () => boolean;
  /**
   * A merge by a session-bound caller, manual or automatic: the sessions it
   * may send the merge notice to (`sessionTokenNoticeFilter`). A session it
   * refuses gets no notice. Absent: no caller filter (a person outside a
   * session). Every notice also passes the creator test in
   * `emitChangeRequestsMerged`.
   */
  mayNotifySession?: (sessionId: string) => Promise<boolean>;
  /**
   * The caller's read filter (`ProjectReadView.where`): `also_merged` names
   * only the carried requests it allows. Every carried request is still
   * marked merged. Undefined: the full view. Required, so a new caller states
   * what its answer may name.
   */
  visibleTo: SQL | undefined;
}

export interface MergeSuccessBody {
  change_request: ChangeRequest;
  merge: MergeResult;
  also_merged: ChangeRequestRef[];
}

export interface MergeRefusal {
  ok: false;
  status: 403 | 409 | 422 | 502 | 503;
  /** A stable code; the denial's own code for a thrown permission denial. */
  code: string;
  /** The response body, exactly as the merge route answers it. */
  body: Record<string, unknown>;
  headers?: Record<string, string>;
  /** Throw this instead of answering `body`: the global error handler answers it. */
  rethrow?: unknown;
  /** The head commit the checks read; absent when the change could not be read. */
  headSha?: string;
}

export type MergeChangeRequestResult = { ok: true; body: MergeSuccessBody; row: ChangeRequestRow } | MergeRefusal;

/**
 * What `checkChange` reads: who changes the base branch, which request, and
 * how. `MergeChangeRequestInput` is one; the revert
 * (change-request-revert.ts) builds one for its inverse change.
 */
export interface ChangeCheckInput {
  caller: MergeCaller;
  project: Pick<ProjectRow, 'projectId'>;
  cr: Pick<ChangeRequestRow, 'number' | 'baseRef'>;
  mode: 'manual' | 'auto';
  allowSecrets?: boolean;
  /** The words of a refusal. Default `merge`. */
  operation?: 'merge' | 'revert';
}

export function refuse(status: MergeRefusal['status'], code: string, body: Record<string, unknown>): MergeRefusal {
  return { ok: false, status, code, body };
}

/**
 * A permission denial as a refusal: the route rethrows `error` (the global
 * error handler answers it exactly as an inline assert did); auto-merge records
 * `code`, the denial's reason. The denial's response body is never read here:
 * its stream is read once, by the error handler.
 */
function denialRefusal(error: HTTPException, code: string, action: string | null): MergeRefusal {
  return {
    ok: false,
    status: 403,
    code,
    body: { error: error.message, code, ...(action ? { action } : {}) },
    rethrow: error,
  };
}

/**
 * The would-be-merged manifest must validate; null when it does or when there
 * is none. The create checks of an agent's request (change-request-lifecycle.ts)
 * run it too.
 */
export async function manifestRefusal(
  project: Awaited<ReturnType<typeof withProjectGitAuth>>,
  change: Pick<MergeClassification, 'manifestRef'>,
  operation: 'merge' | 'revert' = 'merge',
): Promise<MergeRefusal | null> {
  // Read from what the merge makes authoritative, preferring kortix.yaml over
  // kortix.yml. A head without a manifest still merges. The same validator
  // runs in the CLI's `kortix ship` pre-flight.
  const blocked = `Manifest validation failed — ${operation} blocked.`;
  try {
    const { validateManifest, manifestCandidatePaths, ManifestImportError } = await import('@kortix/manifest-schema');
    // `found.content` is the MERGED document when the head declares `imports:`,
    // so the gate validates what the platform will actually run. A broken
    // import (missing file, duplicate name, cycle) blocks the merge with the
    // same 422 a schema violation gets.
    // git-only: the manifest this git merge lands (a commit sha); a served workspace refuses a merge that changes config.
    const found = await readManifestFromRepo(project, manifestCandidatePaths(project.manifestPath), change.manifestRef).catch(
      (err: unknown) => {
        if (err instanceof ManifestImportError) return { importError: err.message } as const;
        throw err;
      },
    );
    if (found && 'importError' in found) {
      return refuse(422, 'MANIFEST_INVALID', {
        error: blocked,
        code: 'MANIFEST_INVALID',
        ...boundedIssues([{ path: 'imports', message: found.importError, severity: 'error' }]),
      });
    }
    if (found && found.content.trim()) {
      // The root text carries line numbers; a merged `imports:` document has none to give.
      const verdict = validateManifest(found.imports ? found.imports.raw : found.content);
      if (!verdict.valid) {
        return refuse(422, 'MANIFEST_INVALID', {
          error: blocked,
          code: 'MANIFEST_INVALID',
          ...boundedIssues(verdict.issues),
        });
      }
    }
    return null;
  } catch (err) {
    // A manifest absent on this branch (404 in the mirror) is fine; anything
    // else is a 502 so the person knows something else is broken.
    const msg = err instanceof Error ? err.message : String(err);
    if (/(not found|enoent|404)/i.test(msg)) return null;
    const source = operation === 'revert' ? 'the revert commit' : 'head branch';
    return refuse(502, 'MANIFEST_UNREADABLE', { error: `Failed to read the manifest from ${source}: ${msg}` });
  }
}

/**
 * Every check that reads what the change does, for one attempt's head and base
 * commits: the classification, the per-section permissions, the grant
 * ceiling, the secret check and the manifest.
 */
async function checkAttempt(
  input: MergeChangeRequestInput,
  projectForGit: Awaited<ReturnType<typeof withProjectGitAuth>>,
): Promise<{ change: MergeClassification } | MergeRefusal> {
  const { cr, caller } = input;
  const projectId = input.project.projectId;
  let change: MergeClassification;
  /** Auto-merge: the tip is not the head this check is for. */
  let otherTip = false;
  /** Auto-merge: that other tip contains the head (a later push wrote it). */
  let tipContainsHead = false;
  try {
    change = await classifyMerge(projectForGit, cr);
    // Auto-merge checks the head it was started for: a mirror that has not
    // seen it yet is refreshed once.
    if (input.expectedHeadSha && change.headSha !== input.expectedHeadSha) {
      invalidateProjectMirror(projectId);
      change = await classifyMerge(projectForGit, cr);
    }
    // Inside this try: git failing to answer is a failure to read the change,
    // not "the commit is not on the branch".
    if (input.expectedHeadSha && change.headSha !== input.expectedHeadSha) {
      otherTip = true;
      tipContainsHead = await tipContains(projectForGit, input.expectedHeadSha, change.headSha);
    }
  } catch (err) {
    // The error's name and code only: a manifest parse error quotes the line
    // it failed on, and that line can hold a key.
    logger.warn('[cr-merge] could not read the change to classify the merge; refusing it', {
      cr: cr.number,
      error: err instanceof Error ? err.name : typeof err,
      code: (err as { code?: unknown } | null)?.code ?? null,
    });
    return {
      ...refuse(503, 'CR_GOVERNANCE_UNVERIFIED', {
        error: `Could not read change request #${cr.number} to check what it changes. The merge was not applied. Retry it.`,
        code: 'CR_GOVERNANCE_UNVERIFIED',
        action: PROJECT_ACTIONS.PROJECT_GITOPS_MERGE,
      }),
      headers: { 'Retry-After': '5' },
    };
  }
  // Auto-merge merges only the head it was started for. A later tip that
  // contains it was written by a later push, which has its own run: refused,
  // and the reason names no commit, since none of the tip's commits was
  // checked.
  if (input.expectedHeadSha && otherTip && tipContainsHead) {
    return refuse(409, 'CR_HEAD_MOVED', { error: `Branch "${cr.headRef}" moved past the commit this check is for.`, code: 'CR_HEAD_MOVED' });
  }
  // The commit is not on the branch: not there yet, or a force-push dropped it.
  if (input.expectedHeadSha && otherTip) {
    return {
      ...refuse(409, 'CR_HEAD_NOT_PUSHED', {
        error: `The pushed commit ${input.expectedHeadSha.slice(0, 12)} is not on branch "${cr.headRef}" yet.`,
        code: 'CR_HEAD_NOT_PUSHED',
      }),
      headSha: change.headSha,
    };
  }
  // Auto-merge merges only a head the session itself pushed through Kortix.
  // Checked once the tip is the head this check is for, so a later push of
  // the session's own still reads as `CR_HEAD_MOVED` above. No head commit on
  // the refusal: nothing of the change was checked.
  if (input.ownPushedTip !== undefined && change.headSha !== input.ownPushedTip) {
    return refuse(409, CR_AUTOMERGE_FOREIGN_PUSH, { error: foreignPushReason(cr.headRef), code: CR_AUTOMERGE_FOREIGN_PUSH });
  }
  const refused = await checkChange(input, projectForGit, change);
  return refused ? { ...refused, headSha: change.headSha } : { change };
}

/**
 * Does branch tip `tip` contain `commit` (the same commit, or `commit` is an
 * ancestor of it), in the refreshed mirror? False when the mirror does not
 * know `commit`: the refresh fetched the branch, so that commit is not on it.
 * Throws when git cannot answer (no mirror, a timeout, any other failure):
 * the caller reports the change as unread, never as "not on the branch".
 */
async function tipContains(
  projectForGit: Awaited<ReturnType<typeof withProjectGitAuth>>,
  commit: string,
  tip: string,
): Promise<boolean> {
  if (commit === tip) return true;
  const repoPath = existingProjectMirrorPath(projectForGit);
  if (!repoPath) throw new Error('The project mirror is not on disk.');
  // Exit code 1 is git's "no" to both questions. Anything else is a failure.
  const answers = async (args: string[]): Promise<boolean> => {
    try {
      await runGit(args, repoPath, false);
      return true;
    } catch (error) {
      if (isGitOperationError(error) && error.kind === 'failed' && error.exitCode === 1) return false;
      throw error;
    }
  };
  return (await answers(['cat-file', '-e', commit])) && (await answers(['merge-base', '--is-ancestor', commit, tip]));
}

/**
 * The checks of one classified change; null when it may land. A merge checks
 * its would-be merge; a revert (change-request-revert.ts) its revert commit.
 */
export async function checkChange(
  input: ChangeCheckInput,
  projectForGit: Awaited<ReturnType<typeof withProjectGitAuth>>,
  change: MergeClassification,
): Promise<MergeRefusal | null> {
  const { cr, caller } = input;
  const projectId = input.project.projectId;
  const operation = input.operation ?? 'merge';
  // A change to `agents`, `default_agent`, `triggers`, `connectors`,
  // `policies` or `policy` needs the permission the direct route for that
  // change asserts: a merge never does what its merger could not do directly.
  // A person's built-in role holds them; a custom role may not, and an agent's
  // kortix_permissions list is flat. A change after which an agent newly
  // holds `project.config.automerge` needs a merger who holds it (the same rule
  // as the agent config save, `agents/automerge-grant.ts`). The rule runs
  // whatever the project flag `change_request_automerge` says: the grant
  // outlives the flag's value.
  const required = [...change.required];
  if (grantNewlyHolds(change.grantsBefore, change.grantsAfter, PROJECT_ACTIONS.PROJECT_CONFIG_AUTOMERGE)) {
    required.push(PROJECT_ACTIONS.PROJECT_CONFIG_AUTOMERGE);
  }
  for (const action of required) {
    // `assertAuthorized`, with the verdict's reason kept for auto-merge's record.
    const verdict = await authorize(caller.actor, action, { type: 'project', id: projectId });
    if (!verdict.allowed) return denialRefusal(buildDenialError(action, verdict.reason), verdict.reason ?? 'forbidden', action);
  }
  // And a merging governed agent grants only what it holds (iam/agent-grant-ceiling.ts).
  const credential = caller.actor.credential;
  const governed =
    credential.kind === 'agent_session' && credential.agentPrincipal === true && caller.agentGrant
      ? { actor: caller.actor, grant: caller.agentGrant }
      : null;
  try {
    await assertNoGrantEscalationBy(governed, projectId, change.grantsBefore, change.grantsAfter);
  } catch (error) {
    // Its one denial code (iam/agent-grant-ceiling.ts).
    if (error instanceof HTTPException && error.status === 403) return denialRefusal(error, 'agent_grant_escalation', null);
    throw error;
  }

  // Secret check: a key the change's commits add would reach the base branch
  // and its history, and a change the scan could not read in full is not
  // clean. A person who checked it may merge anyway (`allow_secrets`); an
  // agent session or an automatic merge may not. A finding names file, line,
  // commit and rule, never the value. Only the person's full identity
  // overrides: a browser session or a personal key bound to no workspace
  // (iam/person-credential.ts).
  const actorIsPerson =
    input.mode === 'manual' && !caller.isSessionPrincipal && actsAsFullIdentity(caller.authType, caller.actor);
  const secrets = secretMergeRefusal({
    crNumber: cr.number,
    baseRef: cr.baseRef,
    scan: change.secrets,
    actorIsPerson,
    allowSecrets: input.allowSecrets === true,
    operation,
  });
  if (secrets) return refuse(secrets.status, String(secrets.body.code), { ...secrets.body });
  return manifestRefusal(projectForGit, change, operation);
}

/**
 * The checks and the merge, again while only the base moves: agents push to
 * the base all the time, so a moved base runs the whole check against the new
 * tip, while the request deadline leaves room (pull request #13386). A head
 * that moved still refuses: the checks read a different push.
 */
async function landMerge(
  input: MergeChangeRequestInput,
  projectForGit: Awaited<ReturnType<typeof withProjectGitAuth>>,
): Promise<LandedMerge | MergeRefusal> {
  const { cr } = input;
  const startedAt = Date.now();
  for (let attempt = 1; ; attempt += 1) {
    const checked = await checkAttempt(input, projectForGit);
    if (!('change' in checked)) return checked;
    const { change } = checked;
    let secrets: Record<string, unknown> | undefined;
    /** The attempt id of the move this attempt stored before its push. */
    let stored: string | null = null;
    try {
      const result = await mergeBranches(projectForGit, cr.baseRef, cr.headRef, {
        message: input.message ?? `Merge CR #${cr.number}: ${cr.title}`,
        authorName: 'Kortix',
        authorEmail: 'noreply@kortix.ai',
        expectedHeadSha: change.headSha,
        expectedBaseSha: change.baseSha,
        pushBudgetMs: landPushBudgetMs(startedAt),
        // Stored before the push: a push that lands while the route cannot
        // tell is recorded by the next merge of the request (`landedPendingMerge`).
        beforeMove: async (move) => {
          secrets = secretMetadata(input, change, new Date().toISOString());
          const id = crypto.randomUUID();
          await recordMergePending(cr.crId, {
            attempt: id,
            commit_sha: move.commitSha,
            base_sha_before: move.baseShaBefore,
            head_sha: move.headSha,
            fast_forward: move.fastForward,
            merged_by: input.mergedBy,
            ...(secrets ? { secrets } : {}),
          });
          stored = id;
        },
      });
      return { headSha: change.headSha, secrets, result };
    } catch (error) {
      // This attempt clears its own stored move only when git knows its push
      // did not land and cannot land later (`pushKnownNotLanded`): a later
      // direct push of the same commit is then no merge of this request.
      // Another merge's move stays. Any other failure may hide a push the
      // remote took or will still take: the move stays for the next merge,
      // the answer is the retryable 503 below, and `moveBaseBranch` throws no
      // `HeadMovedError` for it, so this loop never merges the head again.
      if (stored && pushKnownNotLanded(error)) {
        await clearMergePending(cr.crId, stored).catch((clearError: unknown) =>
          logger.warn('[cr-merge] could not clear the stored move of a push that did not land', {
            cr: cr.number,
            error: clearError instanceof Error ? clearError.name : typeof clearError,
          }),
        );
      }
      if (stored && !pushKnownNotLanded(error)) {
        // Not a failed merge: git cannot tell whether the push landed. The
        // retry records the stored move when it landed, and merges when it
        // did not. Auto-merge checks again (change-request-automerge.ts).
        logger.warn('[cr-merge] the push of a merge has an unknown outcome; its stored move stays', {
          cr: cr.number,
          error: error instanceof Error ? error.name : typeof error,
        });
        return {
          ...refuse(503, GIT_MIRROR_UNAVAILABLE_CODE, { ...GIT_MIRROR_UNAVAILABLE_BODY }),
          headers: { 'Retry-After': GIT_MIRROR_RETRY_AFTER_S },
          headSha: change.headSha,
        };
      }
      if (error instanceof HeadMovedError) {
        if (error.expected === change.baseSha && attempt < CR_MERGE_ATTEMPTS && Date.now() - startedAt < CR_MERGE_RETRY_WINDOW_MS) {
          logger.info('[cr-merge] the base branch moved during the check; checking again', { cr: cr.number, attempt });
          continue;
        }
        return { ...refuse(409, error.code, { error: error.message, code: error.code }), headSha: change.headSha };
      }
      if (error instanceof ConfigServedFromVolumeError) {
        // The first five refused paths, as the message names them.
        return {
          ...refuse(409, error.code, { error: error.message, code: error.code, paths: error.paths.slice(0, 5) }),
          headSha: change.headSha,
        };
      }
      if (error instanceof MergeConflictError) {
        return { ...refuse(409, error.code, { error: error.message, code: error.code, conflicts: error.conflicts }), headSha: change.headSha };
      }
      rethrowDatabaseError(error);
      // A person's merge that failed in git for a transient reason and did not
      // land (before the push, or a push known not to have landed): the global
      // error handler answers the retryable 503 `git_mirror_unavailable`, as
      // the revert does. Nothing is recorded.
      if (input.mode === 'manual' && isTransientGitMirrorError(error)) throw error;
      if (input.mode === 'auto') {
        // A git failure's message can name the remote URL: an automatic
        // merge stores a fixed sentence and logs the error's name only.
        logger.warn('[cr-merge] an automatic merge failed in git', { cr: cr.number, error: error instanceof Error ? error.name : typeof error });
        return { ...refuse(409, 'CR_MERGE_FAILED', { error: 'The merge failed in git.', code: 'CR_MERGE_FAILED' }), headSha: change.headSha };
      }
      return refuse(409, 'CR_MERGE_FAILED', { error: error instanceof Error ? error.message : 'Merge failed' });
    }
  }
}

/** What lets a merge past the secret check, recorded on the row. Never a value. */
function secretMetadata(
  input: MergeChangeRequestInput,
  change: MergeClassification,
  at: string,
): Record<string, unknown> | undefined {
  return secretCheckRecord({ by: input.mergedBy, projectId: input.project.projectId, crNumber: input.cr.number, operation: 'merge' }, change, at);
}

/**
 * What lets a change past the secret check: `secret_override` (a person's
 * override of findings) or `secret_scan_skipped` (a change the check could not
 * read in full), each logged. Undefined when the check passed. Never a value.
 * A merge stores it on the row; a revert in its audit row.
 */
export function secretCheckRecord(
  input: { by: string; projectId: string; crNumber: number; operation: 'merge' | 'revert' },
  change: MergeClassification,
  at: string,
): Record<string, unknown> | undefined {
  const by = input.by;
  const [log, did] = input.operation === 'revert' ? ['[cr-revert]', 'reverted'] : ['[cr-merge]', 'merged'];
  const secretOverride =
    change.secrets.total > 0
      ? {
          by,
          at,
          findings: change.secrets.findings.map(({ commit, file, line, rule }) => ({ commit, file, line, rule })),
          findings_total: change.secrets.total,
          ...(change.secrets.unscanned ? { unscanned: change.secrets.unscanned } : {}),
        }
      : null;
  const secretScanSkipped = !secretOverride && change.secrets.unscanned ? { reason: change.secrets.unscanned, by, at } : null;
  const projectId = input.projectId;
  if (secretOverride) {
    logger.warn(`${log} a person ${did} past the secret check`, {
      projectId,
      cr: input.crNumber,
      userId: by,
      rules: [...new Set(secretOverride.findings.map((f) => f.rule))],
      findings: secretOverride.findings_total,
      unscanned: change.secrets.unscanned ?? null,
    });
  }
  if (secretScanSkipped) {
    logger.warn(`${log} a person ${did} a change the secret check could not read`, {
      projectId,
      cr: input.crNumber,
      userId: by,
      reason: secretScanSkipped.reason,
    });
  }
  if (!secretOverride && !secretScanSkipped) return undefined;
  return {
    ...(secretOverride ? { secret_override: secretOverride } : {}),
    ...(secretScanSkipped ? { secret_scan_skipped: secretScanSkipped } : {}),
  };
}

/** Best-effort work after a durable merge: what a moved base branch runs, then the goal wake and the triggers. */
function afterMerge(
  input: MergeChangeRequestInput,
  projectForGit: Awaited<ReturnType<typeof withProjectGitAuth>>,
  result: MergeResult,
  alsoMerged: LandedChangeRequest[],
): void {
  const { project, cr } = input;
  const projectId = project.projectId;
  afterBaseBranchMoved(project, projectForGit, { baseRef: cr.baseRef, commitSha: result.base_sha_after, operation: 'merge' });
  // SEAM (Triggers, "change request merged" source): a merge wakes the goal
  // the CR's origin session works on (lib/goal-wake.ts).
  void wakeGoalForMergedChangeRequest({ project, changeRequest: cr }).catch((error: unknown) =>
    logger.warn('[cr-merge] goal wake failed', { projectId, error: error instanceof Error ? error.message : String(error) }),
  );
  // Each merged request is a `change_request.merged` event: every trigger it
  // matches runs, and the origin session of each request gets its one merge
  // notice (lib/change-request-triggers.ts). The rows held here give every
  // origin: the notices need no read. Not awaited: the merge is durable.
  void import('./lib/change-request-triggers')
    .then(({ emitChangeRequestsMerged }) =>
      emitChangeRequestsMerged(
        project,
        [
          {
            cr_id: cr.crId,
            number: cr.number,
            title: cr.title,
            base_ref: cr.baseRef,
            head_ref: cr.headRef,
            merge_commit_sha: result.merge_commit_sha,
            origin: { session_id: cr.originSessionId, created_by: cr.createdBy },
          },
          ...alsoMerged.map((other) => ({
            cr_id: other.ref.cr_id,
            number: other.ref.number,
            base_ref: cr.baseRef,
            merge_commit_sha: result.merge_commit_sha,
            origin: { session_id: other.originSessionId, created_by: other.createdBy },
          })),
        ],
        (input.notifyOriginSession?.() ?? true) ? cr.originSessionId : null,
        { mayNotify: input.mayNotifySession },
      ),
    )
    .catch(() => {});
}

/**
 * Best-effort work after a merge or a revert moved `baseRef` to `commitSha`
 * server-side: snapshot, convergence, builds, connectors. Never what only a
 * merge runs (the goal wake, the `change_request.merged` triggers).
 */
export function afterBaseBranchMoved(
  project: ProjectRow,
  projectForGit: Awaited<ReturnType<typeof withProjectGitAuth>>,
  move: { baseRef: string; commitSha: string; operation: 'merge' | 'revert' },
): void {
  const projectId = project.projectId;
  const [log, context] =
    move.operation === 'revert'
      ? (['[cr-revert]', 'change-request-revert'] as const)
      : (['[cr-merge]', 'change-request-merge'] as const);
  // A revert's builds keep the merge's source: `source` is a value of the
  // public `ProjectSnapshotBuild.source` union (@kortix/sdk), which has no
  // revert member, and both land through a change request.
  const source = 'cr-merge';
  const warn = (what: string) => (error: unknown) =>
    logger.warn(`${log} ${what} failed`, { projectId, error: error instanceof Error ? error.message : String(error) });
  // The base tip moved server-side (no proxy push saw it): queue the project
  // snapshot archive for the exact new SHA so the next fresh session boots
  // from S3. Fire-and-forget; the move is already durable.
  void enqueueProjectSnapshot({ projectId, ref: move.baseRef, commitSha: move.commitSha, repoUrl: project.repoUrl }).catch(
    warn('project snapshot enqueue'),
  );
  // The CR's base branch moved. Sessions on it converge.
  void import('./lib/config-convergence-triggers')
    .then((triggers) => triggers.notifyBaseBranchMoved(projectId, move.baseRef, context))
    .catch(() => {});
  // The change may have edited a `sandbox.templates` Dockerfile or spec:
  // pre-build this project's templates whose identity drifted.
  kickProjectTemplatePrebuilds(projectForGit, { accountId: project.accountId, source });
  // The change may have changed kortix.yaml `harnesses.pi`: build every
  // distinct agent package list now.
  void resolveManifestPiPackageLists(projectForGit, move.baseRef)
    .then((lists) => {
      for (const packages of lists) kickPiPackageBundle(packages, { projectId, source });
    })
    .catch(warn('pi package bundle'));
  // The change may have edited kortix.yaml's `connectors:` list. The connector
  // DB cache is derived from the manifest: reconcile it from the new tip. The
  // periodic sweep is the backstop if this call fails.
  void import('../connectors/sync')
    .then(({ syncProjectConnectors }) => syncProjectConnectors(projectId, project.accountId))
    .then((res) => {
      if (res.errors.length) logger.warn('[change-requests] connector reconcile had errors', { projectId, errors: res.errors });
    })
    .catch(warn('connector reconcile'));
}

/** A merge that is on the base: the head it landed, its secret check record, and the move. */
interface LandedMerge {
  headSha: string;
  secrets: Record<string, unknown> | undefined;
  result: MergeResult;
  /** A stored move: who started that merge, when it says. */
  mergedBy?: string;
  /** A stored move: the head branch's tip in the same refresh; null when it cannot be read (the branch is gone). */
  headTip?: string | null;
}

/**
 * A move an earlier merge attempt of this request stored before its push
 * (`recordMergePending`), when that commit is on the base now: the push
 * landed and nothing recorded it (the route answered 503, or the record write
 * failed). Every stored move is read; the oldest one on the base wins, since
 * a later move on the base too is the same commit pushed again or a commit
 * built on top of it. Null otherwise, also when git cannot answer: the merge
 * then runs as usual.
 */
async function landedPendingMerge(
  input: MergeChangeRequestInput,
  projectForGit: Awaited<ReturnType<typeof withProjectGitAuth>>,
): Promise<LandedMerge | null> {
  const { cr } = input;
  const moves = mergePendingOf(cr);
  if (moves.length === 0) return null;
  let pending: MergePending | undefined;
  let headTip: string | null = null;
  try {
    // One refresh for both branches: the base says whether a move landed,
    // the head which head the caller merges now (`callerHead`).
    const repoPath = await refreshMirror(projectForGit, true);
    const tipSha = (await runGit(['rev-parse', '--verify', `refs/heads/${cr.baseRef}^{commit}`], repoPath, false)).stdout.trim();
    for (const move of moves) {
      if (await commitOnTip(repoPath, move.commit_sha, tipSha)) {
        pending = move;
        break;
      }
    }
    if (!pending) return null;
    headTip = await runGit(['rev-parse', '--verify', `refs/heads/${cr.headRef}^{commit}`], repoPath, false)
      .then((out) => out.stdout.trim())
      .catch(() => null);
  } catch (error) {
    logger.warn('[cr-merge] could not read whether a stored merge landed', { cr: cr.number, error: error instanceof Error ? error.name : typeof error });
    return null;
  }
  logger.info('[cr-merge] recording a merge whose push landed without its record', { projectId: input.project.projectId, cr: cr.number });
  return {
    headSha: pending.head_sha,
    secrets: pending.secrets,
    ...(pending.merged_by ? { mergedBy: pending.merged_by } : {}),
    headTip,
    result: {
      merge_commit_sha: pending.commit_sha,
      fast_forward: pending.fast_forward,
      base_sha_before: pending.base_sha_before,
      base_sha_after: pending.commit_sha,
    },
  };
}

/**
 * The head this caller merges, when a stored move was found on the base:
 * auto-merge's `expectedHeadSha`, else the head branch's tip in the refresh
 * that found the move. Null when the branch cannot be read (it was deleted).
 */
function callerHead(input: MergeChangeRequestInput, stored: LandedMerge): string | null {
  return input.expectedHeadSha ?? stored.headTip ?? null;
}

/**
 * The caller's own metadata when it merges another head than the stored move
 * landed. An automatic run says on the row that its head did not merge
 * (`laterHeadNotMergedRecord`): the agent reads it there. A person's merge
 * writes nothing: its 409 says it.
 */
function otherHeadPatch(input: MergeChangeRequestInput, mergedHead: string, laterHead: string): Record<string, unknown> | undefined {
  if (input.mode !== 'auto') return undefined;
  const asked = input.metadataPatch?.auto_merge as { agent?: unknown } | undefined;
  const agent = typeof asked?.agent === 'string' ? asked.agent : null;
  return { auto_merge: laterHeadNotMergedRecord({ agent, mergedHead, laterHead, baseRef: input.cr.baseRef }) };
}

/** Merge `input.cr` into its base branch as `input.caller`. */
export async function mergeChangeRequest(input: MergeChangeRequestInput): Promise<MergeChangeRequestResult> {
  const { cr } = input;
  const projectId = input.project.projectId;
  const projectForGit = await withProjectGitAuth(input.project);
  const stored = await landedPendingMerge(input, projectForGit);
  const landed = stored ?? (await landMerge(input, projectForGit));
  if (!('result' in landed)) return landed;
  const { headSha, secrets, result } = landed;
  // A stored move on the base is always recorded, at the head it pushed, so a
  // revert takes back all of it. A caller whose head is another (a push after
  // that merge started) did not merge: it gets 409, and its own record (an
  // auto-merge run's `merged`) is not written.
  // A head that cannot be read is no other head: the answer is the merge of the stored head.
  const laterHead = stored ? callerHead(input, stored) : null;
  const otherHead = laterHead !== null && laterHead !== headSha;
  const mergedBy = landed.mergedBy ?? input.mergedBy;
  // The base branch moved. When it is a session's own branch, the move is
  // recorded before anyone reads that session's next check: the merging
  // session's own, or a mark on the session it belongs to.
  await recordServerBranchMove({
    project: input.project,
    branch: cr.baseRef,
    moverSessionId: input.caller.sessionId ?? null,
    oldSha: result.base_sha_before,
    newSha: result.base_sha_after,
  });

  const callerPatch = otherHead ? otherHeadPatch(input, headSha, laterHead!) : input.metadataPatch;
  const metadataPatch = secrets || callerPatch ? { ...secrets, ...callerPatch } : undefined;
  // Bind the write to the RESOLVED row's canonical id, never a raw path
  // param. A close that raced this merge loses to it (the code is on the base
  // branch); a second merge of the same request that raced this one records
  // nothing and answers 409.
  const merged = await recordChangeRequestMerge(
    cr.crId,
    {
      mergedAt: new Date(),
      mergedBy,
      mergeCommitSha: result.merge_commit_sha,
      // The head commit the merge landed (mergeBranches refuses any other),
      // not the merge commit and not the row's cached tip, which can lag a
      // late push: the merged-CR diff re-renders base...head.
      headCommitSha: headSha,
      baseCommitSha: result.base_sha_before,
    },
    metadataPatch,
  );
  if (!merged.applied) {
    return refuse(409, 'CR_ALREADY_MERGED', { error: 'Change request is merged' });
  }

  // The merge can carry other open requests' commits (the requests below it in
  // a stack, or a second request on the same branch): they landed too
  // (KRTX-3371). Each keeps its own auto-merge record: no check decided it.
  // The merge is durable, so a failure here only logs.
  const alsoMerged = await markChangeRequestsLanded({
    projectId,
    baseRef: cr.baseRef,
    exceptCrId: cr.crId,
    mergedBy,
    merge: result,
    // Carried = on the new tip and not on the base before this merge. A head
    // already on the base (a direct push, or an earlier merge whose marking
    // failed) did not land through this merge: its request stays as it is,
    // open, as it stays outside any merge, and this merge's revert never
    // records it.
    resolveLanded: (headRefs) => headRefsLandedIn(projectForGit, result.base_sha_after, headRefs, { notIn: result.base_sha_before }),
  }).catch((error: unknown) => {
    logger.warn('[cr-merge] could not mark the requests the merge carried', {
      projectId,
      error: error instanceof Error ? error.message : String(error),
    });
    return [] as LandedChangeRequest[];
  });

  invalidateProjectMirror(projectId);
  // Every carried request's origin hears of the merge (each notice passes its own tests).
  afterMerge(input, projectForGit, result, alsoMerged);
  if (otherHead) {
    return refuse(409, 'CR_ALREADY_MERGED', {
      error: `Change request #${cr.number} is merged at head ${headSha.slice(0, 12)}. A later push to "${cr.headRef}" is not on "${cr.baseRef}".`,
      code: 'CR_ALREADY_MERGED',
      merged_head_sha: headSha,
      merge_commit_sha: result.merge_commit_sha,
    });
  }
  // The answer names only what the caller may read. A failed read names none: the merge is durable.
  const served = await refsVisibleTo(projectId, alsoMerged.map((landed) => landed.ref), input.visibleTo).catch((error: unknown) => {
    logger.warn('[cr-merge] could not filter the carried requests by the caller\'s read view', {
      projectId,
      error: error instanceof Error ? error.name : typeof error,
    });
    return [] as ChangeRequestRef[];
  });
  return {
    ok: true,
    row: merged.row,
    body: { change_request: serializeChangeRequest(merged.row), merge: result, also_merged: served },
  };
}
