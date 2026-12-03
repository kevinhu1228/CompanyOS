/**
 * Bots: `/v1/projects/:projectId/bots/*` (project flag `kortix_bot`).
 *
 * A Bot is the point of contact. People chat with a Bot; nobody chats with an
 * Agent directly. A Bot runs on an Agent (`agent_name`, null = the project
 * default), keeps memory, and does work by starting child sessions that report
 * results back to it.
 *
 * D1. One chat per Bot (`BotChat`). Under the hood the chat is one current
 *   session at a time; the API replaces it when the session can no longer
 *   continue (`generation` + 1) and keeps the older ones
 *   (`previous_session_ids`). There is no other conversation entity.
 * D2. Private by default, shareable. `visibility: 'private'` (default) means
 *   the owner and the invited members (`BotMember`: people or groups) use the
 *   Bot; `'workspace'` means every workspace member does. Everyone who uses
 *   the Bot posts in the same chat, and the Bot replies to every message.
 * D5. Memory has two layers: the shared `bot:<id>` and the caller's personal
 *   `bot:<id>:me` (`BOT_MEMORY_LAYER_KEY_RE`).
 * - Shared work happens in Channels (code name: space). A Bot joins a Channel
 *   as a member (`BotChannel`); every member of the Channel sees that work.
 * - `configure` (edit instructions, agent, channels, members, archive)
 *   belongs to the owner and to workspace admins. `share` (change visibility)
 *   is the same set.
 * - Admins configure a Bot; they read its chat only as a member (or through
 *   account session oversight).
 *
 * Errors: `404 bot_not_found` (missing, archived for a non-configurer, or not
 * visible to the caller), `403 bot_forbidden` (visible but the action needs a
 * right the caller lacks), `400 bot_invalid`. With the flag off every route
 * answers like any flag-gated route (`requireFeatureFlag`).
 */
import { z } from 'zod';

export const BOT_LIMITS = {
  name_chars: 80,
  description_chars: 500,
  instructions_chars: 20_000,
  inbox_title_chars: 200,
  inbox_body_chars: 10_000,
  inbox_options_max: 6,
  list_max: 200,
  /** Most connector slugs in `blocked_connectors`. */
  blocked_connectors_max: 128,
  /** Most member grants (`BotMember`) on one Bot. */
  members_max: 100,
  /** Most older sessions listed in `BotChat.previous_session_ids`. */
  previous_sessions_max: 20,
} as const;

/**
 * The memory layer key of a Bot (`/v1/projects/:id/memory/layers/:key/*`).
 * `bot`: `bot:<bot_id>`, the Bot-wide memory everyone who uses the Bot reads;
 * only people who can configure the Bot write it. `mine`: `bot:<bot_id>:me`,
 * the caller's private memory with the Bot; only the caller reads and writes it.
 * Clients read the keys from `Bot.memory_layer_keys` and never build them.
 */
export const BOT_MEMORY_LAYER_KEY_RE = /^bot:([0-9a-f-]{36})(:me)?$/i;

export function botMemoryLayerKey(botId: string, scope: 'bot' | 'mine'): string {
  return scope === 'bot' ? `bot:${botId}` : `bot:${botId}:me`;
}

export const BotVisibilitySchema = z.enum(['private', 'workspace']);
export type BotVisibility = z.infer<typeof BotVisibilitySchema>;

/**
 * What the Bot is doing right now, derived from its runs and inbox:
 * - `idle`: no run in progress, nothing open in the inbox;
 * - `working`: at least one run in progress;
 * - `waiting`: an inbox item waits for a person;
 * - `archived`: the Bot is archived.
 */
export const BotStatusSchema = z.enum(['idle', 'working', 'waiting', 'archived']);
export type BotStatus = z.infer<typeof BotStatusSchema>;

/** The caller's rights on one Bot. */
export const BotAccessSchema = z.object({
  use: z.boolean(),
  configure: z.boolean(),
  share: z.boolean(),
});
export type BotAccess = z.infer<typeof BotAccessSchema>;

export const BotSchema = z.object({
  bot_id: z.string(),
  project_id: z.string(),
  name: z.string(),
  description: z.string(),
  /** Standing instructions a person wrote. The Bot's own learned memory lives in Drive (`memory_paths`). */
  instructions: z.string(),
  /** The Agent this Bot runs on; null = the project default agent. */
  agent_name: z.string().nullable(),
  owner_user_id: z.string(),
  visibility: BotVisibilitySchema,
  status: BotStatusSchema,
  /** Drive folders. `bot`: shared with everyone who can use the Bot. `mine`: private to the caller. */
  memory_paths: z.object({ bot: z.string(), mine: z.string() }),
  /** The memory layer keys of the same two folders, for the memory routes (`botMemoryLayerKey`). */
  memory_layer_keys: z.object({ bot: z.string(), mine: z.string() }),
  /**
   * Connector slugs the Bot's sessions may not use. Empty: every connector its
   * agent may use. A change applies to the Bot's open chats and to every
   * session it starts after the change; the agent's own grant never changes.
   */
  blocked_connectors: z.array(z.string()),
  /** Open inbox items the caller can see. */
  open_inbox_count: z.number().int().nonnegative(),
  access: BotAccessSchema,
  created_at: z.string(),
  updated_at: z.string(),
  archived_at: z.string().nullable(),
});
export type Bot = z.infer<typeof BotSchema>;

export const BotListResponseSchema = z.object({ bots: z.array(BotSchema) });
export type BotListResponse = z.infer<typeof BotListResponseSchema>;

export const BotCreateInputSchema = z.object({
  name: z.string().trim().min(1).max(BOT_LIMITS.name_chars),
  description: z.string().max(BOT_LIMITS.description_chars).optional(),
  instructions: z.string().max(BOT_LIMITS.instructions_chars).optional(),
  agent_name: z.string().min(1).nullable().optional(),
  visibility: BotVisibilitySchema.optional(),
});
export type BotCreateInput = z.infer<typeof BotCreateInputSchema>;

const ConnectorSlugSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,127}$/, 'a connector slug');

export const BotUpdateInputSchema = BotCreateInputSchema.partial().extend({
  /** The full new list (replaces the old one). Needs `configure`. */
  blocked_connectors: z.array(ConnectorSlugSchema).max(BOT_LIMITS.blocked_connectors_max).optional(),
});
export type BotUpdateInput = z.infer<typeof BotUpdateInputSchema>;

/**
 * The Bot's one chat, shared by everyone who uses the Bot (D1).
 * `POST .../bots/:botId/chat` gets or creates it and returns the session to
 * open with `useSession`.
 */
export const BotChatSchema = z.object({
  bot_id: z.string(),
  /** The current session. */
  session_id: z.string(),
  /** Starts at 1; +1 each time the API replaces a session that can no longer continue. */
  generation: z.number().int().positive(),
  /** The chat's older sessions, newest first, at most `BOT_LIMITS.previous_sessions_max`; read-only history. */
  previous_session_ids: z.array(z.string()),
  /** People in the chat: 1 (the owner) + the member grants (a group counts once); for `workspace`, the workspace's member count. */
  member_count: z.number().int().nonnegative(),
});
export type BotChat = z.infer<typeof BotChatSchema>;

/**
 * One grant to use a private Bot: a person (`member`, a user id) or an IAM
 * group (`group`, a group id). Owner and admins manage grants (`share`).
 */
export const BotMemberSchema = z.object({
  principal_type: z.enum(['member', 'group']),
  principal_id: z.string(),
  added_by_user_id: z.string(),
  created_at: z.string(),
});
export type BotMember = z.infer<typeof BotMemberSchema>;

export const BotMemberListResponseSchema = z.object({ members: z.array(BotMemberSchema) });
export type BotMemberListResponse = z.infer<typeof BotMemberListResponseSchema>;

export const BotRunTriggerSchema = z.enum(['chat', 'channel', 'child', 'schedule']);
export type BotRunTrigger = z.infer<typeof BotRunTriggerSchema>;

export const BotRunStatusSchema = z.enum(['running', 'done', 'failed']);
export type BotRunStatus = z.infer<typeof BotRunStatusSchema>;

/** One run = one session the Bot owns. The audit trail: who asked, what started it, where. */
export const BotRunSchema = z.object({
  run_id: z.string(),
  bot_id: z.string(),
  session_id: z.string(),
  parent_session_id: z.string().nullable(),
  trigger: BotRunTriggerSchema,
  /** The person whose request started the run; null for a schedule. */
  requested_by_user_id: z.string().nullable(),
  /** Channel the run belongs to; null for a private chat. */
  space_id: z.string().nullable(),
  title: z.string(),
  status: BotRunStatusSchema,
  created_at: z.string(),
  finished_at: z.string().nullable(),
});
export type BotRun = z.infer<typeof BotRunSchema>;

export const BotRunListResponseSchema = z.object({ runs: z.array(BotRunSchema) });
export type BotRunListResponse = z.infer<typeof BotRunListResponseSchema>;

/**
 * "Needs you": what the Bot asks a person to do.
 * - `decision`: pick one of `options`; `recommended` is the Bot's pick;
 * - `review`: look at a result (a PR, a file, a link) and accept or reject it;
 * - `permission`: allow an action the Bot may not take on its own;
 * - `report`: an FYI; resolving it only marks it read.
 */
export const BotInboxKindSchema = z.enum(['decision', 'review', 'permission', 'report']);
export type BotInboxKind = z.infer<typeof BotInboxKindSchema>;

export const BotInboxStatusSchema = z.enum(['open', 'resolved']);
export type BotInboxStatus = z.infer<typeof BotInboxStatusSchema>;

export const BotInboxItemSchema = z.object({
  item_id: z.string(),
  bot_id: z.string(),
  kind: BotInboxKindSchema,
  title: z.string(),
  body: z.string(),
  options: z.array(z.string()),
  recommended: z.string().nullable(),
  /** A link to the result under review (PR, file path, URL); null when none. */
  link: z.string().nullable(),
  /** The session that raised it; the answer goes back there. */
  session_id: z.string(),
  /** The person the item is for; null = anyone with `use` on the Bot (channel work). */
  for_user_id: z.string().nullable(),
  space_id: z.string().nullable(),
  status: BotInboxStatusSchema,
  answer: z.string().nullable(),
  answered_by_user_id: z.string().nullable(),
  created_at: z.string(),
  resolved_at: z.string().nullable(),
});
export type BotInboxItem = z.infer<typeof BotInboxItemSchema>;

export const BotInboxListResponseSchema = z.object({ items: z.array(BotInboxItemSchema) });
export type BotInboxListResponse = z.infer<typeof BotInboxListResponseSchema>;

/** Raised by a Bot session (agent session credential only). */
export const BotInboxCreateInputSchema = z.object({
  kind: BotInboxKindSchema,
  title: z.string().trim().min(1).max(BOT_LIMITS.inbox_title_chars),
  body: z.string().max(BOT_LIMITS.inbox_body_chars).optional(),
  options: z.array(z.string().min(1)).max(BOT_LIMITS.inbox_options_max).optional(),
  recommended: z.string().nullable().optional(),
  link: z.string().nullable().optional(),
});
export type BotInboxCreateInput = z.infer<typeof BotInboxCreateInputSchema>;

/** A person answers. The answer is delivered to `session_id` as a message. */
export const BotInboxResolveInputSchema = z.object({
  answer: z.string().max(BOT_LIMITS.inbox_body_chars).optional(),
});
export type BotInboxResolveInput = z.infer<typeof BotInboxResolveInputSchema>;

/** A Bot's membership in a Channel (space). */
export const BotChannelSchema = z.object({
  bot_id: z.string(),
  space_id: z.string(),
  added_by_user_id: z.string(),
  created_at: z.string(),
});
export type BotChannel = z.infer<typeof BotChannelSchema>;

export const BotChannelListResponseSchema = z.object({ channels: z.array(BotChannelSchema) });
export type BotChannelListResponse = z.infer<typeof BotChannelListResponseSchema>;

/**
 * Routes (all under `/v1/projects/:projectId`):
 * - `GET    /bots`                               → BotListResponse (Bots the caller can use; `?archived=1` adds archived ones the caller can configure)
 * - `POST   /bots`                               → Bot (201)
 * - `GET    /bots/:botId`                        → Bot
 * - `PATCH  /bots/:botId`                        → Bot (configure; `visibility` needs share)
 * - `POST   /bots/:botId/archive`                → Bot (configure)
 * - `POST   /bots/:botId/unarchive`              → Bot (configure)
 * - `POST   /bots/:botId/chat`                   → BotChat (use)
 * - `GET    /bots/:botId/runs`                   → BotRunListResponse (use: own + channel runs; configure: all)
 * - `GET    /bots/:botId/inbox`                  → BotInboxListResponse (`?status=open|resolved`)
 * - `POST   /bots/:botId/inbox`                  → BotInboxItem (201; the Bot's own session only)
 * - `POST   /bots/:botId/inbox/:itemId/resolve`  → BotInboxItem
 * - `GET    /bots/:botId/channels`               → BotChannelListResponse
 * - `PUT    /bots/:botId/channels/:spaceId`      → BotChannel (configure + member of the channel)
 * - `DELETE /bots/:botId/channels/:spaceId`      → 204 (configure)
 * - `GET    /bots/:botId/members`                → BotMemberListResponse (use or share)
 * - `PUT    /bots/:botId/members/:principalType/:principalId`    → BotMember (share; idempotent)
 * - `DELETE /bots/:botId/members/:principalType/:principalId`    → 204 (share, or the member themselves)
 */
export const BOT_ROUTES = {
  list: '/bots',
  create: '/bots',
  get: '/bots/:botId',
  update: '/bots/:botId',
  archive: '/bots/:botId/archive',
  unarchive: '/bots/:botId/unarchive',
  chat: '/bots/:botId/chat',
  runs: '/bots/:botId/runs',
  inbox: '/bots/:botId/inbox',
  inboxResolve: '/bots/:botId/inbox/:itemId/resolve',
  channels: '/bots/:botId/channels',
  channel: '/bots/:botId/channels/:spaceId',
  members: '/bots/:botId/members',
  member: '/bots/:botId/members/:principalType/:principalId',
} as const;
