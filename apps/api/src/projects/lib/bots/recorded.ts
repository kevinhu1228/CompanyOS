/**
 * The one rule for "the platform made this a Bot session" (flag
 * `kortix_bot`): a `bot_runs` row for the session (its chat, a child, a
 * channel or schedule run) or the Bot's `current_session_id`. Both are
 * written only by the API (`ensureBotChat`, `recordBotChildRun`). Session
 * metadata, a runtime context key or a request body never count alone: a
 * caller can write those. Read by `sessionBot` (memory.ts) and
 * `botSenderPrefix` (sender.ts). Imports only drizzle: the prompt delivery
 * path loads this file.
 */
import { sql, type SQL } from 'drizzle-orm';

export interface RecordedBotSessionOptions {
  /** Only this Bot's records count (an expression that yields the Bot id as text). Omitted: any Bot. */
  botId?: SQL;
  /** Only the Bot's chat counts: a `chat` run or the current chat session, never a child, channel or schedule run. */
  chatOnly?: boolean;
}

/** SQL predicate: the platform recorded `session` (a session id expression) as a Bot session. */
export function recordedBotSession(session: SQL, options: RecordedBotSessionOptions = {}): SQL {
  const runBot = options.botId ? sql` AND r.bot_id::text = ${options.botId}` : sql``;
  const chatBot = options.botId ? sql` AND b.bot_id::text = ${options.botId}` : sql``;
  const chatRun = options.chatOnly ? sql` AND r.trigger = 'chat'` : sql``;
  return sql`(
    EXISTS (SELECT 1 FROM kortix.bot_runs r WHERE r.session_id = ${session}${runBot}${chatRun})
    OR EXISTS (SELECT 1 FROM kortix.bots b WHERE b.current_session_id = ${session}${chatBot})
  )`;
}
