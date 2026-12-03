/**
 * Integration test (real PostgreSQL): a workspace App as a connector. Its
 * declared events land as `connector.<slug>.<type>` and start the Event
 * triggers on them; an undeclared type is refused; a repeated id records once;
 * the event catalog lists Kortix's events, each connected channel's and the
 * App connector's.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { accountMembers, apps, connectorConnections, connectors, projectTriggerRuntime } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { insertIntoView } from '../__tests__/helpers/compat-views';
import { removeSeeded, seedProject, type SeededProject } from '../__tests__/helpers/integration-fixtures';
import type { ConnectorEventType } from './connector-events';

const { ConnectorEventsRefusal, connectorAccountForApp, ingestConnectorEvents, listenedConnectorEvents, parseConnectorEventsBody } = await import('./app-connector-events');
const { getEvent } = await import('../events/log');
const { workspaceEventCatalog } = await import('../projects/events/catalog');

let project: SeededProject;
let appId: string;

const DECLARED: ConnectorEventType[] = [{
  type: 'connector.crm.deal.won', title: 'Deal won', description: 'A deal closed as won.', subject: 'deal:<id>',
  data: { amount: { type: 'number', description: 'Its value.' } },
}];

beforeAll(async () => {
  project = await seedProject('app-connector-events');
  await insertIntoView(db, accountMembers, [{ userId: crypto.randomUUID(), accountId: project.account_id, accountRole: 'owner' }]);
  [{ appId }] = await db.insert(apps).values({ projectId: project.project_id, accountId: project.account_id, slug: 'crm-connector', name: 'CRM connector', routeKey: `crm-${crypto.randomUUID().slice(0, 8)}`, accessMode: 'project' } as never).returning({ appId: apps.appId }) as [{ appId: string }];
  await db.insert(connectors).values([
    { accountId: project.account_id, projectId: project.project_id, slug: 'crm', name: 'CRM', providerType: 'app', config: { app: 'crm-connector' }, events: DECLARED },
    { accountId: project.account_id, projectId: project.project_id, slug: 'phone', name: 'Phone', providerType: 'channel', config: { platform: 'phone' } },
  ] as never);
  await db.insert(projectTriggerRuntime).values({
    projectId: project.project_id, slug: 'on-deal-won', triggerType: 'log', enabled: true, scheduleRevision: 'c'.repeat(64),
    scheduleSpec: {
      slug: 'on-deal-won', path: 'kortix.yaml#triggers.on-deal-won', name: 'on-deal-won', type: 'log', agent: 'default', model: null, enabled: true,
      promptTemplate: 'Deal {{ event.subject }} won: {{ event.data.amount }}', cron: null, runAt: null, timezone: 'UTC', secretEnv: null,
      sessionMode: 'fresh', pinnedSessionId: null, sessionKey: null, filter: null, log: { types: ['connector.crm.*'], source: null, subject: null },
    },
  } as never);
});

afterAll(async () => {
  if (project) await removeSeeded([project]);
});

const post = (events: Array<{ type: string; id?: string; subject?: string; data?: Record<string, unknown> }>, connector: string | null = null) =>
  ingestConnectorEvents({ projectId: project.project_id, appId, appSlug: 'crm-connector', connector, events });

test('a declared event lands as connector.<slug>.<type> under the App, and the Event trigger on it runs', async () => {
  const result = await post([{ type: 'deal.won', id: 'deal-41-won', subject: 'deal:41', data: { amount: 1200 } }]);
  expect(result).toEqual({ connector: 'crm', accepted: 1, deduped: 0, runs: 1 });
});

test('the same id records once', async () => {
  expect(await post([{ type: 'deal.won', id: 'deal-41-won', subject: 'deal:41', data: { amount: 1200 } }])).toMatchObject({ accepted: 0, deduped: 1, runs: 0 });
});

test('the event reads as the App: its source is the connector, its audience the App', async () => {
  const { listEvents } = await import('../events/log');
  const [event] = await listEvents(project.project_id, { types: ['connector.crm.deal.won'], audiences: 'all' });
  const full = await getEvent(project.project_id, event!.id, 'all');
  expect(full).toMatchObject({ type: 'connector.crm.deal.won', source: 'connector:crm', subject: 'deal:41', data: { amount: 1200 }, audience: [`app:${appId}`] });
});

test('an undeclared type, an unknown connector and an App that serves none are refused with the fix', async () => {
  await expect(post([{ type: 'deal.lost' }])).rejects.toThrow(/"deal.lost" is not an event connector "crm" declares.*declared: deal.won/);
  await expect(post([{ type: 'deal.won' }], 'billing')).rejects.toThrow(/Connector "billing" is not served by App "crm-connector"/);
  await expect(ingestConnectorEvents({ projectId: project.project_id, appId, appSlug: 'nobody', connector: null, events: [{ type: 'x.y' }] }))
    .rejects.toBeInstanceOf(ConnectorEventsRefusal);
});

test('the body takes one event or a batch of at most 50, each with a type', () => {
  expect(parseConnectorEventsBody({ type: 'deal.won', data: { amount: 1 } })).toMatchObject({ connector: null, events: [{ type: 'deal.won' }] });
  expect(parseConnectorEventsBody({ connector: 'crm', events: [{ type: 'a.b' }] })).toMatchObject({ connector: 'crm' });
  expect(parseConnectorEventsBody({ events: [] })).toMatchObject({ error: expect.any(String) });
  expect(parseConnectorEventsBody({ events: [{ data: {} }] })).toMatchObject({ error: expect.stringContaining('type') });
});

test("the catalog lists Kortix's events, each connected channel's and the App connector's, by source", async () => {
  const sources = await workspaceEventCatalog(project.project_id);
  expect(sources.map((source) => [source.kind, source.connector, source.title])).toEqual([
    ['kortix', null, 'Kortix'],
    ['app', 'crm', 'CRM'],
    ['channel', 'phone', 'Phone'],
  ]);
  expect(sources[1]!.events).toEqual(DECLARED);
  expect(sources[2]!.events.map((event) => event.type)).toContain('phone.call.incoming');
  expect(sources[0]!.events.find((event) => event.type === 'session.turn.completed')).toMatchObject({ recorded: 'when_listened' });
});

test('the App learns which of its declared events a trigger listens to: watch only those', async () => {
  expect(await listenedConnectorEvents(project.project_id, 'crm-connector')).toEqual([{ connector: 'crm', types: ['deal.won'] }]);
  expect(await listenedConnectorEvents(project.project_id, 'nobody')).toEqual([]);
});

test("a polling App gets the connector's default shared account for that one poll; none connected: null", async () => {
  expect(await connectorAccountForApp(project.project_id, 'crm-connector', null)).toBeNull();
  const [crm] = await db.select({ connectorId: connectors.connectorId }).from(connectors).where(eq(connectors.slug, 'crm'));
  await db.insert(connectorConnections).values({ accountId: project.account_id, projectId: project.project_id, connectorId: crm!.connectorId, label: 'sales' } as never);
  expect(await connectorAccountForApp(project.project_id, 'crm-connector', null)).toEqual({ connector: 'crm', label: 'sales', credential: null });
  await expect(connectorAccountForApp(project.project_id, 'crm-connector', 'billing')).rejects.toBeInstanceOf(ConnectorEventsRefusal);
});
