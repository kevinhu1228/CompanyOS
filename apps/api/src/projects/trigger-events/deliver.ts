/**
 * A provider delivery of connector events. Each event is one workspace event
 * (`connector.<app>.<event>`, deduplicated by the provider's event id) whose
 * bound handlers are the event triggers subscribed to it. The runs fire here,
 * at once, so the ingress answers the provider with their outcome: a 500 makes
 * the provider redeliver, and a redelivery runs a failed run again.
 */
import { connectorConnections, connectors, projectTriggerRuntime } from '@kortix/db';
import { and, eq, inArray } from 'drizzle-orm';
import { logger } from '../../lib/logger';
import { db } from '../../shared/db';
import { projectsView } from '../../workspaces/rows';
import { emitOne, reopenFailedRuns } from '../events/emit';
import { connectorEvent } from '../events/producers';
import { runHandlersNow } from '../lib/trigger-execution-run';
import { ACCOUNT_STATE_FIRE_CODES, PINNED_SESSION_UNAVAILABLE } from '../lib/trigger-fire';
import { triggerFilterMatches } from '../lib/trigger-payload';
import { releaseWebhookDeliveryKey } from '../lib/webhook-delivery';
import type { GitTriggerSpec } from '../trigger-types';
import { eventTriggersEnabled } from './flag';
import { connectorInfo, eventIdempotencyKey, eventPayload } from './payload';
import * as store from './store';
import { eventSourceFor } from './registry';
import { reconcileEventSubscriptionsFromCatalog } from './subscriptions';
import type { EventDelivery, ProviderNotice } from './types';

export interface DeliveryTally {
  fired: number;
  skipped: number;
  /** No subscription row references the delivery's external id. */
  ignored: number;
  failed: number;
  /** How many of `failed` were account-state refusals (billing gate, KRTX-1505):
   *  no retry can fix one, the owner can. The ingress answers 402 only when every
   *  failure was one — a mixed batch keeps the 500-retry contract. */
  refused: number;
  /** The first refusal's error and code, for the ingress's 402. */
  accountState?: { error: string; code: string };
}

/** One project's subscriptions to one delivery: emit the event, run its bound handlers. */
async function deliverToProject(
  provider: string,
  projectId: string,
  rows: readonly store.EventSubscriptionRow[],
  delivery: EventDelivery,
  tally: DeliveryTally,
): Promise<void> {
  // Only a live subscription fires: an errored or parked row (revoked or narrowed
  // account) must not feed sessions while its provider instance winds down.
  const live = rows.filter((row) => row.status === 'active');
  const [project] = await db.select().from(projectsView).where(eq(projectsView.projectId, projectId)).limit(1);
  // Defense in depth: turning the flag off releases the subscriptions, so this is normally unreachable.
  if (live.length === 0 || !project || project.status !== 'active' || !eventTriggersEnabled(project.metadata)) {
    tally.skipped += rows.length;
    return;
  }
  const source = eventSourceFor(provider);
  const runtimes = await db
    .select({ enabled: projectTriggerRuntime.enabled, triggerType: projectTriggerRuntime.triggerType, scheduleSpec: projectTriggerRuntime.scheduleSpec })
    .from(projectTriggerRuntime)
    .where(and(eq(projectTriggerRuntime.projectId, projectId), inArray(projectTriggerRuntime.slug, live.map((row) => row.slug))));
  const specs = runtimes
    .filter((runtime) => runtime.enabled && runtime.triggerType === 'event' && runtime.scheduleSpec)
    .map((runtime) => runtime.scheduleSpec as unknown as GitTriggerSpec)
    .filter((spec) => Boolean(spec.event))
    .filter((spec) => source?.deliveryMatches?.(spec.event?.config ?? {}, delivery.data) ?? true);
  tally.skipped += live.length - specs.length + (rows.length - live.length);
  if (specs.length === 0) return;

  const connector = specs[0]!.event!.connector;
  const { app } = await connectorInfo(projectId, connector);
  const type = delivery.type || specs[0]!.event!.type;
  const bound = specs.map((spec) => {
    const payload = eventPayload({ spec, provider, app, eventId: delivery.eventId, type: delivery.type || spec.event!.type, occurredAt: delivery.occurredAt, data: delivery.data });
    return {
      spec,
      source: 'event' as const,
      payload,
      fireKey: eventIdempotencyKey(projectId, spec.slug, delivery.eventId),
      runsInline: true,
      skip: triggerFilterMatches(spec, payload) ? null : 'event did not match the trigger filter',
    };
  });
  // A provider retry of an event whose run dead-lettered or lost its session
  // runs again instead of replaying that outcome (webhook-delivery.ts).
  for (const run of bound) await releaseWebhookDeliveryKey(run.fireKey, { byEvent: true });
  const emitted = await emitOne(
    projectId,
    connectorEvent({ app, provider, connector, eventType: type, eventId: delivery.eventId, occurredAt: delivery.occurredAt, data: delivery.data }),
    bound,
  );
  const runs = emitted.event.deduped ? await reopenFailedRuns(emitted.runs) : emitted.runs;
  const results = await runHandlersNow(runs.filter((run) => run.status === 'queued'), { retry: false });
  tally.skipped += emitted.runs.length - results.length;
  for (const run of results) {
    const result = run.result;
    if (run.outcome === 'fired' || run.outcome === 'queued') {
      if (result?.deduped) tally.skipped += 1;
      else tally.fired += 1;
    } else if (run.outcome === 'skipped') {
      tally.skipped += 1;
    } else {
      tally.failed += 1;
      // Account state, not a server fault: the billing gate's convention. The
      // provider retries a 5xx forever, so the ingress must not answer one.
      // A pinned session that cannot take the prompt is the same: no retry fixes it.
      if (result?.errorCode && (ACCOUNT_STATE_FIRE_CODES.has(result.errorCode) || result.errorCode === PINNED_SESSION_UNAVAILABLE)) {
        tally.refused += 1;
        if (!tally.accountState) tally.accountState = { error: result.error ?? 'trigger fire failed', code: result.errorCode };
      } else {
        logger.warn('[trigger-events] fire failed', { projectId, error: result?.error ?? run.reason });
      }
    }
  }
}

export async function deliverEvents(provider: string, deliveries: readonly EventDelivery[]): Promise<DeliveryTally> {
  const tally: DeliveryTally = { fired: 0, skipped: 0, ignored: 0, failed: 0, refused: 0 };
  for (const delivery of deliveries) {
    // Zero rows: an instance of another environment sharing the provider project. Never unsubscribe it.
    const rows = await store.rowsByExternalId(provider, delivery.externalId);
    if (rows.length === 0) tally.ignored += 1;
    const byProject = new Map<string, store.EventSubscriptionRow[]>();
    for (const row of rows) byProject.set(row.projectId, [...(byProject.get(row.projectId) ?? []), row]);
    for (const [projectId, projectRows] of byProject) {
      await deliverToProject(provider, projectId, projectRows, delivery, tally);
    }
  }
  return tally;
}

export async function applyNotices(provider: string, notices: readonly ProviderNotice[]): Promise<void> {
  for (const notice of notices) {
    if (notice.kind === 'subscription_disabled') {
      await store.markErrorByExternalId(
        provider,
        notice.externalId,
        `The app disabled this subscription: ${notice.reason} Save the trigger again to re-subscribe.`,
      );
    } else if (notice.kind === 'connection_expired') {
      await store.markErrorByConnectedAccount(
        provider,
        notice.connectionExternalId,
        `The connected account expired: ${notice.reason} Reconnect the app to resume this trigger.`,
      );
    } else {
      await activateConnection(notice.connectionId);
    }
  }
}

/**
 * A person finished connecting an account outside any open Kortix page (a CLI or
 * agent link): finalize it the way the connect route does, then let the project's
 * event triggers pick the account up. Unknown connections (another environment
 * sharing the provider project) are ignored. Never throws.
 */
async function activateConnection(connectionId: string): Promise<void> {
  try {
    const [row] = await db
      .select({
        projectId: connectorConnections.projectId,
        accountId: connectorConnections.accountId,
        ownerType: connectorConnections.ownerType,
        ownerId: connectorConnections.ownerId,
        slug: connectors.slug,
      })
      .from(connectorConnections)
      .innerJoin(connectors, eq(connectors.connectorId, connectorConnections.connectorId))
      .where(eq(connectorConnections.connectionId, connectionId))
      .limit(1);
    if (!row) return;
    // Loaded on use: the connector routes' deps reach back into projects/.
    const { dbConnectorRouterDeps } = await import('../../connectors/db-deps');
    const owner = row.ownerType === 'project' ? 'project' : 'me';
    await dbConnectorRouterDeps.connectorFinalize?.(
      row.projectId,
      row.slug,
      owner === 'me' ? (row.ownerId ?? '') : '',
      { connectionId },
      owner,
    );
    await reconcileEventSubscriptionsFromCatalog(row.projectId, row.accountId);
  } catch (error) {
    logger.warn('[trigger-events] connection activation failed', {
      connectionId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
