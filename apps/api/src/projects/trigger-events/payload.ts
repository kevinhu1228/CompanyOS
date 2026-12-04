/**
 * The payload, fire key and connector facts of a connector event (`type:
 * event` triggers). Shared by the delivery (./deliver.ts), the manual fire's
 * synthetic event and the event catalog.
 */
import { connectors } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { db } from '../../shared/db';
import type { GitTriggerSpec } from '../trigger-types';
import { connectorEventApp } from './mcp-source';

export function eventPayload(input: {
  spec: GitTriggerSpec;
  provider: string;
  app: string | null;
  eventId: string;
  type: string;
  occurredAt: string;
  data: unknown;
  firedAt?: Date;
}): Record<string, unknown> {
  return {
    event: {
      id: input.eventId,
      type: input.type,
      provider: input.provider,
      app: input.app,
      connector: input.spec.event?.connector ?? null,
      occurred_at: input.occurredAt,
      data: input.data,
    },
    trigger: { slug: input.spec.slug, type: 'event', kind: 'git' },
    fired_at: (input.firedAt ?? new Date()).toISOString(),
  };
}

export function eventIdempotencyKey(projectId: string, slug: string, eventId: string): string {
  return `trigger:event:${projectId}:${slug}:${eventId}`;
}

/** Provider, app slug (`connectorEventApp`) and id of a declared connector, for a project with this metadata. */
export async function connectorInfo(
  projectId: string,
  slug: string,
): Promise<{ found: boolean; provider: string; app: string | null; connectorId: string | null }> {
  const [connector] = await db
    .select({ connectorId: connectors.connectorId, provider: connectors.providerType, config: connectors.config })
    .from(connectors)
    .where(and(eq(connectors.projectId, projectId), eq(connectors.slug, slug)))
    .limit(1);
  return {
    found: Boolean(connector),
    provider: connector?.provider ?? 'unknown',
    app: connector ? connectorEventApp({ ...connector, slug }) : null,
    connectorId: connector?.connectorId ?? null,
  };
}

