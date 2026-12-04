import { HTTPException } from 'hono/http-exception';
import { PROJECT_ACTIONS } from '../../iam';
import { workspaceIdParam } from '../../shared/route-params';
import { assertProjectCapability, getAccountMembership, loadProjectForUser } from './access';

// Every Git hosting and migration surface handles private repository metadata and requires the same administrative authority.
export async function gitAdminScope(c: Parameters<typeof loadProjectForUser>[0]) {
  const projectId = workspaceIdParam(c);
  const loaded = await loadProjectForUser(c, projectId, 'read');
  if (!loaded) throw new HTTPException(404, { message: 'Not found' });
  const membership = await getAccountMembership(loaded.userId, loaded.row.accountId);
  if (!membership || !['owner', 'admin'].includes(membership.accountRole)) throw new HTTPException(403, { message: 'Account owner or admin required' });
  await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_SETTINGS_WRITE);
  await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_CONNECTOR_CONNECTIONS_MANAGE);
  return { projectId, accountId: loaded.row.accountId, userId: loaded.userId, projectRole: loaded.projectRole, effectiveRole: loaded.effectiveRole };
}
