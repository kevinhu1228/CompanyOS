/**
 * A Bot's member grants (`bot_members`, flag `kortix_bot`): the people and
 * IAM groups that use a private Bot (access.ts reads them), and the sharing
 * of the Bot's chat sessions that follows them (`syncBotChatSharing`).
 * The routes' rules (who may add or remove a grant) live in service.ts.
 */
import { botMembers, botRuns, bots, projectSessionGrants, projectSessions } from '@kortix/db';
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { sessionIntentToVisibility, setSessionSharing, type SessionVisibility, type SharingIntent } from '../../../connectors/share';
import { resolvePrincipal } from '../../../iam/authorize';
import { db } from '../../../shared/db';
import type { BotMemberGrant } from './access';

type BotRow = typeof bots.$inferSelect;

type MemberRow = typeof botMembers.$inferSelect;

/** A stored row as a grant; a row with an unknown principal type (the check forbids it) grants nothing. */
function toGrant(row: Pick<MemberRow, 'principalType' | 'principalId'>): BotMemberGrant | null {
  if (row.principalType !== 'member' && row.principalType !== 'group') return null;
  return { principalType: row.principalType, principalId: row.principalId };
}

/**
 * The caller's IAM groups in the Bot's account, matched against group grants.
 * The one lookup every Bot access check uses (routes and memory layers), so
 * `use` never differs between them. Same source as the Drive caller's groups
 * (drives/service.ts `groupIdsOf`); memoized per user and account.
 */
export async function botActorGroupIds(userId: string, accountId: string): Promise<string[]> {
  const record = await resolvePrincipal({ type: 'user', id: userId }, accountId).catch(() => null);
  return [...(record?.groupIds ?? [])];
}

/** Every grant of one Bot, oldest first. */
export async function loadBotMembers(botId: string): Promise<BotMemberGrant[]> {
  const rows = await db
    .select({ principalType: botMembers.principalType, principalId: botMembers.principalId })
    .from(botMembers)
    .where(eq(botMembers.botId, botId))
    .orderBy(asc(botMembers.createdAt));
  return rows.flatMap((row) => toGrant(row) ?? []);
}

/** The grants of several Bots in one query, keyed by bot id; a Bot with none maps to `[]`. */
export async function loadBotMembersOf(botIds: readonly string[]): Promise<Map<string, BotMemberGrant[]>> {
  const out = new Map<string, BotMemberGrant[]>(botIds.map((id) => [id, []]));
  if (botIds.length === 0) return out;
  const rows = await db
    .select({ botId: botMembers.botId, principalType: botMembers.principalType, principalId: botMembers.principalId })
    .from(botMembers)
    .where(inArray(botMembers.botId, [...botIds]))
    .orderBy(asc(botMembers.createdAt));
  for (const row of rows) {
    const grant = toGrant(row);
    if (grant) out.get(row.botId)?.push(grant);
  }
  return out;
}

/**
 * The sharing intent of every chat session of a Bot, and of the children
 * those sessions start. `workspace`: every workspace member (`project`).
 * `private` with a grant for anyone besides the owner: the owner plus each
 * grant (`members`, restricted). `private` with no such grant: a one-person
 * chat stays `private` (the owner alone). Only a `private` session reaches
 * the owner's personal connector accounts (`connectionNeedsPrivateSession`,
 * the rule behind `PERSONAL_CONNECTOR_CONNECTION_REQUIRES_PRIVATE_SESSION`),
 * so a chat with more than one person never runs as the owner's own account.
 */
export function botChatSharingIntent(bot: Pick<BotRow, 'ownerUserId' | 'visibility'>, members: readonly BotMemberGrant[]): SharingIntent {
  if (bot.visibility === 'workspace') return { mode: 'project' };
  const memberIds = members.flatMap((grant) => (grant.principalType === 'member' && grant.principalId !== bot.ownerUserId ? [grant.principalId] : []));
  const groupIds = members.flatMap((grant) => (grant.principalType === 'group' ? [grant.principalId] : []));
  if (memberIds.length === 0 && groupIds.length === 0) return { mode: 'private', ownerId: bot.ownerUserId };
  return { mode: 'members', memberIds: [bot.ownerUserId, ...memberIds], groupIds };
}

/** The `project_sessions` visibility a chat session of the Bot is created with (its grants follow at once). */
export function botChatCreateVisibility(intent: SharingIntent): SessionVisibility {
  return sessionIntentToVisibility(intent).visibility;
}

/**
 * The sessions that carry the Bot chat's sharing: every chat session (its
 * `chat` runs and the current session) and every child run whose
 * `parent_session_id` chain reaches one. A child inherits its parent's sharing
 * when it is created; this keeps it in step when the chat's people change.
 * Channel and schedule runs (and their children) keep their own sharing.
 * The current session comes first. Pure.
 */
export function botChatSharingSessions(
  runs: ReadonlyArray<{ sessionId: string; trigger: string; parentSessionId: string | null }>,
  currentSessionId: string | null,
): string[] {
  const out = new Set<string>(currentSessionId ? [currentSessionId] : []);
  for (const run of runs) if (run.trigger === 'chat') out.add(run.sessionId);
  const children = runs.filter((run) => run.trigger === 'child' && run.parentSessionId);
  for (let grew = true; grew; ) {
    grew = false;
    for (const run of children) {
      if (!out.has(run.sessionId) && out.has(run.parentSessionId!)) {
        out.add(run.sessionId);
        grew = true;
      }
    }
  }
  return [...out];
}

/** Whether a session's stored sharing equals the intent's (visibility and the same grants). Pure. */
export function sharingMatches(
  stored: { visibility: string; grants: ReadonlyArray<{ principalType: string; principalId: string }> },
  intent: SharingIntent,
): boolean {
  const want = sessionIntentToVisibility(intent);
  if (stored.visibility !== want.visibility) return false;
  const key = (grant: { principalType: string; principalId: string }) => `${grant.principalType}:${grant.principalId}`;
  const have = new Set(stored.grants.map(key));
  return have.size === want.grants.length && want.grants.every((grant) => have.has(key(grant)));
}

/** Whether the Bot's current chat session carries the Bot's sharing now (one read of the session and its grants). */
export async function botChatSharingCurrent(bot: Pick<BotRow, 'botId' | 'ownerUserId' | 'visibility' | 'currentSessionId'>, members: readonly BotMemberGrant[]): Promise<boolean> {
  if (!bot.currentSessionId) return true;
  const [[row], grants] = await Promise.all([
    db.select({ visibility: projectSessions.visibility }).from(projectSessions).where(eq(projectSessions.sessionId, bot.currentSessionId)).limit(1),
    db
      .select({ principalType: projectSessionGrants.principalType, principalId: projectSessionGrants.principalId })
      .from(projectSessionGrants)
      .where(eq(projectSessionGrants.sessionId, bot.currentSessionId)),
  ]);
  if (!row) return true;
  return sharingMatches({ visibility: row.visibility, grants }, botChatSharingIntent(bot, members));
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** One sharing change of one Bot at a time: concurrent syncs and grant changes serialize. */
const lockBotChatSharing = (tx: Tx, botId: string) =>
  tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`bot-chat-sharing:${botId}`}, 0))`);

/**
 * Give every session of the Bot's chat (`botChatSharingSessions`) the sharing
 * the Bot has now, read inside `tx` (the Bot row and `bot_members`), so a
 * sync never applies a stale caller's view.
 */
async function syncBotChatSharingIn(tx: Tx, botId: string): Promise<void> {
  const [bot] = await tx
    .select({ ownerUserId: bots.ownerUserId, visibility: bots.visibility, currentSessionId: bots.currentSessionId })
    .from(bots)
    .where(eq(bots.botId, botId))
    .limit(1);
  if (!bot) return;
  const [memberRows, runs] = await Promise.all([
    tx
      .select({ principalType: botMembers.principalType, principalId: botMembers.principalId })
      .from(botMembers)
      .where(eq(botMembers.botId, botId))
      .orderBy(asc(botMembers.createdAt)),
    tx
      .select({ sessionId: botRuns.sessionId, trigger: botRuns.trigger, parentSessionId: botRuns.parentSessionId })
      .from(botRuns)
      .where(and(eq(botRuns.botId, botId), inArray(botRuns.trigger, ['chat', 'child']), isNull(botRuns.spaceId))),
  ]);
  const intent = botChatSharingIntent(bot, memberRows.flatMap((row) => toGrant(row) ?? []));
  for (const sessionId of botChatSharingSessions(runs, bot.currentSessionId)) await setSessionSharing(sessionId, intent, tx);
}

/**
 * Change who is in the Bot's chat (`change`: a grant added or removed, the
 * visibility changed) and give every chat session the new sharing, in one
 * transaction under the Bot's advisory lock. All or nothing: a failure on
 * any session rolls back the change and every session, the current one
 * included, so the request fails and a retry starts from a consistent state.
 */
export async function withBotChatSharing<T>(botId: string, change: (tx: Tx) => Promise<T>): Promise<T> {
  return db.transaction(async (tx) => {
    await lockBotChatSharing(tx, botId);
    const out = await change(tx);
    await syncBotChatSharingIn(tx, botId);
    return out;
  });
}

/**
 * Give every session of the Bot's chat the Bot's sharing now (re-derived
 * from the Bot row and `bot_members`). One transaction under the Bot's
 * advisory lock: a failure on any session rolls back every session, the
 * current one included, so the current session stays stale and the next
 * open's `repairBotChat` (which checks only the current session) finds it
 * and syncs again. Called after each new chat session and by the repair;
 * grant and visibility changes use `withBotChatSharing`. A session that turns
 * shared stops reaching the owner's personal connector accounts at its next
 * connector call; one that turns `private` (the last other person removed)
 * reaches them again.
 */
export async function syncBotChatSharing(bot: Pick<BotRow, 'botId'>): Promise<void> {
  await withBotChatSharing(bot.botId, async () => undefined);
}
