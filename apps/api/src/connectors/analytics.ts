/**
 * Connector product events (`connector_added`, `connector_connected`). Each
 * carries the `app` label of `connectorAppLabel` (app-label.ts).
 */
import { connectors } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import type { Context } from 'hono';

import { captureActorEvent } from '../analytics/actor-event';
import { db } from '../shared/db';
import { connectorAppLabel } from './app-label';

export { connectorAppLabel };

/** The provider and app label of a stored connector, or null when it is gone. */
async function storedConnectorLabels(
  workspaceId: string,
  slug: string,
): Promise<{ provider: string; app: string | null } | null> {
  const [row] = await db
    .select({ provider: connectors.providerType, config: connectors.config })
    .from(connectors)
    .where(and(eq(connectors.projectId, workspaceId), eq(connectors.slug, slug)))
    .limit(1);
  if (!row) return null;
  return { provider: row.provider, app: connectorAppLabel(row.provider, row.config) };
}

/**
 * Queue a connector event for the actor of this request (analytics/actor-event.ts).
 * With `slug`, the provider and app come from the stored connector; the slug itself
 * is never sent.
 */
export function captureConnectorEvent(
  c: Context,
  input: {
    workspaceId: string;
    accountId: string;
    userId: string;
    event: 'connector_added' | 'connector_connected';
    slug?: string;
    provider?: string | null;
    app?: string | null;
    properties?: Record<string, string | boolean | null>;
  },
): void {
  const labels = input.slug
    ? storedConnectorLabels(input.workspaceId, input.slug).catch(() => null)
    : Promise.resolve(null);
  captureActorEvent(c, {
    workspaceId: input.workspaceId,
    accountId: input.accountId,
    userId: input.userId,
    event: input.event,
    properties: labels.then((stored) => ({
      ...input.properties,
      provider: stored?.provider ?? input.provider ?? null,
      app: stored?.app ?? input.app ?? null,
    })),
  });
}
