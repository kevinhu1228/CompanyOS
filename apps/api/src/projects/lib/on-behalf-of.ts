/**
 * `on_behalf_of` — the human an agent session acts for.
 *
 * Stored on the session token (`kortix.account_tokens.on_behalf_of_user_id`).
 * It decides ONLY that human's personal resources (member-owned connector
 * connections, personal secrets, personal provider keys, own computer), and
 * only in that human's private session. It never widens the agent's shared
 * authority, which is the agent's own (iam/agent-principal.ts).
 *
 *   - Mint: the launching human for a human-initiated session; NULL for every
 *     unattended run (trigger, cron, webhook, email/Telegram, a Slack/Teams
 *     message without a linked user, a backend service account). A child
 *     session inherits its parent session's value, never the token user. A
 *     PRIVATE session acts for its creator only: any other value mints NULL.
 *   - Turn: every turn a member starts binds the session token to that member
 *     (`bindSessionTurnIdentity`): `user_id` and `on_behalf_of` both become the
 *     prompter, so a person never acts through another person's authority or
 *     accounts (closes V6). In a private session that is not the prompter's,
 *     `on_behalf_of` is cleared instead: no one's personal accounts. A turn from
 *     a non-person (trigger, channel sender, service account) clears
 *     `on_behalf_of` and keeps `user_id`.
 *
 * Readers: `getRequestOnBehalfOf(c)` (fresh, per request, from the auth
 * middleware) or the token row itself. No memo carries it: it changes per turn.
 */
import { type SQL, and, eq, isNotNull, isNull, ne, sql } from 'drizzle-orm';
import { accountTokens, projectSessions } from '@kortix/db';
import { config } from '../../config';
import { logger } from '../../lib/logger';
import { db } from '../../shared/db';
import { membershipExistsSql, membershipRow } from '../../iam/membership-read';
import { errorMessage } from '../../shared/error-message';
import { REACHED_BY_OTHERS } from '../../drives/session-reach';

// The request reader `getRequestOnBehalfOf` lives in `middleware/on-behalf-of.ts`.
// Re-exported here so every importer and mock keeps working.
export { getRequestOnBehalfOf } from '../../middleware/on-behalf-of';

/** Session metadata key stamped when a prompt cleared `on_behalf_of`. A
 *  re-mint of the session credential reads it and never restores the value. */
export const ON_BEHALF_OF_CLEARED_KEY = 'on_behalf_of_cleared_at';

const UNATTENDED_ORIGINS: ReadonlySet<string> = new Set(['trigger', 'schedule', 'system']);

export interface OnBehalfOfInput {
  /** The session's authorization user (the launcher, or the owner stand-in). */
  userId: string;
  /** `project_sessions.origin`. */
  origin: string | null;
  /** `project_sessions.metadata`. */
  metadata: Record<string, unknown> | null;
  /** Is `userId` a member of the session's account (i.e. a human)? */
  isAccountMember: boolean;
  /** For a child session: the parent's live token value. `undefined` = the
   *  parent token was not found (fail closed). Ignored for a root session. */
  parentOnBehalfOf?: string | null;
  /** `project_sessions.visibility` and `created_by`. A PRIVATE session acts
   *  on behalf of its creator only: see `privateSessionOnBehalfOf`. */
  visibility?: string | null;
  createdBy?: string | null;
  slackRequiresUserIdentity: boolean;
  teamsRequiresUserIdentity: boolean;
}

/** Pure mint rule. Returns the human id, or null for an unattended run. */
export function decideSessionOnBehalfOf(input: OnBehalfOfInput): string | null {
  return privateSessionOnBehalfOf(input, mintCandidate(input));
}

/**
 * The turn rule (`bindSessionTurnIdentity`), applied at mint too: a PRIVATE
 * session never acts for a person who did not create it. Without it a child
 * inherited its parent's value even when the parent had been handed to a
 * colleague: the wake of the owner's private child minted a token on behalf
 * of the colleague, whose personal accounts then ran in a transcript the
 * owner reads.
 */
function privateSessionOnBehalfOf(input: OnBehalfOfInput, candidate: string | null): string | null {
  if (candidate === null || input.visibility !== 'private') return candidate;
  return input.createdBy === candidate ? candidate : null;
}

function mintCandidate(input: OnBehalfOfInput): string | null {
  const meta = input.metadata ?? {};
  if (typeof meta[ON_BEHALF_OF_CLEARED_KEY] === 'string') return null;
  if (input.origin && UNATTENDED_ORIGINS.has(input.origin)) return null;
  if (meta.trigger_kind != null || meta.trigger_slug != null || meta.trigger_source != null) return null;
  const source = typeof meta.source === 'string' ? meta.source : '';
  // Email, Telegram and Discord sessions run as the account-owner stand-in: the
  // sender is not a Kortix identity.
  if (source === 'email' || source === 'telegram' || source === 'discord' || source === 'phone') return null;
  if (source === 'slack' && !input.slackRequiresUserIdentity) return null;
  if (source === 'teams' && !input.teamsRequiresUserIdentity) return null;
  if (typeof meta.spawned_by_session === 'string' && meta.spawned_by_session) {
    return input.parentOnBehalfOf ?? null;
  }
  return input.isAccountMember ? input.userId : null;
}

/**
 * Pure rule for a prompt that did NOT come through the HTTP prompt route: a
 * trigger fire or a channel message. Returns the prompter to compare against
 * `on_behalf_of` — a human id, or `null` for a non-human prompter, which clears
 * any value — or `undefined` when this source never changes it (the HTTP
 * sources, which mark their human prompts `bindTurnIdentity`, and platform
 * notifications such as `system:connector-connected`, which the session's own
 * human caused).
 *
 * The channel identities mirror the mint rule above: email and Telegram
 * senders are never Kortix identities, and a Slack/Teams message carries its
 * sender's Kortix user only when the deployment requires a linked identity.
 */
export function channelPrompterForOnBehalfOf(input: {
  source: string;
  userId: string | null;
  slackRequiresUserIdentity: boolean;
  teamsRequiresUserIdentity: boolean;
}): string | null | undefined {
  if (typeof input.source !== 'string') return undefined;
  // A reminder the session's own agent set is that session's background work:
  // its fire leaves the identity as is. A reminder a person set is marked
  // `bindTurnIdentity` at fire time instead (trigger-fire.ts) and never gets here.
  if (input.source === 'trigger:reminder') return undefined;
  if (input.source.startsWith('trigger:')) return null;
  if (input.source === 'email' || input.source === 'telegram' || input.source === 'discord' || input.source === 'phone') return null;
  if (input.source === 'slack') return input.slackRequiresUserIdentity ? input.userId : null;
  if (input.source === 'teams') return input.teamsRequiresUserIdentity ? input.userId : null;
  return undefined;
}

/**
 * Mint-time resolution for session `sessionId`. Reads the session row, the
 * launcher's account membership, and — for a child — the parent's live
 * token. Any read failure resolves to NULL: a missing value costs personal
 * resources only, never shared authority.
 */
export async function resolveSessionOnBehalfOf(input: {
  accountId: string;
  sessionId: string;
  userId: string;
}): Promise<string | null> {
  try {
    const [session] = await db
      .select({
        origin: projectSessions.origin,
        metadata: projectSessions.metadata,
        visibility: projectSessions.visibility,
        createdBy: projectSessions.createdBy,
      })
      .from(projectSessions)
      .where(and(eq(projectSessions.sessionId, input.sessionId), eq(projectSessions.accountId, input.accountId)))
      .limit(1);
    if (!session) return null;
    const metadata = (session.metadata ?? {}) as Record<string, unknown>;
    const parentId = typeof metadata.spawned_by_session === 'string' ? metadata.spawned_by_session : null;
    const [membership, parent] = await Promise.all([
      membershipRow(input.accountId, input.userId),
      parentId
        ? db
            .select({ onBehalfOfUserId: accountTokens.onBehalfOfUserId })
            .from(accountTokens)
            .where(
              and(
                eq(accountTokens.sessionId, parentId),
                eq(accountTokens.accountId, input.accountId),
                eq(accountTokens.status, 'active'),
                isNull(accountTokens.revokedAt),
              ),
            )
            .limit(1)
        : Promise.resolve([]),
    ]);
    return decideSessionOnBehalfOf({
      userId: input.userId,
      origin: session.origin,
      metadata,
      visibility: session.visibility,
      createdBy: session.createdBy,
      isAccountMember: membership.length > 0,
      parentOnBehalfOf: parentId ? (parent[0] ? (parent[0].onBehalfOfUserId ?? null) : undefined) : undefined,
      slackRequiresUserIdentity: config.SLACK_REQUIRE_USER_IDENTITY !== false,
      teamsRequiresUserIdentity: config.TEAMS_REQUIRE_USER_IDENTITY !== false,
    });
  } catch (err) {
    console.warn('[on-behalf-of] mint resolution failed; minting without a human', {
      sessionId: input.sessionId,
      error: errorMessage(err),
    });
    return null;
  }
}

/**
 * Someone other than the session's `on_behalf_of` human prompted session
 * `sessionId`. When the session's token acts on behalf of a DIFFERENT human —
 * or of any human, when `prompterUserId` is null (a trigger or an unlinked
 * channel sender) — clear it on every live token of the session and stamp the
 * session so a re-mint never restores it. Returns true when it cleared a
 * value. Idempotent.
 */
export async function clearSessionOnBehalfOfForPrompt(input: {
  accountId: string;
  sessionId: string;
  prompterUserId: string | null;
}): Promise<boolean> {
  const cleared = await db
    .update(accountTokens)
    .set({ onBehalfOfUserId: null })
    .where(
      and(
        eq(accountTokens.sessionId, input.sessionId),
        eq(accountTokens.accountId, input.accountId),
        isNotNull(accountTokens.onBehalfOfUserId),
        input.prompterUserId === null
          ? undefined
          : ne(accountTokens.onBehalfOfUserId, input.prompterUserId),
      ),
    )
    .returning({ tokenId: accountTokens.tokenId });
  if (cleared.length === 0) return false;
  await db
    .update(projectSessions)
    .set({
      metadata: sql`coalesce(${projectSessions.metadata}, '{}'::jsonb) || jsonb_build_object(${ON_BEHALF_OF_CLEARED_KEY}::text, now()::text)`,
    })
    .where(eq(projectSessions.sessionId, input.sessionId));
  return true;
}

/**
 * `prompterUserId` started a turn in session `sessionId`. From this turn on,
 * the session token acts as them:
 *
 *   - a member of the account: `user_id` (authorization, LLM usage and member
 *     budgets, audit) becomes the prompter. `on_behalf_of` (personal resources)
 *     becomes the prompter too, and the cleared stamp is removed so a re-mint
 *     follows them — except in a PRIVATE session the prompter did not create.
 *     There `on_behalf_of` is cleared and stamped: an admin (through
 *     oversight) or a Slack thread participant may prompt someone's private
 *     session, but neither their own mailbox, Drive, secrets, keys and screen
 *     history (which would land in a transcript the creator owns) nor the
 *     creator's (which they would then drive) belong in that turn;
 *   - anyone else (a service account, an API-key caller): `on_behalf_of` is
 *     cleared and stamped, `user_id` is kept — the same result as
 *     `clearSessionOnBehalfOfForPrompt`.
 *
 * A prompter who is not the session's `created_by` (another member, an admin
 * through oversight, a Slack thread participant, a service account or an
 * API-key caller) sets the session's reach mark (drives/session-reach.ts): the
 * session never mounts its creator's personal folders again, and its box
 * loses them before this returns. The creator's own turn marks nothing.
 *
 * One statement: the token UPDATE, then one UPDATE of the session row that
 * writes the stamp and the mark, so they land together and the prompt waits
 * for one round trip, not two. It writes nothing when the token already acts as the
 * prompter, which is every turn but the first after a change of hands.
 * A token whose user changed, or a session this turn marked, also re-plans the
 * session's box before this returns (`followTurnIdentity`). Returns true when
 * it changed a token.
 */
export async function bindSessionTurnIdentity(input: {
  accountId: string;
  sessionId: string;
  prompterUserId: string;
}): Promise<boolean> {
  const prompter = sql`${input.prompterUserId}::uuid`;
  const member = membershipExistsSql(prompter, input.accountId);
  // The turn's `on_behalf_of`: the prompter, unless they are not a member, or
  // the session is private and not theirs. A session row that is missing
  // answers no row, which reads as null: fail closed.
  const onBehalfOf = sql`(
    select case
      when not ${member} then null
      when s.visibility <> 'private' or s.created_by = ${prompter} then ${prompter}
      else null end
      from kortix.project_sessions s
     where s.session_id = ${input.sessionId}
  )`;
  // `locked` locks the tokens this turn rewrites and reads them as they are
  // when the lock is held: a bind of another turn that committed after this
  // statement began is in that read, so `user_changed` compares the user this
  // update replaces, not an older one. A turn that rewrites nothing locks
  // nothing.
  const rows = await db.execute<{ token_id: string | null; user_changed: boolean; reached: boolean; project_id: string | null }>(sql`
    with target as (select ${onBehalfOf} as on_behalf_of),
    locked as (
      select t.token_id, t.user_id from kortix.account_tokens t
       where t.session_id = ${input.sessionId}
         and t.account_id = ${input.accountId}
         and t.status = 'active'
         and t.revoked_at is null
         and ((${member} and t.user_id is distinct from ${prompter})
              or t.on_behalf_of_user_id is distinct from (select on_behalf_of from target))
       order by t.token_id
         for update of t
    ),
    changed as (
      update kortix.account_tokens t
         set user_id = case when ${member} then ${prompter} else t.user_id end,
             on_behalf_of_user_id = (select on_behalf_of from target)
        from locked l
       where t.token_id = l.token_id
         and t.status = 'active'
         and t.revoked_at is null
         and ((${member} and t.user_id is distinct from ${prompter})
              or t.on_behalf_of_user_id is distinct from (select on_behalf_of from target))
      returning t.token_id, t.user_id, l.user_id as old_user_id
    ),
    -- Before any update of this statement: whether this turn sets the mark.
    marks as (
      select ${turnMarksSql('s', prompter)} as marks
        from kortix.project_sessions s
       where s.session_id = ${input.sessionId}
    ),
    -- One UPDATE of the session row: the on_behalf_of stamp and the reach
    -- mark. Two data-modifying CTEs on one row would apply only one of them.
    session as (
      update kortix.project_sessions s
         set metadata = case
               when not exists (select 1 from changed) then s.metadata
               when (select on_behalf_of from target) is not null
               then coalesce(s.metadata, '{}'::jsonb) - ${ON_BEHALF_OF_CLEARED_KEY}::text
               else coalesce(s.metadata, '{}'::jsonb) || jsonb_build_object(${ON_BEHALF_OF_CLEARED_KEY}::text, now()::text) end,
             reached_by_others_at = case when (select marks from marks) then coalesce(s.reached_by_others_at, now()) else s.reached_by_others_at end
       where s.session_id = ${input.sessionId}
         and (exists (select 1 from changed) or (select marks from marks))
      returning s.project_id, (select marks from marks) as reached
    )
    select c.token_id, c.user_id is distinct from c.old_user_id as user_changed, false as reached,
           (select project_id from kortix.project_sessions where session_id = ${input.sessionId}) as project_id
      from changed c
    union all
    select null, false, true, r.project_id from session r where r.reached
  `);
  const tokens = rows.filter((row) => !row.reached);
  // Only the token's user is an input of the box's level: a change of
  // `on_behalf_of` alone re-plans nothing. A session this turn marks loses its
  // creator's personal folders before the turn reaches its box.
  const follow = tokens.find((row) => row.user_changed) ?? rows.find((row) => row.reached);
  if (follow) await followTurnIdentity(input.sessionId, follow.project_id);
  return tokens.length > 0;
}

/**
 * The reach mark of a turn (drives/session-reach.ts): an UPDATE that marks
 * session `sessionId` when the turn's author is not its creator, and returns
 * its project id when it set the mark now. `author`: the person the turn runs
 * for, or null for a sender that is no person (a trigger fire, an email,
 * Telegram, Discord or phone sender, an unlinked Slack or Teams sender).
 * `viaSessionId`: the session whose agent wrote the turn (a peer message); a
 * session another person reached, or reaches now, marks the session it writes
 * to whoever the author is.
 */
function markReachedByTurnSql(sessionId: string, author: SQL | null, viaSessionId: string | null = null): SQL {
  const via = viaSessionId === null
    ? sql`false`
    : sql`exists (select 1 from kortix.project_sessions s
                   where s.session_id = ${viaSessionId}
                     and (s.reached_by_others_at is not null or s.visibility <> 'private' or ${REACHED_BY_OTHERS}))`;
  return sql`
    update kortix.project_sessions n
       set reached_by_others_at = now()
     where n.session_id = ${sessionId}
       and (${turnMarksSql('n', author)} or (n.reached_by_others_at is null and ${via}))
    returning n.project_id`;
}

/**
 * SQL over a session row aliased `alias`: a turn for `author` (null: no
 * person) sets the reach mark now. The row has none yet, and `author` is not
 * its creator.
 */
function turnMarksSql(alias: 'n' | 's', author: SQL | null): SQL {
  const row = sql.raw(alias);
  return sql`(${row}.reached_by_others_at is null and ${author === null ? sql`true` : sql`${row}.created_by is distinct from ${author}`})`;
}

/**
 * A turn that no person starts reaches session `sessionId` (`author` null: a
 * trigger fire other than the session agent's own reminder, an email,
 * Telegram, Discord or phone sender, an unlinked Slack or Teams sender), or
 * another session (`viaSessionId`) writes to it for `author` (a peer message).
 * When `author` is not the session's creator, or the writing session is
 * reached by another person, the session carries the reach mark from now on
 * and its box loses the creator's personal folders before the turn. The
 * person turns of the prompt routes mark in `bindSessionTurnIdentity`.
 * Returns true when it set the mark now.
 */
export async function markSessionReachedByTurn(input: { sessionId: string; author: string | null; viaSessionId?: string | null }): Promise<boolean> {
  const rows = await db.execute<{ project_id: string | null }>(
    markReachedByTurnSql(input.sessionId, input.author === null ? null : sql`${input.author}::uuid`, input.viaSessionId ?? null),
  );
  const marked = rows[0];
  if (marked) await followTurnIdentity(input.sessionId, marked.project_id);
  return !!marked;
}

/**
 * The session's box follows the person its tokens act as now, both ways. A
 * session the turn marked loses its creator's personal folders first
 * (`dropPersonalFoldersOfReachedSession`), then the box follows the token's
 * user (`followRepositoryAccess`, drives/service.ts). The token's user decides the
 * level at which the box mounts the project folder `/Project`
 * (drives/project-folder.ts): a turn handed to a person who may land less
 * finds `/Project` read-only or gone, and a turn handed back finds it as a new
 * box would mount it. Both callers wait for the bind, so no turn starts while
 * the box holds `/Project` above the new person's level. With `config_volume`
 * off or no project folder made: one read of the project row. Never throws: a
 * box that is not brought in line is recorded for the drive worker to retry
 * (`enforceDriveMounts`); a failed read is logged.
 */
async function followTurnIdentity(sessionId: string, projectId: string | null): Promise<void> {
  if (!projectId) return;
  try {
    // Loaded here: the drive service must not load with the session lifecycle modules.
    const { dropPersonalFoldersOfReachedSession, followRepositoryAccess } = await import('../../drives/service');
    await dropPersonalFoldersOfReachedSession(sessionId);
    await followRepositoryAccess(sessionId, projectId);
  } catch (error) {
    logger.error('[on-behalf-of] the session box did not follow the turn identity; its next mount pass brings it in line', {
      session_id: sessionId,
      project_id: projectId,
      error: errorMessage(error),
    });
  }
}
