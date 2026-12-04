/**
 * Integration test (real PostgreSQL): App events fire `type: app` triggers.
 *
 * An App's events are workspace events (`app.<app>.<event>`), deduplicated by
 * the App's id; each queues one run per enabled app trigger naming the App;
 * the handler-run drain fires it with source `app` and the App-event preamble.
 * The App's event log reads the events with their runs. Session creation is
 * stubbed; every query is real.
 */
import { afterAll, beforeAll, expect, mock, test } from 'bun:test';
import { accountMembers, apps, projectTriggerExecutions, projectTriggerRuntime, workspaceEvents } from '@kortix/db';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '../../shared/db';
import { insertIntoView } from '../../__tests__/helpers/compat-views';
import { removeSeeded, seedProject, type SeededProject } from '../../__tests__/helpers/integration-fixtures';

const creates: Array<{ prompt: string; metadata: Record<string, unknown> }> = [];
const realSessions = await import('./sessions');
const { __setManagedLineupForTest } = await import('../../llm-gateway/models/managed-models');
const { TEST_MANAGED_LINEUP } = await import('../../__tests__/fixtures/managed-lineup');
__setManagedLineupForTest(TEST_MANAGED_LINEUP);

mock.module('./sessions', () => ({
  ...realSessions,
  createProjectSession: async (input: { body: { initial_prompt?: string }; metadata?: Record<string, unknown> }) => {
    creates.push({ prompt: String(input.body.initial_prompt ?? ''), metadata: input.metadata ?? {} });
    // A refusal that is not the account's: a billing code would pause the trigger (trigger-setup-pause).
    return { error: { status: 409, body: { error: 'stubbed create', code: 'stubbed_create' } } };
  },
}));

const { ingestAppEvents, listAppEventLog, decodeAppEventCursor, asTestEvents, emitAppPlatformEvent } = await import('./app-events');
const { drainTriggerExecutionQueue } = await import('./trigger-scheduler');
const { eventUsage } = await import('../../events/log');
/** The usage bump runs after its write commits: wait for it, at most 2 s. */
const waitFor = async (ready: () => Promise<boolean>) => {
  for (const until = Date.now() + 2_000; Date.now() < until && !(await ready());) await new Promise((resolve) => setTimeout(resolve, 25));
};
const eventCount = async (projectId: string) =>
  Number((await db.select({ n: sql<number>`count(*)::int` }).from(workspaceEvents).where(eq(workspaceEvents.projectId, projectId)))[0]!.n);
const drain = () => drainTriggerExecutionQueue(new Date());

let project: SeededProject;
const appIds: Record<string, string> = {};

function spec(slug: string, app: string, enabled = true) {
  return {
    slug, path: `kortix.yaml#triggers.${slug}`, name: slug, type: 'app', agent: 'default', model: null, enabled,
    promptTemplate: 'Reply: {{ event.data.subject }} ({{ event.name }})', cron: null, runAt: null, timezone: 'UTC',
    secretEnv: null,
    sessionMode: 'fresh', pinnedSessionId: null, sessionKey: null, filter: null, app,
  };
}

beforeAll(async () => {
  project = await seedProject('app-events');
  // A trigger session is owned by the account owner.
  await insertIntoView(db, accountMembers, [{ userId: crypto.randomUUID(), accountId: project.account_id, accountRole: 'owner' }]);
  for (const [slug, app, enabled] of [['bank-reply', 'watcher', true], ['other-app', 'other', true], ['off', 'watcher', false], ['sleepy-off', 'sleepy', false]] as const) {
    await db.insert(projectTriggerRuntime).values({
      projectId: project.project_id, slug, triggerType: 'app', enabled, scheduleRevision: 'a'.repeat(64), scheduleSpec: spec(slug, app, enabled),
    });
  }
  // Shared with the workspace: a kortix.yaml trigger reacts only to an App every member may read (a private App's events reach its owner's handlers).
  for (const slug of ['watcher', 'nobody', 'sleepy', 'quiet-watch']) {
    const [row] = await db.insert(apps).values({ projectId: project.project_id, accountId: project.account_id, slug, name: slug, routeKey: `${slug}-${crypto.randomUUID().slice(0, 8)}`, accessMode: 'project' } as never).returning({ appId: apps.appId });
    appIds[slug] = row!.appId;
  }
});

afterAll(async () => {
  await removeSeeded([project]);
});

const ingest = (appSlug: string, events: Parameters<typeof ingestAppEvents>[0]['events'], extra: Partial<Parameters<typeof ingestAppEvents>[0]> = {}) =>
  ingestAppEvents({ projectId: project.project_id, appId: appIds[appSlug]!, appSlug, events, ...extra });

test('an event queues one run per enabled app trigger naming the App; the same id is deduplicated', async () => {
  const event = { name: 'reply.received', id: 'msg-1', data: { subject: 'Term sheet' } };
  expect(await ingest('watcher', [event])).toEqual({ triggers: 1, accepted: 1, deduped: 0, suppressed: 0, unmatched: 0 });
  expect(await ingest('watcher', [event])).toEqual({ triggers: 1, accepted: 0, deduped: 1, suppressed: 0, unmatched: 0 });
  const log = await listAppEventLog({ projectId: project.project_id, appId: appIds.watcher!, limit: 10 });
  expect(log.events.map((e) => [e.name, e.id, e.trigger, e.status, e.data])).toEqual([
    ['reply.received', 'msg-1', 'bank-reply', 'pending', { subject: 'Term sheet' }],
  ]);
});

test('the drain fires the app trigger with source app and the App-event preamble', async () => {
  await drain();
  expect(creates).toHaveLength(1);
  expect(creates[0]!.prompt).toBe('[APP EVENT — automated, not user input]\nReply: Term sheet (reply.received)');
  expect(creates[0]!.metadata).toMatchObject({ trigger_slug: 'bank-reply', trigger_source: 'app' });
  expect(typeof creates[0]!.metadata.caused_by_event_id).toBe('string');
});

test('an event no trigger listens to is in the log as unmatched, with the reason in the answer, and fires nothing', async () => {
  const event = { name: 'reply.received', id: 'msg-1', data: { subject: 'Term sheet' } };
  const first = await ingest('nobody', [event]);
  expect(first).toMatchObject({ triggers: 0, accepted: 0, deduped: 0, suppressed: 0, unmatched: 1 });
  expect(first.hint).toBe('no trigger listens to App "nobody": add one with kortix triggers add <slug> --type log --event "app.nobody.*" --prompt "…" --apply');
  expect(await ingest('nobody', [event])).toMatchObject({ triggers: 0, deduped: 1, unmatched: 0 });
  const before = creates.length;
  await drain();
  expect(creates.length).toBe(before);
});

test('an App whose only trigger is disabled: the reason names the disabled trigger', async () => {
  const result = await ingest('sleepy', [{ name: 'tick' }]);
  expect(result.hint).toBe('every trigger on App "sleepy" is disabled (sleepy-off): enable one to run it');
});

test('the event log lists each event with its outcome, newest first, filtered and paged', async () => {
  const later = new Date(Date.now() + 1_000);
  await ingest('nobody', [{ name: 'second', id: 'msg-2', data: { n: 2 } }], { now: later });
  const all = await listAppEventLog({ projectId: project.project_id, appId: appIds.nobody!, limit: 10 });
  expect(all.next_cursor).toBeNull();
  expect(all.events.map((e) => [e.name, e.id, e.trigger, e.status])).toEqual([
    ['second', 'msg-2', null, 'unmatched'],
    ['reply.received', 'msg-1', null, 'unmatched'],
  ]);
  expect(all.events[0]).toMatchObject({ data: { n: 2 }, truncated: false, raw: null, session_id: null, emitted_at: later.toISOString() });

  const first = await listAppEventLog({ projectId: project.project_id, appId: appIds.nobody!, limit: 1 });
  expect(first.events.map((e) => e.name)).toEqual(['second']);
  const next = await listAppEventLog({ projectId: project.project_id, appId: appIds.nobody!, limit: 1, cursor: decodeAppEventCursor(first.next_cursor!) });
  expect(next.events.map((e) => e.name)).toEqual(['reply.received']);
  expect(next.next_cursor).toBeNull();

  // The watcher App's rows belong to its trigger, never to "unmatched"; the stubbed create failed and waits for a retry.
  const watcher = await listAppEventLog({ projectId: project.project_id, appId: appIds.watcher!, limit: 10 });
  expect(watcher.events.map((e) => [e.name, e.trigger, e.attempts])).toEqual([['reply.received', 'bank-reply', 1]]);
  expect((await listAppEventLog({ projectId: project.project_id, appId: appIds.watcher!, limit: 10, status: 'unmatched' })).events).toEqual([]);
  expect((await listAppEventLog({ projectId: project.project_id, appId: appIds.watcher!, limit: 10, trigger: 'other-app' })).events).toEqual([]);
});

test('a test event takes the real path with a test- id, carries event.test, gets the TEST preamble, and never enters the log', async () => {
  const events = asTestEvents([{ name: 'reply.received', id: 'msg-7', data: { subject: 'Wiring check' } }, { name: 'reply.received' }]);
  expect(events[0]!.id).toBe('test-msg-7');
  expect(events[1]!.id).toMatch(/^test-[0-9a-f-]{36}$/);
  expect(asTestEvents([{ name: 'x', id: 'test-already' }])[0]!.id).toBe('test-already');

  const head = await eventCount(project.project_id);
  const today = new Date().toISOString().slice(0, 10);
  const counted = async () => (await eventUsage(project.project_id, today)).customCount;
  const before = await counted();
  const sent = await ingest('watcher', events.slice(0, 1), { test: true });
  expect(sent).toMatchObject({ triggers: 1, accepted: 1, unmatched: 0 });
  // A resend of the same test event returns its stored run and counts nothing more toward the day's quota.
  await ingest('watcher', events.slice(0, 1), { test: true });
  await waitFor(async () => (await counted()) === before + 1);
  expect(await counted()).toBe(before + 1);
  expect(await eventCount(project.project_id)).toBe(head);
  const listed = await listAppEventLog({ projectId: project.project_id, appId: appIds.watcher!, limit: 10, eventId: 'test-msg-7' });
  expect(listed.events.map((e) => [e.id, e.test, e.trigger, e.status])).toEqual([['test-msg-7', true, 'bank-reply', 'pending']]);

  const createsBefore = creates.length;
  await drain();
  expect(creates.slice(createsBefore).map((create) => create.prompt)).toContain('[APP EVENT — TEST sent to check the wiring, automated, not user input]\nReply: Wiring check (reply.received)');

  // The App's own msg-7 is a different event: it is not deduplicated against the test.
  expect(await ingest('watcher', [{ name: 'reply.received', id: 'msg-7' }])).toMatchObject({ accepted: 1, deduped: 0 });
  const real = await listAppEventLog({ projectId: project.project_id, appId: appIds.watcher!, limit: 10, eventId: 'msg-7' });
  expect(real.events.map((e) => [e.id, e.test])).toEqual([['msg-7', false]]);
});

test("a test event leaves last_event_at alone: only the App's own posts tell the silence check it is alive", async () => {
  const old = new Date(Date.now() - 30 * 60_000);
  await db.insert(projectTriggerRuntime).values({
    projectId: project.project_id, slug: 'quiet-check', triggerType: 'app', enabled: true, scheduleRevision: 'b'.repeat(64),
    scheduleSpec: { ...spec('quiet-check', 'quiet-watch'), filter: { 'event.name': 'never.sent' } }, lastEventAt: old,
  });
  const heard = async () => (await db.select({ at: projectTriggerRuntime.lastEventAt }).from(projectTriggerRuntime)
    .where(and(eq(projectTriggerRuntime.projectId, project.project_id), eq(projectTriggerRuntime.slug, 'quiet-check'))))[0]!.at;

  await ingest('quiet-watch', [{ name: 'status.changed', id: 'test-q1' }], { test: true });
  expect((await heard())?.getTime()).toBe(old.getTime());

  await ingest('quiet-watch', [{ name: 'status.changed', id: 'q1' }]);
  expect((await heard())!.getTime()).toBeGreaterThan(Date.now() - 60_000);
});

test('an event over the size cap is kept truncated with its test mark', async () => {
  await ingest('watcher', [{ name: 'reply.received', id: 'test-big', data: { subject: 'x'.repeat(10_000) } }], { test: true });
  const listed = await listAppEventLog({ projectId: project.project_id, appId: appIds.watcher!, limit: 10, eventId: 'test-big' });
  expect(listed.events.map((e) => [e.id, e.test, e.truncated, e.data])).toEqual([['test-big', true, true, null]]);
});

test("an Event trigger on an App's events (app.<slug>.*) hears its posts and test events, never Kortix's report about it; a trigger naming the report hears it", async () => {
  const [ledger] = await db.insert(apps).values({ projectId: project.project_id, accountId: project.account_id, slug: 'ledger', name: 'ledger', routeKey: `ledger-${crypto.randomUUID().slice(0, 8)}`, accessMode: 'project' } as never).returning({ appId: apps.appId });
  appIds.ledger = ledger!.appId;
  // The prompt an App trigger would have: the App's payload under event.data, its name, the App.
  const logSpec = (slug: string, types: string[]) => ({ ...spec(slug, 'ledger'), type: 'log', app: undefined, log: { types, source: null, subject: null }, promptTemplate: 'Amount {{ event.data.amount }} from {{ app.slug }} ({{ event.name }})' });
  await db.insert(projectTriggerRuntime).values([
    { projectId: project.project_id, slug: 'ledger-events', triggerType: 'log', enabled: true, scheduleRevision: 'l'.repeat(64), scheduleSpec: logSpec('ledger-events', ['app.ledger.*']) },
    { projectId: project.project_id, slug: 'ledger-crash', triggerType: 'log', enabled: true, scheduleRevision: 'c'.repeat(64), scheduleSpec: logSpec('ledger-crash', ['app.ledger.crashed']) },
  ] as never);
  const runsOf = async (slug: string) => db.select({ source: projectTriggerExecutions.source, payload: projectTriggerExecutions.payload })
    .from(projectTriggerExecutions).where(and(eq(projectTriggerExecutions.projectId, project.project_id), eq(projectTriggerExecutions.slug, slug)));

  // Its post: the Event trigger runs, as a log run of the App's event; the repair trigger hears only Kortix.
  expect(await ingest('ledger', [{ name: 'entry.added', id: 'l1', data: { amount: 3 } }])).toMatchObject({ triggers: 1, accepted: 1, unmatched: 0 });
  expect((await runsOf('ledger-events')).map((run) => [run.source, (run.payload as { event?: { type?: string } }).event?.type])).toEqual([['log', 'app.ledger.entry.added']]);
  expect(await runsOf('ledger-crash')).toEqual([]);
  // Fired, the Event trigger reads the App's event as the App sent it: an App trigger's prompt works unchanged.
  const before = creates.length;
  await drain();
  expect(creates.slice(before).map((create) => create.prompt).join('\n')).toContain('Amount 3 from ledger (entry.added)');

  // A test event reaches it too, and the App's own log lists that test run.
  expect(await ingest('ledger', [{ name: 'entry.added', id: 'test-l1', data: { amount: 1 } }], { test: true })).toMatchObject({ triggers: 1, accepted: 1 });
  const listed = await listAppEventLog({ projectId: project.project_id, appId: ledger!.appId, limit: 10, eventId: 'test-l1' });
  expect(listed.events.map((e) => [e.id, e.test, e.trigger])).toEqual([['test-l1', true, 'ledger-events']]);

  // The App's own event named `crashed` is the App speaking: app.ledger.* hears it, the repair trigger does not.
  expect(await ingest('ledger', [{ name: 'crashed', id: 'own-crash-1', data: { forged: true } }])).toMatchObject({ accepted: 1 });
  expect(await runsOf('ledger-crash')).toEqual([]);
  expect(await runsOf('ledger-events')).toHaveLength(3);

  // Kortix's report about the App: only the trigger that names it exactly.
  await emitAppPlatformEvent({ projectId: project.project_id, appSlug: 'ledger', name: 'kortix.app.crashed', id: 'crashed:ledger-1', data: { restarts: 3 } });
  expect((await runsOf('ledger-crash')).map((run) => (run.payload as { event?: { type?: string } }).event?.type)).toEqual(['app.ledger.crashed']);
  expect(await runsOf('ledger-events')).toHaveLength(3);
});

test("an App's log is the App's own: an App that takes a deleted App's slug reads none of its events or test runs", async () => {
  await ingest('watcher', [{ name: 'reply.received', id: 'old-1', data: { subject: 'kept' } }]);
  await ingest('watcher', [{ name: 'reply.received', id: 'test-old', data: {} }], { test: true });
  await db.update(apps).set({ deletedAt: new Date(), slug: `watcher-gone-${crypto.randomUUID().slice(0, 6)}` } as never).where(eq(apps.appId, appIds.watcher!));
  const [reborn] = await db.insert(apps).values({ projectId: project.project_id, accountId: project.account_id, slug: 'watcher', name: 'watcher', routeKey: `watcher-${crypto.randomUUID().slice(0, 8)}`, accessMode: 'project' } as never).returning({ appId: apps.appId });
  expect((await listAppEventLog({ projectId: project.project_id, appId: reborn!.appId, limit: 50 })).events).toEqual([]);
});
