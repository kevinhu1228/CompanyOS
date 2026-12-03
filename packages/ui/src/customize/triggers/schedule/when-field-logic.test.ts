import { describe, expect, test } from 'bun:test';

import type { ProjectTriggerEventApp, ProjectTriggerEventType } from '@kortix/sdk';

import { describeDraftSchedule, createTriggerBody, initialDraft } from './trigger-composer-logic';
import {
  type WhenRow,
  eventOrigin,
  knownEventTypes,
  recordedWhenListened,
  parseScheduleText,
  typesOrigin,
  whenPicked,
  whenRows,
  withWhenCleared,
  withWhenPicked,
} from './when-field-logic';

const gmail: ProjectTriggerEventApp = {
  source: 'composio',
  provider: 'composio',
  app: 'gmail',
  name: 'Gmail',
  logo: null,
  event_count: 2,
  connector: 'gmail',
  connected: true,
  connectors: [{ slug: 'gmail', name: 'Gmail', accounts: [] }],
};
const github: ProjectTriggerEventApp = { ...gmail, app: 'github', name: 'GitHub', connector: null, connected: false, connectors: [] };

describe('eventOrigin: who emits an event', () => {
  test('each prefix names its emitter; anything else is custom', () => {
    expect(eventOrigin('app.orders.placed')).toEqual({ origin: 'app', slug: 'orders' });
    expect(eventOrigin('connector.gmail.new_email')).toEqual({ origin: 'connector', slug: 'gmail' });
    expect(eventOrigin('connector.*')).toEqual({ origin: 'connector', slug: null });
    for (const type of ['change_request.merged', 'session.idle', 'channel.message', 'handler.failed', 'work.claimed']) {
      expect(eventOrigin(type).origin).toBe('kortix');
    }
    expect(eventOrigin('schedule.fired').origin).toBe('clock');
    expect(eventOrigin('webhook.received').origin).toBe('webhook');
    expect(eventOrigin('lead.created').origin).toBe('custom');
    expect(eventOrigin('*').origin).toBe('custom');
  });

  test('a list shares its origin, or reads as custom', () => {
    expect(typesOrigin(['app.crm.*', 'app.crm.lead'])).toEqual({ origin: 'app', slug: 'crm' });
    expect(typesOrigin(['app.crm.*', 'lead.*']).origin).toBe('custom');
  });
});

describe('parseScheduleText: what people type becomes the body', () => {
  const cases: [string, { cron: string | null; every: string | null }][] = [
    ['every monday 9am', { cron: '0 0 9 * * 1', every: null }],
    ['Every Monday at 9 AM', { cron: '0 0 9 * * 1', every: null }],
    ['mondays and fridays at 17:30', { cron: '0 30 17 * * 1,5', every: null }],
    ['weekdays at 8:30', { cron: '0 30 8 * * 1,2,3,4,5', every: null }],
    ['weekends 10am', { cron: '0 0 10 * * 0,6', every: null }],
    ['daily at noon', { cron: '0 0 12 * * *', every: null }],
    ['every day', { cron: '0 0 9 * * *', every: null }],
    ['at 6pm', { cron: '0 0 18 * * *', every: null }],
    ['monthly on the 15th at 8am', { cron: '0 0 8 15 * *', every: null }],
    ['every month', { cron: '0 0 9 1 * *', every: null }],
    ['every 15 minutes', { cron: null, every: '15m' }],
    ['every 15m', { cron: null, every: '15m' }],
    ['every minute', { cron: null, every: '1m' }],
    ['hourly', { cron: null, every: '1h' }],
    ['every 2 hours', { cron: null, every: '2h' }],
    ['every 3 days', { cron: null, every: '3d' }],
    ['0 9 * * 1', { cron: '0 0 9 * * 1', every: null }],
    ['0 0 9 * * 1-5', { cron: '0 0 9 * * 1-5', every: null }],
  ];
  for (const [text, expected] of cases) {
    test(`"${text}"`, () => expect(parseScheduleText(text)).toEqual(expected as never));
  }

  test('the parsed schedule reads back as the list reads it', () => {
    const guess = parseScheduleText('every monday 9am')!;
    expect(describeDraftSchedule({ cron: guess.cron ?? '', every: guess.every, runAt: null })).toBe('Every Monday at 09:00');
    const period = parseScheduleText('every 3 days')!;
    expect(describeDraftSchedule({ cron: '', every: period.every, runAt: null })).toBe('Every 3 days');
  });

  test('text that is not a schedule is not one', () => {
    for (const text of ['', 'lead.created', 'every', 'every 9', 'monday 25:00', 'every 13pm', 'on the 40th', 'hello world', 'monthly on monday']) {
      expect(parseScheduleText(text)).toBeNull();
    }
  });
});

describe('whenRows: create rows first, then seen events, then the typed glob', () => {
  const seen = [
    { type: 'lead.created', count: 42, last_at: '2026-12-01T00:00:00Z' },
    { type: 'lead.updated', count: 3, last_at: '2026-12-01T00:00:00Z' },
    { type: 'connector.gmail.new_email', count: 7, last_at: '2026-12-01T00:00:00Z' },
  ];
  const known = knownEventTypes(['orders']);
  const keys = (rows: WhenRow[]) => rows.map((row) => row.key);

  test('nothing typed: schedule, webhook, your connectors, connect an app, then seen and known events', () => {
    expect(keys(whenRows({ query: '', seen, known, connectorApps: [gmail, github] }))).toEqual([
      'schedule',
      'webhook',
      'connector:composio:gmail',
      'connector',
      'event:lead.created',
      'event:lead.updated',
      'event:connector.gmail.new_email',
      'event:app.orders.*',
      'event:change_request.merged',
      'event:session.turn.completed',
      'event:session.turn.failed',
      'event:goal.verdict',
    ]);
  });

  test("Kortix's own events are offered before they ever happened, labeled Kortix; a session's lifecycle says it is recorded once a trigger listens", () => {
    const rows = whenRows({ query: 'session', seen, known, connectorApps: [] });
    expect(keys(rows)).toContain('event:session.turn.completed');
    expect(rows.find((row) => row.key === 'event:session.turn.completed')).toMatchObject({ count: null });
    expect(recordedWhenListened('session.turn.completed')).toBe(true);
    expect(recordedWhenListened('change_request.merged')).toBe(false);
    for (const type of ['slack.message.received', 'goal.verdict', 'handler.failed']) expect(eventOrigin(type).origin).toBe('kortix');
    // A schedule or webhook row creates those events: they are not offered as events to listen to.
    expect(known).not.toContain('schedule.fired');
  });

  test('a typed schedule shows only the schedule row, parsed', () => {
    const rows = whenRows({ query: 'every monday 9am', seen, known, connectorApps: [gmail] });
    expect(rows).toEqual([{ kind: 'schedule', key: 'schedule', guess: { cron: '0 0 9 * * 1', every: null } }]);
  });

  test('a typed glob comes first among events, with what it matched counted', () => {
    const rows = whenRows({ query: 'lead.*', seen, known, connectorApps: [] });
    expect(rows[0]).toEqual({ kind: 'event', key: 'typed:lead.*', type: 'lead.*', count: 45, typed: true });
    expect(keys(rows.slice(1))).toEqual(['event:lead.created', 'event:lead.updated']);
  });

  test('a typed word searches the seen types and the apps; a typed type comes last; a plain word is no event', () => {
    expect(keys(whenRows({ query: 'gmail', seen, known, connectorApps: [gmail, github] }))).toEqual([
      'connector:composio:gmail',
      'event:connector.gmail.new_email',
    ]);
    expect(keys(whenRows({ query: 'lead.won', seen, known, connectorApps: [] }))).toEqual(['typed:lead.won']);
    const exact = whenRows({ query: 'change_request.merged', seen, known, connectorApps: [] });
    expect(keys(exact)).toEqual(['event:change_request.merged']);
  });

  test('connector events off: one row that says so; an edit offers only its own kind', () => {
    expect(keys(whenRows({ query: '', seen: [], known: [], connectorApps: null }))).toEqual(['schedule', 'webhook', 'connector']);
    expect(keys(whenRows({ query: '', seen, known: [], connectorApps: [gmail], kinds: ['log'] }))).toEqual([
      'event:lead.created',
      'event:lead.updated',
      'event:connector.gmail.new_email',
    ]);
  });
});

describe('a pick writes the body the API stores today', () => {
  const base = { ...initialDraft({}), instruction: 'Do it', agent: 'support' };
  const body = (row: WhenRow, name = 'T') =>
    createTriggerBody(withWhenPicked(base, row, () => 'k'.repeat(64)), {
      name,
      slug: 'my-trigger',
      app: null,
      addedConnector: null,
      configFields: [],
    });

  test('a schedule row writes cron or every', () => {
    expect(body({ kind: 'schedule', key: 's', guess: { cron: '0 0 9 * * 1', every: null } })).toMatchObject({
      type: 'cron',
      cron: '0 0 9 * * 1',
      timezone: 'UTC',
    });
    const every = body({ kind: 'schedule', key: 's', guess: { cron: null, every: '15m' } });
    expect(every).toMatchObject({ type: 'cron', every: '15m' });
    expect(every).not.toHaveProperty('cron');
  });

  test('"New webhook URL" writes a webhook with a signing secret name and a generated key', () => {
    const draft = withWhenPicked(base, { kind: 'webhook', key: 'w' }, () => 'k'.repeat(64));
    expect(draft.signingKey).toBe('k'.repeat(64));
    expect(body({ kind: 'webhook', key: 'w' })).toMatchObject({ type: 'webhook', secret_env: 'WEBHOOK_MY_TRIGGER_SECRET' });
  });

  test('every other event writes type log, App and merge events included', () => {
    for (const type of ['lead.*', 'app.orders.*', 'change_request.merged']) {
      const out = body({ kind: 'event', key: type, type, count: null, typed: false });
      expect(out).toMatchObject({ type: 'log', events: [type], prompt_template: 'Do it', agent: 'support' });
      expect(out).not.toHaveProperty('filter');
    }
    expect(body({ kind: 'event', key: 't', type: 'lead.created, order.placed', count: null, typed: true })).toMatchObject({
      events: ['lead.created', 'order.placed'],
    });
  });

  test('a connector event writes its connector, event and config', () => {
    const draft = withWhenPicked(base, { kind: 'connector', key: 'c', app: gmail }, () => '');
    expect(draft).toMatchObject({ kind: 'event', appSlug: 'gmail', appSource: 'composio' });
    const eventType = { type: 'GMAIL_NEW_GMAIL_MESSAGE', name: 'New email', config_schema: {} } as unknown as ProjectTriggerEventType;
    const out = createTriggerBody(
      { ...draft, eventType },
      { name: 'T', slug: 't', app: gmail, addedConnector: null, configFields: [] },
    );
    expect(out).toMatchObject({ type: 'event', connector: 'gmail', event: 'GMAIL_NEW_GMAIL_MESSAGE', event_config: {} });
  });

  test('Change goes back to the field with the old types as the text; nothing is picked', () => {
    const picked = withWhenPicked(base, { kind: 'event', key: 'e', type: 'lead.*', count: null, typed: true }, () => '');
    expect(whenPicked(picked)).toBe(true);
    const cleared = withWhenCleared(picked);
    expect(cleared.query).toBe('lead.*');
    expect(whenPicked(cleared.draft)).toBe(false);
    expect(cleared.draft.instruction).toBe('Do it');
  });
});
