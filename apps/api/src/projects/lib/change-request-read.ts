/**
 * The one read test for a change request. GET, the diff and the merge
 * preview resolve the request through it, and so does every action on one
 * request: merge, revert, close, reopen, edit and request-changes. An action
 * never reaches, nor answers with, a request its caller may not read.
 *
 * Its own module, not a route file: both change request route files call it,
 * and a route module never imports another route module.
 */
import { changeRequests } from '@kortix/db';
import type { SQL } from 'drizzle-orm';
import { PROJECT_ACTIONS } from '../../iam/actions';
import { getCrById } from '../change-requests';
import { assertProjectCapability } from './access';
import { projectReadView } from './project-read-view';

/**
 * A change request this caller may read: `project.gitops.read`, and for a
 * non-manager only a CR they opened or whose origin session they may open.
 * Null answers 404, the same as a CR that does not exist.
 */
export async function readableCr(
  c: Parameters<typeof projectReadView>[0],
  loaded: Parameters<typeof projectReadView>[1],
  crId: string,
) {
  const projectId = loaded.row.projectId;
  await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_GITOPS_READ);
  const cr = await getCrById(crId, projectId);
  if (!cr) return null;
  const view = await projectReadView(c, loaded);
  return (await view.allows({ sessionId: cr.originSessionId, createdBy: cr.createdBy })) ? cr : null;
}

/**
 * The same read test over many requests, as SQL (`ProjectReadView.where`):
 * what an answer about other requests may name. Undefined: the full view.
 */
export async function changeRequestReadFilter(
  c: Parameters<typeof projectReadView>[0],
  loaded: Parameters<typeof projectReadView>[1],
): Promise<SQL | undefined> {
  return (await projectReadView(c, loaded)).where(changeRequests.originSessionId, changeRequests.createdBy);
}
