/**
 * The idempotency key of a Bot chat create.
 */

import { sessionLifecycleCommands } from '@kortix/db';
import { and, eq, inArray, like, or } from 'drizzle-orm';
import { db } from '../../../shared/db';

/**
 * The key for the next create of generation `generation` of this Bot's chat.
 *
 * The base key is `bot-chat:<bot>:<generation>`, and `generation` moves only
 * after a create succeeds. A create that failed or was dead-lettered replays
 * its error to every later caller of the same key, so one failure would block
 * the chat for every member. After the newest failed attempt `n` (the base key
 * is attempt 0), the next attempt is `<base>:retry-<n + 1>`. A create that is
 * queued, running or succeeded is not a failure: its key stays, so concurrent
 * opens still converge on one create, and a succeeded create's session is
 * adopted. Every caller reads the same rows, so every caller derives the same key.
 */
export async function botChatCreateKey(projectId: string, botId: string, generation: number): Promise<string> {
  const base = `bot-chat:${botId}:${generation}`;
  const failed = await db
    .select({ key: sessionLifecycleCommands.idempotencyKey })
    .from(sessionLifecycleCommands)
    .where(
      and(
        eq(sessionLifecycleCommands.projectId, projectId),
        eq(sessionLifecycleCommands.commandType, 'create_session'),
        inArray(sessionLifecycleCommands.status, ['failed', 'dead_lettered']),
        or(eq(sessionLifecycleCommands.idempotencyKey, base), like(sessionLifecycleCommands.idempotencyKey, `${base}:retry-%`)),
      ),
    );
  let newest = -1;
  for (const { key } of failed) {
    const attempt = key === base ? 0 : Number(key?.slice(`${base}:retry-`.length));
    if (Number.isSafeInteger(attempt) && attempt > newest) newest = attempt;
  }
  return newest < 0 ? base : `${base}:retry-${newest + 1}`;
}
