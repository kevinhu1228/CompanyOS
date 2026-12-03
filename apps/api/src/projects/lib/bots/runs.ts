/**
 * Bot runs (flag `kortix_bot`): one row per session a Bot owns. The chat
 * session is recorded by `ensureBotChat`; a child the Bot starts with the
 * `agent` tool is recorded here when session create sees that its parent is
 * a Bot session (`recordBotChildRun`), and settles when its turn ends
 * (`finishBotRun`, called by `subagent-notice.ts`). Session create and the
 * subagent notice import this file, so it imports no session-lifecycle code
 * (connectors.ts reads only the database and the binding resolver).
 * `sweepStaleBotRuns` (job `bot-runs`) settles a run whose notice never came.
 */
import { botRuns, bots } from '@kortix/db';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '../../../shared/db';
import { logger } from '../../../lib/logger';
import { applyBotConnectorLimit, normalizeBlockedConnectors } from './connectors';

export interface BotSessionOwner {
  botId: string;
  /** The person the session works for; null for a schedule. */
  userId: string | null;
  /** The channel of the run; null for the Bot's chat. */
  spaceId: string | null;
}

/** The Bot that owns `sessionId`: a recorded run, or the Bot chat's current session. Null for any other session. */
export async function botOwnerOfSession(sessionId: string): Promise<BotSessionOwner | null> {
  const [run] = await db
    .select({ botId: botRuns.botId, userId: botRuns.requestedByUserId, spaceId: botRuns.spaceId, trigger: botRuns.trigger })
    .from(botRuns)
    .where(eq(botRuns.sessionId, sessionId))
    .limit(1);
  // A run of the shared chat works for everyone in it, not for the person who opened the session.
  if (run) return { botId: run.botId, userId: run.trigger === 'chat' ? null : run.userId, spaceId: run.spaceId };
  // The shared chat works for everyone in it, not one person.
  const [chat] = await db.select({ botId: bots.botId }).from(bots).where(eq(bots.currentSessionId, sessionId)).limit(1);
  return chat ? { botId: chat.botId, userId: null, spaceId: null } : null;
}

/**
 * A new session was created with `parentSessionId` as its parent. When the
 * parent is a Bot session, record the child as a `child` run of that Bot and
 * put the Bot's apps list on it (connectors.ts), before the create returns.
 * Best effort: a failure is logged and never fails the create.
 */
export async function recordBotChildRun(input: { sessionId: string; parentSessionId: string | null; title: string | null }): Promise<void> {
  if (!input.parentSessionId) return;
  try {
    const owner = await botOwnerOfSession(input.parentSessionId);
    if (!owner) return;
    await db
      .insert(botRuns)
      .values({
        botId: owner.botId,
        sessionId: input.sessionId,
        parentSessionId: input.parentSessionId,
        trigger: 'child',
        requestedByUserId: owner.userId,
        spaceId: owner.spaceId,
        title: (input.title ?? '').slice(0, 200),
      })
      .onConflictDoNothing({ target: botRuns.sessionId });
    const [bot] = await db.select({ projectId: bots.projectId, blocked: bots.blockedConnectors }).from(bots).where(eq(bots.botId, owner.botId)).limit(1);
    const blocked = normalizeBlockedConnectors(bot?.blocked);
    if (bot && blocked.length > 0) await applyBotConnectorLimit({ projectId: bot.projectId, sessionId: input.sessionId, blocked });
  } catch (error) {
    logger.warn('[bots] child run not recorded', { session_id: input.sessionId, error: error instanceof Error ? error.message : String(error) });
  }
}

/**
 * A new Bot chat session was created (`ensureBotChat` passed `botChatId`).
 * Record its `chat` run in the create, before provisioning starts: the box
 * plans its Drive mounts at boot (`planSessionDrives` → `botSessionFolder` →
 * `sessionBot`), and only a platform record makes a session the Bot's. Without
 * this row a box that boots before `ensureBotChat` moves `current_session_id`
 * would mount no `/drives/bot`. `ensureBotChat` inserts the same row again
 * (no-op on conflict). Best effort: a failure is logged and never fails the create.
 */
export async function recordBotChatRun(input: { botId: string; sessionId: string; userId: string; title: string | null }): Promise<void> {
  try {
    await db
      .insert(botRuns)
      .values({ botId: input.botId, sessionId: input.sessionId, trigger: 'chat', requestedByUserId: input.userId, title: (input.title ?? '').slice(0, 200) })
      .onConflictDoNothing({ target: botRuns.sessionId });
  } catch (error) {
    logger.warn('[bots] chat run not recorded at create', { session_id: input.sessionId, error: error instanceof Error ? error.message : String(error) });
  }
}

/** Settle the running run of `sessionId`. A run already settled keeps its first result. Best effort. */
export async function finishBotRun(sessionId: string, status: 'done' | 'failed'): Promise<void> {
  try {
    await db
      .update(botRuns)
      .set({ status, finishedAt: new Date() })
      .where(and(eq(botRuns.sessionId, sessionId), eq(botRuns.status, 'running')));
  } catch (error) {
    logger.warn('[bots] run not settled', { session_id: sessionId, error: error instanceof Error ? error.message : String(error) });
  }
}

/**
 * A session stopped this long ago is treated as ended: a stop that lasts this long is not a pause.
 * Deliberate trade-off: a child that resumes after this keeps its `done`, because `finishBotRun`
 * settles only running rows.
 */
const STOPPED_RUN_SETTLE_MS = 6 * 60 * 60_000;
/** Rows one tick settles at most. A larger backlog drains over the next ticks. */
const SWEEP_BATCH = 500;

/**
 * Settle every running non-chat Bot run whose session ended without a
 * subagent notice (a crash, a deploy, a stop). A `completed` session settles
 * `done`; a `failed` or deleted session (no row, or a string `metadata.deletedAt`,
 * the `sessionIsTombstoned` rule)
 * settles `failed`; a session `stopped` before `now - 6 h` settles `done`.
 * The chat run is never swept: the shared chat lives as long as its Bot.
 * At most 500 rows per call. The tick of the `bot-runs` worker job.
 */
export async function sweepStaleBotRuns(now: Date = new Date()): Promise<{ settled: number }> {
  const stoppedBefore = new Date(now.getTime() - STOPPED_RUN_SETTLE_MS);
  const result = await db.execute(sql`
    WITH due AS (
      SELECT r.run_id,
             CASE
               WHEN s.session_id IS NULL OR jsonb_typeof(s.metadata -> 'deletedAt') = 'string' OR s.status = 'failed' THEN 'failed'
               ELSE 'done'
             END AS next_status
        FROM kortix.bot_runs r
        LEFT JOIN kortix.project_sessions s ON s.session_id = r.session_id
       WHERE r.status = 'running'
         AND r.trigger <> 'chat'
         AND (
           s.session_id IS NULL
           OR jsonb_typeof(s.metadata -> 'deletedAt') = 'string'
           OR s.status IN ('completed', 'failed')
           OR (s.status = 'stopped' AND s.updated_at < ${stoppedBefore.toISOString()}::timestamptz)
         )
       ORDER BY r.created_at
       LIMIT ${SWEEP_BATCH}
       FOR UPDATE OF r SKIP LOCKED
    )
    UPDATE kortix.bot_runs r
       SET status = due.next_status,
           finished_at = ${now.toISOString()}::timestamptz
      FROM due
     WHERE r.run_id = due.run_id
       AND r.status = 'running'
    RETURNING r.run_id`);
  const rows = Array.isArray(result) ? result : (result as { rows?: unknown[] } | null | undefined)?.rows;
  return { settled: rows?.length ?? 0 };
}
