/**
 * A merged change request is an event (`change_request.merged`, one per
 * request however often the merge hook is retried). The router matches it to
 * every enabled `type: change_request` trigger, runtime rows and kortix.yaml
 * entries alike (projects/events/match.ts). The merge (`afterMerge`,
 * change-request-merge.ts) calls this after the merge is durable; it never
 * fails the merge.
 *
 * The session that opened a merged request hears of the merge once, armed
 * or not (KRTX-5211): a platform notice, unless one of the merge's handler
 * runs already queued it into that session. That holds for each request the
 * merge carried too: its own origin session is told, not only the merged
 * request's. Every merge that notifies sends it: a person's, an agent's or a
 * self-merge, a push auto-merge, and a create auto-merge that answers after
 * its budget. A create auto-merge inside its budget sends none for the merged
 * request: the create answer says `merged` (`originSessionId` null). The
 * requests it carried still get theirs.
 *
 * A notice is a steer into the session, so it goes only where it may: the
 * request's creator may prompt that session now (`mayPromptSessions`; a
 * request opened before the create test, or a creator who lost the session,
 * gets none), and a merge by a session token, manual or automatic, passes its
 * caller filter (`sessionTokenNoticeFilter`). A skipped notice is logged as a
 * count. Its text holds nothing a caller can edit: no title.
 */
import { changeRequests, projectSessions } from '@kortix/db';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { setTimeout as sleep } from 'node:timers/promises';
import { logger } from '../../lib/logger';
import { db } from '../../shared/db';
import { errorMessage } from '../../shared/error-message';
import { mayPromptSessions } from '../../notifications/access';
import { emit } from '../events/emit';
import { changeRequestMergedEvent, sessionAudience } from '../events/producers';
import { enqueueSessionNotice } from '../session-notice-batch';
import type { MergedChangeRequest } from './runtime-triggers';
import type { ProjectRow } from './serializers';
import { changeRequestFireKey, mergeNoticeKey } from './change-request-keys';
import { runHandlersNow } from './trigger-execution-run';
import { capabilityAudience } from '../events/capability-events';

/**
 * How long the origin's notice waits for the merge's runs. A run into an
 * existing session only queues a prompt and lands in milliseconds; one that
 * starts a session elsewhere can provision a sandbox for a minute and never
 * holds the notice longer than this.
 */
const NOTICE_WAITS_FOR_RUNS_MS = 5_000;

/**
 * Each request's audience, as its routes read it: a private or channel origin
 * session's own grant; otherwise whoever holds `project.gitops.read`.
 */
const GITOPS_READERS = capabilityAudience('change_request.merged');

/** The session that opened a request and the person who opened it. */
interface Origin {
  sessionId: string | null;
  createdBy: string | null;
}

/**
 * A merged request, with its origin when the caller holds its row (the merge
 * holds every row it merged and carried). Its event never carries `origin`.
 */
export type MergedChangeRequestNotice = MergedChangeRequest & {
  origin?: { session_id: string | null; created_by: string | null };
};

/**
 * One read of every request: its event audience and its origin. Both come
 * from the same rows, so they are read once.
 */
async function originsAndAudiences(
  projectId: string,
  crIds: readonly string[],
): Promise<{ audiences: Map<string, string[]>; origins: Map<string, Origin> }> {
  const rows = await db
    .select({
      crId: changeRequests.crId,
      originSessionId: changeRequests.originSessionId,
      createdBy: changeRequests.createdBy,
      sessionId: projectSessions.sessionId,
      visibility: projectSessions.visibility,
      spaceId: projectSessions.spaceId,
    })
    .from(changeRequests)
    .leftJoin(projectSessions, eq(projectSessions.sessionId, changeRequests.originSessionId))
    .where(and(eq(changeRequests.projectId, projectId), inArray(changeRequests.crId, [...crIds])));
  const audiences = new Map<string, string[]>();
  const origins = new Map<string, Origin>();
  for (const row of rows) {
    audiences.set(row.crId, (row.sessionId ? sessionAudience({ sessionId: row.sessionId, visibility: row.visibility, spaceId: row.spaceId }) : null) ?? GITOPS_READERS);
    origins.set(row.crId, { sessionId: row.originSessionId, createdBy: row.createdBy });
  }
  for (const crId of crIds) if (!audiences.has(crId)) audiences.set(crId, GITOPS_READERS);
  return { audiences, origins };
}

type Notice = { cr: MergedChangeRequest; sessionId: string; createdBy: string | null };

/**
 * The creator test of a notice into a request's origin session: the notices
 * whose request creator (`createdBy`) may prompt that session now
 * (`mayPromptSessions`). A notice without a creator never goes out. The merge
 * notice and the expiry notice (change-request-expiry.ts) both apply it.
 */
export async function noticesCreatorMayPrompt<T extends { sessionId: string; createdBy: string | null }>(
  accountId: string,
  notices: readonly T[],
): Promise<T[]> {
  const creators = [...new Set(notices.flatMap((notice) => (notice.createdBy ? [notice.createdBy] : [])))];
  const promptable = new Map(
    await Promise.all(
      creators.map(async (creator) => {
        const sessionIds = notices.filter((notice) => notice.createdBy === creator).map((notice) => notice.sessionId);
        return [creator, await mayPromptSessions(creator, accountId, sessionIds)] as const;
      }),
    ),
  );
  return notices.filter((notice) => notice.createdBy !== null && promptable.get(notice.createdBy)?.has(notice.sessionId));
}

/**
 * The notices that may go out: the caller filter first (a merge by a session
 * token), then the creator test. Logs how many each one skipped.
 */
async function allowedNotices(
  project: ProjectRow,
  notices: readonly Notice[],
  mayNotify: ((sessionId: string) => Promise<boolean>) | undefined,
): Promise<Notice[]> {
  const byCaller: Notice[] = [];
  for (const notice of notices) {
    if (!mayNotify || (await mayNotify(notice.sessionId))) byCaller.push(notice);
  }
  const allowed = await noticesCreatorMayPrompt(project.accountId, byCaller);
  const skippedByCaller = notices.length - byCaller.length;
  const skippedByCreator = byCaller.length - allowed.length;
  if (skippedByCaller + skippedByCreator > 0) {
    // Counts only: never a session, a request or a title.
    logger.info('[cr-merge] merge notices skipped', { caller: skippedByCaller, creator: skippedByCreator });
  }
  return allowed;
}

/**
 * Emit one event per merged request, run its handler runs now, and tell the
 * session that opened each request that it merged, unless one of those runs
 * prompted it. `merged[0]` is the request that was merged and
 * `originSessionId` its origin session (null: no notice for it, the create
 * answer already said `merged`). The other entries are the requests the
 * merge carried, each told at its own origin session; the null never
 * suppresses them. An entry's `origin` (the caller's row) serves its notice;
 * an entry without one is read with the audiences. When that one read fails,
 * the events are not written, a warning names the project and the count, and
 * every notice whose origin the caller gave still goes out. `mayNotify`: the
 * caller filter of a merge by a session token. Returns the runs queued. Never
 * throws.
 */
export async function emitChangeRequestsMerged(
  project: ProjectRow,
  merged: readonly MergedChangeRequestNotice[],
  originSessionId: string | null = null,
  options: { mayNotify?: (sessionId: string) => Promise<boolean> } = {},
): Promise<number> {
  if (merged.length === 0) return 0;
  const projectId = project.projectId;
  try {
    const read = await originsAndAudiences(projectId, merged.map((cr) => cr.cr_id)).catch((error: unknown) => {
      // Counts only: never a session, a request or a title.
      logger.warn('[cr-merge] could not read the origins of the merged change requests', {
        projectId,
        count: merged.length,
        error: error instanceof Error ? error.name : typeof error,
      });
      return null;
    });
    // The event carries only the request's own fields, never `origin`.
    const events = merged.map(({ origin: _origin, ...cr }) => cr);
    let queued: Awaited<ReturnType<typeof emit>>[number]['runs'] = [];
    if (read) {
      const emitted = await emit(projectId, events.map((cr) => ({ event: changeRequestMergedEvent(cr, read.audiences.get(cr.cr_id)!) })));
      queued = emitted.flatMap((item) => (item.event.deduped ? [] : item.runs.filter((run) => run.status === 'queued')));
    }
    // Run them here (the drain is the backstop): the notice below must see a run that reached the origin.
    const runs = runHandlersNow(queued).catch((error: unknown) => {
      logger.warn('[triggers] change request runs failed', { projectId, error: errorMessage(error) });
      return [];
    });
    const originOf = (cr: MergedChangeRequestNotice): Origin | undefined =>
      cr.origin ? { sessionId: cr.origin.session_id, createdBy: cr.origin.created_by } : read?.origins.get(cr.cr_id);
    const notices = await allowedNotices(
      project,
      merged.flatMap((cr, index) => {
        const origin = originOf(cr);
        const sessionId = index === 0 ? originSessionId : origin?.sessionId;
        return sessionId ? [{ cr: events[index]!, sessionId, createdBy: origin?.createdBy ?? null }] : [];
      }),
      options.mayNotify,
    );
    if (notices.length > 0) {
      await Promise.race([runs, sleep(NOTICE_WAITS_FOR_RUNS_MS)]);
      for (const { cr, sessionId } of notices) {
        await notifyOriginSession(project, cr, sessionId).catch((error: unknown) =>
          logger.warn('[cr-merge] origin session notice failed', { projectId, error: errorMessage(error) }),
        );
      }
    }
    await runs;
    return queued.length;
  } catch (error) {
    logger.warn('[triggers] change request event failed', { projectId, error: errorMessage(error) });
    return 0;
  }
}

/**
 * The merge as a platform notice into the session that opened the request: it
 * wakes an idle session and steers a running turn. A run that already queued
 * this merge into the session (its loop, or a pinned, reused or keyed
 * trigger) is the one notice.
 */
async function notifyOriginSession(project: ProjectRow, cr: MergedChangeRequest, sessionId: string): Promise<void> {
  const [session] = await db
    .select({ createdBy: projectSessions.createdBy })
    .from(projectSessions)
    .where(and(
      eq(projectSessions.sessionId, sessionId),
      eq(projectSessions.projectId, project.projectId),
      sql`coalesce(${projectSessions.metadata}->>'deletedAt', '') = ''`,
    ))
    .limit(1);
  if (!session) return;
  // Only what no caller can edit: the number, the base branch (fixed at
  // create) and the merge commit. Never the title: a writer may edit it and
  // then merge, and the notice arrives as the session owner's own prompt. The
  // session reads the request through the API, when it may.
  const commit = cr.merge_commit_sha ? ` (merge commit ${cr.merge_commit_sha.slice(0, 12)})` : '';
  // No branch closes the element early: the transcript draws its body as the notice line.
  const line = `CR #${cr.number} was merged into ${cr.base_ref}${commit}.`.replace(/[<>]/g, '');
  await enqueueSessionNotice({
    source: 'system:cr-merged',
    projectId: project.projectId,
    accountId: project.accountId,
    sessionId,
    actorUserId: session.createdBy,
    text: `<kortix_system type="cr-merged" source="kortix-change-requests">${line}</kortix_system>\nThis message is from the platform, not from the user.`,
    // One merge, one notice, however often the hook is retried, and none
    // when a run already queued this merge into the session.
    key: mergeNoticeKey(cr.cr_id),
    carriedBy: changeRequestFireKey(project.projectId, '%', cr.cr_id),
  });
}
