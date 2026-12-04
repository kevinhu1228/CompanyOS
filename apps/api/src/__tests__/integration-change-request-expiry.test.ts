/**
 * The 7-day expiry of change requests agent sessions opened (project flag
 * `change_request_lifecycle`, Config Volume P1.5): the tick of the worker job
 * `change-request-expiry` with a fake clock (`now`). It closes an open request
 * whose session is set and whose last activity (`updated_at`) is more than 7
 * days old, writes an audit row with the reason `expired`, and tells the
 * origin session when it still exists. It keeps a younger request, a person's
 * request and every request of a project without the flag. At most 100 close
 * per tick, oldest first. The session-branch reaper then drops the branch of
 * an expired request, and never a branch another open request uses.
 *
 * Real PostgreSQL; the rows are seeded, no git host is read.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { auditEvents, changeRequests, projectSessions, sessionLifecycleCommands } from '@kortix/db';
import { and, asc, eq, inArray, lt, sql } from 'drizzle-orm';
import { CHANGE_REQUEST_IDLE_DAYS, runChangeRequestExpiryTick } from '../projects/change-request-expiry';
import { closeChangeRequest } from '../projects/change-requests';
import { selectExpiredSessionBranches } from '../projects/maintenance';
import { setNoticeBatchHoldForTests } from '../projects/session-notice-batch';
import { flushAuditEvents } from '../shared/audit';
import { db } from '../shared/db';
import { removeSeeded, seedProject, seedSession, type SeededProject } from './helpers/integration-fixtures';

const NOW = new Date('2026-12-04T12:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;
const daysAgo = (days: number, minutes = 0) => new Date(NOW.getTime() - days * DAY - minutes * 60_000);

const OWNER = crypto.randomUUID();
const PERSON = crypto.randomUUID();
let flagged: SeededProject;
let unflagged: SeededProject;
let bulk: SeededProject;
let numbers = 0;

/** One open request, as the create route writes it, last active at `updatedAt`. */
async function seedRequest(
  project: SeededProject,
  input: { originSessionId: string | null; headRef: string; updatedAt: Date; title?: string },
): Promise<{ crId: string; number: number }> {
  numbers += 1;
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
      createdBy: input.originSessionId ? OWNER : PERSON,
      createdAt: input.updatedAt,
      updatedAt: input.updatedAt,
    })
    .returning({ crId: changeRequests.crId, number: changeRequests.number });
  return row!;
}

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
  flagged = await seedProject('cr-expiry-on', { metadata: { experimental: { change_request_lifecycle: true } } });
  unflagged = await seedProject('cr-expiry-off');
  bulk = await seedProject('cr-expiry-bulk', { metadata: { experimental: { change_request_lifecycle: true } } });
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
    const expired = await seedRequest(flagged, { originSessionId: session, headRef: branch, updatedAt: daysAgo(8), title: 'Old work' });
    const young = await seedRequest(flagged, { originSessionId: session, headRef: `${branch}-young`, updatedAt: daysAgo(6) });
    const persons = await seedRequest(flagged, { originSessionId: null, headRef: 'feature/person', updatedAt: daysAgo(30) });
    const otherSession = await seedSession(unflagged, OWNER);
    const elsewhere = await seedRequest(unflagged, { originSessionId: otherSession, headRef: `session/${otherSession}`, updatedAt: daysAgo(30) });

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
    expect(notices[0]!.payload).toContain(`CR #${expired.number} \\"Old work\\" was closed: no activity for 7 days.`);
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
    const expired = await seedRequest(flagged, { originSessionId: session, headRef: `session/${session}`, updatedAt: daysAgo(9) });
    expect(await runChangeRequestExpiryTick(NOW)).toBe(1);
    expect(await statusOf(expired.crId)).toBe('closed');
    expect(await noticesOf(session)).toEqual([]);
  });

  test('more than 100 due requests take two ticks, oldest first', async () => {
    const session = await seedSession(bulk, OWNER);
    const due: string[] = [];
    // The oldest first: request i was last active 8 days and 101 - i minutes ago.
    for (let i = 0; i < 101; i += 1) {
      due.push((await seedRequest(bulk, { originSessionId: session, headRef: `session/${session}-${i}`, updatedAt: daysAgo(8, 101 - i) })).crId);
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

  test('the close is guarded on the last activity: a request updated after the tick read it stays open', async () => {
    const session = await seedSession(flagged, OWNER);
    const cr = await seedRequest(flagged, { originSessionId: session, headRef: `session/${session}-guard`, updatedAt: daysAgo(1) });
    const guard = lt(changeRequests.updatedAt, daysAgo(CHANGE_REQUEST_IDLE_DAYS));
    expect(await closeChangeRequest(cr.crId, null, { guard })).toEqual({ applied: false });
    expect(await statusOf(cr.crId)).toBe('open');
  });

  test('the reaper drops the branch of an expired request, never a branch another open request uses', async () => {
    const expiredOnly = await stoppedSession(flagged);
    const shared = await stoppedSession(flagged);
    await seedRequest(flagged, { originSessionId: expiredOnly.sessionId, headRef: expiredOnly.branch, updatedAt: daysAgo(8) });
    await seedRequest(flagged, { originSessionId: shared.sessionId, headRef: shared.branch, updatedAt: daysAgo(8) });
    // A person's request from the same branch: it never expires, so the branch stays.
    await seedRequest(flagged, { originSessionId: null, headRef: shared.branch, updatedAt: daysAgo(8) });
    const reaped = async () =>
      (await selectExpiredSessionBranches(NOW))
        .map((row) => row.sessionId)
        .filter((id) => id === expiredOnly.sessionId || id === shared.sessionId);

    expect(await reaped()).toEqual([]);
    expect(await runChangeRequestExpiryTick(NOW)).toBe(2);
    expect(await reaped()).toEqual([expiredOnly.sessionId]);
  });
});
