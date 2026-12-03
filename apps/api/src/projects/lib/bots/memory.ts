/**
 * A Bot's two memory layers (flag `kortix_bot`), for the memory routes
 * (memory/layers.ts reaches this file through projects/surface.ts):
 *
 * | Key               | Folder                                  | Reads                     | Writes |
 * |-------------------|-----------------------------------------|---------------------------|--------|
 * | `bot:<bot_id>`    | `/Bots/<bot_id>/Memory`                 | everyone who sees the Bot (owner, members, admins) | people who configure it (owner, admins) |
 * | `bot:<bot_id>:me` | `<caller's folder>/Memory/bots/<bot_id>` | the caller only          | the caller only |
 *
 * The rights are the Bot's (`botAccess`), not Drive folder grants: no grant
 * names `/Bots`. An archived Bot's memory is read-only. A Bot the caller
 * cannot see is null (the route answers 404). Flag off: null.
 */
import { BOT_MEMORY_LAYER_KEY_RE, botMemoryLayerKey } from '@kortix/api-contract';
import { bots } from '@kortix/db';
import { and, eq, sql } from 'drizzle-orm';
import { projectFeatureFlagEnabled } from '../../../feature-flags/for-project';
import { db } from '../../../shared/db';
import { botAccess, type BotMemberGrant, botVisible } from './access';
import { personalFolderOf } from './context';
import { BOT_CONTEXT_KEYS, botFolder, botMemoryFolder, botPersonalMemoryFolder } from './keys';
import { botActorGroupIds, loadBotMembers, loadBotMembersOf } from './members';
import { recordedBotSession } from './recorded';

export type BotMemoryScope = 'bot' | 'mine';

/** The Bot and scope a layer key names, or null for any other key. Pure. */
export function parseBotMemoryLayerKey(key: string): { botId: string; scope: BotMemoryScope } | null {
  const match = BOT_MEMORY_LAYER_KEY_RE.exec(key);
  if (!match) return null;
  return { botId: match[1]!.toLowerCase(), scope: match[2] ? 'mine' : 'bot' };
}

export interface BotMemoryLayer {
  botId: string;
  scope: BotMemoryScope;
  /** The Bot's name (shared layer) or "<name>, only you" (private layer). */
  name: string;
  /** The layer folder, a Drive path. */
  root: string;
  readOnly: boolean;
  canWrite: boolean;
}

/**
 * The layer of a Bot key for `viewer`, or null when the key names no Bot of
 * the project the viewer sees. `personalFolder`: the viewer's own Drive
 * folder (`/Users/<name>`). `accountId`: the project's account; the viewer's
 * groups in it (`botActorGroupIds`, the same lookup as the Bot routes) match
 * the Bot's group grants. `isAdmin` is asked only when the viewer does not
 * own the Bot.
 */
export async function botMemoryLayer(
  projectId: string,
  key: string,
  viewer: { userId: string; isAdmin: () => Promise<boolean>; accountId: string; personalFolder: string },
): Promise<BotMemoryLayer | null> {
  const parsed = parseBotMemoryLayerKey(key);
  if (!parsed) return null;
  if (!(await projectFeatureFlagEnabled(projectId, 'kortix_bot'))) return null;
  const [row] = await db
    .select()
    .from(bots)
    .where(and(eq(bots.botId, parsed.botId), eq(bots.projectId, projectId)))
    .limit(1);
  if (!row) return null;
  const [isAdmin, members, groupIds] = await Promise.all([
    row.ownerUserId === viewer.userId ? false : viewer.isAdmin(),
    loadBotMembers(row.botId),
    botActorGroupIds(viewer.userId, viewer.accountId),
  ]);
  const actor = { userId: viewer.userId, isAdmin, groupIds };
  if (!botVisible(row, actor, members)) return null;
  const readOnly = row.archivedAt !== null;
  if (parsed.scope === 'bot') {
    return {
      ...parsed,
      name: row.name,
      root: botMemoryFolder(row.botId),
      readOnly,
      canWrite: !readOnly && botAccess(row, actor, members).configure,
    };
  }
  return {
    ...parsed,
    name: row.name,
    root: botPersonalMemoryFolder(viewer.personalFolder, row.botId),
    readOnly,
    canWrite: !readOnly,
  };
}

/**
 * A Bot layer a Bot session's turn lists (memory/turn-context.ts). `scope`
 * is the memory scope the list shows: `channel` for the shared layer, `dm`
 * for the personal one. `root`: the layer folder, null in `botTurnPlan` for
 * the personal layer (its person's folder is not known there).
 */
export interface BotTurnLayer {
  key: string;
  scope: 'channel' | 'dm';
  name: string;
  root: string | null;
  /** The person whose personal layer this is; null for the shared layer. */
  personalOf: string | null;
}

/**
 * Which Bot layers a Bot turn lists (pure). The shared layer always. The
 * owner's personal layer only when the Bot has one person (private, no grant
 * but the owner's; spec D5: a chat with more than one member never shows a
 * personal note) and the owner prompts. `prompterUserId` null (the usage
 * view, no prompt): the owner rule alone.
 */
export function botTurnPlan(
  bot: Pick<typeof bots.$inferSelect, 'botId' | 'name' | 'ownerUserId' | 'visibility'>,
  members: readonly BotMemberGrant[],
  prompterUserId: string | null,
): BotTurnLayer[] {
  const shared: BotTurnLayer = { key: botMemoryLayerKey(bot.botId, 'bot'), scope: 'channel', name: bot.name, root: botMemoryFolder(bot.botId), personalOf: null };
  const onePerson = bot.visibility === 'private' && members.every((grant) => grant.principalType === 'member' && grant.principalId === bot.ownerUserId);
  if (!onePerson || (prompterUserId !== null && prompterUserId !== bot.ownerUserId)) return [shared];
  return [shared, { key: botMemoryLayerKey(bot.botId, 'mine'), scope: 'dm', name: bot.name, root: null, personalOf: bot.ownerUserId }];
}

const MAX_DEPTH = 20;

/**
 * The Bot a session belongs to, or null. The nearest session up the
 * server-written spawn chain (`parent_session_id` where `spawned_by_session`
 * matches it) (the session first; a child the Bot starts
 * carries no Bot id itself) whose runtime context names a Bot
 * (`kortix.bot.id`) counts only when the platform made it that Bot's session:
 * a `bot_runs` row of that Bot for it (its chat, a child, an inbox answer) or
 * the Bot's `current_session_id`. A Bot id another session wrote is never
 * trusted (session create also drops caller `kortix.bot.*` keys,
 * `withoutBotContextKeys`). The Bot must be the project's.
 */
export async function sessionBot(projectId: string, sessionId: string): Promise<typeof bots.$inferSelect | null> {
  const rows = (await db.execute(sql`
    WITH RECURSIVE chain AS (
      SELECT session_id, parent_session_id, project_id, metadata, 0 AS depth
        FROM kortix.project_sessions WHERE session_id = ${sessionId} AND project_id = ${projectId}
      UNION ALL
      SELECT p.session_id, p.parent_session_id, p.project_id, p.metadata, c.depth + 1
        FROM kortix.project_sessions p JOIN chain c ON p.session_id = c.parent_session_id
       WHERE c.depth < ${MAX_DEPTH} AND p.project_id = c.project_id
         -- The parent column is client-settable (POST /sessions body); follow
         -- only the server-written spawn edge, as db-deps-principal.ts does.
         AND c.metadata ->> 'spawned_by_session' = c.parent_session_id
    )
    SELECT rc.context ->> ${BOT_CONTEXT_KEYS.id} AS bot_id
      FROM chain c JOIN kortix.project_session_runtime_contexts rc ON rc.session_id = c.session_id
     WHERE rc.context ? ${BOT_CONTEXT_KEYS.id}
       AND ${recordedBotSession(sql`c.session_id`, { botId: sql`rc.context ->> ${BOT_CONTEXT_KEYS.id}` })}
     ORDER BY c.depth
     LIMIT 1
  `)) as unknown as { bot_id: string | null }[];
  const botId = rows[0]?.bot_id;
  if (!botId || !BOT_MEMORY_LAYER_KEY_RE.test(`bot:${botId}`)) return null;
  const [bot] = await db
    .select()
    .from(bots)
    .where(and(eq(bots.botId, botId), eq(bots.projectId, projectId)))
    .limit(1);
  return bot ?? null;
}

/**
 * The Bot folder a session mounts (`/Bots/<bot_id>`, drives/service.ts
 * `planSessionDrives`), or null: flag `kortix_bot` off, or no Bot session.
 */
export async function botSessionFolder(projectId: string, sessionId: string): Promise<string | null> {
  if (!(await projectFeatureFlagEnabled(projectId, 'kortix_bot'))) return null;
  const bot = await sessionBot(projectId, sessionId);
  return bot ? botFolder(bot.botId) : null;
}

/**
 * The Bot layers of a Bot session's turn, with their Drive folders, or null
 * for a session that is no Bot session (`sessionBot`). The caller checks the
 * `kortix_bot` flag.
 */
export async function botTurnMemory(projectId: string, sessionId: string, prompterUserId: string | null): Promise<BotTurnLayer[] | null> {
  const bot = await sessionBot(projectId, sessionId);
  if (!bot) return null;
  const plan = botTurnPlan(bot, await loadBotMembers(bot.botId), prompterUserId);
  return Promise.all(
    plan.map(async (layer) =>
      layer.personalOf ? { ...layer, root: botPersonalMemoryFolder(await personalFolderOf(projectId, layer.personalOf), bot.botId) } : layer,
    ),
  );
}

/**
 * The Bot folders a person reaches in the project's Files drive
 * (drives/service.ts `driveSubjectFor`): `read` on `/Bots/<bot_id>` for each
 * Bot they use, `write` for each Bot they configure. Computed per request and
 * never stored, like a Space's folder, so sharing or unsharing a Bot takes
 * effect on the next request. Without it only admins could open the files a
 * Bot made, not even the person who made the Bot. Empty for an admin (who
 * manages every folder) and when the `kortix_bot` flag is off.
 */
export async function botFolderGrantsFor(
  projectId: string,
  accountId: string,
  userId: string,
  isAdmin: boolean,
): Promise<Array<{ path: string; level: 'read' | 'write' }>> {
  if (isAdmin || !(await projectFeatureFlagEnabled(projectId, 'kortix_bot'))) return [];
  const rows = await db
    .select({ botId: bots.botId, ownerUserId: bots.ownerUserId, visibility: bots.visibility, archivedAt: bots.archivedAt })
    .from(bots)
    .where(eq(bots.projectId, projectId));
  if (rows.length === 0) return [];
  const [groupIds, members] = await Promise.all([botActorGroupIds(userId, accountId), loadBotMembersOf(rows.map((row) => row.botId))]);
  const actor = { userId, isAdmin: false, groupIds };
  const grants: Array<{ path: string; level: 'read' | 'write' }> = [];
  for (const row of rows) {
    const access = botAccess(row, actor, members.get(row.botId) ?? []);
    if (access.configure) grants.push({ path: botFolder(row.botId), level: 'write' });
    else if (access.use) grants.push({ path: botFolder(row.botId), level: 'read' });
  }
  return grants;
}
