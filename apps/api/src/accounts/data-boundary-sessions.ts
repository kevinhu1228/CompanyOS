/**
 * The "Delete sessions" action of the EU data boundary's `sandbox` blocker.
 *
 * A session whose sandbox sits outside the EU blocks the switch until it is
 * deleted (data-boundary.ts, `foreignSessionSandboxes`). A workspace with many
 * old sessions should not delete them one by one, so this deletes every one of
 * them through the normal session delete (`deleteSession`): the sandbox goes,
 * running work stops, and the session stays in Recently deleted, restorable for 30
 * days. A restore boots a fresh sandbox, in the EU once the switch is on.
 *
 * The caller passed the switch's gate (account.write and a person's
 * credential). Each session then needs:
 * - access to its workspace for sessions (`authorizeProjectAccess`, action
 *   `session`: the first gate of `DELETE /workspaces/:id/sessions/:sid`), and
 * - manager standing on the workspace (`project.members.manage`), or a
 *   session the caller sees and owns (`loadVisibleSession`, the second gate
 *   of that route). A creator who lost the workspace or a private channel
 *   deletes nothing.
 * A manager deletes a member's private session without seeing it: the
 * switch is the account's decision, the blocker never shows titles, and the
 * owner can restore the session for 30 days. A refusal counts as `notAllowed`.
 */
import { HTTPException } from 'hono/http-exception';

import type { Actor } from '../iam/actor';
import { foreignSessionSandboxes } from './data-boundary';

/** One request deletes at most this many sessions; the blocker offers the rest again. */
export const DATA_BOUNDARY_DELETE_LIMIT = 200;
/** Deletes run a few at a time: each is a handful of writes, and the provider removal runs on its own. */
const CONCURRENCY = 4;

export interface DataBoundaryDeleteOutcome {
  /** The ids of the deleted sessions. */
  deleted: string[];
  /** Sessions the caller may not delete. */
  notAllowed: number;
  /** Sessions whose delete failed; a retry may delete them. */
  failed: number;
}

export async function deleteDataBoundarySessions(actor: Actor, accountId: string): Promise<DataBoundaryDeleteOutcome> {
  const boxes = (await foreignSessionSandboxes(accountId)).slice(0, DATA_BOUNDARY_DELETE_LIMIT);
  const outcome: DataBoundaryDeleteOutcome = { deleted: [], notAllowed: 0, failed: 0 };
  if (!boxes.length) return outcome;

  // Loaded here: the session lifecycle pulls a large import graph that this
  // file's importers (the boundary checks on every guarded route) never need.
  const { authorizeProjectAccess, callerHasManagerStanding, deleteSession, loadProjectRow, loadVisibleSession } = await import(
    '../projects/surface'
  );

  type Loaded = Awaited<ReturnType<typeof authorizeProjectAccess>>;
  type Access = { loaded: Loaded; manages: boolean } | { refused: 'notAllowed' | 'failed' };
  const openProject = async (projectId: string): Promise<Access> => {
    const row = await loadProjectRow(projectId);
    if (!row || row.accountId !== accountId) return { refused: 'failed' };
    try {
      const loaded = await authorizeProjectAccess({ userId: actor.userId, projectId, row, action: 'session', actor, isServiceAccount: false });
      return { loaded, manages: await callerHasManagerStanding(loaded, null) };
    } catch (error) {
      if (error instanceof HTTPException && (error.status === 403 || error.status === 404)) return { refused: 'notAllowed' };
      throw error;
    }
  };
  const projects = new Map<string, Promise<Access>>();
  const accessTo = (projectId: string) => {
    let access = projects.get(projectId);
    if (!access) {
      access = openProject(projectId);
      projects.set(projectId, access);
    }
    return access;
  };

  const deleteOne = async (box: (typeof boxes)[number]) => {
    try {
      const access = await accessTo(box.projectId);
      if ('refused' in access) {
        outcome[access.refused] += 1;
        return;
      }
      const mayDelete = access.manages || (await loadVisibleSession(access.loaded, box.sessionId, null, null))?.canManageLifecycle === true;
      if (!mayDelete) {
        outcome.notAllowed += 1;
        return;
      }
      const result = await deleteSession({ projectId: box.projectId, sessionId: box.sessionId, accountId, userId: actor.userId });
      if ('error' in result) outcome.failed += 1;
      else outcome.deleted.push(box.sessionId);
    } catch {
      outcome.failed += 1;
    }
  };

  for (let start = 0; start < boxes.length; start += CONCURRENCY) {
    await Promise.all(boxes.slice(start, start + CONCURRENCY).map(deleteOne));
  }
  return outcome;
}
