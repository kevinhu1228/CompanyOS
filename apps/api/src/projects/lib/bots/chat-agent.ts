/**
 * Who may prompt a Bot's chat (flag `kortix_bot`). Agents are deny-by-default
 * for a project `member` (agent-access.ts), but a Bot's chat is shared with
 * every person who may use the Bot (`botAccess(...).use`). This file answers
 * one question for the agent gate: is `sessionId` a chat session of a Bot of
 * the project, which agent does that chat run, and may `userId` use the Bot?
 *
 * Only the chat's CURRENT session counts (`bots.current_session_id`, D4): an
 * older chat session is read-only for the Bot's members. Prompting or
 * starting it again would answer from the old prompt, with no handoff, and
 * fork the conversation. Reads keep the wider rule (`recordedBotSession`,
 * `chatOnly`). A child, channel or schedule run, or a session whose metadata
 * names a Bot, never counts.
 */
import { bots } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { db } from '../../../shared/db';
import { botAccess } from './access';
import { botActorGroupIds, loadBotMembers } from './members';

export interface BotChatAgent {
  botId: string;
  /** The agent the chat runs: the Bot's `agent_name`, null for the project default. */
  agentName: string | null;
  /** The Bot's owner: the chat runs an agent only while this person may run it. */
  ownerUserId: string;
}

/**
 * The Bot whose current chat session `sessionId` is, when `userId` may use that Bot; null
 * otherwise (no Bot chat, another project's Bot, archived, or no `use`).
 * `accountId`: the project's account, for the caller's IAM groups.
 */
export async function botChatAgentFor(input: { projectId: string; accountId: string; sessionId: string; userId: string }): Promise<BotChatAgent | null> {
  const [row] = await db
    .select()
    .from(bots)
    .where(and(eq(bots.projectId, input.projectId), eq(bots.currentSessionId, input.sessionId)))
    .limit(1);
  if (!row) return null;
  const [members, groupIds] = await Promise.all([loadBotMembers(row.botId), botActorGroupIds(input.userId, input.accountId)]);
  // `use` does not depend on `isAdmin`: an admin uses a private Bot only with a grant.
  const access = botAccess(row, { userId: input.userId, isAdmin: false, groupIds }, members);
  return access.use ? { botId: row.botId, agentName: row.agentName, ownerUserId: row.ownerUserId } : null;
}
