/**
 * Events an App connector posts (`POST …/apps/<appId>/connector-events` with
 * its App token). Each lands as `connector.<slug>.<type>` for the connector
 * bound to the App (`provider: app`, `app: <slug>`), only for a type its
 * manifest declares (connectors.events, synced from `GET /kortix/connector`).
 * They read under the App's access policy, deduplicate by the App's event id,
 * and count against the workspace's daily event quota, as App events do.
 */
import { connectorConnections, connectors } from '@kortix/db';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '../shared/db';
import { emitWorkspaceEvents, loadEventTriggers } from '../projects/surface';
import { anyGlobMatches } from '../events/envelope';
import type { EventInput } from '../events/envelope';
import type { ConnectorEventType } from './connector-events';
import { appConnectorEventType } from './app-connector';
import { defaultConnectionIdForConnector, resolveConnectionCredentialValue } from './credentials';

/** At most this many events in one request. */
export const CONNECTOR_EVENTS_MAX_BATCH = 50;

export interface PostedConnectorEvent {
  type: string;
  id?: string | null;
  subject?: string | null;
  data?: Record<string, unknown>;
}

export interface ConnectorEventsResult {
  connector: string;
  accepted: number;
  deduped: number;
  /** Trigger runs the events queued. */
  runs: number;
}

/** The body: one event, or `{ events: [...] }`, plus the optional `connector` slug. */
export function parseConnectorEventsBody(body: Record<string, unknown>): { connector: string | null; events: PostedConnectorEvent[] } | { error: string } {
  const list = Array.isArray(body.events) ? body.events : [body];
  if (list.length === 0 || list.length > CONNECTOR_EVENTS_MAX_BATCH) return { error: `Send 1 to ${CONNECTOR_EVENTS_MAX_BATCH} events` };
  const events: PostedConnectorEvent[] = [];
  for (const [i, raw] of list.entries()) {
    const entry = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
    if (!entry || typeof entry.type !== 'string' || !entry.type.trim()) return { error: `events[${i}].type is required: one your /kortix/connector declares` };
    if (entry.data !== undefined && (typeof entry.data !== 'object' || entry.data === null || Array.isArray(entry.data))) return { error: `events[${i}].data must be an object` };
    events.push({
      type: entry.type.trim(),
      id: typeof entry.id === 'string' && entry.id.trim() ? entry.id.trim().slice(0, 200) : null,
      subject: typeof entry.subject === 'string' && entry.subject.trim() ? entry.subject.trim().slice(0, 200) : null,
      data: (entry.data as Record<string, unknown> | undefined) ?? {},
    });
  }
  const connector = typeof body.connector === 'string' && body.connector.trim() ? body.connector.trim() : null;
  return { connector, events };
}

/** The connectors this App serves in the workspace, with the events each declares. */
async function boundConnectors(projectId: string, appSlug: string): Promise<Array<{ slug: string; events: ConnectorEventType[] }>> {
  const rows = await db
    .select({ slug: connectors.slug, events: connectors.events })
    .from(connectors)
    .where(and(
      eq(connectors.projectId, projectId),
      eq(connectors.providerType, 'app'),
      sql`${connectors.config}->>'app' = ${appSlug}`,
    ));
  return rows.map((row) => ({ slug: row.slug, events: (row.events as unknown as ConnectorEventType[] | null) ?? [] }));
}

export class ConnectorEventsRefusal extends Error {}

export async function ingestConnectorEvents(input: {
  projectId: string;
  appId: string;
  appSlug: string;
  connector: string | null;
  events: readonly PostedConnectorEvent[];
  now?: Date;
}): Promise<ConnectorEventsResult> {
  const bound = await boundConnectors(input.projectId, input.appSlug);
  if (bound.length === 0) {
    throw new ConnectorEventsRefusal(`No connector serves App "${input.appSlug}": add one to kortix.yaml (connectors: - slug: <name>, provider: app, app: ${input.appSlug}) and ship it`);
  }
  const target = input.connector ? bound.find((row) => row.slug === input.connector) : bound.length === 1 ? bound[0] : undefined;
  if (!target) {
    throw new ConnectorEventsRefusal(input.connector
      ? `Connector "${input.connector}" is not served by App "${input.appSlug}" (it serves: ${bound.map((row) => row.slug).join(', ')})`
      : `App "${input.appSlug}" serves several connectors (${bound.map((row) => row.slug).join(', ')}): name one in "connector"`);
  }
  const declared = new Set(target.events.map((event) => event.type));
  const inputs: EventInput[] = [];
  for (const event of input.events) {
    const type = appConnectorEventType(target.slug, event.type);
    if (!declared.has(type)) {
      throw new ConnectorEventsRefusal(`"${event.type}" is not an event connector "${target.slug}" declares: list it in GET /kortix/connector, then redeploy the App (declared: ${[...declared].map((full) => full.split('.').slice(2).join('.')).join(', ') || 'none'})`);
    }
    inputs.push({
      type,
      source: `connector:${target.slug}`,
      subject: event.subject ?? null,
      data: event.data ?? {},
      actor: { type: 'agent', id: `app:${input.appSlug}` },
      // The App's own content: it reads under the App's access policy.
      audience: [`app:${input.appId}`],
      dedupKey: event.id ? `connector:${target.slug}:${event.id}` : null,
    });
  }
  const emitted = await emitWorkspaceEvents(input.projectId, inputs.map((event) => ({ event })), { now: input.now ?? new Date(), quota: true });
  return {
    connector: target.slug,
    accepted: emitted.filter((item) => !item.event.deduped).length,
    deduped: emitted.filter((item) => item.event.deduped).length,
    // A deduplicated event answers with its stored runs: they ran for the first post, not this one.
    runs: emitted.reduce((sum, item) => sum + (item.event.deduped ? 0 : item.runs.filter((run) => run.status === 'queued').length), 0),
  };
}

/**
 * Re-read the manifest of every connector an App serves, after the App's new
 * release went live: its actions and events may have changed. Best effort; a
 * failure leaves the connector's last catalog and its error on the row.
 */
export async function refreshAppConnectors(projectId: string, accountId: string, appSlug: string): Promise<number> {
  const rows = await db
    .select({ connectorId: connectors.connectorId })
    .from(connectors)
    .where(and(eq(connectors.projectId, projectId), eq(connectors.providerType, 'app'), sql`${connectors.config}->>'app' = ${appSlug}`));
  if (rows.length === 0) return 0;
  const { syncProjectConnectors } = await import('./sync');
  for (const row of rows) await syncProjectConnectors(projectId, accountId, { force: true, onlyConnectorId: row.connectorId });
  return rows.length;
}

/**
 * The declared types of each connector this App serves that at least one
 * enabled Event trigger names: what the App should watch. Short types
 * (`deal.won`), per connector.
 */
export async function listenedConnectorEvents(projectId: string, appSlug: string): Promise<Array<{ connector: string; types: string[] }>> {
  const [bound, handlers] = await Promise.all([boundConnectors(projectId, appSlug), loadEventTriggers(projectId)]);
  const globs = handlers.flatMap((handler) => (handler.spec.type === 'log' ? handler.spec.log?.types ?? [] : []));
  return bound.map((row) => ({
    connector: row.slug,
    types: row.events
      .filter((event) => anyGlobMatches(globs, event.type))
      .map((event) => event.type.split('.').slice(2).join('.')),
  }));
}

/**
 * The workspace account an App connector polls with, for this one poll: the
 * connector's default shared account and its credential. The same handoff an
 * action call gets (gateway.ts); the App stores nothing. Null when the
 * connector has no default shared account.
 */
export async function connectorAccountForApp(
  projectId: string,
  appSlug: string,
  connector: string | null,
): Promise<{ connector: string; label: string; credential: string | null } | null> {
  const rows = await db
    .select({ connectorId: connectors.connectorId, slug: connectors.slug })
    .from(connectors)
    .where(and(eq(connectors.projectId, projectId), eq(connectors.providerType, 'app'), sql`${connectors.config}->>'app' = ${appSlug}`));
  const target = connector ? rows.find((row) => row.slug === connector) : rows.length === 1 ? rows[0] : undefined;
  if (!target) {
    throw new ConnectorEventsRefusal(rows.length === 0
      ? `No connector serves App "${appSlug}"`
      : `Name the connector: App "${appSlug}" serves ${rows.map((row) => row.slug).join(', ')}`);
  }
  const connectionId = await defaultConnectionIdForConnector(target.connectorId);
  if (!connectionId) return null;
  const [account] = await db.select({ label: connectorConnections.label }).from(connectorConnections)
    .where(eq(connectorConnections.connectionId, connectionId)).limit(1);
  return {
    connector: target.slug,
    label: account?.label ?? target.slug,
    credential: await resolveConnectionCredentialValue({ connectorId: target.connectorId, connectionId }),
  };
}
