import { connectorConnections, projectGitConnections } from '@kortix/db';
import { and, eq, ne, sql, type SQL } from 'drizzle-orm';
import { HTTPException } from 'hono/http-exception';
import { db } from './db';

/** No destination identifiers are included: another workspace may be private. */
export const GIT_HOSTING_DEPENDENCY_MESSAGE = 'This Git sign-in is used by a workspace repository. Reconnect that repository with another sign-in before deleting or disconnecting this source.';
export async function assertGitHostingConnectionsUnreferenced(where: SQL | undefined): Promise<void> {
  await db.select({ id: connectorConnections.connectionId }).from(connectorConnections).where(where).for('update');
  const source = db.select({ id: sql<string>`${connectorConnections.connectionId}::text` }).from(connectorConnections).where(where);
  const [reference] = await db.select({ id: projectGitConnections.connectionId }).from(projectGitConnections)
    .where(and(eq(projectGitConnections.authMethod, 'oauth'), sql`${projectGitConnections.metadata}->>'hosting_connection_id' IN (${source})`)).limit(1);
  if (reference) throw new HTTPException(409, { message: GIT_HOSTING_DEPENDENCY_MESSAGE });
}
export async function assertGitHostingSourceDeletable(input: { projectId?: string; accountId?: string }): Promise<void> {
  await db.select({ id: connectorConnections.connectionId }).from(connectorConnections).where(input.projectId ? eq(connectorConnections.projectId, input.projectId) : eq(connectorConnections.accountId, input.accountId ?? '')).for('update');
  const [reference] = await db.select({ id: projectGitConnections.connectionId }).from(projectGitConnections)
    .where(and(eq(projectGitConnections.authMethod, 'oauth'), input.projectId
      ? and(sql`${projectGitConnections.metadata}->>'hosting_project_id' = ${input.projectId}`, ne(projectGitConnections.projectId, input.projectId))
      : and(sql`${projectGitConnections.metadata}->>'hosting_account_id' = ${input.accountId}`, ne(projectGitConnections.accountId, input.accountId ?? '')))).limit(1);
  if (reference) throw new HTTPException(409, { message: GIT_HOSTING_DEPENDENCY_MESSAGE });
}
