/**
 * The change request rules for agent sessions (project flag
 * `change_request_lifecycle`, Config Volume Plan P1.4 and P1.5). The create
 * route applies the first two only to a request a session opens with its own
 * credential from its own branch: a person's create never changes.
 *
 * 1. Refused at create (P1.4), before any row is written, when the agent can
 *    fix it itself:
 *
 *   - 409 `MERGE_CONFLICT`: its head conflicts with the base branch.
 *     `conflicts` lists the files (`previewMerge`).
 *   - 422 `MANIFEST_INVALID`: the kortix.yaml the merge would land does not
 *     validate (`manifestRefusal`, the merge's own check). `issues` lists at
 *     most 20 problems, errors first, and `issue_count` counts all of them.
 *
 *    The codes and the body fields are the merge route's, so an agent reads one
 *    shape at create and at merge. Only `error` differs: it says what to do.
 *
 *    Fail open: a refusal needs a positive finding. A check that throws, that
 *    does not answer within its budget, or that cannot read the manifest (502
 *    `MANIFEST_UNREADABLE`) lets the request through, as with the flag off, and
 *    logs one warning.
 *
 * 2. One open request per session (P1.5, `openSessionChangeRequest`): a
 *    session that opens again while a request it opened itself from the same
 *    branch into the same base is open updates that request. The create
 *    answers `200` with `updated: true`; no second row is written. A create
 *    while another create of the same session runs answers `429`
 *    `CR_OPEN_BUSY` with `Retry-After`. The session's own create marks its row
 *    (`opened_by_session`, change-requests.ts); a person's request that names
 *    the session has no mark and is never updated by it.
 *
 * 3. A request a session opened itself closes after 7 days without activity
 *    (P1.5, `change-request-expiry.ts`, the worker job `change-request-expiry`).
 */
import { changeRequests } from '@kortix/db';
import { and, desc, eq, sql } from 'drizzle-orm';
import { logger } from '../lib/logger';
import { db, withDbTransaction } from '../shared/db';
import { manifestRefusal } from './change-request-merge';
import { AUTO_MERGE_ORIGIN_KEY, insertChangeRequest, OPENED_BY_SESSION_KEY, withLastActivity } from './change-requests';
// Its own modules, not the `./git` barrel: several route suites replace the
// barrel wholesale with `mock.module`.
import { MergeConflictError, previewMerge, wouldBeMergeCommit } from './git/merge';
import { existingProjectMirrorPath } from './git/mirror';
import type { withProjectGitAuth } from './lib/git';

/**
 * The most time both checks may take together. The create route answers inside
 * the API's 25 s request deadline (middleware/request-deadline.ts), and an
 * agent's request can still run auto-merge for 15 s after this. Locally both
 * checks take well under a second; a check that reaches the git host (a head
 * that conflicts, a partial store fetching the files to merge) can take longer.
 */
const CREATE_CHECK_BUDGET_MS = 5_000;
let budgetMs = CREATE_CHECK_BUDGET_MS;

/**
 * The time the create keeps after the checks, inside the request deadline: the
 * insert or update and the answer. A create that waited out a slow git host
 * before it reached the checks still answers before its deadline.
 */
export const CREATE_INSERT_MARGIN_MS = 2_000;

/** Tests: a short budget instead of waiting out the real one. Null restores it. */
export function setCreateCheckBudgetForTests(ms: number | null): void {
  budgetMs = ms ?? CREATE_CHECK_BUDGET_MS;
}

/**
 * The checks' budget at `now`: 5 s, or the time to the request's deadline
 * (`deadlineAt`, epoch ms) minus `CREATE_INSERT_MARGIN_MS` when that is less.
 * Never below 0. Null `deadlineAt`: no deadline bounds the request.
 */
export function createCheckBudgetMs(deadlineAt: number | null, now = Date.now()): number {
  if (deadlineAt === null) return budgetMs;
  return Math.max(0, Math.min(budgetMs, deadlineAt - CREATE_INSERT_MARGIN_MS - now));
}

const REAL_CHECKS = { mirrorPath: existingProjectMirrorPath, wouldBeMergeCommit, previewMerge, manifestRefusal };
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
  /** When the request's deadline answers (`requestDeadlineAt`, epoch ms); null when none bounds it. */
  deadlineAt: number | null;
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
 * created. Never throws, and answers within the budget (`createCheckBudgetMs`).
 */
export async function changeRequestCreateRefusal(input: CreateCheckInput): Promise<CreateRefusal | null> {
  const ms = createCheckBudgetMs(input.deadlineAt);
  if (ms <= 0) {
    warnUnchecked(input, 'deadline');
    return null;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const budget = new Promise<'budget'>((resolve) => {
    timer = setTimeout(() => resolve('budget'), ms);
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
  const repoPath = checks.mirrorPath(input.project);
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

type ChangeRequestRow = typeof changeRequests.$inferSelect;

/** What a session's own create wrote: the request, and whether it was an open one updated in place. */
export interface SessionOpenResult {
  row: ChangeRequestRow;
  updated: boolean;
}

/** Another create of the same session holds the lock right now: nothing was written. */
export const SESSION_OPEN_BUSY = { busy: true } as const;

/** The advisory lock key of one session's creates in one project. */
export function sessionOpenLockKey(projectId: string, sessionId: string): string {
  return `cr-session-open:${projectId}:${sessionId}`;
}

/**
 * One open request per session. `values` is the row the create would insert
 * (its `originSessionId` is `sessionId`, its metadata names the session in
 * `opened_by_session`). When the session already has an open request it
 * opened itself from `values.headRef` into `values.baseRef`, that request
 * takes the new title, the description when the body gave one, the tips the
 * create resolved and the auto-merge marker when `values` carries it, and its
 * last activity is now; no row is written. A person's request that names the
 * session is never one of them. Several open ones (opened before the flag):
 * the newest. Else the row is inserted. Null when no number could be
 * allocated.
 *
 * Two opens of one session at the same moment write one row: each takes a
 * transaction advisory lock keyed by project and session. Not a unique index:
 * existing data can hold several open requests of one session. The lock is a
 * try-lock: a create that finds it held writes nothing and gets
 * `SESSION_OPEN_BUSY` (the route answers 429), so no request waits behind one
 * its client may have given up on (learnings ledger, 2026-10-14).
 */
export async function openSessionChangeRequest(input: {
  values: Omit<typeof changeRequests.$inferInsert, 'number'>;
  sessionId: string;
  /** The description the body gave; null when it gave none, so the request keeps its own. */
  description: string | null;
}): Promise<SessionOpenResult | typeof SESSION_OPEN_BUSY | null> {
  const { values, sessionId } = input;
  return withDbTransaction(async () => {
    const [lock] = await db.execute<{ locked: boolean }>(
      sql`select pg_try_advisory_xact_lock(hashtextextended(${sessionOpenLockKey(values.projectId, sessionId)}, 0)) as locked`,
    );
    if (!lock?.locked) return SESSION_OPEN_BUSY;
    const [open] = await db
      .select({ crId: changeRequests.crId })
      .from(changeRequests)
      .where(
        and(
          eq(changeRequests.projectId, values.projectId),
          eq(changeRequests.originSessionId, sessionId),
          // The session opened it itself: a person's request that names the session is never updated.
          sql`${changeRequests.metadata} ->> ${OPENED_BY_SESSION_KEY} = ${sessionId}`,
          eq(changeRequests.baseRef, values.baseRef),
          eq(changeRequests.headRef, values.headRef),
          eq(changeRequests.status, 'open'),
        ),
      )
      .orderBy(desc(changeRequests.number))
      .limit(1);
    if (open) {
      const marker = (values.metadata as Record<string, unknown> | null | undefined)?.[AUTO_MERGE_ORIGIN_KEY];
      const now = new Date();
      const [row] = await db
        .update(changeRequests)
        .set({
          title: values.title,
          ...(input.description !== null ? { description: input.description } : {}),
          headCommitSha: values.headCommitSha,
          baseCommitSha: values.baseCommitSha,
          updatedAt: now,
          // What a create writes on its row, merged so every other key stays.
          // The update is activity (lastActivitySql).
          metadata: withLastActivity(
            now,
            typeof marker === 'string'
              ? sql`coalesce(${changeRequests.metadata}, '{}'::jsonb) || ${JSON.stringify({ [AUTO_MERGE_ORIGIN_KEY]: marker })}::jsonb`
              : undefined,
          ),
        })
        // Open only: a merge or close that won the row meanwhile keeps it, and the create writes a new one.
        .where(and(eq(changeRequests.crId, open.crId), eq(changeRequests.status, 'open')))
        .returning();
      if (row) return { row, updated: true };
    }
    // Inside this transaction: each number allocation is a savepoint.
    const row = await insertChangeRequest(values, withDbTransaction);
    return row ? { row, updated: false } : null;
  });
}
