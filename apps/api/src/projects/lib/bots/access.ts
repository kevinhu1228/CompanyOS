/**
 * Who may do what with one Bot (flag `kortix_bot`). Pure rules, no I/O, so
 * the memory layers (memory/layers.ts, through projects/surface.ts) and the
 * Bot service read the same rule. Wire contract: @kortix/api-contract bots.ts.
 * The caller loads the Bot's member grants (`loadBotMembers`, members.ts).
 */
import type { BotAccess } from '@kortix/api-contract';
import type { bots } from '@kortix/db';

type BotRow = typeof bots.$inferSelect;
type BotAccessRow = Pick<BotRow, 'ownerUserId' | 'visibility' | 'archivedAt'>;

/** The caller: a person, whether they are a workspace admin (`project.write`), and their IAM groups. */
export interface BotAccessActor {
  userId: string;
  isAdmin: boolean;
  groupIds: readonly string[];
  /**
   * A sandbox credential (`KORTIX_TOKEN`): it acts for the person it names, and
   * a Bot's chat box names the Bot's owner while any member may prompt it. It
   * keeps `use`, never `configure` or `share`.
   */
  sessionBound?: boolean;
}

/** One `bot_members` grant: a person (`member`, a user id) or an IAM group (`group`, a group id). */
export interface BotMemberGrant {
  principalType: 'member' | 'group';
  principalId: string;
}

function granted(actor: BotAccessActor, members: readonly BotMemberGrant[]): boolean {
  return members.some((grant) =>
    grant.principalType === 'member' ? grant.principalId === actor.userId : actor.groupIds.includes(grant.principalId),
  );
}

/**
 * The caller's rights on one Bot:
 * - `configure` and `share`: the owner and workspace admins;
 * - `use`: not archived, and the owner, or `visibility: 'workspace'`, or a
 *   member grant for the caller or one of the caller's groups.
 * An admin configures a private Bot but uses it only with a grant.
 */
export function botAccess(bot: BotAccessRow, actor: BotAccessActor, members: readonly BotMemberGrant[]): BotAccess {
  const owner = bot.ownerUserId === actor.userId;
  const configure = !actor.sessionBound && (owner || actor.isAdmin);
  const use = bot.archivedAt === null && (owner || bot.visibility === 'workspace' || granted(actor, members));
  return { use, configure, share: configure };
}

/** Whether the caller may see the Bot at all: an archived Bot only for a person who can configure it. */
export function botVisible(bot: BotAccessRow, actor: BotAccessActor, members: readonly BotMemberGrant[]): boolean {
  const access = botAccess(bot, actor, members);
  if (bot.archivedAt !== null) return access.configure;
  return access.use || access.configure;
}
