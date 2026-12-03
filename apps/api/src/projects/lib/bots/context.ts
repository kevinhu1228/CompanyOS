/**
 * The Bot facts a Bot chat session carries in its `runtime_context`
 * (flag `kortix_bot`). Session create calls `botSessionRuntimeContext` for a
 * session whose source is `BOT_SESSION_SOURCE`. The Bot's system prompt
 * (prompt.ts) rides in `kortix.agent.instructions`, the key every running
 * kortixd already runs on in place of its agent's prompt. Reads only the
 * database and Drive grants: no session-lifecycle import.
 */
import { bots } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { findProjectDrive, listFolderGrants, personalFolderFor } from '../../../drives/service';
import { db } from '../../../shared/db';
import { logger } from '../../../lib/logger';
import { AGENT_INSTRUCTIONS_CONTEXT_KEY } from '../inline-colleague';
import { BOT_ALL_SKILLS, BOT_CONTEXT_KEYS, BOT_MEMORY_MOUNT_PATH, botMemoryFolder, botPersonalMemoryFolder } from './keys';
import { botOwnerOfSession } from './runs';
import { botPrompt, botPromptVersion } from './prompt';

/**
 * The person's own Drive folder (`/Users/<name>`), or `/Users/<user_id>` when
 * the project has no drive yet or the person has no folder yet. Best effort:
 * a Drive read failure answers the fallback.
 */
export async function personalFolderOf(projectId: string, userId: string): Promise<string> {
  const fallback = `/Users/${userId}`;
  try {
    const drive = await findProjectDrive(projectId);
    if (!drive) return fallback;
    return personalFolderFor(await listFolderGrants(drive), userId) ?? fallback;
  } catch (error) {
    logger.warn('[bots] personal folder read failed', { project_id: projectId, error: error instanceof Error ? error.message : String(error) });
    return fallback;
  }
}

/** The runtime_context entries of a Bot chat session for `userId`, or null when the Bot is gone. */
export async function botSessionRuntimeContext(botId: string, userId: string): Promise<Record<string, string | boolean> | null> {
  const [bot] = await db.select().from(bots).where(eq(bots.botId, botId)).limit(1);
  if (!bot) return null;
  const memory = botMemoryFolder(bot.botId);
  const memoryMine = botPersonalMemoryFolder(await personalFolderOf(bot.projectId, userId), bot.botId);
  const prompt = botPrompt({
    botId: bot.botId,
    projectId: bot.projectId,
    name: bot.name,
    description: bot.description,
    instructions: bot.instructions,
    // The path the box sees: the Bot's folder at /drives/bot. A Bot chat never mounts a person's
    // own folder (drives/service.ts `isPersonalSession`), so the prompt names no personal path.
    memory: BOT_MEMORY_MOUNT_PATH,
  });
  return {
    [BOT_CONTEXT_KEYS.id]: bot.botId,
    [BOT_CONTEXT_KEYS.name]: bot.name.slice(0, 200),
    [BOT_CONTEXT_KEYS.memory]: memory,
    [BOT_CONTEXT_KEYS.memoryMine]: memoryMine,
    [BOT_CONTEXT_KEYS.version]: botPromptVersion(bot),
    [BOT_CONTEXT_KEYS.skills]: BOT_ALL_SKILLS,
    [AGENT_INSTRUCTIONS_CONTEXT_KEY]: prompt.text,
  };
}

/**
 * The runtime_context entries of a child that a Bot session starts, or null
 * when `parentSessionId` is not a Bot session. A child of a Bot sees every
 * workspace skill, like the Bot chat itself; its grandchildren inherit it
 * through the child run `recordBotChildRun` records. Best effort: a read
 * failure answers null.
 */
export async function botChildRuntimeContext(parentSessionId: string | null | undefined): Promise<Record<string, string> | null> {
  if (!parentSessionId) return null;
  try {
    return (await botOwnerOfSession(parentSessionId)) ? { [BOT_CONTEXT_KEYS.skills]: BOT_ALL_SKILLS } : null;
  } catch (error) {
    logger.warn('[bots] parent bot read failed', { parent_session_id: parentSessionId, error: error instanceof Error ? error.message : String(error) });
    return null;
  }
}
