/**
 * Integration test (real PostgreSQL): who may read a workspace event, and who
 * may react to it.
 *
 * An event with no audience is public; otherwise a reader needs one of its
 * grants: a session's events read as the session (private, restricted, in a
 * channel), a channel message as the session its thread landed in (no session:
 * nobody), an App's as the App, a merged request's as its origin session, a
 * trigger source's payload as the runs that source started (none: nobody).
 * A handler reads as its owner; a kortix.yaml handler as any member; a run of
 * a private event stores a reference, and a replay is judged on that event.
 * An emitter, a handler's creator and its owner at fire time must each be
 * allowed to run the agent it starts. Custom and App emits stop at the daily
 * quota, every producer counts its bytes; old weekly partitions leave by
 * retention. Session creation is stubbed; every query is real.
 */
import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import { accountMembers, apps, changeRequests, chatThreads, projectSessionGrants, projectSessions, projectTriggerExecutions, projectTriggerRuntime, projects, workspaceEventUsage } from '@kortix/db';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '../shared/db';
import { insertIntoView } from '../__tests__/helpers/compat-views';
import { removeSeeded, seedProject, type SeededProject } from '../__tests__/helpers/integration-fixtures';
import type { ProjectRow } from '../projects/lib/serializers';

const realSessions = await import('../projects/lib/sessions');
const { __setManagedLineupForTest } = await import('../llm-gateway/models/managed-models');
const { TEST_MANAGED_LINEUP } = await import('../__tests__/fixtures/managed-lineup');
__setManagedLineupForTest(TEST_MANAGED_LINEUP);
mock.module('../projects/lib/sessions', () => ({
  ...realSessions,
  createProjectSession: async () => ({ error: { status: 409, body: { error: 'stubbed create', code: 'stubbed_create' } } }),
}));

const realAppCall = await import('../apps/app-call');
const delivered: Record<string, unknown>[] = [];
mock.module('../apps/app-call', () => ({
  ...realAppCall,
  callAppTarget: async (input: Parameters<typeof realAppCall.callAppTarget>[0]) => {
    if (input.app !== 'event-sink') return realAppCall.callAppTarget(input);
    delivered.push(input.payload);
    return { ok: true, status: 200, error: null, retryable: false };
  },
}));

const { emitOne } = await import('../projects/events/emit');
const { appendEvents, eventBytesSpent, eventTypeCounts, eventUsage, EventQuotaError, EVENT_DATA_WITHHELD, EVENT_EMIT_DAILY_BYTES, EVENT_EMIT_DAILY_MAX, dropOldEventPartitions, ensureEventPartitions, getEvent, listEvents } = await import('./log');
const { queueHandlerRuns } = await import('../projects/events/handler-runs');
const { appEvent, sessionAudience, RUNS_AUDIENCE } = await import('../projects/events/producers');
const { visibleEvents, handlerMayRead, publicEvent } = await import('../projects/events/visibility');
const { eventDetail, emitEvents } = await import('../projects/events/service');
const { runHandlersNow } = await import('../projects/lib/trigger-execution-run');
const { fireTriggerNow } = await import('../projects/lib/trigger-fire-now');
const { emitChangeRequestsMerged } = await import('../projects/lib/change-request-triggers');
const { ingestAppEvents } = await import('../projects/lib/app-events');
const { ownerAgentRefusal, ownerAppRefusal } = await import('../projects/lib/handler-agent');
const { appEventsApp, registerAppEventRoutes } = await import('../apps/event-routes');
const { appEventToken } = await import('../apps/events');
registerAppEventRoutes();

const ANA = crypto.randomUUID();
const BEN = crypto.randomUUID();
const OWNER = crypto.randomUUID();
let seeded: SeededProject;
let project: ProjectRow;
let other: SeededProject;
const ids = { shared: crypto.randomUUID(), anaPrivate: crypto.randomUUID(), restricted: crypto.randomUUID() };

const reader = (userId: string) => ({ loaded: { row: project, userId }, binding: null });
const read = async (userId: string, eventIds: string[]) =>
  (await visibleEvents(reader(userId), (await Promise.all(eventIds.map((id) => getEvent(seeded.project_id, id, 'all')))).filter((e) => e !== null))).map((e) => e.id);

function logSpec(slug: string, types: string[], extra: Record<string, unknown> = {}) {
  return {
    slug, path: '', name: slug, type: 'log', agent: 'default', model: null, enabled: true,
    promptTemplate: 'Handle {{ event.type }}', cron: null, runAt: null, timezone: 'UTC', secretEnv: null,
    sessionMode: 'fresh', pinnedSessionId: null, sessionKey: null, filter: null,
    log: { types, source: null, subject: null }, ...extra,
  };
}

beforeAll(async () => {
  seeded = await seedProject('event-visibility');
  other = await seedProject('other-event-workspace');
  [project] = (await db.select().from(projects).where(eq(projects.projectId, seeded.project_id))) as ProjectRow[];
  const user = (id: string) => sql`(${id}::uuid, ${`evtvis-${id.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`;
  await db.execute(sql`INSERT INTO auth.users (id, email, instance_id, aud, role) VALUES ${sql.join([ANA, BEN, OWNER].map(user), sql`, `)}`);
  await insertIntoView(db, accountMembers, [
    { userId: ANA, accountId: seeded.account_id, accountRole: 'member' },
    { userId: BEN, accountId: seeded.account_id, accountRole: 'member' },
    { userId: OWNER, accountId: seeded.account_id, accountRole: 'owner' },
  ]);
  const base = { accountId: seeded.account_id, projectId: seeded.project_id, createdBy: ANA, origin: 'user', agentName: 'kortix', metadata: { source: 'ui' } };
  await db.insert(projectSessions).values([
    { ...base, sessionId: ids.shared, branchName: ids.shared, visibility: 'project' as const },
    { ...base, sessionId: ids.anaPrivate, branchName: ids.anaPrivate, visibility: 'private' as const },
    { ...base, sessionId: ids.restricted, branchName: ids.restricted, visibility: 'restricted' as const },
  ] as never);
  await db.insert(projectSessionGrants).values({ sessionId: ids.restricted, principalType: 'member', principalId: BEN });
}, 30_000);

afterAll(async () => {
  if (seeded) await removeSeeded([seeded, other]);
});

describe('who reads an event', () => {
  test("a session's message reads as the session: shared by all, restricted by its grantees, private by its owner", async () => {
    const message = async (sessionId: string, visibility: 'project' | 'private' | 'restricted') =>
      (await emitOne(seeded.project_id, { type: 'session.message.received', source: `person:${ANA}`, subject: sessionId, data: { text: 'hello' }, audience: sessionAudience({ sessionId, visibility }) })).event.id;
    const shared = await message(ids.shared, 'project');
    const restricted = await message(ids.restricted, 'restricted');
    const anaOnly = await message(ids.anaPrivate, 'private');
    expect(await read(ANA, [shared, restricted, anaOnly])).toEqual([shared, restricted, anaOnly]);
    expect(await read(BEN, [shared, restricted, anaOnly])).toEqual([shared, restricted]);
  });

  test('a channel message reads as the session its thread landed in; a thread no session holds reads for nobody', async () => {
    await db.insert(chatThreads).values({ projectId: seeded.project_id, platform: 'slack', platformTeamId: 'T1', threadId: 'D1:1700000000.1', sessionId: ids.anaPrivate });
    const dm = (await emitOne(seeded.project_id, { type: 'slack.message.received', source: 'slack:T1', subject: 'slack:T1:D1:1700000000.1', data: { text: 'my salary' }, audience: ['thread:slack:T1:D1:1700000000.1'] })).event.id;
    const orphan = (await emitOne(seeded.project_id, { type: 'slack.message.received', source: 'slack:T1', subject: 'slack:T1:C9:1', data: { text: 'lost' }, audience: ['thread:slack:T1:C9:1'] })).event.id;
    expect(await read(ANA, [dm, orphan])).toEqual([dm]);
    expect(await read(BEN, [dm, orphan])).toEqual([]);
  });

  test("a webhook body reads as the runs its trigger started: none, nobody; a handler's own run grants nothing; a private run, only who may open it", async () => {
    const hook = (await emitOne(seeded.project_id, { type: 'webhook.received', source: 'trigger:hook', subject: 'hook', data: { body: { card: '4242' }, api_key: 'sk-live' }, audience: RUNS_AUDIENCE })).event.id;
    const run = (slug: string, source: string, sessionId: string | null) => db.insert(projectTriggerExecutions).values({
      projectId: seeded.project_id, slug, scheduleRevision: `${source}:${hook}`, scheduledFor: new Date(), source,
      status: 'succeeded', spec: {}, payload: {}, eventId: hook, sessionId,
    }).returning({ executionId: projectTriggerExecutions.executionId });
    expect(await read(BEN, [hook])).toEqual([]);
    await run('trigger.bens-watch', 'log', null);
    expect(await read(BEN, [hook])).toEqual([]);
    const [bound] = await run('hook', 'webhook', null);
    expect(await read(BEN, [hook])).toEqual([hook]);
    // Served as run history serves it: a credential-named key reads [redacted].
    expect(publicEvent((await getEvent(seeded.project_id, hook, 'all'))!).data).toEqual({ body: { card: '4242' }, api_key: '[redacted]' });
    await db.update(projectTriggerExecutions).set({ sessionId: ids.anaPrivate }).where(eq(projectTriggerExecutions.executionId, bound!.executionId));
    expect(await read(BEN, [hook])).toEqual([]);
    expect(await read(ANA, [hook])).toEqual([hook]);
  });

  test('a session in a channel reads as the session, even with project visibility', () => {
    expect(sessionAudience({ sessionId: 's1', visibility: 'project' })).toBeNull();
    expect(sessionAudience({ sessionId: 's1', visibility: 'project', spaceId: 'space-1' })).toEqual(['session:s1']);
  });

  test("an App's events read as the App: a private App's for its owner, a project App's for every member", async () => {
    const insertApp = async (slug: string, accessMode: string) =>
      (await db.insert(apps).values({ projectId: seeded.project_id, accountId: seeded.account_id, slug, name: slug, routeKey: `${slug}-${crypto.randomUUID().slice(0, 8)}`, accessMode, createdBy: ANA } as never).returning({ appId: apps.appId }))[0]!.appId;
    const privateApp = await insertApp('ana-crm', 'private');
    const teamApp = await insertApp('team-board', 'project');
    const post = async (appSlug: string, appId: string) =>
      (await emitOne(seeded.project_id, appEvent({ appSlug, appId, name: 'deal.won', id: crypto.randomUUID(), data: { customer: 'synthetic' } }))).event.event!;
    const secret = await post('ana-crm', privateApp);
    const shared = await post('team-board', teamApp);
    expect(await read(ANA, [secret.id, shared.id])).toEqual([secret.id, shared.id]);
    expect(await read(BEN, [secret.id, shared.id])).toEqual([shared.id]);
    expect(await handlerMayRead({ project, ownerUserId: null, pinnedSessionId: null, event: secret })).toBe(true);
    expect(await handlerMayRead({ project, ownerUserId: null, pinnedSessionId: null, event: shared })).toBe(true);
  });

  test('a merged change request reads as its origin session', async () => {
    const crId = crypto.randomUUID();
    await db.insert(changeRequests).values({ crId, accountId: seeded.account_id, projectId: seeded.project_id, number: 7, title: 'synthetic private plan', baseRef: 'main', headRef: 'kortix/plan', createdBy: ANA, status: 'merged', originSessionId: ids.anaPrivate } as never);
    await emitChangeRequestsMerged(project, [{ cr_id: crId, number: 7, title: 'synthetic private plan', base_ref: 'main', head_ref: 'kortix/plan', merge_commit_sha: 'a'.repeat(40) }]);
    const [merged] = await listEvents(seeded.project_id, { types: ['change_request.merged'], audiences: 'all' });
    expect(merged!.audience).toEqual([`session:${ids.anaPrivate}`]);
    expect(await read(BEN, [merged!.id])).toEqual([]);
    expect(await read(ANA, [merged!.id])).toEqual([merged!.id]);
  });

  test('a merged change request with no origin session reads for whoever may read change requests, never for everyone', async () => {
    const crId = crypto.randomUUID();
    await db.insert(changeRequests).values({ crId, accountId: seeded.account_id, projectId: seeded.project_id, number: 8, title: 'synthetic orphan plan', baseRef: 'main', headRef: 'kortix/orphan', createdBy: ANA, status: 'merged' } as never);
    await emitChangeRequestsMerged(project, [{ cr_id: crId, number: 8, title: 'synthetic orphan plan', base_ref: 'main' }]);
    const [merged] = (await listEvents(seeded.project_id, { types: ['change_request.merged'], audiences: 'all' })).filter((event) => event.data.cr_id === crId);
    expect(merged!.audience).toEqual(['perm:project.gitops.read']);
    expect(await read(BEN, [merged!.id])).toEqual([merged!.id]);
    expect(await read(crypto.randomUUID(), [merged!.id])).toEqual([]);
  });

  test("an event's detail leaves out the runs and sessions the reader may not open, and still reads handled", async () => {
    const tick = (await emitOne(seeded.project_id, { type: 'schedule.fired', source: 'trigger:nightly', subject: 'nightly' })).event.id;
    await db.insert(projectTriggerExecutions).values({
      projectId: seeded.project_id, slug: 'nightly', scheduleRevision: `cron:${tick}`, scheduledFor: new Date(), source: 'cron',
      status: 'succeeded', spec: {}, payload: {}, eventId: tick, sessionId: ids.anaPrivate, lastError: 'private failure text',
    });
    expect(await eventDetail(reader(BEN), tick, [`user:${BEN}`])).toMatchObject({ handled: 'handled', handlers: [] });
    expect((await eventDetail(reader(ANA), tick, [`user:${ANA}`]))!.handlers.map((run) => run.session_id)).toEqual([ids.anaPrivate]);
  });

  test("a custom emit links its caused_by only to an event the emitter may read", async () => {
    const privateRoot = (await emitOne(seeded.project_id, { type: 'plan.private.made', source: 'test', audience: [`session:${ids.anaPrivate}`] })).event.id;
    const emitAs = async (userId: string) => {
      const result = await emitEvents(seeded.project_id, { source: `person:${userId}`, actorType: 'person', actorId: userId, sessionId: null }, { type: 'plan.follow.up', caused_by: privateRoot }, undefined, reader(userId));
      if (!result.ok) throw new Error(result.error);
      return (await getEvent(seeded.project_id, result.events[0]!.id, 'all'))!;
    };
    expect((await emitAs(BEN)).caused_by).toBeNull();
    expect((await emitAs(ANA)).caused_by).toBe(privateRoot);
  });

  test("a reader's type counts never name a type only private events have", async () => {
    await emitOne(seeded.project_id, { type: 'secret.only.private', source: 'test', audience: [`session:${ids.anaPrivate}`] });
    const since = new Date(Date.now() - 3_600_000);
    expect((await eventTypeCounts(seeded.project_id, since, undefined, [`user:${BEN}`])).some((row) => row.type === 'secret.only.private')).toBe(false);
    // A type whose events read through a capability the reader holds is named; a run-scoped one never is (the route holds no `runs`).
    await emitOne(seeded.project_id, { type: 'merge.catalog.seen', source: 'test', audience: ['perm:project.gitops.read'] });
    await emitOne(seeded.project_id, { type: 'webhook.catalog.seen', source: 'trigger:hook', audience: RUNS_AUDIENCE });
    const types = async (held: string[]) => (await eventTypeCounts(seeded.project_id, since, undefined, [`user:${BEN}`, ...held])).map((row) => row.type);
    expect(await types([])).not.toContain('merge.catalog.seen');
    expect(await types(['perm:project.gitops.read'])).toContain('merge.catalog.seen');
    expect(await types(['perm:project.trigger.read', 'perm:project.gitops.read'])).not.toContain('webhook.catalog.seen');
    expect(await types(['perm:project.gitops.read'])).not.toContain('secret.only.private');
  });
});

describe('who reacts to an event', () => {
  test('a workspace App event fires its config handler, not another workspace or a private runtime owner', async () => {
    const [app] = await db.insert(apps).values({
      projectId: seeded.project_id, accountId: seeded.account_id, slug: 'private-source', name: 'Private source',
      routeKey: `src-${crypto.randomUUID().slice(0, 8)}`, accessMode: 'private', createdBy: ANA,
    }).returning({ appId: apps.appId });
    if (!app) throw new Error('App fixture missing');
    const spec = logSpec('own-app-event', ['app.private-source.*'], { target: { app: 'event-sink', path: '/hook', method: 'POST' } });
    await db.insert(projectTriggerRuntime).values([
      { projectId: seeded.project_id, slug: spec.slug, triggerType: 'log', enabled: true, scheduleRevision: 's'.repeat(64), scheduleSpec: spec },
      { projectId: other.project_id, slug: spec.slug, triggerType: 'log', enabled: true, scheduleRevision: 's'.repeat(64), scheduleSpec: spec },
    ]);
    const id = crypto.randomUUID();
    const emittedResponse = await appEventsApp.request(`/${seeded.project_id}/apps/${app.appId}/events`, {
      method: 'POST', headers: { authorization: `Bearer ${appEventToken(app.appId)}`, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'entry.added', id, data: { amount: 17 } }),
    });
    expect(emittedResponse.status).toBe(202);
    expect(await emittedResponse.json()).toMatchObject({ accepted: 1 });
    const foreignResponse = await appEventsApp.request(`/${other.project_id}/apps/${app.appId}/events`, {
      method: 'POST', headers: { authorization: `Bearer ${appEventToken(app.appId)}`, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'entry.added', data: { amount: 99 } }),
    });
    expect(foreignResponse.status).toBe(404);
    const rows = await db.select().from(projectTriggerExecutions).where(and(eq(projectTriggerExecutions.projectId, seeded.project_id), eq(projectTriggerExecutions.slug, spec.slug)));
    expect(rows).toHaveLength(1);
    expect(await runHandlersNow(rows)).toMatchObject([{ outcome: 'fired' }]);
    expect(delivered.at(-1)).toMatchObject({ event: { name: 'entry.added', data: { amount: 17 } }, app: { slug: 'private-source' } });
    expect(await db.select().from(projectTriggerExecutions).where(and(eq(projectTriggerExecutions.projectId, other.project_id), eq(projectTriggerExecutions.slug, spec.slug)))).toHaveLength(0);
    const [foreignProject] = await db.select().from(projects).where(eq(projects.projectId, other.project_id));
    if (!foreignProject) throw new Error('Workspace fixture missing');
    const event = appEvent({ appSlug: 'private-source', appId: app.appId, name: 'entry.added', id: crypto.randomUUID(), data: {} });
    const emitted = await emitOne(seeded.project_id, event);
    if (!emitted.event.event) throw new Error('Event fixture missing');
    expect(await handlerMayRead({ project: foreignProject, ownerUserId: null, pinnedSessionId: null, event: emitted.event.event })).toBe(false);
    expect(await handlerMayRead({ project, ownerUserId: BEN, pinnedSessionId: null, event: emitted.event.event })).toBe(false);
    expect(await read(BEN, [emitted.event.id])).toEqual([]);
    expect(await handlerMayRead({ project, ownerUserId: null, pinnedSessionId: null, event: { ...emitted.event.event, source: 'test', actor: { type: 'person', id: ANA } } })).toBe(false);
    expect(await handlerMayRead({ project, ownerUserId: null, pinnedSessionId: null, event: { ...emitted.event.event, type: 'private.member.data' } })).toBe(false);
    const memberEvent = await emitOne(seeded.project_id, { type: 'member.private.changed', source: 'test', audience: [`user:${ANA}`] });
    const privateSpec = logSpec('private-member-event', ['member.private.*']);
    const [privateRun] = await queueHandlerRuns(seeded.project_id, [{ spec: { ...privateSpec, type: 'log', sessionMode: 'fresh' }, source: 'log', payload: {}, eventId: memberEvent.event.id }], new Date());
    if (!privateRun) throw new Error('Member event run missing');
    expect(await runHandlersNow([privateRun])).toMatchObject([{ outcome: 'skipped', reason: "its event is private and this handler's workspace may not read it" }]);

  });

  test('a deleted runtime handler never inherits config access to private App events or targets', async () => {
    const [app] = await db.select({ appId: apps.appId }).from(apps)
      .where(and(eq(apps.projectId, seeded.project_id), eq(apps.slug, 'private-source')));
    if (!app) throw new Error('Private App fixture missing');
    const cases = [
      { slug: 'trigger.0123456789ab', extra: { reminder: { everySeconds: null, createdAt: new Date().toISOString() }, pinnedSessionId: ids.shared }, privateEvent: true },
      { slug: 'trigger.0123456789ac', extra: { agent: 'kortix' }, privateEvent: false },
      { slug: 'trigger.0123456789ad', extra: { target: { app: 'event-sink', path: '/hook', method: 'POST' } }, privateEvent: false },
    ];
    for (const entry of cases) {
      const spec = logSpec(entry.slug, ['deleted.handler.*'], entry.extra);
      await db.insert(projectTriggerRuntime).values({
        projectId: seeded.project_id, slug: entry.slug, triggerType: 'log', enabled: true,
        scheduleRevision: 'f'.repeat(64), ownerUserId: BEN, scheduleSpec: spec,
      });
      const event = await emitOne(seeded.project_id, entry.privateEvent
        ? appEvent({ appSlug: 'private-source', appId: app.appId, name: 'entry.added', id: crypto.randomUUID(), data: { amount: 23 } })
        : { type: 'deleted.handler.requested', source: 'test' });
      const [run] = await queueHandlerRuns(seeded.project_id, [{
        spec: { ...spec, type: 'log', sessionMode: 'fresh' }, source: 'log', payload: {}, eventId: event.event.id,
      }], new Date());
      if (!run) throw new Error('Runtime run fixture missing');
      await db.delete(projectTriggerRuntime).where(and(
        eq(projectTriggerRuntime.projectId, seeded.project_id), eq(projectTriggerRuntime.slug, entry.slug),
      ));
      const before = delivered.length;
      expect(await runHandlersNow([run])).toMatchObject([{ outcome: 'skipped', reason: 'this runtime handler no longer exists' }]);
      expect(delivered).toHaveLength(before);
    }
  });

  test('a handler reads as its owner; a kortix.yaml handler as any member; a handler that wakes a session reads its own events', async () => {
    const event = (await emitOne(seeded.project_id, { type: 'session.turn.completed', source: 'test', subject: ids.anaPrivate, audience: [`session:${ids.anaPrivate}`] })).event.event!;
    const hookEvent = (await emitOne(seeded.project_id, { type: 'webhook.received', source: 'trigger:x', audience: RUNS_AUDIENCE })).event.event!;
    await db.insert(projectTriggerExecutions).values({
      projectId: seeded.project_id, slug: 'x', scheduleRevision: `webhook:${hookEvent.id}`, scheduledFor: new Date(), source: 'webhook',
      status: 'succeeded', spec: {}, payload: {}, eventId: hookEvent.id, sessionId: null,
    });
    expect(await handlerMayRead({ project, ownerUserId: null, pinnedSessionId: null, event })).toBe(false);
    expect(await handlerMayRead({ project, ownerUserId: BEN, pinnedSessionId: null, event })).toBe(false);
    expect(await handlerMayRead({ project, ownerUserId: ANA, pinnedSessionId: null, event })).toBe(true);
    expect(await handlerMayRead({ project, ownerUserId: null, pinnedSessionId: ids.anaPrivate, event })).toBe(true);
    expect(await handlerMayRead({ project, ownerUserId: null, pinnedSessionId: null, event: hookEvent })).toBe(true);
  });

  test("a kortix.yaml handler that matches another member's private event records why it did not run", async () => {
    await db.insert(projectTriggerRuntime).values({
      projectId: seeded.project_id, slug: 'watch-turns', triggerType: 'log', enabled: true, scheduleRevision: 'w'.repeat(64),
      scheduleSpec: logSpec('watch-turns', ['private.turn.*']),
    });
    const emitted = await emitOne(seeded.project_id, { type: 'private.turn.done', source: 'test', subject: ids.anaPrivate, data: { text: 'ana private words' }, audience: [`session:${ids.anaPrivate}`] });
    // The run stores a reference: run history and a replay hold none of the event's content.
    const stored = emitted.runs[0]!;
    expect(stored.payload).toMatchObject({ event: { id: emitted.event.id, type: 'private.turn.done', withheld: true } });
    expect(JSON.stringify(stored.payload)).not.toContain('ana private words');
    const [run] = await runHandlersNow(emitted.runs);
    expect(run).toMatchObject({ outcome: 'skipped' });
    expect(run!.reason).toContain('is private');
    // Run history serves the reason to every trigger reader: it never names who may read the event.
    expect(run!.reason).not.toContain('session:');
    // A replay is judged on the event the run reacted to, not on its own trigger.fired_manually.
    const replay = await fireTriggerNow({
      projectId: seeded.project_id, spec: stored.spec as never, payload: stored.payload as Record<string, unknown>, source: 'log',
      actor: { type: 'person', id: BEN }, replayOf: stored.executionId, fireKey: `replay:${stored.executionId}`,
    });
    expect(replay.result).toMatchObject({ outcome: 'skipped' });
    expect(replay.result!.reason).toBe("its event is private and this handler's workspace may not read it");
  });

  test("a config App handler reads its own private App but still refuses a private session merge", async () => {
    const declared = (slug: string, type: string, extra: Record<string, unknown>) => ({
      projectId: seeded.project_id, slug, triggerType: type, enabled: true, scheduleRevision: 'd'.repeat(64),
      scheduleSpec: { ...logSpec(slug, []), type, log: null, ...extra },
    });
    const insertApp = async (slug: string, accessMode: string) =>
      (await db.insert(apps).values({ projectId: seeded.project_id, accountId: seeded.account_id, slug, name: slug, routeKey: `${slug}-${crypto.randomUUID().slice(0, 8)}`, accessMode, createdBy: ANA } as never).returning({ appId: apps.appId }))[0]!.appId;
    const privateApp = await insertApp('ana-ledger', 'private');
    const teamApp = await insertApp('team-ledger', 'project');
    await db.insert(projectTriggerRuntime).values([
      declared('on-ana-ledger', 'app', { app: 'ana-ledger' }),
      declared('on-team-ledger', 'app', { app: 'team-ledger' }),
      declared('on-private-merge', 'change_request', { changeRequest: { crId: null, base: 'private-base' } }),
    ]);
    const post = async (appSlug: string, appId: string) => {
      const emitted = await emitOne(seeded.project_id, appEvent({ appSlug, appId, name: 'entry.added', id: crypto.randomUUID(), data: { amount: 1 } }));
      const mine = emitted.runs.find((run) => run.slug === `on-${appSlug}`)!;
      return (await runHandlersNow([mine]))[0]!;
    };
    const privateRun = await post('ana-ledger', privateApp);
    expect(privateRun.outcome).not.toBe('skipped');
    expect(privateRun.reason ?? '').not.toContain('is private');
    // A project App's events reach a kortix.yaml handler: it gets past the read rule (the stubbed session start answers next).
    expect((await post('team-ledger', teamApp)).reason ?? '').not.toContain('is private');

    const crId = crypto.randomUUID();
    await db.insert(changeRequests).values({ crId, accountId: seeded.account_id, projectId: seeded.project_id, number: 9, title: 'synthetic private merge', baseRef: 'private-base', headRef: 'kortix/p', createdBy: ANA, status: 'merged', originSessionId: ids.anaPrivate } as never);
    await emitChangeRequestsMerged(project, [{ cr_id: crId, number: 9, title: 'synthetic private merge', base_ref: 'private-base' }]);
    const [mergeRun] = await db.select().from(projectTriggerExecutions)
      .where(and(eq(projectTriggerExecutions.projectId, seeded.project_id), eq(projectTriggerExecutions.slug, 'on-private-merge')));
    expect(mergeRun).toMatchObject({ status: 'skipped' });
    expect(JSON.stringify(mergeRun)).toContain("its event is private and this handler's workspace may not read it");
  });

  test('a runtime handler fires only while its owner may run its agent', async () => {
    expect(await ownerAgentRefusal(project, OWNER, 'kortix')).toBeNull();
    expect(await ownerAgentRefusal(project, BEN, 'kortix')).toBe("this handler's owner may not run the kortix agent");
    await db.insert(projectTriggerRuntime).values({
      projectId: seeded.project_id, slug: 'trigger.bens-handler', triggerType: 'log', enabled: true, scheduleRevision: 'b'.repeat(64), ownerUserId: BEN,
      scheduleSpec: logSpec('trigger.bens-handler', ['ops.page.*'], { agent: 'kortix' }),
    } as never);
    const emitted = await emitOne(seeded.project_id, { type: 'ops.page.opened', source: 'test' });
    const [run] = await runHandlersNow(emitted.runs);
    expect(run).toMatchObject({ outcome: 'skipped', reason: "this handler's owner may not run the kortix agent" });
  });

  test("a runtime handler reaches an App only while its owner may use it", async () => {
    expect(await ownerAppRefusal(project, OWNER, 'ana-crm')).toBeNull();
    expect(await ownerAppRefusal(project, ANA, 'ana-crm')).toBeNull();
    expect(await ownerAppRefusal(project, BEN, 'ana-crm')).toBe(`this handler's owner may not use App "ana-crm"`);
    await db.insert(projectTriggerRuntime).values({
      projectId: seeded.project_id, slug: 'trigger.bens-app-call', triggerType: 'log', enabled: true, scheduleRevision: 'c'.repeat(64), ownerUserId: BEN,
      scheduleSpec: logSpec('trigger.bens-app-call', ['crm.sync.*'], { target: { app: 'ana-crm', path: '/sync', method: 'POST' } }),
    } as never);
    const emitted = await emitOne(seeded.project_id, { type: 'crm.sync.requested', source: 'test' });
    const [run] = await runHandlersNow(emitted.runs);
    expect(run).toMatchObject({ outcome: 'skipped', reason: `this handler's owner may not use App "ana-crm"` });
  });

  test("a password App is a handler's to call only for its owner or an App admin: the handler would pass its password", async () => {
    await db.insert(apps).values({ projectId: seeded.project_id, accountId: seeded.account_id, slug: 'ana-vault', name: 'ana-vault', routeKey: `ana-vault-${crypto.randomUUID().slice(0, 8)}`, accessMode: 'password', createdBy: ANA } as never);
    expect(await ownerAppRefusal(project, ANA, 'ana-vault')).toBeNull();
    expect(await ownerAppRefusal(project, OWNER, 'ana-vault')).toBeNull();
    expect(await ownerAppRefusal(project, BEN, 'ana-vault')).toBe(`this handler's owner may not use App "ana-vault"`);
  });

  test('a run that fails for good is a handler.failed event, caused by its event, readable as its run history', async () => {
    await db.insert(projectTriggerRuntime).values({
      projectId: seeded.project_id, slug: 'doomed', triggerType: 'log', enabled: true, scheduleRevision: 'e'.repeat(64),
      scheduleSpec: logSpec('doomed', ['doom.*'], { target: { app: 'no-such-app', path: '/x', method: 'POST' } }),
    } as never);
    const emitted = await emitOne(seeded.project_id, { type: 'doom.test.sent', source: 'test' });
    // Its App does not exist: with no retry, the run fails for good.
    const [run] = await runHandlersNow(emitted.runs, { retry: false });
    expect(run).toMatchObject({ outcome: 'failed' });
    const [failed] = (await listEvents(seeded.project_id, { types: ['handler.failed'], audiences: 'all' })).filter((event) => event.caused_by === emitted.event.id);
    expect(failed).toMatchObject({ subject: 'trigger:doomed', data: { trigger: 'doomed', run_id: emitted.runs[0]!.executionId }, audience: ['perm:project.trigger.read'] });
    expect(await read(BEN, [failed!.id])).toEqual([failed!.id]);
  });

  test("an event a person writes (a prompt, a message) starts a handler's agent only if that person may run it; a session's write starts none", async () => {
    await db.insert(projectTriggerRuntime).values({
      projectId: seeded.project_id, slug: 'on-notes', triggerType: 'log', enabled: true, scheduleRevision: 'n'.repeat(64),
      scheduleSpec: logSpec('on-notes', ['note.taken.*'], { agent: 'kortix' }),
    } as never);
    const write = (actor: { type: 'person' | 'session'; id: string }) =>
      emitOne(seeded.project_id, { type: 'note.taken.now', source: `${actor.type}:${actor.id}`, actor });
    expect((await write({ type: 'person', id: BEN })).runs.map((run) => [run.status, run.lastError])).toEqual([
      ['skipped', 'the person who wrote this event may not run the kortix agent, so it does not start through this handler'],
    ]);
    expect((await write({ type: 'person', id: OWNER })).runs.map((run) => run.status)).toEqual(['queued']);
    expect((await write({ type: 'session', id: ids.shared })).runs.map((run) => run.status)).toEqual(['skipped']);
  });

  test("an event a person writes calls a handler's App only if that person may use the App", async () => {
    await db.insert(apps).values({ projectId: seeded.project_id, accountId: seeded.account_id, slug: 'ana-notes', name: 'ana-notes', routeKey: `ana-notes-${crypto.randomUUID().slice(0, 8)}`, accessMode: 'private', createdBy: ANA } as never);
    await db.insert(projectTriggerRuntime).values({
      projectId: seeded.project_id, slug: 'notes-to-app', triggerType: 'log', enabled: true, scheduleRevision: 'a'.repeat(64),
      scheduleSpec: logSpec('notes-to-app', ['memo.written.*'], { target: { app: 'ana-notes', path: '/hook' } }),
    } as never);
    const write = (id: string) => emitOne(seeded.project_id, { type: 'memo.written.now', source: `person:${id}`, actor: { type: 'person', id } });
    expect((await write(BEN)).runs.map((run) => [run.status, run.lastError])).toEqual([
      ['skipped', 'the person who wrote this event may not use App "ana-notes", so it does not run through this handler'],
    ]);
    expect((await write(ANA)).runs.map((run) => run.status)).toEqual(['queued']);
  });

  test('an emitter may not start, through a handler, an agent it may not run', async () => {
    await db.insert(projectTriggerRuntime).values({
      projectId: seeded.project_id, slug: 'deploys', triggerType: 'log', enabled: true, scheduleRevision: 'd'.repeat(64),
      scheduleSpec: logSpec('deploys', ['ops.deploy.*'], { agent: 'ops' }),
    });
    const { emit } = await import('../projects/events/emit');
    const [refused] = await emit(seeded.project_id, [{ event: { type: 'ops.deploy.requested', source: `person:${BEN}` } }], {
      authorizeRun: async (spec) => (spec.agent === 'ops' ? 'the emitter may not run the ops agent' : null),
    });
    expect(refused!.runs.map((run) => [run.slug, run.status, run.lastError])).toEqual([['deploys', 'skipped', 'the emitter may not run the ops agent']]);
  });
});

describe('bounds', () => {
  const setUsage = (day: string, customCount: number, bytes: number) =>
    db.insert(workspaceEventUsage).values({ projectId: seeded.project_id, day, customCount, bytes })
      .onConflictDoUpdate({ target: [workspaceEventUsage.projectId, workspaceEventUsage.day], set: { customCount, bytes } });
  test("custom emits stop at the workspace's daily quota and start again the next UTC day", async () => {
    const today = new Date().toISOString().slice(0, 10);
    await setUsage(today, EVENT_EMIT_DAILY_MAX, 0);
    let refused: unknown = null;
    try {
      await appendEvents(seeded.project_id, [{ type: 'sales.lead.created', source: 'test' }], { quota: true });
    } catch (error) {
      refused = error;
    }
    expect(refused).toBeInstanceOf(EventQuotaError);
    // Kortix's own producers are not custom emits: they still record.
    expect((await appendEvents(seeded.project_id, [{ type: 'sales.lead.created', source: 'test' }]))[0]!.deduped).toBe(false);
    const tomorrow = new Date(Date.now() + 86_400_000);
    expect((await appendEvents(seeded.project_id, [{ type: 'sales.lead.created', source: 'test' }], { quota: true, now: tomorrow }))[0]!.deduped).toBe(false);
    // Counted after commit, per UTC day.
    const [next] = await db.select().from(workspaceEventUsage).where(and(eq(workspaceEventUsage.projectId, seeded.project_id), eq(workspaceEventUsage.day, tomorrow.toISOString().slice(0, 10))));
    expect(next).toMatchObject({ customCount: 1 });
  });

  test("an App's events count against the quota; Kortix's own producers past the byte budget keep the envelope, not the data", async () => {
    const today = new Date().toISOString().slice(0, 10);
    await setUsage(today, EVENT_EMIT_DAILY_MAX, 0);
    const [app] = await db.select({ appId: apps.appId }).from(apps).where(and(eq(apps.projectId, seeded.project_id), eq(apps.slug, 'team-board')));
    let refused: unknown = null;
    try {
      await ingestAppEvents({ projectId: seeded.project_id, appId: app!.appId, appSlug: 'team-board', events: [{ name: 'deal.won', id: crypto.randomUUID(), data: {} }] });
    } catch (error) {
      refused = error;
    }
    expect(refused).toBeInstanceOf(EventQuotaError);
    await setUsage(today, 0, EVENT_EMIT_DAILY_BYTES);
    const [webhook] = await appendEvents(seeded.project_id, [{ type: 'webhook.received', source: 'trigger:hook', data: { body: 'x'.repeat(1_000) } }]);
    expect((await getEvent(seeded.project_id, webhook!.id, 'all'))!.data).toEqual(EVENT_DATA_WITHHELD);
    await setUsage(today, 0, 0);
  });

  test('a run over the payload limit is stored skipped with a bounded payload; run bytes count toward the day', async () => {
    const today = new Date().toISOString().slice(0, 10);
    await setUsage(today, 0, 0);
    const spec = logSpec('big-runs', ['big.*']) as never;
    const [huge] = await queueHandlerRuns(seeded.project_id, [{ spec, source: 'manual', payload: { blob: 'x'.repeat(1_400 * 1024) }, eventId: null }], new Date());
    expect(huge).toMatchObject({ status: 'skipped' });
    expect(huge!.lastError).toContain('over the');
    expect(huge!.payload).toMatchObject({ truncated: true });
    await queueHandlerRuns(seeded.project_id, [{ spec, source: 'manual', payload: { blob: 'y'.repeat(10_000) }, eventId: null }], new Date());
    expect((await eventUsage(seeded.project_id, today)).bytes).toBeGreaterThan(10_000);
    await setUsage(today, 0, EVENT_EMIT_DAILY_BYTES);
    expect(await eventBytesSpent(seeded.project_id)).toBe(true);
    await setUsage(today, 0, 0);
  });

  test('retention drops the weekly partitions past the window and keeps the rest', async () => {
    const old = new Date(Date.now() - 400 * 86_400_000).toISOString().slice(0, 10);
    await db.execute(sql`SELECT kortix.workspace_events_ensure_partitions(${old}::date, 0)`);
    await ensureEventPartitions();
    const partitions = async () =>
      (await db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM pg_inherits i JOIN pg_class p ON p.oid = i.inhparent WHERE p.relname = 'workspace_events'`)).map((row) => Number(row.n))[0]!;
    const before = await partitions();
    const dropped = await dropOldEventPartitions(365);
    expect(dropped).toBeGreaterThan(0);
    expect(await partitions()).toBe(before - dropped);
    // The current week and the weeks ahead stay.
    expect(await dropOldEventPartitions(365)).toBe(0);
    const [row] = await db.select({ n: sql<number>`count(*)::int` }).from(projectTriggerExecutions).where(and(eq(projectTriggerExecutions.projectId, seeded.project_id)));
    expect(Number(row!.n)).toBeGreaterThan(0);
  });
});
