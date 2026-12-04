/**
 * The 7-day expiry of change requests agent sessions opened (project flag
 * `change_request_lifecycle`, Config Volume P1.5): the tick of the worker job
 * `change-request-expiry` with a fake clock (`now`). It closes an open request
 * its session opened itself whose last activity is more than 7 days old,
 * writes an audit row with the reason `expired`, and tells the origin session
 * when it still exists. It keeps a younger request, a person's request (also
 * one that names the session), a request whose auto-merge lease is live and
 * every request of a project without the flag. A read that moved `updated_at`
 * is not activity; an update in place, a request for changes, a reopen and an
 * auto-merge hold are. At most 100 close per tick, oldest first. The
 * session-branch reaper then drops the branch of an expired request, and never
 * a branch another open request uses.
 *
 * Real PostgreSQL; the rows are seeded, no git host is read.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { accountMembers, auditEvents, changeRequests, projectMembers, projectSessions, sessionLifecycleCommands } from '@kortix/db';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { changeRequestExpiryDue, runChangeRequestExpiryTick } from '../projects/change-request-expiry';
import { openSessionChangeRequest } from '../projects/change-request-lifecycle';
import { closeChangeRequest, recordAutoMergeHeld, recordRequestedChange, reopenChangeRequest, takeAutoMergeLease } from '../projects/change-requests';
import { selectExpiredSessionBranches } from '../projects/maintenance';
import { setNoticeBatchHoldForTests } from '../projects/session-notice-batch';
import { logger } from '../lib/logger';
import { flushAuditEvents } from '../shared/audit';
import { db } from '../shared/db';
import { insertIntoView } from './helpers/compat-views';
import { toggleEffectsSettled } from '../feature-flags/toggle-effects';
import { writeProjectFeatureFlag } from '../feature-flags/write';
import { projectsView } from '../workspaces/rows';
import { removeSeeded, seedProject, seedSession, type SeededProject } from './helpers/integration-fixtures';

const NOW = new Date('2026-12-04T12:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;
const daysAgo = (days: number, minutes = 0) => new Date(NOW.getTime() - days * DAY - minutes * 60_000);

/** The flag went on long before every tick of these tests. */
const LONG_ON = { change_request_lifecycle_on_at: '2026-01-01T00:00:00.000Z' };

/** A member of the flagged project who may prompt the sessions it starts. */
const OWNER = crypto.randomUUID();
const PERSON = crypto.randomUUID();
/** No member of any project: it may prompt no session (a person who left the workspace). */
const FORMER = crypto.randomUUID();
let flagged: SeededProject;
let unflagged: SeededProject;
let bulk: SeededProject;
let numbers = 0;

/**
 * One open request, as the create route writes it, created at `createdAt` with
 * no activity since. A session's own create marks the row with the session
 * (`opened_by_session`); `byPerson` seeds a person's request that names the
 * session as its origin, which has no mark. `updatedAt` defaults to
 * `createdAt`; `metadata` adds keys.
 */
async function seedRequest(
  project: SeededProject,
  input: {
    originSessionId: string | null;
    headRef: string;
    createdAt: Date;
    updatedAt?: Date;
    title?: string;
    byPerson?: boolean;
    createdBy?: string;
    metadata?: Record<string, unknown>;
  },
): Promise<{ crId: string; number: number }> {
  numbers += 1;
  const own = input.originSessionId !== null && !input.byPerson;
  const [row] = await db
    .insert(changeRequests)
    .values({
      accountId: project.account_id,
      projectId: project.project_id,
      number: numbers,
      title: input.title ?? `Request ${numbers}`,
      baseRef: 'main',
      headRef: input.headRef,
      originSessionId: input.originSessionId,
      createdBy: input.createdBy ?? (own ? OWNER : PERSON),
      createdAt: input.createdAt,
      updatedAt: input.updatedAt ?? input.createdAt,
      metadata: { ...(own ? { opened_by_session: input.originSessionId } : {}), ...input.metadata },
    })
    .returning({ crId: changeRequests.crId, number: changeRequests.number });
  return row!;
}

/** An auto-merge lease that ends `ms` after the tick's clock (negative: it ended). */
const lease = (ms: number) => ({ auto_merge_lease: { token: crypto.randomUUID(), expires_at: new Date(NOW.getTime() + ms).toISOString() } });

async function statusOf(crId: string): Promise<string | undefined> {
  const [row] = await db.select({ status: changeRequests.status }).from(changeRequests).where(eq(changeRequests.crId, crId));
  return row?.status;
}

/** Every notice queued into `sessionId`: its source and its text. */
async function noticesOf(sessionId: string): Promise<Array<{ source: string; payload: string }>> {
  const rows = await db.select().from(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.sessionId, sessionId));
  return rows.map((row) => ({ source: row.source, payload: JSON.stringify(row.payload) }));
}

/** A session of `project` whose branch the reaper may consider: stopped, last active 100 days ago. */
async function stoppedSession(project: SeededProject): Promise<{ sessionId: string; branch: string }> {
  const sessionId = await seedSession(project, OWNER);
  await db.update(projectSessions).set({ status: 'stopped', updatedAt: daysAgo(100) }).where(eq(projectSessions.sessionId, sessionId));
  return { sessionId, branch: `session/${sessionId}` };
}

beforeAll(async () => {
  // The notices stay queued for the assertions: no delivery during the test.
  setNoticeBatchHoldForTests(60_000);
  flagged = await seedProject('cr-expiry-on', { metadata: { experimental: { change_request_lifecycle: true }, ...LONG_ON } });
  await insertIntoView(db, accountMembers, [{ userId: OWNER, accountId: flagged.account_id, accountRole: 'member', isSuperAdmin: false }]);
  await insertIntoView(db, projectMembers, [{ accountId: flagged.account_id, projectId: flagged.project_id, userId: OWNER, projectRole: 'manager' }]);
  unflagged = await seedProject('cr-expiry-off');
  bulk = await seedProject('cr-expiry-bulk', { metadata: { experimental: { change_request_lifecycle: true }, ...LONG_ON } });
});

afterAll(async () => {
  const projectIds = [flagged.project_id, unflagged.project_id, bulk.project_id];
  await db.transaction(async (tx) => {
    await tx.execute(sql`set local kortix.audit_maintenance = 'on'`);
    await tx.delete(auditEvents).where(inArray(auditEvents.projectId, projectIds));
  });
  await db.delete(sessionLifecycleCommands).where(inArray(sessionLifecycleCommands.projectId, projectIds));
  await db.delete(changeRequests).where(inArray(changeRequests.projectId, projectIds));
  await db.delete(projectSessions).where(inArray(projectSessions.projectId, projectIds));
  await removeSeeded([flagged, unflagged, bulk]);
});

describe('change request expiry', () => {
  test('closes an 8-day-old request a session opened on a flagged project; keeps the 6-day-old, the person\'s and the unflagged one', async () => {
    const session = await seedSession(flagged, OWNER);
    const branch = `session/${session}`;
    const expired = await seedRequest(flagged, { originSessionId: session, headRef: branch, createdAt: daysAgo(8), title: 'Old work' });
    const young = await seedRequest(flagged, { originSessionId: session, headRef: `${branch}-young`, createdAt: daysAgo(6) });
    const persons = await seedRequest(flagged, { originSessionId: null, headRef: 'feature/person', createdAt: daysAgo(30) });
    const otherSession = await seedSession(unflagged, OWNER);
    const elsewhere = await seedRequest(unflagged, { originSessionId: otherSession, headRef: `session/${otherSession}`, createdAt: daysAgo(30) });

    expect(await runChangeRequestExpiryTick(NOW)).toBe(1);

    const [row] = await db.select().from(changeRequests).where(eq(changeRequests.crId, expired.crId));
    expect(row).toMatchObject({ status: 'closed', closedBy: null });
    expect(row!.closedAt).toBeInstanceOf(Date);
    expect(await statusOf(young.crId)).toBe('open');
    expect(await statusOf(persons.crId)).toBe('open');
    expect(await statusOf(elsewhere.crId)).toBe('open');

    await flushAuditEvents();
    const audit = await db
      .select({ action: auditEvents.action, actorType: auditEvents.actorType, outcome: auditEvents.outcome, resourceType: auditEvents.resourceType, metadata: auditEvents.metadata })
      .from(auditEvents)
      .where(and(eq(auditEvents.projectId, flagged.project_id), eq(auditEvents.resourceId, expired.crId)));
    expect(audit).toEqual([
      {
        action: 'change_request.close',
        actorType: 'system',
        outcome: 'success',
        resourceType: 'change_request',
        metadata: expect.objectContaining({ reason: 'expired', idle_days: 7, origin_session_id: session }),
      },
    ]);

    const notices = await noticesOf(session);
    expect(notices.map((notice) => notice.source)).toEqual(['system:cr-expired']);
    expect(notices[0]!.payload).toContain(`CR #${expired.number} was closed: no activity for 7 days.`);
    // No title: a writer may edit it.
    expect(notices[0]!.payload).not.toContain('Old work');
    expect(await noticesOf(otherSession)).toEqual([]);

    // The next tick finds nothing more: the closed request is no longer open.
    expect(await runChangeRequestExpiryTick(NOW)).toBe(0);
    expect(await noticesOf(session)).toHaveLength(1);
  });

  test('a request whose session was deleted closes without a notice', async () => {
    const session = await seedSession(flagged, OWNER);
    await db
      .update(projectSessions)
      .set({ metadata: { deletedAt: daysAgo(2).toISOString() } })
      .where(eq(projectSessions.sessionId, session));
    const expired = await seedRequest(flagged, { originSessionId: session, headRef: `session/${session}`, createdAt: daysAgo(9) });
    expect(await runChangeRequestExpiryTick(NOW)).toBe(1);
    expect(await statusOf(expired.crId)).toBe('closed');
    expect(await noticesOf(session)).toEqual([]);
  });

  test('the notice goes out only when the request\'s creator may prompt the session now; the close happens either way', async () => {
    const info = spyOn(logger, 'info');
    try {
      const kept = await seedSession(flagged, OWNER);
      const left = await seedSession(flagged, FORMER);
      const allowed = await seedRequest(flagged, { originSessionId: kept, headRef: `session/${kept}`, createdAt: daysAgo(8), title: 'Kept' });
      const refused = await seedRequest(flagged, { originSessionId: left, headRef: `session/${left}`, createdAt: daysAgo(8), title: 'Left', createdBy: FORMER });
      expect(await runChangeRequestExpiryTick(NOW)).toBe(2);
      expect([await statusOf(allowed.crId), await statusOf(refused.crId)]).toEqual(['closed', 'closed']);
      expect((await noticesOf(kept)).map((notice) => notice.source)).toEqual(['system:cr-expired']);
      expect(await noticesOf(left)).toEqual([]);
      // A count only: nothing that names a session, a request or a title.
      expect(info.mock.calls.filter((call) => call[0] === '[cr-expiry] expiry notices skipped').map((call) => call[1])).toEqual([{ creator: 1 }]);
    } finally {
      info.mockRestore();
    }
  });

  test("a person's request that names the session never expires; the session's own request does", async () => {
    const session = await seedSession(flagged, OWNER);
    const branch = `session/${session}`;
    const own = await seedRequest(flagged, { originSessionId: session, headRef: branch, createdAt: daysAgo(30) });
    const named = await seedRequest(flagged, { originSessionId: session, headRef: branch, createdAt: daysAgo(30), byPerson: true });
    expect(await runChangeRequestExpiryTick(NOW)).toBe(1);
    expect(await statusOf(own.crId)).toBe('closed');
    expect(await statusOf(named.crId)).toBe('open');
  });

  test('the idle clock is the last activity: a read that moved updated_at keeps no request open; an update in place, a request for changes, a reopen and an auto-merge hold do', async () => {
    const session = await seedSession(flagged, OWNER);
    const branch = `session/${session}`;
    // Created 8 days ago. A read refreshed its tips yesterday: that moved updated_at only.
    const read = await seedRequest(flagged, { originSessionId: session, headRef: `${branch}-read`, createdAt: daysAgo(8), updatedAt: daysAgo(1) });
    // Created 30 days ago; each gets one activity now, through the function the route calls.
    const updated = await seedRequest(flagged, { originSessionId: session, headRef: `${branch}-updated`, createdAt: daysAgo(30) });
    const asked = await seedRequest(flagged, { originSessionId: session, headRef: `${branch}-asked`, createdAt: daysAgo(30) });
    const reopened = await seedRequest(flagged, { originSessionId: session, headRef: `${branch}-reopened`, createdAt: daysAgo(30) });
    const hold = lease(-DAY);
    const held = await seedRequest(flagged, { originSessionId: session, headRef: `${branch}-held`, createdAt: daysAgo(30), metadata: hold });

    const again = await openSessionChangeRequest({
      values: {
        accountId: flagged.account_id,
        projectId: flagged.project_id,
        title: 'Opened again',
        description: '',
        baseRef: 'main',
        headRef: `${branch}-updated`,
        headCommitSha: null,
        baseCommitSha: null,
        originSessionId: session,
        createdBy: OWNER,
        metadata: { opened_by_session: session },
      },
      sessionId: session,
      description: null,
    });
    expect(again).toMatchObject({ updated: true, row: { crId: updated.crId } });
    expect(await recordRequestedChange(asked.crId, flagged.project_id, { text: 'Rename it', by: PERSON, at: new Date().toISOString() })).not.toBeNull();
    expect((await closeChangeRequest(reopened.crId, PERSON)).applied).toBe(true);
    expect((await reopenChangeRequest(reopened.crId)).applied).toBe(true);
    const record = { status: 'held' as const, code: 'CR_AUTOMERGE_NOT_PERMITTED', reason: 'Needs a person.', agent: 'builder', head_commit_sha: null, checked_at: new Date().toISOString() };
    expect(await recordAutoMergeHeld(held.crId, record, hold.auto_merge_lease.token)).not.toBeNull();

    expect(await runChangeRequestExpiryTick(NOW)).toBe(1);
    expect(await statusOf(read.crId)).toBe('closed');
    for (const cr of [updated, asked, reopened, held]) expect(await statusOf(cr.crId)).toBe('open');
  });

  test('a request an auto-merge run holds the lease of stays open; one whose lease ended closes', async () => {
    const session = await seedSession(flagged, OWNER);
    const live = await seedRequest(flagged, { originSessionId: session, headRef: `session/${session}-live`, createdAt: daysAgo(8), metadata: lease(60_000) });
    const ended = await seedRequest(flagged, { originSessionId: session, headRef: `session/${session}-ended`, createdAt: daysAgo(8), metadata: lease(-60_000) });
    expect(await runChangeRequestExpiryTick(NOW)).toBe(1);
    expect(await statusOf(live.crId)).toBe('open');
    expect(await statusOf(ended.crId)).toBe('closed');
  });

  test('more than 100 due requests take two ticks, oldest first', async () => {
    const session = await seedSession(bulk, OWNER);
    const due: string[] = [];
    // The oldest first: request i was last active 8 days and 101 - i minutes ago.
    for (let i = 0; i < 101; i += 1) {
      due.push((await seedRequest(bulk, { originSessionId: session, headRef: `session/${session}-${i}`, createdAt: daysAgo(8, 101 - i) })).crId);
    }
    expect(await runChangeRequestExpiryTick(NOW)).toBe(100);
    const open = await db
      .select({ crId: changeRequests.crId })
      .from(changeRequests)
      .where(and(eq(changeRequests.projectId, bulk.project_id), eq(changeRequests.status, 'open')))
      .orderBy(asc(changeRequests.number));
    // The youngest of the 101 waits for the next tick.
    expect(open.map((row) => row.crId)).toEqual([due[100]!]);
    expect(await runChangeRequestExpiryTick(NOW)).toBe(1);
    expect(await statusOf(due[100]!)).toBe('closed');
    expect(await runChangeRequestExpiryTick(NOW)).toBe(0);
  });

  test('the close is guarded on the conditions the tick read: activity or a lease taken after the read keeps the request open', async () => {
    const session = await seedSession(flagged, OWNER);
    const guard = changeRequestExpiryDue(NOW);
    // Activity after the read: the last activity is yesterday.
    const active = await seedRequest(flagged, { originSessionId: session, headRef: `session/${session}-active`, createdAt: daysAgo(1) });
    expect(await closeChangeRequest(active.crId, null, { guard })).toEqual({ applied: false });
    // A run took the auto-merge lease after the read.
    const leased = await seedRequest(flagged, { originSessionId: session, headRef: `session/${session}-leased`, createdAt: daysAgo(8), metadata: lease(60_000) });
    expect(await closeChangeRequest(leased.crId, null, { guard })).toEqual({ applied: false });
    expect([await statusOf(active.crId), await statusOf(leased.crId)]).toEqual(['open', 'open']);
    // The same guard closes a due request.
    const due = await seedRequest(flagged, { originSessionId: session, headRef: `session/${session}-due`, createdAt: daysAgo(8) });
    expect((await closeChangeRequest(due.crId, null, { guard })).applied).toBe(true);
  });

  test('an unparsable last activity or lease end counts as absent: the tick does not fail, and it closes the others', async () => {
    const session = await seedSession(flagged, OWNER);
    const branch = `session/${session}`;
    // Unparsable activity: the clock is the creation (8 days, due; 1 day, kept).
    const badOld = await seedRequest(flagged, { originSessionId: session, headRef: `${branch}-bad-old`, createdAt: daysAgo(8), metadata: { last_activity_at: 'x' } });
    const badYoung = await seedRequest(flagged, { originSessionId: session, headRef: `${branch}-bad-young`, createdAt: daysAgo(1), metadata: { last_activity_at: 'x' } });
    // An unparsable lease end: no live lease.
    const badLease = await seedRequest(flagged, { originSessionId: session, headRef: `${branch}-bad-lease`, createdAt: daysAgo(8), metadata: { auto_merge_lease: { token: 't', expires_at: 'x' } } });
    // A lease end that parses but is not finite blocks nothing: it counts as absent.
    const endless = await seedRequest(flagged, { originSessionId: session, headRef: `${branch}-endless`, createdAt: daysAgo(8), metadata: { auto_merge_lease: { token: 't', expires_at: 'infinity' } } });
    const due = await seedRequest(flagged, { originSessionId: session, headRef: `${branch}-due`, createdAt: daysAgo(8) });
    expect(await runChangeRequestExpiryTick(NOW)).toBe(4);
    expect(await statusOf(endless.crId)).toBe('closed');
    expect(await statusOf(badOld.crId)).toBe('closed');
    expect(await statusOf(badYoung.crId)).toBe('open');
    expect(await statusOf(badLease.crId)).toBe('closed');
    expect(await statusOf(due.crId)).toBe('closed');
  });

  test('an unparsable lease end does not block the next auto-merge run from taking the lease', async () => {
    const session = await seedSession(flagged, OWNER);
    const held = await seedRequest(flagged, { originSessionId: session, headRef: `session/${session}-lease`, createdAt: daysAgo(1), metadata: { auto_merge_lease: { token: 't', expires_at: 'x' } } });
    expect(await takeAutoMergeLease(held.crId, crypto.randomUUID(), 60_000)).toBe(true);
  });

  test('the reaper drops the branch of an expired request, never a branch another open request uses', async () => {
    const expiredOnly = await stoppedSession(flagged);
    const shared = await stoppedSession(flagged);
    await seedRequest(flagged, { originSessionId: expiredOnly.sessionId, headRef: expiredOnly.branch, createdAt: daysAgo(8) });
    await seedRequest(flagged, { originSessionId: shared.sessionId, headRef: shared.branch, createdAt: daysAgo(8) });
    // A person's request from the same branch: it never expires, so the branch stays.
    await seedRequest(flagged, { originSessionId: null, headRef: shared.branch, createdAt: daysAgo(8) });
    const reaped = async () =>
      (await selectExpiredSessionBranches(NOW))
        .map((row) => row.sessionId)
        .filter((id) => id === expiredOnly.sessionId || id === shared.sessionId);

    expect(await reaped()).toEqual([]);
    expect(await runChangeRequestExpiryTick(NOW)).toBe(2);
    expect(await reaped()).toEqual([expiredOnly.sessionId]);
  });
});

describe('turning the flag on does not close the backlog at once', () => {
  test('the idle clock starts no earlier than the flag-on time: a 20-day-idle request stays open now and closes 7 days after the flag went on', async () => {
    const late = await seedProject('cr-expiry-late-on');
    try {
      await insertIntoView(db, accountMembers, [{ userId: OWNER, accountId: late.account_id, accountRole: 'member', isSuperAdmin: false }]);
      await insertIntoView(db, projectMembers, [{ accountId: late.account_id, projectId: late.project_id, userId: OWNER, projectRole: 'manager' }]);
      const session = await seedSession(late, OWNER);
      const backlog = await seedRequest(late, { originSessionId: session, headRef: `session/${session}`, createdAt: new Date(Date.now() - 20 * DAY) });

      const row = await writeProjectFeatureFlag(late.project_id, 'change_request_lifecycle', true);
      await toggleEffectsSettled();
      const onAt = row!.updatedAt;
      const [stored] = await db.select({ metadata: projectsView.metadata }).from(projectsView).where(eq(projectsView.projectId, late.project_id));
      expect((stored!.metadata as Record<string, unknown>).change_request_lifecycle_on_at).toBe(onAt.toISOString());

      // The next tick: 20 days idle, but the flag went on a moment ago.
      await runChangeRequestExpiryTick(new Date(onAt.getTime() + 60_000));
      expect(await statusOf(backlog.crId)).toBe('open');
      // A tick 7 days after the flag-on time closes it.
      await runChangeRequestExpiryTick(new Date(onAt.getTime() + 7 * DAY + 60_000));
      expect(await statusOf(backlog.crId)).toBe('closed');
    } finally {
      await db.transaction(async (tx) => {
        await tx.execute(sql`set local kortix.audit_maintenance = 'on'`);
        await tx.delete(auditEvents).where(eq(auditEvents.projectId, late.project_id));
      });
      await db.delete(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.projectId, late.project_id));
      await db.delete(changeRequests).where(eq(changeRequests.projectId, late.project_id));
      await db.delete(projectSessions).where(eq(projectSessions.projectId, late.project_id));
      await removeSeeded([late]);
    }
  });

  test('a project with the flag on and no recorded time: the first tick records it and closes nothing; a tick 7 days later closes the idle request', async () => {
    const unrecorded = await seedProject('cr-expiry-unrecorded', { metadata: { experimental: { change_request_lifecycle: true } } });
    try {
      const session = await seedSession(unrecorded, OWNER);
      const backlog = await seedRequest(unrecorded, { originSessionId: session, headRef: `session/${session}`, createdAt: daysAgo(20) });
      await runChangeRequestExpiryTick(NOW);
      expect(await statusOf(backlog.crId)).toBe('open');
      const [stored] = await db.select({ metadata: projectsView.metadata }).from(projectsView).where(eq(projectsView.projectId, unrecorded.project_id));
      expect((stored!.metadata as Record<string, unknown>).change_request_lifecycle_on_at).toBe(NOW.toISOString());
      // A later tick inside the 7 days keeps the first-seen time and the request.
      await runChangeRequestExpiryTick(new Date(NOW.getTime() + DAY));
      expect(await statusOf(backlog.crId)).toBe('open');
      await runChangeRequestExpiryTick(new Date(NOW.getTime() + 7 * DAY + 60_000));
      expect(await statusOf(backlog.crId)).toBe('closed');
    } finally {
      await db.transaction(async (tx) => {
        await tx.execute(sql`set local kortix.audit_maintenance = 'on'`);
        await tx.delete(auditEvents).where(eq(auditEvents.projectId, unrecorded.project_id));
      });
      await db.delete(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.projectId, unrecorded.project_id));
      await db.delete(changeRequests).where(eq(changeRequests.projectId, unrecorded.project_id));
      await db.delete(projectSessions).where(eq(projectSessions.projectId, unrecorded.project_id));
      await removeSeeded([unrecorded]);
    }
  });

  test('a stored flag-on time that is no ISO time counts as none: recorded once, logged once, closed on schedule', async () => {
    // PostgreSQL reads the words as times; JavaScript reads the RFC 2822 date. Neither is a time Kortix wrote.
    const words = ['now', 'today', 'epoch', 'Mon, 01 Dec 2025 00:00:00 GMT'];
    const seeded: SeededProject[] = [];
    const info = spyOn(logger, 'info');
    const recorded = () =>
      info.mock.calls.filter((call) => call[0] === '[cr-expiry] recorded the flag-on time of projects first seen with the flag on').map((call) => call[1]);
    try {
      const backlog: string[] = [];
      for (const word of words) {
        const project = await seedProject(`cr-expiry-word-${seeded.length}`, {
          metadata: { experimental: { change_request_lifecycle: true }, change_request_lifecycle_on_at: word },
        });
        seeded.push(project);
        const session = await seedSession(project, OWNER);
        backlog.push((await seedRequest(project, { originSessionId: session, headRef: `session/${session}`, createdAt: daysAgo(20) })).crId);
      }
      await runChangeRequestExpiryTick(NOW);
      for (const crId of backlog) expect(await statusOf(crId)).toBe('open');
      const stored = await db
        .select({ metadata: projectsView.metadata })
        .from(projectsView)
        .where(inArray(projectsView.projectId, seeded.map((project) => project.project_id)));
      for (const row of stored) expect((row.metadata as Record<string, unknown>).change_request_lifecycle_on_at).toBe(NOW.toISOString());
      // The log counts the rows the write updated.
      expect(recorded()).toEqual([{ count: words.length }]);
      // The second tick finds a readable time: it records and logs nothing.
      await runChangeRequestExpiryTick(new Date(NOW.getTime() + DAY));
      expect(recorded()).toHaveLength(1);
      for (const crId of backlog) expect(await statusOf(crId)).toBe('open');
      await runChangeRequestExpiryTick(new Date(NOW.getTime() + 7 * DAY + 60_000));
      for (const crId of backlog) expect(await statusOf(crId)).toBe('closed');
    } finally {
      info.mockRestore();
      const ids = seeded.map((project) => project.project_id);
      await db.transaction(async (tx) => {
        await tx.execute(sql`set local kortix.audit_maintenance = 'on'`);
        await tx.delete(auditEvents).where(inArray(auditEvents.projectId, ids));
      });
      await db.delete(sessionLifecycleCommands).where(inArray(sessionLifecycleCommands.projectId, ids));
      await db.delete(changeRequests).where(inArray(changeRequests.projectId, ids));
      await db.delete(projectSessions).where(inArray(projectSessions.projectId, ids));
      await removeSeeded(seeded);
    }
  });
});
