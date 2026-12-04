/**
 * The change request rules for agent sessions (project flag
 * `change_request_lifecycle`, Config Volume Plan P1.4).
 *
 * A request an agent session opens from its own branch is refused at create,
 * before any row is written, when the agent can fix it itself:
 *
 *   - 409 `MERGE_CONFLICT`: its head conflicts with the base branch.
 *     `conflicts` lists the files (`previewMerge`).
 *   - 422 `MANIFEST_INVALID`: the kortix.yaml the merge would land does not
 *     validate (`manifestRefusal`, the merge's own check). `issues` lists at
 *     most 20 problems and `issue_count` counts all of them.
 *
 * The codes and the body fields are the merge route's, so an agent reads one
 * shape at create and at merge. Only `error` differs: it says what to do.
 *
 * Fail open: a refusal needs a positive finding. A check that throws, that
 * does not answer within its budget, or that cannot read the manifest (502
 * `MANIFEST_UNREADABLE`) lets the request through, as with the flag off, and
 * logs one warning. The create route runs this only for a request a session
 * opens with its own credential from its own branch: a person's create never
 * runs it.
 */
import { logger } from '../lib/logger';
import { manifestRefusal } from './change-request-merge';
// Its own modules, not the `./git` barrel: several route suites replace the
// barrel wholesale with `mock.module`.
import { MergeConflictError, previewMerge, wouldBeMergeCommit } from './git/merge';
import { existingProjectMirrorPath } from './git/mirror';
import type { withProjectGitAuth } from './lib/git';

/**
 * The time both checks may take together. The create route answers inside
 * the API's 25 s request deadline (middleware/request-deadline.ts), and an
 * agent's request can still run auto-merge for 15 s after this. Locally both
 * checks take well under a second; a check that reaches the git host (a head
 * that conflicts, a partial store fetching the files to merge) can take longer.
 */
const CREATE_CHECK_BUDGET_MS = 5_000;
let budgetMs = CREATE_CHECK_BUDGET_MS;

/** Tests: a short budget instead of waiting out the real one. Null restores it. */
export function setCreateCheckBudgetForTests(ms: number | null): void {
  budgetMs = ms ?? CREATE_CHECK_BUDGET_MS;
}

const REAL_CHECKS = { wouldBeMergeCommit, previewMerge, manifestRefusal };
let checks = REAL_CHECKS;

/** Tests: make one step fail or hang without breaking a repository. Null restores the real steps. */
export function setCreateChecksForTests(override: Partial<typeof REAL_CHECKS> | null): void {
  checks = override ? { ...REAL_CHECKS, ...override } : REAL_CHECKS;
}

export interface CreateRefusal {
  status: 409 | 422;
  code: string;
  /** The response body: the merge route's fields, and a sentence that names the fix. */
  body: Record<string, unknown>;
}

export interface CreateCheckInput {
  /** The project with its git credential (`withProjectGitAuth`). */
  project: Awaited<ReturnType<typeof withProjectGitAuth>>;
  baseRef: string;
  headRef: string;
  /** The tips the create route resolved: the head from the git host, the base inside its tip proof. */
  baseSha: string;
  headSha: string;
}

/** A check that could not answer. Never a finding: the request is created. */
class CreateCheckUnread extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = 'CreateCheckUnread';
  }
}

/**
 * The refusal of an agent session's create, or null: the request may be
 * created. Never throws, and answers within the budget.
 */
export async function changeRequestCreateRefusal(input: CreateCheckInput): Promise<CreateRefusal | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const budget = new Promise<'budget'>((resolve) => {
    timer = setTimeout(() => resolve('budget'), budgetMs);
  });
  try {
    const answer = await Promise.race([findRefusal(input), budget]);
    if (answer === 'budget') {
      warnUnchecked(input, 'budget');
      return null;
    }
    return answer;
  } catch (error) {
    // The error's name and code only: a git error can name the remote URL.
    warnUnchecked(
      input,
      error instanceof CreateCheckUnread ? error.reason : error instanceof Error ? error.name : typeof error,
      (error as { code?: unknown } | null)?.code ?? null,
    );
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function findRefusal(input: CreateCheckInput): Promise<CreateRefusal | null> {
  const repoPath = existingProjectMirrorPath(input.project);
  if (!repoPath) throw new CreateCheckUnread('mirror_missing');
  // What the merge would land, read as the merge reads it
  // (change-request-governance.ts): the head on a fast-forward, a merge commit
  // otherwise, null when the merge conflicts.
  const landed = await checks.wouldBeMergeCommit(input.project, repoPath, input.baseSha, input.headSha);
  if (!landed) {
    // Only a conflict reaches the merge preview: it names the files.
    const preview = await checks.previewMerge(input.project, input.baseRef, input.headRef);
    if (preview.conflicts.length === 0) throw new CreateCheckUnread('no_conflicting_file');
    const conflict = new MergeConflictError(preview.conflicts);
    return {
      status: 409,
      code: conflict.code,
      body: {
        error: `Branch "${input.headRef}" conflicts with "${input.baseRef}": merge "${input.baseRef}" into your branch, resolve these files, push, and open the change request again.`,
        code: conflict.code,
        conflicts: conflict.conflicts,
      },
    };
  }
  const refused = await checks.manifestRefusal(input.project, { manifestRef: landed });
  if (!refused) return null;
  // 502 `MANIFEST_UNREADABLE` says nothing about the change.
  if (refused.status !== 422) throw new CreateCheckUnread(refused.code);
  return {
    status: 422,
    code: refused.code,
    body: {
      ...refused.body,
      error: `The ${input.project.manifestPath || 'kortix.yaml'} this change request would merge does not validate: fix it on your branch, push, and open the change request again.`,
    },
  };
}

function warnUnchecked(input: CreateCheckInput, reason: string, code: unknown = null): void {
  logger.warn('[cr-create] a create check could not run; the change request is created unchecked', {
    projectId: input.project.projectId,
    reason,
    code,
  });
}
