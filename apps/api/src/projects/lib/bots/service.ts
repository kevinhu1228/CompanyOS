/**
 * Bots (flag `kortix_bot`): the service behind `/v1/projects/:projectId/bots/*`.
 * Wire contract and access rules: @kortix/api-contract bots.ts (header).
 *
 * The routes build a `BotActor` from the credential and hand plain values
 * here; this file owns every rule. Rights on one Bot:
 * - `configure` and `share`: the owner and workspace admins (`isAdmin`,
 *   `project.write`);
 * - `use`: not archived, and the owner, or `visibility: 'workspace'`, or a
 *   `bot_members` grant for the caller or one of the caller's groups.
 * A Bot the caller can neither use nor configure is `404 bot_not_found`, as
 * is an archived Bot for a caller who cannot configure it.
 *
 * Memory (`memory_paths`), Drive folders, no row: the Bot's shared memory is
 * `/Bots/<bot_id>/Memory` (the shape of a Space's `/Spaces/<id>/Memory`);
 * the caller's private memory with it is `<their folder>/Memory/bots/<bot_id>`
 * (the shape of a DM agent's folder, `memory/layers.ts`).
 *
 * Status: `archived`; else `waiting` while an inbox item the caller can see is
 * open; else `working` while a non-chat run (a child, channel or schedule run)
 * is running; else `idle`. A chat run stays `running` while it is the chat's
 * current session, so it does not count as work in progress.
 */
import type {
  Bot,
  BotChannel,
  BotChat,
  BotCreateInput,
  BotInboxCreateInput,
  BotInboxItem,
  BotMember,
  BotRun,
  BotStatus,
  BotUpdateInput,
} from '@kortix/api-contract';
import { BOT_LIMITS, botMemoryLayerKey } from '@kortix/api-contract';
import { botChannels, botInboxItems, botMembers, botRuns, bots, projectSessions, projectSpaces } from '@kortix/db';
import { MY_KORTIX_AGENT_NAME } from '@kortix/shared';
import { and, asc, desc, eq, inArray, isNotNull, isNull, ne, or, sql } from 'drizzle-orm';
import { actorForUser } from '../../../iam/actor';
import { workspaceRoleFor } from '../../../iam/authorize';
import { countAccountMembers, countWorkspaceMembers } from '../../../iam/membership-read';
import { groupRow } from '../../../iam/group-read';
import { workspaceFactsOf } from '../../../iam/workspace-facts';
import { setSessionSharing } from '../../../connectors/share';
import { db } from '../../../shared/db';
import { isUuid } from '../../../shared/validate';
import { canSeeSpace, spaceAccessFor } from '../../../shared/space-access';
import { logger } from '../../../lib/logger';
import { trackDetached } from '../../../shared/drain';
import { loadProjectAgents } from '../../agents';
import { resolveAndAuthorizeAgentAs } from '../agent-access';
import { createSession, drainSessionLifecycleQueue, enqueueContinueSessionCommand, stopSession } from '../../session-lifecycle';
import type { ProjectRow } from '../serializers';
import { loadSessionRuntimeContext } from '../session-runtime-context';
import { sessionIsTombstoned } from '../session-visibility';
import { botAccess, botVisible, type BotMemberGrant } from './access';
import { applyBotConnectorLimit, applyBotConnectorLimitToSessions, normalizeBlockedConnectors } from './connectors';
import { botChatCreateKey } from './chat-key';
import { personalFolderOf } from './context';
import { botHandoffEverQueued, startBotHandoff } from './handoff';
import { botChatCreateVisibility, botChatSharingCurrent, botChatSharingIntent, loadBotMembers, loadBotMembersOf, syncBotChatSharing, withBotChatSharing } from './members';
import { BOT_CONTEXT_KEYS, BOT_SESSION_SOURCE, botMemoryFolder, botPersonalMemoryFolder } from './keys';
import { botPromptVersion } from './prompt';
import { botChatHandoff, decideBotChatRotation } from './rotation';
import { sessionLogRestoreFits } from '../../session-log-restore';
import { sessionHoldsLiveTurn } from '../../session-lifecycle/inbox-admission';

type BotRow = typeof bots.$inferSelect;
/** A Bot row with its `bot_members` grants, the input of every access check. */
type MemberedBot = BotRow & { members: readonly BotMemberGrant[] };
type InboxRow = typeof botInboxItems.$inferSelect;

/** Who calls. `sessionId`: the session-bound credential's session, null for a person. */
export interface BotActor {
  userId: string;
  /** A workspace admin (`project.write`): configures and shares every Bot. */
  isAdmin: boolean;
  /** The caller's IAM groups, matched against the Bot's group grants. */
  groupIds: readonly string[];
  sessionId: string | null;
  /** Any session-bound credential: such a caller never configures or shares a Bot (`botAccess`). */
  sessionBound?: boolean;
}

export type BotErrorCode = 'bot_not_found' | 'bot_forbidden' | 'bot_invalid';

export class BotError extends Error {
  constructor(
    readonly status: 400 | 403 | 404,
    readonly code: BotErrorCode,
    message: string,
  ) {
    super(message);
  }
}

const notFound = () => new BotError(404, 'bot_not_found', 'Bot not found.');
const forbidden = (message: string) => new BotError(403, 'bot_forbidden', message);
const invalid = (message: string) => new BotError(400, 'bot_invalid', message);

// ─── Access ─────────────────────────────────────────────────────────────────

export { botAccess, botVisible };

/** Status from the facts. Pure. */
export function botStatus(input: { archived: boolean; openInbox: number; working: boolean }): BotStatus {
  if (input.archived) return 'archived';
  if (input.openInbox > 0) return 'waiting';
  if (input.working) return 'working';
  return 'idle';
}

/** The inbox items a caller sees: their own, and the ones for anyone who can use the Bot. */
function inboxVisibleTo(userId: string) {
  return or(eq(botInboxItems.forUserId, userId), isNull(botInboxItems.forUserId));
}

async function loadBot(projectId: string, botId: string): Promise<BotRow | null> {
  if (!isUuid(botId)) return null;
  const [row] = await db
    .select()
    .from(bots)
    .where(and(eq(bots.botId, botId), eq(bots.projectId, projectId)))
    .limit(1);
  return row ?? null;
}

/** The row with its member grants. */
async function withMembers(row: BotRow): Promise<MemberedBot> {
  return { ...row, members: await loadBotMembers(row.botId) };
}

/** The Bot, visible to the caller, or `404`. */
async function visibleBot(projectId: string, botId: string, actor: BotActor): Promise<MemberedBot> {
  const found = await loadBot(projectId, botId);
  const row = found ? await withMembers(found) : null;
  if (!row || !botVisible(row, actor, row.members)) throw notFound();
  return row;
}

async function configurableBot(projectId: string, botId: string, actor: BotActor): Promise<MemberedBot> {
  const row = await visibleBot(projectId, botId, actor);
  if (!botAccess(row, actor, row.members).configure) throw forbidden('Only the owner of this Bot and workspace admins can change it.');
  return row;
}

async function usableBot(projectId: string, botId: string, actor: BotActor): Promise<MemberedBot> {
  const row = await visibleBot(projectId, botId, actor);
  if (!botAccess(row, actor, row.members).use) {
    throw forbidden(row.archivedAt ? 'This Bot is archived.' : 'Only the owner and the members of this private Bot can use it.');
  }
  return row;
}

// ─── Serialization ──────────────────────────────────────────────────────────

interface BotFacts {
  openInbox: Map<string, number>;
  working: Set<string>;
  personalFolder: string;
}

async function botFacts(projectId: string, botIds: string[], actor: BotActor): Promise<BotFacts> {
  if (botIds.length === 0) return { openInbox: new Map(), working: new Set(), personalFolder: '' };
  const [inbox, running, personalFolder] = await Promise.all([
    db
      .select({ botId: botInboxItems.botId, count: sql<number>`count(*)::int` })
      .from(botInboxItems)
      .where(and(inArray(botInboxItems.botId, botIds), eq(botInboxItems.status, 'open'), inboxVisibleTo(actor.userId)))
      .groupBy(botInboxItems.botId),
    db
      .selectDistinct({ botId: botRuns.botId })
      .from(botRuns)
      .where(and(inArray(botRuns.botId, botIds), eq(botRuns.status, 'running'), ne(botRuns.trigger, 'chat'))),
    personalFolderOf(projectId, actor.userId),
  ]);
  return {
    openInbox: new Map(inbox.map((row) => [row.botId, Number(row.count)])),
    working: new Set(running.map((row) => row.botId)),
    personalFolder,
  };
}

function serializeBot(row: MemberedBot, actor: BotActor, facts: BotFacts): Bot {
  const openInbox = facts.openInbox.get(row.botId) ?? 0;
  return {
    bot_id: row.botId,
    project_id: row.projectId,
    name: row.name,
    description: row.description,
    instructions: row.instructions,
    agent_name: row.agentName,
    owner_user_id: row.ownerUserId,
    visibility: row.visibility === 'private' ? 'private' : 'workspace',
    status: botStatus({ archived: row.archivedAt !== null, openInbox, working: facts.working.has(row.botId) }),
    memory_paths: { bot: botMemoryFolder(row.botId), mine: botPersonalMemoryFolder(facts.personalFolder, row.botId) },
    memory_layer_keys: { bot: botMemoryLayerKey(row.botId, 'bot'), mine: botMemoryLayerKey(row.botId, 'mine') },
    blocked_connectors: normalizeBlockedConnectors(row.blockedConnectors),
    open_inbox_count: openInbox,
    access: botAccess(row, actor, row.members),
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
    archived_at: row.archivedAt?.toISOString() ?? null,
  };
}

async function serializeOne(row: MemberedBot, actor: BotActor): Promise<Bot> {
  return serializeBot(row, actor, await botFacts(row.projectId, [row.botId], actor));
}

function serializeInboxItem(row: InboxRow): BotInboxItem {
  return {
    item_id: row.itemId,
    bot_id: row.botId,
    kind: row.kind as BotInboxItem['kind'],
    title: row.title,
    body: row.body,
    options: Array.isArray(row.options) ? row.options : [],
    recommended: row.recommended,
    link: row.link,
    session_id: row.sessionId,
    for_user_id: row.forUserId,
    space_id: row.spaceId,
    status: row.status === 'resolved' ? 'resolved' : 'open',
    answer: row.answer,
    answered_by_user_id: row.answeredByUserId,
    created_at: row.createdAt.toISOString(),
    resolved_at: row.resolvedAt?.toISOString() ?? null,
  };
}

function serializeRun(row: typeof botRuns.$inferSelect): BotRun {
  return {
    run_id: row.runId,
    bot_id: row.botId,
    session_id: row.sessionId,
    parent_session_id: row.parentSessionId,
    trigger: row.trigger as BotRun['trigger'],
    requested_by_user_id: row.requestedByUserId,
    space_id: row.spaceId,
    title: row.title,
    status: row.status as BotRun['status'],
    created_at: row.createdAt.toISOString(),
    finished_at: row.finishedAt?.toISOString() ?? null,
  };
}

function serializeChannel(row: typeof botChannels.$inferSelect): BotChannel {
  return { bot_id: row.botId, space_id: row.spaceId, added_by_user_id: row.addedByUserId, created_at: row.createdAt.toISOString() };
}

// ─── Bots ───────────────────────────────────────────────────────────────────

/** Bots the caller can use, newest last; `archived` adds the archived ones the caller can configure. */
export async function listBots(project: ProjectRow, actor: BotActor, opts: { archived: boolean }): Promise<Bot[]> {
  const rows = await db
    .select()
    .from(bots)
    .where(eq(bots.projectId, project.projectId))
    .orderBy(bots.createdAt)
    .limit(BOT_LIMITS.list_max * 4);
  const members = await loadBotMembersOf(rows.map((row) => row.botId));
  const shown = rows
    .map((row): MemberedBot => ({ ...row, members: members.get(row.botId) ?? [] }))
    .filter((row) => {
      const access = botAccess(row, actor, row.members);
      return row.archivedAt === null ? access.use : opts.archived && access.configure;
    })
    .slice(0, BOT_LIMITS.list_max);
  const facts = await botFacts(project.projectId, shown.map((row) => row.botId), actor);
  return shown.map((row) => serializeBot(row, actor, facts));
}

export async function getBot(project: ProjectRow, actor: BotActor, botId: string): Promise<Bot> {
  return serializeOne(await visibleBot(project.projectId, botId, actor), actor);
}

/** An agent name the project runs, else `400`. Null is the project default. */
async function assertKnownAgent(project: ProjectRow, agentName: string | null | undefined): Promise<void> {
  if (agentName === null || agentName === undefined) return;
  const loaded = await loadProjectAgents(project, { forceRefresh: 'tip-proof' });
  const known =
    loaded.specs.some((spec) => spec.name === agentName) ||
    (agentName === MY_KORTIX_AGENT_NAME && loaded.builtinAgents?.my_kortix === true);
  if (!known) throw invalid(`No agent "${agentName}" in this workspace.`);
}

/**
 * The caller may run `agentName` (null: the project default), else the agent
 * gate's `403`. A Bot's chat runs its agent for everyone who may use the Bot,
 * so naming an agent on a Bot takes the same grant as starting a session with
 * it. The chat checks the owner's grant again on every prompt (`agent-access.ts`).
 */
async function assertMayRunAgent(project: ProjectRow, actor: BotActor, agentName: string | null | undefined): Promise<void> {
  await resolveAndAuthorizeAgentAs(
    actorForUser(actor.userId, project.accountId),
    undefined,
    { row: project, userId: actor.userId },
    project.projectId,
    agentName ?? undefined,
  );
}

export async function createBot(project: ProjectRow, actor: BotActor, input: BotCreateInput): Promise<Bot> {
  if (actor.sessionBound) throw forbidden('A Bot is created by a person, not by a Bot session.');
  await assertKnownAgent(project, input.agent_name);
  await assertMayRunAgent(project, actor, input.agent_name);
  const [row] = await db
    .insert(bots)
    .values({
      projectId: project.projectId,
      name: input.name.trim(),
      description: input.description ?? '',
      instructions: input.instructions ?? '',
      agentName: input.agent_name ?? null,
      ownerUserId: actor.userId,
      // D2: private by default (the column default too).
      visibility: input.visibility ?? 'private',
    })
    .returning();
  return serializeOne({ ...row!, members: [] }, actor);
}

export async function updateBot(project: ProjectRow, actor: BotActor, botId: string, input: BotUpdateInput): Promise<Bot> {
  const row = await configurableBot(project.projectId, botId, actor);
  if (input.visibility !== undefined && input.visibility !== row.visibility && !botAccess(row, actor, row.members).share) {
    throw forbidden('Only the owner of this Bot and workspace admins can change who uses it.');
  }
  if (input.agent_name !== undefined) {
    await assertKnownAgent(project, input.agent_name);
    await assertMayRunAgent(project, actor, input.agent_name);
  }
  const patch: Partial<typeof bots.$inferInsert> = { updatedAt: new Date() };
  if (input.name !== undefined) patch.name = input.name.trim();
  if (input.description !== undefined) patch.description = input.description;
  if (input.instructions !== undefined) patch.instructions = input.instructions;
  if (input.agent_name !== undefined) patch.agentName = input.agent_name;
  if (input.visibility !== undefined) patch.visibility = input.visibility;
  const blocked = input.blocked_connectors === undefined ? null : normalizeBlockedConnectors(input.blocked_connectors);
  const blockedChanged = blocked !== null && JSON.stringify(blocked) !== JSON.stringify(normalizeBlockedConnectors(row.blockedConnectors));
  if (blocked !== null) patch.blockedConnectors = blocked;
  const write = (executor: Pick<typeof db, 'update'>) => executor.update(bots).set(patch).where(eq(bots.botId, row.botId)).returning();
  // A visibility change and the chat's new sharing commit together, or neither does.
  const visibilityChanged = input.visibility !== undefined && input.visibility !== row.visibility;
  const [updated] = visibilityChanged ? await withBotChatSharing(row.botId, write) : await write(db);
  if (blockedChanged) await applyLimitToOpenChats(project.projectId, updated!);
  return serializeOne({ ...updated!, members: row.members }, actor);
}

/**
 * A changed apps list reaches the Bot's open chat (its current session) from
 * its next connector call. Runs already started keep the scope they started with.
 */
async function applyLimitToOpenChats(projectId: string, bot: BotRow): Promise<void> {
  if (!bot.currentSessionId) return;
  await applyBotConnectorLimitToSessions(projectId, [bot.currentSessionId], normalizeBlockedConnectors(bot.blockedConnectors));
}

export async function setBotArchived(project: ProjectRow, actor: BotActor, botId: string, archived: boolean): Promise<Bot> {
  const row = await configurableBot(project.projectId, botId, actor);
  if ((row.archivedAt !== null) === archived) return serializeOne(row, actor);
  const now = new Date();
  const [updated] = await db
    .update(bots)
    .set({ archivedAt: archived ? now : null, updatedAt: now })
    .where(eq(bots.botId, row.botId))
    .returning();
  return serializeOne({ ...updated!, members: row.members }, actor);
}

// ─── Chat ───────────────────────────────────────────────────────────────────

/**
 * The people in the Bot's chat: the owner plus each member grant (a group
 * counts once). For a `workspace` Bot, the number of workspace members.
 */
async function botChatMemberCount(project: ProjectRow, bot: MemberedBot): Promise<number> {
  if (bot.visibility === 'workspace') return Math.max(1, await workspaceMemberCount(project));
  return 1 + bot.members.filter((grant) => !(grant.principalType === 'member' && grant.principalId === bot.ownerUserId)).length;
}

/** A person holds a role in this workspace (the project), not only in its account (`workspaceRoleFor`). */
async function isWorkspaceMember(project: ProjectRow, userId: string): Promise<boolean> {
  return (await workspaceRoleFor(actorForUser(userId, project.accountId), project.projectId)) !== null;
}

/**
 * The people of this workspace. In a 1:1 workspace (the account's one
 * project) every account member is one; in a split account, one query counts
 * the people with a role on the project (`countWorkspaceMembers`).
 */
async function workspaceMemberCount(project: ProjectRow): Promise<number> {
  const facts = await workspaceFactsOf(project.accountId);
  if (facts.soleProjectId === project.projectId) {
    const [row] = await countAccountMembers(project.accountId);
    return Number(row?.n ?? 0);
  }
  const rows = await countWorkspaceMembers(project.accountId, project.projectId);
  return Number(rows[0]?.n ?? 0);
}

/** The chat as the wire shows it: the current session, its generation, the older sessions (newest first) and who is in it. */
async function serializeChat(project: ProjectRow, bot: MemberedBot): Promise<BotChat> {
  const current = bot.currentSessionId ?? '';
  const [previous, memberCount] = await Promise.all([
    db
      .select({ sessionId: botRuns.sessionId })
      .from(botRuns)
      .where(and(eq(botRuns.botId, bot.botId), eq(botRuns.trigger, 'chat'), ne(botRuns.sessionId, current)))
      .orderBy(desc(botRuns.createdAt))
      .limit(BOT_LIMITS.previous_sessions_max),
    botChatMemberCount(project, bot),
  ]);
  return {
    bot_id: bot.botId,
    session_id: current,
    generation: Math.max(1, bot.generation),
    previous_session_ids: previous.map((row) => row.sessionId),
    member_count: memberCount,
  };
}

/** Whether the chat's session can take another message: it exists in the project, is not failed and not deleted. */
async function sessionContinues(projectId: string, sessionId: string | null): Promise<'continues' | 'failed' | 'gone'> {
  if (!sessionId) return 'gone';
  const [row] = await db
    .select({ status: projectSessions.status, metadata: projectSessions.metadata })
    .from(projectSessions)
    .where(and(eq(projectSessions.sessionId, sessionId), eq(projectSessions.projectId, projectId)))
    .limit(1);
  if (!row || sessionIsTombstoned(row)) return 'gone';
  return row.status === 'failed' ? 'failed' : 'continues';
}

/**
 * The session runs on the Bot's current prompt: its `kortix.bot.version`
 * matches the Bot now. A sandbox reads the prompt once, at boot, so a session
 * made before the Bot's name, description or instructions changed (or before
 * the prompt text changed) still answers as the old Bot.
 */
async function sessionRunsCurrentPrompt(sessionId: string, bot: BotRow): Promise<boolean> {
  const context = await loadSessionRuntimeContext(sessionId);
  return context?.[BOT_CONTEXT_KEYS.version] === botPromptVersion(bot);
}

/** Returned when the Bot chat session could not be created: the create error's status and body. */
export class BotChatCreateError extends Error {
  constructor(
    readonly status: number,
    readonly body: Record<string, unknown>,
  ) {
    super(String(body.error ?? 'The Bot chat session was not created.'));
  }
}

/**
 * The Bot's one chat (D1), shared by everyone who uses the Bot, and the one
 * session it continues (`bots.current_session_id`, `generation`). The first
 * call creates the session; a later call returns the same session while it
 * can continue. `decideBotChatRotation` (rotation.ts) replaces a session that
 * is gone, failed, runs an old Bot prompt, or whose log no longer fits a full
 * restore: a new session, `generation` + 1, the old chat run settled. The
 * create is keyed `bot-chat:<bot>:<generation>` and the switch is a
 * compare-and-set on `generation`, so concurrent calls make one session.
 * A failed create does not block the chat: the next call retries it under a
 * new key (`botChatCreateKey`).
 * Every chat session carries the Bot's sharing (`syncBotChatSharing`).
 */
export async function ensureBotChat(project: ProjectRow, actor: BotActor, botId: string): Promise<BotChat> {
  const bot = await usableBot(project.projectId, botId, actor);
  const current = bot.currentSessionId;
  const session = await sessionContinues(project.projectId, current);
  const promptCurrent = session === 'continues' && current ? await sessionRunsCurrentPrompt(current, bot) : true;
  const restoreFits =
    session === 'continues' && promptCurrent && current ? await db.transaction((tx) => sessionLogRestoreFits(tx, current)) : true;
  // A reply still being written finishes in this session first: an old prompt or a large log waits for the turn to end.
  const busy = session === 'continues' && current && !(promptCurrent && restoreFits) ? await sessionHoldsLiveTurn(current).catch(() => false) : false;
  const decision = decideBotChatRotation({ session, promptCurrent, restoreFits, busy });
  const blocked = normalizeBlockedConnectors(bot.blockedConnectors);
  if (!decision.rotate && current) {
    // Bind connectors connected since the last open; a no-op without a limit.
    if (blocked.length > 0) await applyBotConnectorLimit({ projectId: project.projectId, sessionId: current, blocked });
    await repairBotChat(project, bot, current);
    return serializeChat(project, bot);
  }

  const previousGeneration = bot.generation;
  const generation = previousGeneration + 1;
  const intent = botChatSharingIntent(bot, bot.members);
  const result = await createSession({
    source: BOT_SESSION_SOURCE,
    project,
    // Every chat session is the Bot owner's: its `created_by` is never a member,
    // so removing a member (or making the Bot private) leaves them no owner rights on it.
    userId: bot.ownerUserId,
    requestingPrincipalType: 'human',
    // `space_id: null`: the Bot's chat is filed in no channel.
    body: { ...(bot.agentName ? { agent_name: bot.agentName } : {}), space_id: null },
    // `botChatId` makes it the Bot's chat (source `bot`, `metadata.bot_id`, the Bot's context); metadata alone never does.
    metadata: { name: bot.name },
    botChatId: bot.botId,
    // Born with the Bot's visibility (a shared chat is never `private`, not even
    // before its grants land); the grants follow right after the create.
    visibility: botChatCreateVisibility(intent),
    inSession: false,
    callerSessionId: null,
    // `bot-chat:<bot>:<generation>`, or a new attempt's key after a failed create (`botChatCreateKey`).
    idempotencyKey: await botChatCreateKey(project.projectId, bot.botId, generation),
  });
  const sessionId = result.row?.sessionId ?? result.sessionId ?? null;
  if (result.error || !sessionId) {
    throw new BotChatCreateError(result.error?.status ?? 503, result.error?.body ?? { error: 'The Bot chat session was not created.' });
  }
  // The new session's grants before anything else; a failure is repaired by the next open (`repairBotChat`).
  await setSessionSharing(sessionId, intent).catch(warnChat('chat sharing not set', bot.botId, sessionId));
  // Before the chat is handed out: the first message already runs under the Bot's apps list.
  if (blocked.length > 0) await applyBotConnectorLimit({ projectId: project.projectId, sessionId, blocked });

  const now = new Date();
  const moved = await db.transaction(async (tx) => {
    // Compare-and-set on the generation: a concurrent call that already moved the chat wins.
    const [row] = await tx
      .update(bots)
      .set({ currentSessionId: sessionId, generation, updatedAt: now })
      .where(and(eq(bots.botId, bot.botId), eq(bots.generation, previousGeneration)))
      .returning();
    if (!row) return null;
    if (current && current !== sessionId) {
      await tx
        .update(botRuns)
        .set({ status: decision.rotate && decision.reason === 'failed' ? 'failed' : 'done', finishedAt: now })
        .where(and(eq(botRuns.sessionId, current), eq(botRuns.status, 'running')));
    }
    // The create already recorded the run (`recordBotChatRun`, so the box mounts `/drives/bot` at boot); this names who opened it.
    await tx
      .insert(botRuns)
      .values({ botId: bot.botId, sessionId, trigger: 'chat', requestedByUserId: actor.userId, title: `Chat with ${bot.name}`.slice(0, 200) })
      .onConflictDoUpdate({
        target: botRuns.sessionId,
        set: { requestedByUserId: actor.userId },
        setWhere: and(eq(botRuns.botId, bot.botId), eq(botRuns.trigger, 'chat')),
      });
    return row;
  });
  const latest = moved ?? (await loadBot(project.projectId, bot.botId)) ?? bot;
  // Lost the compare-and-set with a session of its own (a different create key): that session is not the chat.
  if (!moved && latest.currentSessionId !== sessionId) await settleLostBotChatCreate({ project, bot, sessionId });
  // Only the call that moved the chat hands off, and only from a session that existed. The brief is queued
  // first, before the sharing sync and before the chat is handed out, so the first prompt follows it; the
  // summary page is rewritten in the background. `startBotHandoff` never throws. After the brief is queued,
  // the replaced session's sandbox stops in the background (not while it holds a live turn).
  const handoff = botChatHandoff({ moved: moved !== null, previousSessionId: current, decision });
  if (handoff) {
    const started = await startBotHandoff({ project, bot: latest, fromSessionId: handoff.fromSessionId, toSessionId: sessionId, reason: handoff.reason });
    trackDetached(started.stop);
  }
  // The generation has moved: a failed sync never fails the open. The next open finds the sharing stale and repairs it.
  await syncBotChatSharing(latest).catch(warnChat('chat sharing not synced', bot.botId, sessionId));
  return serializeChat(project, { ...latest, members: bot.members });
}

/**
 * A create that lost the generation compare-and-set made a session that never
 * became the chat (the winner's create used a different key). The create
 * already recorded a `running` chat run for it (`recordBotChatRun`); left
 * there, it would list as an earlier session, take sharing syncs, be picked
 * as the handoff source by `repairBotChat`, and its box would run on.
 * So: the run is removed (no other run state is ignored by the earlier-session
 * listing, the repair and the sync), the session goes back to the Bot owner
 * alone (`private`, it was born with the chat's sharing), and its box stops
 * in the background. Only a run that is still `running` and whose session is
 * not the Bot's current one is removed: a session that was the chat once had
 * its run settled when the chat moved on, and stays an earlier session.
 * Nothing removed: nothing else changes (`stop` resolves `skipped`).
 * Never throws. `deps`: injected in tests.
 */
export async function settleLostBotChatCreate(
  input: { project: ProjectRow; bot: Pick<BotRow, 'botId' | 'ownerUserId'>; sessionId: string },
  deps: { stopSession?: typeof stopSession } = {},
): Promise<{ stop: Promise<'stopped' | 'failed' | 'skipped'> }> {
  const { project, bot, sessionId } = input;
  const warn = (error: unknown) =>
    logger.warn('[bots] lost chat create not fully settled', { bot_id: bot.botId, session_id: sessionId, error: error instanceof Error ? error.message : String(error) });
  const removed = await db
    .delete(botRuns)
    .where(
      and(
        eq(botRuns.sessionId, sessionId),
        eq(botRuns.botId, bot.botId),
        eq(botRuns.trigger, 'chat'),
        eq(botRuns.status, 'running'),
        sql`not exists (select 1 from ${bots} where ${bots.currentSessionId} = ${sessionId})`,
      ),
    )
    .returning({ sessionId: botRuns.sessionId })
    .catch((error: unknown) => {
      warn(error);
      return null;
    });
  // `null`: the delete failed (logged); the session still turns private and its box still stops.
  if (removed && removed.length === 0) return { stop: Promise.resolve('skipped' as const) };
  await setSessionSharing(sessionId, { mode: 'private', ownerId: bot.ownerUserId }).catch(warn);
  const stop = (deps.stopSession ?? stopSession)({ projectId: project.projectId, accountId: project.accountId, sessionId, userId: bot.ownerUserId, stoppedBy: null })
    .then((result) => (result.status < 300 ? ('stopped' as const) : ('failed' as const)))
    .catch((error: unknown) => {
      warn(error);
      return 'failed' as const;
    });
  trackDetached(stop);
  logger.info('[bots] lost chat create settled', { bot_id: bot.botId, session_id: sessionId });
  return { stop };
}

function warnChat(what: string, botId: string, sessionId: string) {
  return (error: unknown) => {
    logger.warn(`[bots] ${what}; the next open repairs it`, { bot_id: botId, session_id: sessionId, error: error instanceof Error ? error.message : String(error) });
  };
}

/** A chat session younger than this may still be queueing its brief. */
const HANDOFF_REPAIR_GRACE_MS = 30_000;
/** A chat session older than this that has no brief is not briefed again (a deleted queue row is not a lost handoff). */
const HANDOFF_REPAIR_MAX_AGE_MS = 24 * 60 * 60_000;

/**
 * A rotation that moved `generation` and then stopped short (the sharing sync
 * failed, or the process died before the handoff was queued) must not leave
 * the chat that way. Run on every open that keeps the current session:
 * 1. the current session's sharing differs from the Bot's: sync it;
 * 2. `generation > 1`, no brief into the current session was ever queued
 *    (`botHandoffEverQueued`: the `bot-handoff:<current>` row in any state, or
 *    the session's queued marker after the row was removed), and the
 *    chat session's age is between `HANDOFF_REPAIR_GRACE_MS` (a rotation still
 *    queueing its brief is left alone) and `HANDOFF_REPAIR_MAX_AGE_MS`: hand off from the newest earlier chat
 *    session. The brief key is idempotent, so two repairs queue one brief; the
 *    handoff also stops the earlier session's sandbox.
 * Never throws: a failure is logged and the next open tries again. `deps`: injected in tests.
 */
export async function repairBotChat(
  project: ProjectRow,
  bot: MemberedBot,
  current: string,
  deps: { startHandoff?: typeof startBotHandoff } = {},
): Promise<void> {
  try {
    if (!(await botChatSharingCurrent(bot, bot.members))) {
      await syncBotChatSharing(bot);
      logger.info('[bots] chat sharing repaired', { bot_id: bot.botId, session_id: current });
    }
  } catch (error) {
    warnChat('chat sharing not repaired', bot.botId, current)(error);
  }
  if (bot.generation <= 1) return;
  try {
    // A brief queued once is never queued again, also after a person removed it or a stop cancelled it.
    if (await botHandoffEverQueued(current)) return;
    const [run] = await db.select({ createdAt: botRuns.createdAt }).from(botRuns).where(eq(botRuns.sessionId, current)).limit(1);
    // A session this young may still be queueing its brief; one this old has long been in use without it.
    const age = run ? Date.now() - run.createdAt.getTime() : Infinity;
    if (age < HANDOFF_REPAIR_GRACE_MS || age > HANDOFF_REPAIR_MAX_AGE_MS) return;
    const [previous] = await db
      .select({ sessionId: botRuns.sessionId, status: botRuns.status })
      .from(botRuns)
      .where(and(eq(botRuns.botId, bot.botId), eq(botRuns.trigger, 'chat'), ne(botRuns.sessionId, current)))
      .orderBy(desc(botRuns.createdAt))
      .limit(1);
    if (!previous) return;
    const started = await (deps.startHandoff ?? startBotHandoff)({
      project,
      bot,
      fromSessionId: previous.sessionId,
      toSessionId: current,
      reason: previous.status === 'failed' ? 'failed' : 'continues',
    });
    trackDetached(started.stop);
    logger.info('[bots] missing handoff repaired', { bot_id: bot.botId, from: previous.sessionId, to: current });
  } catch (error) {
    warnChat('handoff not repaired', bot.botId, current)(error);
  }
}

// ─── Runs ───────────────────────────────────────────────────────────────────

/** Configure: every run. Use: the caller's own runs, the chat runs (one chat, shared), and the channel runs of channels the caller can see. */
export async function listBotRuns(project: ProjectRow, actor: BotActor, botId: string): Promise<BotRun[]> {
  const bot = await visibleBot(project.projectId, botId, actor);
  const access = botAccess(bot, actor, bot.members);
  const rows = await db
    .select()
    .from(botRuns)
    .where(
      access.configure
        ? eq(botRuns.botId, bot.botId)
        : and(eq(botRuns.botId, bot.botId), or(eq(botRuns.requestedByUserId, actor.userId), eq(botRuns.trigger, 'chat'), isNotNull(botRuns.spaceId))),
    )
    .orderBy(desc(botRuns.createdAt))
    .limit(BOT_LIMITS.list_max);
  if (access.configure) return rows.map(serializeRun);
  const spaceIds = [...new Set(rows.flatMap((row) => (row.spaceId && row.requestedByUserId !== actor.userId ? [row.spaceId] : [])))];
  const seen = await visibleSpaceIds(project.projectId, actor, spaceIds);
  return rows
    .filter((row) => row.requestedByUserId === actor.userId || row.trigger === 'chat' || (row.spaceId !== null && seen.has(row.spaceId)))
    .map(serializeRun);
}

async function visibleSpaceIds(projectId: string, actor: BotActor, spaceIds: string[]): Promise<Set<string>> {
  if (spaceIds.length === 0) return new Set();
  const [rows, access] = await Promise.all([
    db
      .select({ spaceId: projectSpaces.spaceId, kind: projectSpaces.kind, visibility: projectSpaces.visibility, isDefault: projectSpaces.isDefault })
      .from(projectSpaces)
      .where(and(eq(projectSpaces.projectId, projectId), inArray(projectSpaces.spaceId, spaceIds))),
    spaceAccessFor(projectId, actor.userId, actor.sessionId),
  ]);
  return new Set(rows.filter((row) => row.kind === 'channel' && canSeeSpace(row, access)).map((row) => row.spaceId));
}

// ─── Inbox ──────────────────────────────────────────────────────────────────

/**
 * The Bot raises an item. Only the Bot's own session may: a session-bound
 * credential whose session is a run of this Bot or the chat's current
 * session. A chat item is for everyone in the chat (`for_user_id` null), as is
 * channel work; a child run's item is for the person who asked for it.
 */
export async function createBotInboxItem(project: ProjectRow, actor: BotActor, botId: string, input: BotInboxCreateInput): Promise<BotInboxItem> {
  const bot = await loadBot(project.projectId, botId);
  if (!bot) throw notFound();
  if (!actor.sessionId) throw forbidden('Only the Bot\'s own session raises inbox items.');
  const [run] = await db
    .select({ userId: botRuns.requestedByUserId, spaceId: botRuns.spaceId, trigger: botRuns.trigger })
    .from(botRuns)
    .where(and(eq(botRuns.botId, bot.botId), eq(botRuns.sessionId, actor.sessionId)))
    .limit(1);
  const chat = bot.currentSessionId === actor.sessionId;
  if (!run && !chat) throw forbidden('Only the Bot\'s own session raises inbox items.');
  if (bot.archivedAt) throw forbidden('This Bot is archived.');
  const options = input.options ?? [];
  if (input.kind === 'decision' && options.length < 2) throw invalid('A decision needs at least two options.');
  if (input.recommended && !options.includes(input.recommended)) throw invalid('`recommended` must be one of `options`.');
  const spaceId = run?.spaceId ?? null;
  const [row] = await db
    .insert(botInboxItems)
    .values({
      botId: bot.botId,
      kind: input.kind,
      title: input.title.trim(),
      body: input.body ?? '',
      options,
      recommended: input.recommended ?? null,
      link: input.link ?? null,
      sessionId: actor.sessionId,
      // Channel work and the shared chat are for anyone who can use the Bot; a child run's item is its person's.
      forUserId: spaceId || chat || run?.trigger === 'chat' ? null : (run?.userId ?? null),
      spaceId,
    })
    .returning();
  return serializeInboxItem(row!);
}

export async function listBotInbox(project: ProjectRow, actor: BotActor, botId: string, status: 'open' | 'resolved' | undefined): Promise<BotInboxItem[]> {
  const bot = await visibleBot(project.projectId, botId, actor);
  const rows = await db
    .select()
    .from(botInboxItems)
    .where(and(eq(botInboxItems.botId, bot.botId), inboxVisibleTo(actor.userId), status ? eq(botInboxItems.status, status) : undefined))
    .orderBy(desc(botInboxItems.createdAt))
    .limit(BOT_LIMITS.list_max);
  return rows.map(serializeInboxItem);
}

/** The text the answer reaches the Bot's session as. */
export function inboxAnswerText(item: Pick<InboxRow, 'title' | 'kind'>, answer: string): string {
  const said = answer.trim() || (item.kind === 'report' ? 'Read.' : 'Resolved with no comment.');
  return `Inbox answer for ${item.title}: ${said}`;
}

/**
 * A person answers an item. The answer reaches the session that raised it as
 * a message. An item already resolved is returned unchanged.
 */
export async function resolveBotInboxItem(project: ProjectRow, actor: BotActor, botId: string, itemId: string, answer: string | undefined): Promise<BotInboxItem> {
  const bot = await visibleBot(project.projectId, botId, actor);
  if (!isUuid(itemId)) throw notFound();
  const [item] = await db
    .select()
    .from(botInboxItems)
    .where(and(eq(botInboxItems.itemId, itemId), eq(botInboxItems.botId, bot.botId), inboxVisibleTo(actor.userId)))
    .limit(1);
  if (!item) throw notFound();
  if (item.forUserId === null && !botAccess(bot, actor, bot.members).use) throw forbidden('Only people who can use this Bot answer its inbox.');
  if (item.status === 'resolved') return serializeInboxItem(item);
  const text = answer ?? '';
  if (item.kind === 'decision' && text.trim() === '') throw invalid('A decision needs an answer.');
  const [resolved] = await db
    .update(botInboxItems)
    .set({ status: 'resolved', answer: text, answeredByUserId: actor.userId, resolvedAt: new Date() })
    .where(and(eq(botInboxItems.itemId, item.itemId), eq(botInboxItems.status, 'open')))
    .returning();
  if (!resolved) {
    const [current] = await db.select().from(botInboxItems).where(eq(botInboxItems.itemId, item.itemId)).limit(1);
    return serializeInboxItem(current!);
  }
  const key = `bot-inbox:${item.itemId}`;
  try {
    await enqueueContinueSessionCommand({
      source: BOT_SESSION_SOURCE,
      projectId: project.projectId,
      accountId: project.accountId,
      sessionId: item.sessionId,
      actorUserId: actor.userId,
      // The answer is this person's prompt: the turn runs as them, not as the
      // chat's previous prompter.
      bindTurnIdentity: !actor.sessionBound,
      text: inboxAnswerText(item, text),
      idempotencyKey: key,
    });
    drainSessionLifecycleQueue({ idempotencyKey: key, burst: false }).catch(() => {});
  } catch (error) {
    logger.warn('[bots] inbox answer not queued', { item_id: item.itemId, error: error instanceof Error ? error.message : String(error) });
  }
  return serializeInboxItem(resolved);
}

// ─── Channels ───────────────────────────────────────────────────────────────

export async function listBotChannels(project: ProjectRow, actor: BotActor, botId: string): Promise<BotChannel[]> {
  const bot = await visibleBot(project.projectId, botId, actor);
  const rows = await db.select().from(botChannels).where(eq(botChannels.botId, bot.botId)).orderBy(botChannels.createdAt);
  const seen = await visibleSpaceIds(project.projectId, actor, rows.map((row) => row.spaceId));
  return rows.filter((row) => seen.has(row.spaceId)).map(serializeChannel);
}

/** Add the Bot to a Channel: configure, and the caller sees the Channel (a member of a private one). Idempotent. */
export async function addBotChannel(project: ProjectRow, actor: BotActor, botId: string, spaceId: string): Promise<BotChannel> {
  const bot = await configurableBot(project.projectId, botId, actor);
  if (bot.archivedAt) throw forbidden('This Bot is archived.');
  if (!isUuid(spaceId)) throw invalid('No such channel in this workspace.');
  const [space] = await db
    .select({ spaceId: projectSpaces.spaceId, kind: projectSpaces.kind, visibility: projectSpaces.visibility, isDefault: projectSpaces.isDefault, archivedAt: projectSpaces.archivedAt })
    .from(projectSpaces)
    .where(and(eq(projectSpaces.spaceId, spaceId), eq(projectSpaces.projectId, project.projectId)))
    .limit(1);
  if (!space || space.kind !== 'channel') throw invalid('No such channel in this workspace.');
  if (space.archivedAt) throw invalid('The channel is archived.');
  if (!canSeeSpace(space, await spaceAccessFor(project.projectId, actor.userId, actor.sessionId))) {
    throw forbidden('Only a member of the channel adds a Bot to it.');
  }
  await db
    .insert(botChannels)
    .values({ botId: bot.botId, spaceId: space.spaceId, addedByUserId: actor.userId })
    .onConflictDoNothing({ target: [botChannels.botId, botChannels.spaceId] });
  const [row] = await db
    .select()
    .from(botChannels)
    .where(and(eq(botChannels.botId, bot.botId), eq(botChannels.spaceId, space.spaceId)))
    .limit(1);
  return serializeChannel(row!);
}

/** Remove the Bot from a Channel: configure. Removing one it is not in is a no-op. */
export async function removeBotChannel(project: ProjectRow, actor: BotActor, botId: string, spaceId: string): Promise<void> {
  const bot = await configurableBot(project.projectId, botId, actor);
  if (!isUuid(spaceId)) return;
  await db.delete(botChannels).where(and(eq(botChannels.botId, bot.botId), eq(botChannels.spaceId, spaceId)));
}

// ─── Members ────────────────────────────────────────────────────────────────

function serializeMember(row: typeof botMembers.$inferSelect): BotMember {
  return {
    principal_type: row.principalType === 'group' ? 'group' : 'member',
    principal_id: row.principalId,
    added_by_user_id: row.addedByUserId,
    created_at: row.createdAt.toISOString(),
  };
}

function principalTypeOf(value: string): 'member' | 'group' {
  if (value === 'member' || value === 'group') return value;
  throw invalid('`principal_type` is member or group.');
}

/** The Bot's grants, oldest first. Needs `use` (or `share`, to manage the list). */
export async function listBotMembers(project: ProjectRow, actor: BotActor, botId: string): Promise<BotMember[]> {
  const bot = await visibleBot(project.projectId, botId, actor);
  const access = botAccess(bot, actor, bot.members);
  if (!access.use && !access.share) throw forbidden('Only people who can use this Bot see who else does.');
  const rows = await db.select().from(botMembers).where(eq(botMembers.botId, bot.botId)).orderBy(asc(botMembers.createdAt));
  return rows.map(serializeMember);
}

/** A person of this workspace (the project), or a group of the workspace's account; else `400`. `principal_id` has no foreign key, so this is the check. */
async function assertPrincipalInWorkspace(project: ProjectRow, principalType: 'member' | 'group', principalId: string): Promise<void> {
  if (!isUuid(principalId)) throw invalid(principalType === 'member' ? 'No such person in this workspace.' : 'No such group in this workspace.');
  if (principalType === 'member') {
    if (!(await isWorkspaceMember(project, principalId))) throw invalid('No such person in this workspace.');
    return;
  }
  if ((await groupRow(project.accountId, principalId)).length === 0) throw invalid('No such group in this workspace.');
}

/**
 * Invite a person or a group to the Bot. Needs `share`. Idempotent: a grant
 * that exists is returned unchanged. At most `BOT_LIMITS.members_max` grants.
 * Every chat session of the Bot then carries the new sharing.
 */
export async function addBotMember(project: ProjectRow, actor: BotActor, botId: string, principalTypeRaw: string, principalId: string): Promise<BotMember> {
  const bot = await visibleBot(project.projectId, botId, actor);
  if (!botAccess(bot, actor, bot.members).share) throw forbidden('Only the owner of this Bot and workspace admins can change who uses it.');
  const principalType = principalTypeOf(principalTypeRaw);
  await assertPrincipalInWorkspace(project, principalType, principalId);
  const key = and(eq(botMembers.botId, bot.botId), eq(botMembers.principalType, principalType), eq(botMembers.principalId, principalId));
  const [existing] = await db.select().from(botMembers).where(key).limit(1);
  if (existing) return serializeMember(existing);
  if (bot.members.length >= BOT_LIMITS.members_max) throw invalid(`A Bot has at most ${BOT_LIMITS.members_max} members.`);
  // The grant and the chat's new sharing commit together, or neither does (`withBotChatSharing`).
  const row = await withBotChatSharing(bot.botId, async (tx) => {
    await tx
      .insert(botMembers)
      .values({ botId: bot.botId, principalType, principalId, addedByUserId: actor.userId })
      .onConflictDoNothing({ target: [botMembers.botId, botMembers.principalType, botMembers.principalId] });
    const [inserted] = await tx.select().from(botMembers).where(key).limit(1);
    return inserted!;
  });
  return serializeMember(row);
}

/**
 * Remove a grant. Needs `share`; a person may also remove themselves.
 * Removing a principal that is not a member is a no-op. Every chat session
 * of the Bot then carries the new sharing.
 */
export async function removeBotMember(project: ProjectRow, actor: BotActor, botId: string, principalTypeRaw: string, principalId: string): Promise<void> {
  const bot = await visibleBot(project.projectId, botId, actor);
  const principalType = principalTypeOf(principalTypeRaw);
  const self = principalType === 'member' && principalId === actor.userId;
  if (!self && !botAccess(bot, actor, bot.members).share) throw forbidden('Only the owner of this Bot and workspace admins can change who uses it.');
  if (!isUuid(principalId)) return;
  // The removal and the chat's new sharing commit together, or neither does. The sync also runs when
  // nothing was removed, so a retry re-derives every session's sharing from `bot_members`.
  await withBotChatSharing(bot.botId, (tx) =>
    tx.delete(botMembers).where(and(eq(botMembers.botId, bot.botId), eq(botMembers.principalType, principalType), eq(botMembers.principalId, principalId))),
  );
}
