/**
 * The 7-day expiry of change requests agent sessions opened: rule 3 of
 * change-request-lifecycle.ts (project flag `change_request_lifecycle`,
 * Config Volume Plan P1.5). The worker job `change-request-expiry`
 * (worker/jobs/change-request-expiry.ts) runs one tick every 10 minutes, only
 * on the process that holds the leader lease.
 *
 * A request closes when all of these hold (`changeRequestExpiryDue`):
 *
 * - its project has `change_request_lifecycle` on. The tick reads no request
 *   of any other project;
 * - its origin session opened it itself: `opened_by_session` (written by the
 *   session's own create) names `origin_session_id`. A person's request never
 *   expires, also one that names a session as its origin;
 * - its last activity (`lastActivitySql`, change-requests.ts) is more than 7
 *   days before the tick, and so is the time the flag went on (turning the
 *   flag on closes no backlog at once): the create, an update in place by the session
 *   (rule 2), an edit, a request for changes, a reopen and an auto-merge hold.
 *   A read that refreshes the stored tips is not activity. A push counts
 *   through what follows it: the session's next open or an auto-merge hold;
 * - no auto-merge run holds its lease: that run may merge it now.
 *
 * The close is the close route's (`closeChangeRequest`), guarded on the same
 * conditions: a request that had activity or whose lease a run took after the
 * read stays open. Each close writes an audit row (`change_request.close`,
 * actor `system`, `metadata.reason` `expired`) and tells the origin session
 * with a platform notice, as a merge does, under the merge notice's creator
 * test (`noticesCreatorMayPrompt`, lib/change-request-triggers.ts): the
 * request's creator may prompt the session now. A deleted session gets none.
 * A skipped notice is logged as a count. At most 100 requests per tick, the
 * longest idle first; the next tick continues.
 */
import { changeRequests, projectSessions } from '@kortix/db';
import { type SQL, and, asc, eq, inArray, sql } from 'drizzle-orm';
import { resolveFeatureFlag } from '../feature-flags/registry';
import { logger } from '../lib/logger';
import { recordAuditEvent } from '../shared/audit';
import { db } from '../shared/db';
import { errorMessage } from '../shared/error-message';
import { metadataMerge, projectsView, updateProjectRows, updateProjectRowsReturning } from '../workspaces/rows';
import {
  autoMergeLeaseLiveSql,
  closeChangeRequest,
  lastActivitySql,
  OPENED_BY_SESSION_KEY,
} from './change-requests';
import { noticesCreatorMayPrompt } from './lib/change-request-triggers';
import { enqueueSessionNotice } from './session-notice-batch';

/** Days without activity after which a request a session opened closes. */
export const CHANGE_REQUEST_IDLE_DAYS = 7;
/** The most requests one tick closes. */
export const CHANGE_REQUEST_EXPIRY_BATCH = 100;

const FLAG = 'change_request_lifecycle';
const DAY_MS = 24 * 60 * 60 * 1000;

/** The audit `metadata.reason` of a close by this job. */
export const CHANGE_REQUEST_EXPIRED_REASON = 'expired';

interface DueRequest {
  crId: string;
  accountId: string;
  projectId: string;
  number: number;
  originSessionId: string | null;
  createdBy: string;
  lastActivityAt: Date;
}

/**
 * The notice key of one expiry. The last activity is part of it: a request
 * that a person opens again and that expires again is a second notice.
 */
export function expiryNoticeKey(crId: string, lastActivityAt: Date): string {
  return `cr-expired:${crId}:${lastActivityAt.getTime()}`;
}

/**
 * The condition of a request that is due at `now`, its project aside: opened
 * by its origin session itself, no activity for `CHANGE_REQUEST_IDLE_DAYS`,
 * and no live auto-merge lease. The tick's read and the close's guard are both
 * this condition.
 */
export function changeRequestExpiryDue(now: Date): SQL {
  const idleBefore = new Date(now.getTime() - CHANGE_REQUEST_IDLE_DAYS * DAY_MS);
  return and(
    sql`${changeRequests.metadata} ->> ${OPENED_BY_SESSION_KEY} = ${changeRequests.originSessionId}`,
    sql`${lastActivitySql()} < ${idleBefore.toISOString()}::timestamptz`,
    sql`not ${autoMergeLeaseLiveSql(now)}`,
  )!;
}

/**
 * The project metadata key that holds when `change_request_lifecycle` last
 * went from off to on (ISO time). The flag's toggle effect writes it
 * (feature-flags/toggle-effects.ts).
 */
export const CHANGE_REQUEST_LIFECYCLE_ON_AT_KEY = 'change_request_lifecycle_on_at';

/** Records that `change_request_lifecycle` went on for `projectId` at `at`. */
export async function recordChangeRequestLifecycleOn(projectId: string, at: Date): Promise<void> {
  await updateProjectRows(eq(projectsView.projectId, projectId), { metadata: metadataMerge({ [CHANGE_REQUEST_LIFECYCLE_ON_AT_KEY]: at.toISOString() }) });
}

/**
 * The recorded flag-on time, or NULL when none is recorded or it is not a
 * readable time. PostgreSQL decides, in one place (`kortix.try_timestamptz`):
 * the tick reads it and the first-seen write guards on it.
 */
const lifecycleOnAtSql = () => sql`kortix.try_timestamptz(${projectsView.metadata} ->> ${CHANGE_REQUEST_LIFECYCLE_ON_AT_KEY})`;

/**
 * The projects with the flag on whose requests may be due at `now`. While the
 * flag is off by default, only those that stored `true`.
 *
 * The idle clock of a request starts no earlier than the time the flag went
 * on: a request idle for 20 days when the flag goes on is idle for 0 days.
 * So a project whose flag went on less than `CHANGE_REQUEST_IDLE_DAYS` before
 * `now` has no due request, and the tick skips it. A project with the flag on
 * and no readable time (the toggle effect did not run, an older API build
 * turned the flag on, or the flag is on by default) gets the tick's time as
 * its "first seen on" time, and the tick skips it: the first tick that sees
 * the flag on closes nothing there.
 */
async function flaggedProjectIds(now: Date): Promise<string[]> {
  const stored = sql`${projectsView.metadata} -> 'experimental' ->> ${FLAG}`;
  // When the flag is on by default, every project that did not store `false`.
  const onByDefault = resolveFeatureFlag({}, FLAG);
  const idleBefore = new Date(now.getTime() - CHANGE_REQUEST_IDLE_DAYS * DAY_MS);
  const onAt = lifecycleOnAtSql();
  const rows = await db
    .select({
      projectId: projectsView.projectId,
      metadata: projectsView.metadata,
      unrecorded: sql<boolean>`${onAt} is null`,
      idleClockRuns: sql<boolean>`coalesce(${onAt} < ${idleBefore.toISOString()}::timestamptz, false)`,
    })
    .from(projectsView)
    .where(onByDefault ? sql`coalesce(${stored}, '') <> 'false'` : sql`${stored} = 'true'`);
  const on = rows.filter((row) => resolveFeatureFlag(row.metadata, FLAG));
  const unrecorded = on.filter((row) => row.unrecorded).map((row) => row.projectId);
  if (unrecorded.length > 0) await recordFirstSeenOn(unrecorded, now);
  return on.filter((row) => row.idleClockRuns).map((row) => row.projectId);
}

/**
 * Record `now` as the flag-on time of `projectIds`, only where no readable
 * time is stored: a time the toggle effect wrote meanwhile stays.
 */
async function recordFirstSeenOn(projectIds: string[], now: Date): Promise<void> {
  const updated = await updateProjectRowsReturning(
    and(inArray(projectsView.projectId, projectIds), sql`${lifecycleOnAtSql()} is null`)!,
    { metadata: metadataMerge({ [CHANGE_REQUEST_LIFECYCLE_ON_AT_KEY]: now.toISOString() }) },
  );
  // The rows the write changed, not the candidates: a time written meanwhile is no record of this tick.
  if (updated.length > 0) {
    logger.info('[cr-expiry] recorded the flag-on time of projects first seen with the flag on', { count: updated.length });
  }
}

/**
 * One tick at `now`: closes the due requests, at most
 * `CHANGE_REQUEST_EXPIRY_BATCH`, the longest idle first. Returns how many it
 * closed. A request whose close fails is logged and stays for the next tick.
 */
export async function runChangeRequestExpiryTick(now: Date = new Date()): Promise<number> {
  const projectIds = await flaggedProjectIds(now);
  if (projectIds.length === 0) return 0;
  const rows = await db
    .select({
      crId: changeRequests.crId,
      accountId: changeRequests.accountId,
      projectId: changeRequests.projectId,
      number: changeRequests.number,
      originSessionId: changeRequests.originSessionId,
      createdBy: changeRequests.createdBy,
      // As the due check reads it: PostgreSQL decides what is a readable time.
      lastActivityAt: sql<Date>`${lastActivitySql()}`.mapWith(changeRequests.createdAt),
    })
    .from(changeRequests)
    .where(and(inArray(changeRequests.projectId, projectIds), eq(changeRequests.status, 'open'), changeRequestExpiryDue(now)))
    .orderBy(asc(lastActivitySql()))
    .limit(CHANGE_REQUEST_EXPIRY_BATCH);
  let closed = 0;
  let skipped = 0;
  for (const cr of rows) {
    try {
      const outcome = await expire(cr, now);
      if (outcome !== 'not_due') closed += 1;
      if (outcome === 'closed_notice_skipped') skipped += 1;
    } catch (error) {
      logger.warn('[cr-expiry] a change request could not be closed', {
        projectId: cr.projectId,
        crId: cr.crId,
        error: errorMessage(error),
      });
    }
  }
  // A count only: never a session, a request or a title.
  if (skipped > 0) logger.info('[cr-expiry] expiry notices skipped', { creator: skipped });
  return closed;
}

/**
 * Closes one due request, then writes its audit row and its notice.
 * `not_due`: it is no longer due. `closed_notice_skipped`: closed, and its
 * creator may not prompt the origin session now, so no notice went out.
 */
async function expire(cr: DueRequest, now: Date): Promise<'not_due' | 'closed' | 'closed_notice_skipped'> {
  const result = await closeChangeRequest(cr.crId, null, { guard: changeRequestExpiryDue(now) });
  if (!result.applied) return 'not_due';
  await recordAuditEvent({
    accountId: cr.accountId,
    projectId: cr.projectId,
    actorType: 'system',
    action: 'change_request.close',
    resourceType: 'change_request',
    resourceId: cr.crId,
    outcome: 'success',
    before: { status: 'open' },
    after: { status: 'closed' },
    metadata: {
      reason: CHANGE_REQUEST_EXPIRED_REASON,
      idle_days: CHANGE_REQUEST_IDLE_DAYS,
      last_activity_at: cr.lastActivityAt.toISOString(),
      change_request: { cr_id: cr.crId, number: cr.number },
      origin_session_id: cr.originSessionId,
    },
  }).catch((error: unknown) =>
    logger.warn('[cr-expiry] audit failed', { projectId: cr.projectId, crId: cr.crId, error: errorMessage(error) }),
  );
  const notice = cr.originSessionId
    ? await notifyOriginSession(cr, cr.originSessionId).catch((error: unknown) => {
        logger.warn('[cr-expiry] origin session notice failed', { projectId: cr.projectId, crId: cr.crId, error: errorMessage(error) });
        return 'failed' as const;
      })
    : 'no_session';
  return notice === 'skipped' ? 'closed_notice_skipped' : 'closed';
}

/**
 * The close as a platform notice into the session that opened the request, as
 * the merge notice is: it wakes an idle session and steers a running turn. A
 * deleted session gets none (`no_session`), and neither does a session the
 * request's creator may not prompt now (`skipped`).
 */
async function notifyOriginSession(cr: DueRequest, sessionId: string): Promise<'sent' | 'skipped' | 'no_session'> {
  const [session] = await db
    .select({ createdBy: projectSessions.createdBy })
    .from(projectSessions)
    .where(
      and(
        eq(projectSessions.sessionId, sessionId),
        eq(projectSessions.projectId, cr.projectId),
        sql`coalesce(${projectSessions.metadata}->>'deletedAt', '') = ''`,
      ),
    )
    .limit(1);
  if (!session) return 'no_session';
  // The merge notice's creator test: a steer goes only where the request's creator may prompt now.
  if ((await noticesCreatorMayPrompt(cr.accountId, [{ sessionId, createdBy: cr.createdBy }])).length === 0) return 'skipped';
  // Fixed text and the number only, as the merge notice: never the title, which a writer may edit.
  const line = `CR #${cr.number} was closed: no activity for ${CHANGE_REQUEST_IDLE_DAYS} days.`;
  await enqueueSessionNotice({
    source: 'system:cr-expired',
    projectId: cr.projectId,
    accountId: cr.accountId,
    sessionId,
    actorUserId: session.createdBy,
    text:
      `<kortix_system type="cr-expired" source="kortix-change-requests">${line}</kortix_system>\n` +
      'This message is from the platform, not from the user. ' +
      'Open the change request again only when the user asks for it.',
    key: expiryNoticeKey(cr.crId, cr.lastActivityAt),
  });
  return 'sent';
}
