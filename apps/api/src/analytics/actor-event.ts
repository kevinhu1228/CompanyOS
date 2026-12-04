/**
 * Product events for an action a person or an agent takes: adding a connector,
 * creating a trigger, publishing an artifact. Agents do most of this work, so
 * counting only a person's own requests hides most of it (decision 2026-12-03,
 * rule 8 of the product-analytics skill). The event says who acted in `actor`:
 *
 *   person      a browser sign-in or a personal CLI token
 *   agent       a session's own token, in a session a person started: the event
 *               counts for that person
 *   automation  a session's own token, in a session a trigger, a channel, an API
 *               call or the system started: the event counts for the account owner
 *
 * An API key, a service account or an OAuth app sends nothing.
 */
import { projectSessions } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import type { Context } from 'hono';

import { captureAccountProductEvent } from '../iam/account-analytics';
import { analyticsSource } from '../middleware/analytics-source';
import { callerKortixSessionId } from '../middleware/caller-session';
import { db } from '../shared/db';
import {
  captureProductEvent,
  type ProductEvent,
  type ProductEventProperties,
} from '../shared/product-analytics';

export type EventActor = 'person' | 'agent' | 'automation';

/** The person who started a session of this workspace, or null when no person did. */
export async function sessionStarterOf(sessionId: string, workspaceId: string): Promise<string | null> {
  const [row] = await db
    .select({ createdBy: projectSessions.createdBy, initiatorType: projectSessions.initiatorType })
    .from(projectSessions)
    .where(and(eq(projectSessions.sessionId, sessionId), eq(projectSessions.projectId, workspaceId)))
    .limit(1);
  return row?.initiatorType === 'member' ? (row.createdBy ?? null) : null;
}

/**
 * Who the request acts for. `userId`: the request's user as the route resolved
 * it. Null: an API key, a service account or an OAuth app (nothing is sent).
 */
export async function eventActorOf(
  c: Context,
  workspaceId: string,
  userId: string | null | undefined,
): Promise<{ actor: EventActor; userId: string | null } | null> {
  const sessionId = callerKortixSessionId(c);
  if (sessionId) {
    const starter = await sessionStarterOf(sessionId, workspaceId);
    return starter ? { actor: 'agent', userId: starter } : { actor: 'automation', userId: null };
  }
  const authType = c.get('authType') as string | undefined;
  if ((authType === 'supabase' || authType === 'pat') && userId) return { actor: 'person', userId };
  return null;
}

/**
 * Queue one event for the actor of this request. Returns at once: the session
 * lookup runs in the background and a failure sends nothing.
 */
export function captureActorEvent(
  c: Context,
  input: {
    workspaceId: string;
    accountId: string;
    userId: string | null | undefined;
    event: ProductEvent;
    /** A promise when a property needs a read (a connector's app). */
    properties?: ProductEventProperties | Promise<ProductEventProperties>;
    dedupeKey?: string;
  },
): void {
  // Read from the request now: the context is not ours once the handler returns.
  const source = analyticsSource(c);
  void Promise.all([eventActorOf(c, input.workspaceId, input.userId), input.properties])
    .then(([who, extra]) => {
      if (!who) return;
      const properties = { project_id: input.workspaceId, ...extra, actor: who.actor, source };
      const event = { event: input.event, accountId: input.accountId, properties, dedupeKey: input.dedupeKey };
      if (who.userId) captureProductEvent({ ...event, userId: who.userId });
      else captureAccountProductEvent(event);
    })
    .catch(() => {
      // Telemetry never fails the request.
    });
}
