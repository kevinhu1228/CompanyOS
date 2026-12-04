import { GIT_HOSTING_DEPENDENCY_MESSAGE } from '../shared/git-hosting-dependency';
/**
 * The status writes of a connector connection (`connector_connections.status`).
 *
 * A revoke is sticky against stale writers. An offboarding, a person's
 * Disconnect, an unpaired computer, or a removed email install revokes the
 * account, and a write that STARTED before the revoke must not undo it: an
 * OAuth callback whose sign-in tab was still open, a device-flow poll, a
 * Composio finalize. Each transition is a compare-and-set
 * (`shared/status-transition.ts`):
 *
 *   - `connect`: a reconnect. Only a `reconnect` (Activate, a pasted
 *     credential, a paired machine) leaves `revoked` unconditionally; a
 *     `start` (an authorization just begun, by a person or an agent session)
 *     never does: the completion below decides.
 *   - `complete`: an in-flight completion. It leaves `revoked` only when the
 *     revoke (`metadata.revokedAt`) is older than the flow (`startedAt`): a
 *     sign-in a person started on a revoked account still reconnects it.
 *   - `fail`: an authorization failed. A revoked account stays revoked.
 *   - `revoke`: records `metadata.revokedAt` and expires the account's pending
 *     OAuth sessions, so their callbacks find no session to complete.
 */

import { connectionCredentials, connectionOAuthSessions, connectorConnections } from '@kortix/db';
import { type SQL, and, eq, inArray, or, sql } from 'drizzle-orm';
import type { PgUpdateSetSource } from 'drizzle-orm/pg-core';

import { db } from '../shared/db';
import { qualifiedColumn } from '../shared/sql-qualified-column';
import { type StatusExecutor, transitionStatus, transitionStatusAll } from '../shared/status-transition';

type ConnectionRow = typeof connectorConnections.$inferSelect;
type ConnectionSet = PgUpdateSetSource<typeof connectorConnections>;
type ConnectionStatus = ConnectionRow['status'];

const CONNECTION_TRANSITIONS = {
  connect: { from: ['active', 'error', 'revoked'], to: 'active' },
  complete: { from: ['active', 'error', 'revoked'], to: 'active' },
  fail: { from: ['active', 'error'], to: 'error' },
  revoke: { from: ['active', 'error', 'revoked'], to: 'revoked' },
} as const satisfies Record<string, { from: readonly ConnectionStatus[]; to: ConnectionStatus }>;

/**
 * `revoked` only when a recorded revoke predates `startedAt` (ISO strings sort
 * by time). A revoked row with no `revokedAt` (the 2026-09-17 migration stamped
 * only `updated_at`) cannot prove it predates the flow, so it stays revoked: a
 * missing stamp is not the epoch.
 */
function revokedBefore(startedAt: Date): SQL {
  return or(
    sql`${connectorConnections.status} <> 'revoked'`,
    sql`(
      ${connectorConnections.metadata}->>'revokedAt' IS NOT NULL
      AND ${connectorConnections.metadata}->>'revokedAt' < ${startedAt.toISOString()}
    )`,
  )!;
}

/**
 * A completion that started at `startedAt` marks the account active. False:
 * the account was revoked after the flow started (or is gone). A null
 * `startedAt` (the flow recorded no start) never leaves `revoked`.
 */
export async function completeConnection(
  connectionId: string,
  startedAt: Date | null,
  set: ConnectionSet = {},
  exec: StatusExecutor = db,
): Promise<boolean> {
  const moved = await transitionStatus(
    connectorConnections,
    connectorConnections.status,
    CONNECTION_TRANSITIONS.complete,
    {
      where: eq(connectorConnections.connectionId, connectionId),
      set: { ...set, metadata: set.metadata ?? sql`${connectorConnections.metadata} - 'revokedAt'`, updatedAt: new Date() },
      guard: startedAt ? revokedBefore(startedAt) : sql`${connectorConnections.status} <> 'revoked'`,
    },
    exec,
  );
  return moved.applied;
}

/**
 * WHAT moves the account: `reconnect` is a deliberate turn-on (Activate, a
 * pasted credential, a paired machine); `start` is an authorization just
 * begun, whose sign-in has not happened yet. The kind of operation decides,
 * never who calls: a person and an agent session acting for one are the same.
 */
export type ConnectAuthority = 'reconnect' | 'start';

/**
 * An account connects from any status. Only a `reconnect` leaves `revoked`
 * here: a `start` on a revoked account waits for its completion
 * (`completeConnection`), so a sign-in tab opened before the revoke cannot
 * undo it. The guard makes that part of the UPDATE, so a concurrent revoke
 * still wins.
 */
export async function connectConnection(
  connectionId: string,
  set: ConnectionSet = {},
  exec: StatusExecutor = db,
  authority: ConnectAuthority = 'start',
): Promise<ConnectionRow | null> {
  const moved = await transitionStatus(
    connectorConnections,
    connectorConnections.status,
    CONNECTION_TRANSITIONS.connect,
    {
      where: eq(connectorConnections.connectionId, connectionId),
      set: { ...set, metadata: set.metadata ?? sql`${connectorConnections.metadata} - 'revokedAt'`, updatedAt: new Date() },
      ...(authority === 'reconnect' ? {} : { guard: sql`${connectorConnections.status} <> 'revoked'` }),
    },
    exec,
  );
  if (!moved.applied && authority === 'start') await expirePendingOAuthSessions(connectionId, exec);
  return moved.applied ? moved.row : null;
}

/**
 * A start that found the account revoked expires the sessions waiting
 * on it: a revoke expires the sessions of a row it moved, but a start on a row
 * that is ALREADY revoked never moved it, so its poll would otherwise find a
 * pending session and store a token on an account a person turned off.
 */
async function expirePendingOAuthSessions(
  connectionId: string,
  exec: Pick<typeof db, 'update'>,
): Promise<void> {
  await exec
    .update(connectionOAuthSessions)
    .set({ status: 'expired', updatedAt: new Date() })
    .where(and(eq(connectionOAuthSessions.connectionId, connectionId), eq(connectionOAuthSessions.status, 'pending')));
}

/** An authorization failed: `error`, unless the account is revoked. */
export async function failConnection(connectionId: string, exec: StatusExecutor = db): Promise<void> {
  await transitionStatus(
    connectorConnections,
    connectorConnections.status,
    CONNECTION_TRANSITIONS.fail,
    { where: eq(connectorConnections.connectionId, connectionId), set: { updatedAt: new Date() } },
    exec,
  );
}

/**
 * Revoke every account `where` selects. Records the revoke time, merges
 * `metadata` (a `revokedReason`), and expires their pending OAuth sessions.
 * `pendingOnly` skips an account whose authorization already completed.
 * Returns the revoked rows.
 */
export async function revokeConnections(
  where: SQL | undefined,
  options: { set?: ConnectionSet; metadata?: Record<string, unknown>; pendingOnly?: boolean } = {},
  exec: Pick<typeof db, 'update' | 'select' | 'transaction'> = db,
): Promise<ConnectionRow[]> {

  const merge = { ...(options.metadata ?? {}), revokedAt: new Date().toISOString() };
  const revoke = async (tx: Pick<typeof db, 'update' | 'select'>): Promise<ConnectionRow[]> => {
    if (!options.pendingOnly) {
      await tx.select({ id: connectorConnections.connectionId }).from(connectorConnections).where(where).for('update');
      const { projectGitConnections } = await import('@kortix/db');
      const source = tx.select({ id: sql<string>`${connectorConnections.connectionId}::text` }).from(connectorConnections).where(where);
      const [reference] = await tx.select({ id: projectGitConnections.connectionId }).from(projectGitConnections).where(and(eq(projectGitConnections.authMethod, 'oauth'), sql`${projectGitConnections.metadata}->>'hosting_connection_id' IN (${source})`)).limit(1);
      if (reference) {
        const { HTTPException } = await import('hono/http-exception');
        throw new HTTPException(409, { message: GIT_HOSTING_DEPENDENCY_MESSAGE });
      }
    }
    // A completing credential write locks the row before it inserts. The
    // guard's NOT EXISTS reads its own statement's snapshot, so take the lock
    // first: the UPDATE then starts after that write committed and sees it.
    if (options.pendingOnly) {
      await tx.select({ id: connectorConnections.connectionId }).from(connectorConnections).where(where).for('update');
    }
    const rows = await transitionStatusAll(
      connectorConnections,
      connectorConnections.status,
      CONNECTION_TRANSITIONS.revoke,
      {
        where,
        ...(options.pendingOnly ? { guard: sql`
          ${qualifiedColumn(connectorConnections.metadata)}->>'connected_account_id' IS NULL
          AND coalesce(${qualifiedColumn(connectorConnections.metadata)}->>'is_no_auth', 'false') <> 'true'
          AND NOT EXISTS (SELECT 1 FROM ${connectionCredentials}
            WHERE ${connectionCredentials.connectionId} = ${qualifiedColumn(connectorConnections.connectionId)})
        ` } : {}),
        set: {
          ...options.set,
          metadata: sql`coalesce(${connectorConnections.metadata}, '{}'::jsonb) || ${JSON.stringify(merge)}::jsonb`,
          updatedAt: new Date(),
        },
      },
      tx,
    );
    if (rows.length > 0) {
      await tx
        .update(connectionOAuthSessions)
        .set({ status: 'expired', updatedAt: new Date() })
        .where(
          and(
            inArray(
              connectionOAuthSessions.connectionId,
              rows.map((row) => row.connectionId),
            ),
            eq(connectionOAuthSessions.status, 'pending'),
          ),
        );
    }
    return rows;
  };
  return exec.transaction(revoke);
}
