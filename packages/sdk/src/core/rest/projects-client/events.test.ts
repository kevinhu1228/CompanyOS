import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { configureKortix } from '../../http/config';
import {
  KORTIX_EVENT_CATALOG,
  emitWorkspaceEvents,
  getWorkspaceEvent,
  listWorkspaceEvents,
  listWorkspaceEventCatalog,
  listWorkspaceEventTypes,
  type WorkspaceEventSource,
  tailWorkspaceEvents,
  type WorkspaceEvent,
} from './events';

configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' });

type Call = { method: string; key: string; body: unknown };

function serve(routes: Record<string, { status: number; body: unknown } | Array<{ status: number; body: unknown }>>, calls: Call[]) {
  globalThis.fetch = mock(async (input: unknown, init: RequestInit = {}) => {
    const request = input instanceof Request ? input : null;
    const url = new URL(request ? request.url : String(input));
    const method = (init.method ?? request?.method ?? 'GET').toUpperCase();
    const key = `${method} ${url.pathname}${url.search}`;
    const raw = init.body != null ? await new Response(init.body as BodyInit).text() : request ? await request.clone().text() : '';
    calls.push({ method, key, body: raw ? JSON.parse(raw) : null });
    const entry = routes[key];
    const route = Array.isArray(entry) ? (entry.shift() ?? { status: 404, body: { error: 'Not found' } }) : (entry ?? { status: 404, body: { error: 'Not found' } });
    return new Response(JSON.stringify(route.body), { status: route.status, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
}

const event = (position: number, type = 'sales.lead.qualified'): WorkspaceEvent => ({
  id: `00000000-0000-7000-8000-00000000000${position}`,
  position,
  cursor: `77.${position}`,
  type,
  source: 'person:u1',
  subject: 'lead-1',
  time: '2026-11-30T12:00:00.000Z',
  recorded_at: '2026-11-30T12:00:00.000Z',
  data: { score: 90 },
  actor: { type: 'person', id: 'u1' },
  session_id: null,
  caused_by: null,
  root_id: `00000000-0000-7000-8000-00000000000${position}`,
  depth: 0,
});

describe('workspace events', () => {
  let calls: Call[] = [];
  const routes: Record<string, { status: number; body: unknown } | Array<{ status: number; body: unknown }>> = {};
  beforeEach(() => {
    calls = [];
    for (const key of Object.keys(routes)) delete routes[key];
    serve(routes, calls);
  });

  test('listWorkspaceEvents sends the filters and a cursor as a query and returns the page with the head cursor', async () => {
    routes['GET /workspaces/p1/events?after=77.4&limit=2&type=sales.*%2C*.message.received&subject=lead-1'] = {
      status: 200,
      body: { events: [event(5), event(6)], head_cursor: '80.0' },
    };
    const page = await listWorkspaceEvents('p1', { after: '77.4', limit: 2, types: ['sales.*', '*.message.received'], subject: 'lead-1' });
    expect(page.head_cursor).toBe('80.0');
    expect(page.events.map((e) => e.cursor)).toEqual(['77.5', '77.6']);
  });

  test('getWorkspaceEvent returns the event with its causes, effects and sessions', async () => {
    const detail = { event: event(3), causes: [event(1)], effects: [], sessions: [{ session_id: 's1', agent: 'sales', trigger_slug: 'qualify', created_at: '2026-11-30T12:00:01.000Z' }], handled: 'ignored' as const, handlers: [] };
    routes[`GET /workspaces/p1/events/${event(3).id}`] = { status: 200, body: detail };
    expect(await getWorkspaceEvent('p1', event(3).id)).toEqual(detail);
  });

  test('emitWorkspaceEvents posts one event, or a batch, and returns what was recorded', async () => {
    routes['POST /workspaces/p1/events'] = [
      { status: 201, body: { events: [{ id: 'e1', position: 10, type: 'deal.stage.changed', depth: 0, deduped: false }] } },
      { status: 201, body: { events: [{ id: 'e2', position: 11, type: 'a.b', depth: 0, deduped: false }, { id: 'e3', position: 12, type: 'a.c', depth: 0, deduped: false }] } },
    ];
    const one = await emitWorkspaceEvents('p1', { type: 'deal.stage.changed', subject: 'deal-7', data: { stage: 'won' }, id: 'crm-1' });
    expect(one[0]!.position).toBe(10);
    expect(calls[0]!.body).toEqual({ type: 'deal.stage.changed', subject: 'deal-7', data: { stage: 'won' }, id: 'crm-1' });
    const many = await emitWorkspaceEvents('p1', [{ type: 'a.b' }, { type: 'a.c' }]);
    expect(many.map((e) => e.id)).toEqual(['e2', 'e3']);
    expect(calls[1]!.body).toEqual({ events: [{ type: 'a.b' }, { type: 'a.c' }] });
  });

  test('an event says what happened to it: its handled state and each handler run; an emit says how many runs it queued', async () => {
    const detail = {
      event: event(4), causes: [], effects: [], sessions: [],
      handled: 'failed' as const,
      handlers: [{ run_id: 'r1', trigger: 'qualify', source: 'log', status: 'failed' as const, reason: 'no usable model', session_id: null, attempts: 5, at: '2026-11-30T12:00:05.000Z' }],
    };
    routes[`GET /workspaces/p1/events/${event(4).id}`] = { status: 200, body: detail };
    const read = await getWorkspaceEvent('p1', event(4).id);
    expect(read.handled).toBe('failed');
    expect(read.handlers[0]!.reason).toBe('no usable model');
    routes['POST /workspaces/p1/events'] = { status: 201, body: { events: [{ id: 'e9', position: 19, type: 'sales.lead.won', depth: 0, deduped: false, handlers: 2 }] } };
    const [emitted] = await emitWorkspaceEvents('p1', { type: 'sales.lead.won' });
    expect(emitted!.handlers).toBe(2);
  });

  test('a list row carries its handled state and run count, and the list filters by one handled state', async () => {
    const calls: Call[] = [];
    const row: WorkspaceEvent = { ...event(1), handled: 'failed', handlers: 2 };
    serve({ 'GET /workspaces/p1/events?limit=30&handled=failed': { status: 200, body: { events: [row], head_cursor: '77.1' } } }, calls);
    const page = await listWorkspaceEvents('p1', { limit: 30, handled: 'failed' });
    expect(calls.map((c) => c.key)).toEqual(['GET /workspaces/p1/events?limit=30&handled=failed']);
    expect([page.events[0]!.handled, page.events[0]!.handlers]).toEqual(['failed', 2]);
  });

  test('a refused emit throws with the server message', async () => {
    routes['POST /workspaces/p1/events'] = { status: 400, body: { error: 'type: the `email.` domain is reserved', code: 'invalid_event' } };
    await expect(emitWorkspaceEvents('p1', { type: 'email.message.received' })).rejects.toThrow('reserved');
  });

  test('listWorkspaceEventCatalog reads every event type the workspace can listen to, by source', async () => {
    routes['GET /workspaces/p1/events/catalog'] = { status: 200, body: { sources: [{ kind: 'app', connector: 'crm', title: 'CRM', events: [{ type: 'connector.crm.deal.won', title: 'Deal won', description: 'A deal closed as won.', subject: 'deal:<id>', data: { amount: { type: 'number', description: 'Its value.' } } }] }] } };
    const sources: WorkspaceEventSource[] = await listWorkspaceEventCatalog('p1');
    expect(sources.map((source) => [source.kind, source.connector])).toEqual([['app', 'crm']]);
    expect(sources[0]!.events[0]!.data.amount!.type).toBe('number');
  });

  test('listWorkspaceEventTypes reads the type counts', async () => {
    routes['GET /workspaces/p1/events/types?days=7'] = { status: 200, body: { types: [{ type: 'slack.message.received', count: 42, last_at: '2026-11-30T12:00:00.000Z' }] } };
    expect(await listWorkspaceEventTypes('p1', { days: 7 })).toEqual([{ type: 'slack.message.received', count: 42, last_at: '2026-11-30T12:00:00.000Z' }]);
  });

  test("tailWorkspaceEvents starts at the head cursor, yields new events in order and resumes after the last event's cursor", async () => {
    routes['GET /workspaces/p1/events?limit=1&type=sales.*'] = { status: 200, body: { events: [], head_cursor: '77.0' } };
    routes['GET /workspaces/p1/events?after=77.0&limit=200&type=sales.*'] = { status: 200, body: { events: [event(1), event(2)], head_cursor: '78.0' } };
    routes['GET /workspaces/p1/events?after=77.2&limit=200&type=sales.*'] = [
      { status: 200, body: { events: [], head_cursor: '78.0' } },
      { status: 200, body: { events: [event(3)], head_cursor: '79.0' } },
    ];
    const controller = new AbortController();
    const seen: string[] = [];
    for await (const next of tailWorkspaceEvents('p1', { types: ['sales.*'], intervalMs: 1, signal: controller.signal })) {
      seen.push(next.cursor);
      if (seen.length === 3) controller.abort();
    }
    expect(seen).toEqual(['77.1', '77.2', '77.3']);
  });
});

describe('KORTIX_EVENT_CATALOG', () => {
  test("names the events Kortix itself records, each with its origin and when it is recorded", () => {
    const byType = new Map(KORTIX_EVENT_CATALOG.map((entry) => [entry.type, entry]));
    expect(byType.get('change_request.merged')).toMatchObject({ origin: 'kortix', recorded: 'always' });
    expect(byType.get('schedule.fired')).toMatchObject({ origin: 'clock', recorded: 'always' });
    expect(byType.get('webhook.received')).toMatchObject({ origin: 'webhook' });
    // A session's own lifecycle is recorded only while a trigger listens for it.
    expect(byType.get('session.turn.completed')).toMatchObject({ origin: 'kortix', recorded: 'when_listened' });
    for (const type of ['slack.message.received', 'handler.failed', 'work.claimed', 'goal.verdict']) expect(byType.has(type)).toBe(true);
    for (const entry of KORTIX_EVENT_CATALOG) {
      expect(entry.type).toMatch(/^[a-z0-9_-]+(\.[a-z0-9_-]+)+$/);
      expect(entry.description.length).toBeGreaterThan(10);
    }
  });
});
