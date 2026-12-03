/**
 * Names the Bot service (flag `kortix_bot`) shares with the session create
 * path. Kept apart from the service so `session-create.ts` imports no
 * session-lifecycle code through it (the same split as `space-watch/keys.ts`).
 */

/** The session source of a Bot chat and of the Bot's inbox answers. Not `system:`: the chat is a person's own, origin `user`. */
export const BOT_SESSION_SOURCE = 'bot' as const;

/** Session metadata of a Bot chat session: the Bot it belongs to. Server-managed: only a create with `botChatId` sets it (`botSessionCreateMarks`). */
export const BOT_SESSION_METADATA_KEY = 'bot_id';

type Metadata = Record<string, unknown>;

/** `metadata` without `bot_id` and without `source: bot`. The same object when it has neither. Pure. */
function withoutBotMarks<M extends Metadata | undefined>(metadata: M): M {
  if (!metadata || (!(BOT_SESSION_METADATA_KEY in metadata) && metadata.source !== BOT_SESSION_SOURCE)) return metadata;
  const { [BOT_SESSION_METADATA_KEY]: _botId, ...rest } = metadata;
  if (rest.source === BOT_SESSION_SOURCE) delete rest.source;
  return rest as M;
}

/**
 * The marks of a session create, made so that only the platform names a Bot
 * chat. `botChatId` is the internal flag only `ensureBotChat` passes (never
 * read from a request body): with it the metadata carries `source: bot` and
 * that Bot's id. Without it every `bot_id` and `source: bot` is dropped, from
 * the caller's metadata and from the request body's `metadata`. Pure; objects
 * with nothing to drop come back as is.
 */
export function botSessionCreateMarks(input: {
  body: Metadata;
  metadata?: Metadata;
  botChatId?: string | null;
}): { body: Metadata; metadata: Metadata | undefined; botChatId: string | null } {
  const requested = input.body.metadata;
  const bodyMetadata = requested && typeof requested === 'object' && !Array.isArray(requested) ? withoutBotMarks(requested as Metadata) : requested;
  const body = bodyMetadata === requested ? input.body : { ...input.body, metadata: bodyMetadata };
  const botChatId = input.botChatId || null;
  const metadata = botChatId
    ? { ...withoutBotMarks(input.metadata), source: BOT_SESSION_SOURCE, [BOT_SESSION_METADATA_KEY]: botChatId }
    : withoutBotMarks(input.metadata);
  return { body, metadata, botChatId };
}

/**
 * `runtime_context` keys of a Bot chat session. Reserved (`kortix.`): only
 * the platform sets them. Each value is one scalar of at most 4,096
 * characters. The Bot's system prompt rides in `kortix.agent.instructions`
 * (prompt.ts); these keys are the facts beside it.
 */
export const BOT_CONTEXT_KEYS = {
  id: 'kortix.bot.id',
  name: 'kortix.bot.name',
  /** Drive folder of the Bot's shared memory. */
  memory: 'kortix.bot.memory',
  /** Drive folder of the chat person's private memory with this Bot. */
  memoryMine: 'kortix.bot.memory_mine',
  /** `botPromptVersion` of the prompt the session runs on: a different value means the chat runs on an old identity. */
  version: 'kortix.bot.version',
  /**
   * `all`: kortixd lists every workspace skill, whatever `skills:` the
   * session's agent grants. Set on the Bot chat and on every child the Bot
   * session starts (`botChildRuntimeContext`).
   */
  skills: 'kortix.bot.skills',
} as const;

/** Every `BOT_CONTEXT_KEYS` key starts with this. */
export const BOT_CONTEXT_PREFIX = 'kortix.bot.' as const;

/**
 * A caller's runtime_context without any `kortix.bot.*` key. Only the
 * platform names a session's Bot (`botSessionRuntimeContext`,
 * `botChildRuntimeContext`): a box that writes `kortix.bot.id` on a child it
 * creates must not make that child a Bot session (and mount the Bot's
 * folder). Pure; a context with no such key is returned as is.
 */
export function withoutBotContextKeys<V>(context: Record<string, V> | undefined): Record<string, V> | undefined {
  if (!context || !Object.keys(context).some((key) => key.startsWith(BOT_CONTEXT_PREFIX))) return context;
  return Object.fromEntries(Object.entries(context).filter(([key]) => !key.startsWith(BOT_CONTEXT_PREFIX)));
}

/** The value of `BOT_CONTEXT_KEYS.skills`: a Bot session sees every workspace skill. */
export const BOT_ALL_SKILLS = 'all' as const;

/** Drive folder of a Bot (the shape of a Space's `/Spaces/<id>`). Every Bot session mounts it read-write at {@link BOT_MOUNT_PATH}. */
export function botFolder(botId: string): string {
  return `/Bots/${botId}`;
}

/** Where a Bot session sees {@link botFolder} (drives/folders.ts `folderMountName`). */
export const BOT_MOUNT_PATH = '/drives/bot' as const;

/** Drive folder of a Bot's shared memory (the shape of a Space's `/Spaces/<id>/Memory`). */
export function botMemoryFolder(botId: string): string {
  return `${botFolder(botId)}/Memory`;
}

/** The Bot's shared memory as a Bot session sees it: `/drives/bot/Memory`. */
export const BOT_MEMORY_MOUNT_PATH = `${BOT_MOUNT_PATH}/Memory` as const;

/**
 * Drive folder of one person's private memory with a Bot, under the person's
 * own folder (the shape of a DM agent's `/Users/<person>/Memory/<agent>`).
 */
export function botPersonalMemoryFolder(personalFolder: string, botId: string): string {
  return `${personalFolder}/Memory/bots/${botId}`;
}
