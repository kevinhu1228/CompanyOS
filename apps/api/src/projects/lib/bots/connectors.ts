/**
 * A Bot's apps switch (flag `kortix_bot`): the connectors its sessions may
 * not use (`bots.blocked_connectors`). The limit rides on the per-session
 * connector bindings every session already has (session-connector-bindings.ts),
 * never on the agent's grant, so a switch changes this Bot only:
 *
 * - Every connector of the project that is not blocked is bound to the
 *   connection the session would use by default (the project-default rule
 *   for the session's person and visibility).
 * - `connector_bindings_inherit_unbound` turns false, so a blocked connector,
 *   and any connector without a bound connection, resolves to nothing: the
 *   call is denied as not connected.
 *
 * The connector call resolves the bindings on every call, so a change holds
 * from the session's next connector call; nothing is pushed to the sandbox.
 * Applied when the Bot's chat session is created or reopened
 * (`ensureBotChat`), when the Bot starts a child session (`recordBotChildRun`),
 * and to every open chat when the list changes (`updateBot`).
 *
 * Known limit: a connector with several accounts and no default resolves to
 * no single account, so it stays unbound (unusable) in a limited session.
 */
import { connectors, projectSessionConnectorBindings, projectSessions } from '@kortix/db';
import { and, eq, inArray } from 'drizzle-orm';
import { db } from '../../../shared/db';
import { logger } from '../../../lib/logger';
import { canonicalConnectorAlias } from '../../../shared/connector-alias';
import {
  invalidateSessionConnectorLookup,
  resolveProjectDefaultConnectorConnectionOutcome,
  validateSessionConnectorBindings,
} from '../session-connector-bindings';

/** The stored list as canonical, sorted, unique slugs. Pure. */
export function normalizeBlockedConnectors(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const slugs = value.filter((item): item is string => typeof item === 'string' && item.trim() !== '');
  return [...new Set(slugs.map((slug) => canonicalConnectorAlias(slug.trim())))].sort();
}

interface SessionFacts {
  accountId: string;
  createdBy: string | null;
  visibility: 'private' | 'project' | 'restricted';
  configured: boolean;
}

async function sessionFacts(projectId: string, sessionId: string): Promise<SessionFacts | null> {
  const [row] = await db
    .select({
      accountId: projectSessions.accountId,
      createdBy: projectSessions.createdBy,
      visibility: projectSessions.visibility,
      configured: projectSessions.connectorBindingsConfigured,
    })
    .from(projectSessions)
    .where(and(eq(projectSessions.sessionId, sessionId), eq(projectSessions.projectId, projectId)))
    .limit(1);
  if (!row) return null;
  return { ...row, visibility: row.visibility as SessionFacts['visibility'] };
}

/**
 * The binding rows to add for the connectors `blocked` leaves on and the
 * session has not bound yet (`bound`), for the session's person.
 * Unresolvable connectors are left out.
 */
async function allowedBindingRows(projectId: string, sessionId: string, facts: SessionFacts, blocked: ReadonlySet<string>, bound: ReadonlySet<string>) {
  const rows = await db
    .select({ slug: connectors.slug })
    .from(connectors)
    .where(and(eq(connectors.projectId, projectId), eq(connectors.accountId, facts.accountId), eq(connectors.enabled, true)));
  const allowed = [...new Set(rows.map((row) => canonicalConnectorAlias(row.slug)))].filter((slug) => !blocked.has(slug) && !bound.has(slug));
  const actingUserId = facts.createdBy ?? '';
  const out: Array<typeof projectSessionConnectorBindings.$inferInsert> = [];
  for (const alias of allowed) {
    const outcome = await resolveProjectDefaultConnectorConnectionOutcome({
      accountId: facts.accountId,
      projectId,
      alias,
      actingUserId,
      actingPrincipalIsServiceAccount: false,
      visibility: facts.visibility,
    });
    if (outcome.kind !== 'ok') continue;
    const validated = await validateSessionConnectorBindings({
      accountId: facts.accountId,
      projectId,
      actingUserId,
      actingPrincipalIsServiceAccount: false,
      mayManageSystemConnections: false,
      bindings: { [alias]: { connection_id: outcome.connection.connectionId } },
    });
    const binding = validated.ok ? validated.bindings[0] : undefined;
    // A personal account never goes into a shared session (`PERSONAL_CONNECTOR_CONNECTION_REQUIRES_PRIVATE_SESSION`).
    if (!binding || (binding.personal && facts.visibility !== 'private')) continue;
    out.push({
      sessionId,
      projectId,
      accountId: facts.accountId,
      connectorAlias: binding.alias,
      connectorId: binding.connectorId,
      connectionId: binding.connectionId,
      source: 'request',
      createdBy: facts.createdBy,
    });
  }
  return out;
}

/**
 * Put the Bot's connector limit on one session. `blocked` empty lifts a
 * limit this function set before (the session inherits again); on a session
 * that was never limited it does nothing. Best effort: a failure is logged
 * and returns false, and the session keeps its previous scope.
 */
export async function applyBotConnectorLimit(input: { projectId: string; sessionId: string; blocked: readonly string[] }): Promise<boolean> {
  try {
    const facts = await sessionFacts(input.projectId, input.sessionId);
    if (!facts) return false;
    const blocked = new Set(normalizeBlockedConnectors(input.blocked));
    const where = and(
      eq(projectSessionConnectorBindings.sessionId, input.sessionId),
      eq(projectSessionConnectorBindings.projectId, input.projectId),
      eq(projectSessionConnectorBindings.accountId, facts.accountId),
    );
    if (blocked.size === 0) {
      if (!facts.configured) return true;
      await db.transaction(async (tx) => {
        await tx.delete(projectSessionConnectorBindings).where(where);
        await tx
          .update(projectSessions)
          .set({ connectorBindingsConfigured: false, connectorBindingsInheritUnbound: true, updatedAt: new Date() })
          .where(and(eq(projectSessions.sessionId, input.sessionId), eq(projectSessions.projectId, input.projectId)));
      });
    } else {
      // A binding the session already holds for a connector left on stays (a
      // pinned account is kept); a blocked connector's binding goes.
      const existing = await db.select({ alias: projectSessionConnectorBindings.connectorAlias }).from(projectSessionConnectorBindings).where(where);
      const kept = new Set(existing.map((row) => canonicalConnectorAlias(row.alias)).filter((alias) => !blocked.has(alias)));
      const rows = await allowedBindingRows(input.projectId, input.sessionId, facts, blocked, kept);
      const drop = existing.map((row) => row.alias).filter((alias) => blocked.has(canonicalConnectorAlias(alias)));
      await db.transaction(async (tx) => {
        if (drop.length > 0) await tx.delete(projectSessionConnectorBindings).where(and(where, inArray(projectSessionConnectorBindings.connectorAlias, drop)));
        if (rows.length > 0) await tx.insert(projectSessionConnectorBindings).values(rows).onConflictDoNothing();
        await tx
          .update(projectSessions)
          .set({ connectorBindingsConfigured: true, connectorBindingsInheritUnbound: false, updatedAt: new Date() })
          .where(and(eq(projectSessions.sessionId, input.sessionId), eq(projectSessions.projectId, input.projectId)));
      });
    }
    invalidateSessionConnectorLookup(input.sessionId, facts.accountId, input.projectId);
    return true;
  } catch (error) {
    logger.warn('[bots] connector limit not applied', { session_id: input.sessionId, error: error instanceof Error ? error.message : String(error) });
    return false;
  }
}

/** Apply the limit to several sessions, one after the other. */
export async function applyBotConnectorLimitToSessions(projectId: string, sessionIds: readonly string[], blocked: readonly string[]): Promise<void> {
  for (const sessionId of new Set(sessionIds)) await applyBotConnectorLimit({ projectId, sessionId, blocked });
}
