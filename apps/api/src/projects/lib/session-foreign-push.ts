/**
 * What vouches for a session's own branch before its change requests merge by
 * themselves (change-request-automerge.ts). Two server-managed keys of
 * `project_sessions.metadata`; `POST` and `PATCH /sessions` refuse both.
 *
 * - The pushed tip (`SESSION_PUSHED_TIP_KEY`): the commit the session's own
 *   latest move of its branch through Kortix left there. Written when the
 *   project flag `change_request_automerge` is on, after the upstream accepted
 *   the move: a push through the git proxy (its report-status says `ok` for
 *   the ref) or a server path that moved the branch for the session (a file
 *   commit, a change-request merge into it).
 * - The foreign mark (`SESSION_FOREIGN_PUSH_KEY`): the branch moved outside
 *   the session's own pushes. A push or a server move by anyone else marks
 *   the owner, and so does a session push whose old commit is not the recorded
 *   tip: someone moved the branch past Kortix (a push straight to the Git
 *   provider) before it. Nothing clears the mark.
 *
 * An automatic merge needs no mark AND a head equal to the recorded tip. A
 * move nobody recorded (a push straight to the provider, a failed record
 * write) leaves the branch at a commit that is not the recorded tip, so the
 * request holds for a person: every gap fails closed.
 */
import { projectSessions } from '@kortix/db';
import { and, eq, inArray, ne, sql } from 'drizzle-orm';
import { resolveFeatureFlag } from '../../feature-flags/registry';
import { logger } from '../../lib/logger';
import { db } from '../../shared/db';
import type { ProjectRow } from './serializers';
import type { SERVER_MANAGED_SESSION_METADATA_KEYS } from './session-metadata-keys';
import { projectSessionMetadataMerge } from './session-metadata-merge';

/** `project_sessions.metadata` key of the mark: `{ at }`, the time of the latest such move. It names no one. */
export const SESSION_FOREIGN_PUSH_KEY = 'auto_merge_foreign_push' satisfies (typeof SERVER_MANAGED_SESSION_METADATA_KEYS)[number];

/** `project_sessions.metadata` key of the pushed tip: `{ sha, at }`. All zeros: the session deleted its branch. */
export const SESSION_PUSHED_TIP_KEY = 'auto_merge_pushed_tip' satisfies (typeof SERVER_MANAGED_SESSION_METADATA_KEYS)[number];

/** The hold code: the branch may hold commits the session did not push through Kortix. A person decides. */
export const CR_AUTOMERGE_FOREIGN_PUSH = 'CR_AUTOMERGE_FOREIGN_PUSH';

/** The reason of a `CR_AUTOMERGE_FOREIGN_PUSH` hold: the cause only, one sentence. It names the branch, never a person or a commit. */
export function foreignPushReason(branch: string): string {
  return `Branch "${branch}" moved outside this session's own pushes through Kortix.`;
}

const ZERO_SHA = /^0+$/;

/**
 * Marks each session of `projectId` whose own branch is one of `branches`,
 * except the pushing session itself. Returns how many sessions it marked.
 * Throws when the write fails: the caller refuses the push.
 */
export async function markForeignSessionBranchPush(input: {
  projectId: string;
  branches: readonly string[];
  /** The pushing session; null for a person's push. */
  pusherSessionId: string | null;
}): Promise<number> {
  if (input.branches.length === 0) return 0;
  const marked = await db
    .update(projectSessions)
    .set({ metadata: projectSessionMetadataMerge({ [SESSION_FOREIGN_PUSH_KEY]: { at: new Date().toISOString() } }) })
    .where(
      and(
        eq(projectSessions.projectId, input.projectId),
        inArray(projectSessions.branchName, [...input.branches]),
        input.pusherSessionId ? ne(projectSessions.sessionId, input.pusherSessionId) : undefined,
      ),
    )
    .returning({ sessionId: projectSessions.sessionId });
  return marked.length;
}

/**
 * Records a move of `branch` from `oldSha` to `newSha` by session `sessionId`
 * itself, after the upstream accepted it. Only when `branch` is that
 * session's own branch; else it writes nothing.
 *
 * Continuity, in the same statement under the row lock: when `oldSha` is not
 * the recorded tip, the branch moved outside the session's own pushes, and
 * the session is marked too. With no tip recorded yet, only an all-zero
 * `oldSha` (the move creates the branch) is the session's own: the platform
 * never creates a session's branch (session-create.ts), its first push does.
 * Throws when the write fails: the recorded tip then is not the branch tip,
 * and the next check holds.
 */
export async function recordSessionBranchMove(input: {
  projectId: string;
  sessionId: string;
  branch: string;
  oldSha: string;
  newSha: string;
}): Promise<{ recorded: boolean; marked: boolean }> {
  const at = new Date().toISOString();
  const firstIsOwn = ZERO_SHA.test(input.oldSha);
  const rows = (await db.execute(sql`
    with prev as (
      select session_id, metadata -> ${SESSION_PUSHED_TIP_KEY}::text as tip
        from ${projectSessions}
       where session_id = ${input.sessionId}
         and project_id = ${input.projectId}
         and branch_name = ${input.branch}
       for update),
    verdict as (
      select session_id,
             case when tip is null then ${!firstIsOwn}::boolean
                  else (tip ->> 'sha') is distinct from ${input.oldSha}::text end as moved
        from prev)
    update ${projectSessions} s
       set metadata = coalesce(s.metadata, '{}'::jsonb)
         || jsonb_build_object(${SESSION_PUSHED_TIP_KEY}::text, jsonb_build_object('sha', ${input.newSha}::text, 'at', ${at}::text))
         || case when verdict.moved
                 then jsonb_build_object(${SESSION_FOREIGN_PUSH_KEY}::text, jsonb_build_object('at', ${at}::text))
                 else '{}'::jsonb end
      from verdict
     where s.session_id = verdict.session_id
    returning verdict.moved as marked`)) as unknown as Array<{ marked: boolean }>;
  const row = rows[0];
  if (row?.marked) {
    logger.info('[session-branch] the branch moved outside the session\'s own pushes; its requests now hold for a person', {
      projectId: input.projectId,
      sessionId: input.sessionId,
    });
  }
  return { recorded: Boolean(row), marked: row?.marked === true };
}

/**
 * A server path moved `branch` from `oldSha` (null: it created the branch) to
 * `newSha`, after the move landed: a file commit, a change-request merge into
 * it. Project flag `change_request_automerge` on only; flag off, it writes
 * nothing (a later first push with a branch that already exists holds anyway).
 * A move by `moverSessionId` of its own branch is recorded as its push; every
 * other session whose branch it is gets the mark. Never throws: a write that
 * fails leaves the recorded tip behind the branch, and the next check holds.
 */
export async function recordServerBranchMove(input: {
  project: Pick<ProjectRow, 'projectId' | 'defaultBranch' | 'metadata'>;
  branch: string;
  /** The Kortix session that made the move; null for a person outside a session. */
  moverSessionId: string | null;
  oldSha: string | null;
  newSha: string;
}): Promise<void> {
  const { project } = input;
  // No session's branch is the default branch.
  if (input.branch === project.defaultBranch || !resolveFeatureFlag(project.metadata, 'change_request_automerge')) return;
  try {
    await markForeignSessionBranchPush({ projectId: project.projectId, branches: [input.branch], pusherSessionId: input.moverSessionId });
    if (input.moverSessionId) {
      await recordSessionBranchMove({
        projectId: project.projectId,
        sessionId: input.moverSessionId,
        branch: input.branch,
        oldSha: input.oldSha ?? '0'.repeat(input.newSha.length),
        newSha: input.newSha,
      });
    }
  } catch (error) {
    logger.warn('[session-branch] could not record a server move of a branch; a session request from it holds for a person', {
      projectId: project.projectId,
      error: error instanceof Error ? error.name : typeof error,
    });
  }
}

/**
 * What vouches for the session's branch, in one read: `foreign` when it is
 * marked (true for a session that no longer exists: nothing vouches for its
 * branch), and the recorded tip, or null when none is recorded.
 */
export async function sessionBranchProvenance(sessionId: string): Promise<{ foreign: boolean; tip: string | null }> {
  const [row] = await db
    .select({
      marked: sql<boolean>`(${projectSessions.metadata} -> ${SESSION_FOREIGN_PUSH_KEY}::text) is not null`,
      tip: sql<string | null>`${projectSessions.metadata} -> ${SESSION_PUSHED_TIP_KEY}::text ->> 'sha'`,
    })
    .from(projectSessions)
    .where(eq(projectSessions.sessionId, sessionId))
    .limit(1);
  if (!row) return { foreign: true, tip: null };
  return { foreign: row.marked === true, tip: row.tip ?? null };
}
