/**
 * Bots: `/v1/workspaces/:workspaceId/bots/*`, legacy `/v1/projects/:workspaceId/bots/*` (project flag `kortix_bot`).
 *
 * The routes build a `BotActor` from the credential and hand plain values to
 * `projects/lib/bots/service.ts`, which owns every rule. A session-bound
 * credential carries its session (`sessionId`): only that kind may raise an
 * inbox item, and only for the Bot whose session it is.
 *
 * Wire contract and access rules: @kortix/api-contract bots.ts. Errors:
 * `404 bot_not_found`, `403 bot_forbidden`, `400 bot_invalid`, body
 * `{ error, code }`. Flag off: `403 feature_disabled`.
 */
import { createRoute, z } from '@hono/zod-openapi';
import {
  BotChannelListResponseSchema,
  BotChannelSchema,
  BotChatSchema,
  BotCreateInputSchema,
  BotInboxCreateInputSchema,
  BotInboxItemSchema,
  BotInboxListResponseSchema,
  BotInboxResolveInputSchema,
  BotListResponseSchema,
  BotMemberListResponseSchema,
  BotMemberSchema,
  BotRunListResponseSchema,
  BotSchema,
  BotUpdateInputSchema,
} from '@kortix/api-contract';
import type { Context } from 'hono';
import { requireFeatureFlag } from '../../feature-flags/gate';
import { PROJECT_ACTIONS } from '../../iam';
import { callerKortixSessionId } from '../../middleware/caller-session';
import { isProjectSessionPrincipal } from '../../iam/agent-scope';
import { auth, errors, json, lenientBody } from '../../openapi';
import { workspaceIdParam } from '../../shared/route-params';
import type { AppEnv } from '../../types';
import { loadProjectForUser, projectCapabilityAllowed } from '../lib/access';
import { projectsApp } from '../lib/app';
import type { ProjectRow } from '../lib/serializers';
import { botActorGroupIds } from '../lib/bots/members';
import * as bots from '../lib/bots/service';

type BotContextC = Context<AppEnv>;

const projectParams = z.object({ workspaceId: z.string() });
const botParams = projectParams.extend({ botId: z.string() });
const itemParams = botParams.extend({ itemId: z.string() });
const channelParams = botParams.extend({ spaceId: z.string() });
const memberParams = botParams.extend({ principalType: z.enum(['member', 'group']), principalId: z.string() });
const BOT_ERRORS = errors(400, 403, 404);

interface Scope {
  project: ProjectRow;
  actor: bots.BotActor;
}

/** The project, the flag, and who calls. A Response when the request ends here. */
async function scopeOf(c: BotContextC): Promise<Scope | Response> {
  const projectId = workspaceIdParam(c) ?? '';
  const loaded = await loadProjectForUser(c, projectId, 'session');
  if (!loaded) return c.json({ error: 'Not found', code: 'bot_not_found' }, 404);
  const gate = requireFeatureFlag(c, loaded.row.metadata, 'kortix_bot');
  if (gate) return gate;
  const bound = callerKortixSessionId(c);
  const sessionId = isProjectSessionPrincipal(c) && bound ? bound : null;
  const [isAdmin, groupIds] = await Promise.all([
    projectCapabilityAllowed(c, loaded.userId, loaded.row.accountId, loaded.row.projectId, PROJECT_ACTIONS.PROJECT_WRITE),
    botActorGroupIds(loaded.userId, loaded.row.accountId),
  ]);
  return { project: loaded.row, actor: { userId: loaded.userId, isAdmin, groupIds, sessionId, sessionBound: bound !== null } };
}

async function parseBody<T>(c: BotContextC, schema: z.ZodType<T>): Promise<T | Response> {
  const raw = await c.req.json().catch(() => null);
  const parsed = schema.safeParse(raw ?? {});
  if (parsed.success) return parsed.data;
  const issues = parsed.error.issues.slice(0, 20).map((i) => `${i.path.join('.') || 'body'}: ${i.message}`);
  return c.json({ error: `The request body is invalid. ${issues.join('; ')}`, code: 'bot_invalid' }, 400);
}

function failure(c: BotContextC, error: unknown): Response {
  if (error instanceof bots.BotError) return c.json({ error: error.message, code: error.code }, error.status);
  if (error instanceof bots.BotChatCreateError) return c.json(error.body, error.status as 503);
  throw error;
}

/**
 * Mount a handler: scope, then `fn`, with a `BotError` answered as its body.
 * The route's typed-response check cannot follow a shared helper's Response,
 * so it is skipped here (as in routes/goals.ts).
 */
function handler(fn: (c: BotContextC, scope: Scope) => Promise<Response>): never {
  return (async (c: BotContextC) => {
    const scope = await scopeOf(c);
    if (scope instanceof Response) return scope;
    try {
      return await fn(c, scope);
    } catch (error) {
      return failure(c, error);
    }
  }) as never;
}

const param = (c: BotContextC, name: string) => c.req.param(name) ?? '';

export function registerBotRoutes(): void {
  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/bots',
      tags: ['bots'],
      summary: 'List the Bots the caller can use',
      description: 'Bots the caller can use, oldest first. `?archived=1` adds the archived Bots the caller can configure. Flag `kortix_bot`.',
      ...auth,
      request: { params: projectParams, query: z.object({ archived: z.string().optional() }) },
      responses: { 200: json(BotListResponseSchema, 'The Bots'), ...BOT_ERRORS },
    }),
    handler(async (c, scope) => {
      const archived = ['1', 'true'].includes(c.req.query('archived') ?? '');
      return c.json({ bots: await bots.listBots(scope.project, scope.actor, { archived }) }, 200);
    }),
  );

  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/bots',
      tags: ['bots'],
      summary: 'Create a Bot',
      description: 'The caller owns the new Bot. `agent_name` must be an agent of the workspace (null = the project default). `visibility` defaults to `private`. Flag `kortix_bot`.',
      ...auth,
      request: { params: projectParams, body: { content: { 'application/json': { schema: lenientBody(BotCreateInputSchema.shape) } } } },
      responses: { 201: json(BotSchema, 'The Bot'), ...BOT_ERRORS },
    }),
    handler(async (c, scope) => {
      const body = await parseBody(c, BotCreateInputSchema);
      if (body instanceof Response) return body;
      return c.json(await bots.createBot(scope.project, scope.actor, body), 201);
    }),
  );

  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/bots/{botId}',
      tags: ['bots'],
      summary: 'Read one Bot',
      description: 'The Bot with the caller\'s rights (`access`), its status and memory folders. Flag `kortix_bot`.',
      ...auth,
      request: { params: botParams },
      responses: { 200: json(BotSchema, 'The Bot'), ...BOT_ERRORS },
    }),
    handler(async (c, scope) => c.json(await bots.getBot(scope.project, scope.actor, param(c, 'botId')), 200)),
  );

  projectsApp.openapi(
    createRoute({
      method: 'patch',
      path: '/{workspaceId}/bots/{botId}',
      tags: ['bots'],
      summary: 'Change a Bot',
      description: 'Needs `configure` (the owner or a workspace admin); a `visibility` change needs `share`. Flag `kortix_bot`.',
      ...auth,
      request: { params: botParams, body: { content: { 'application/json': { schema: lenientBody(BotUpdateInputSchema.shape) } } } },
      responses: { 200: json(BotSchema, 'The Bot'), ...BOT_ERRORS },
    }),
    handler(async (c, scope) => {
      const body = await parseBody(c, BotUpdateInputSchema);
      if (body instanceof Response) return body;
      return c.json(await bots.updateBot(scope.project, scope.actor, param(c, 'botId'), body), 200);
    }),
  );

  for (const [verb, archived] of [['archive', true], ['unarchive', false]] as const) {
    projectsApp.openapi(
      createRoute({
        method: 'post',
        path: `/{workspaceId}/bots/{botId}/${verb}`,
        tags: ['bots'],
        summary: archived ? 'Archive a Bot' : 'Unarchive a Bot',
        description: `Needs \`configure\`. ${archived ? 'An archived Bot takes no chat and raises no inbox item; only people who can configure it see it.' : 'The Bot takes chats again.'} Idempotent. Flag \`kortix_bot\`.`,
        ...auth,
        request: { params: botParams },
        responses: { 200: json(BotSchema, 'The Bot'), ...BOT_ERRORS },
      }),
      handler(async (c, scope) => c.json(await bots.setBotArchived(scope.project, scope.actor, param(c, 'botId'), archived), 200)),
    );
  }

  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/bots/{botId}/chat',
      tags: ['bots'],
      summary: 'Get or create the Bot\'s chat',
      description:
        'Needs `use`. Returns the one chat everyone who uses the Bot shares, and the session it continues, created on the first call. A session that is ' +
        'gone, failed, runs an old Bot prompt or no longer fits a full restore is replaced (`generation` + 1); older sessions are in ' +
        '`previous_session_ids`. When the session cannot be created, the create error\'s status and body pass through. Flag `kortix_bot`.',
      ...auth,
      request: { params: botParams },
      responses: { 200: json(BotChatSchema, 'The chat'), ...BOT_ERRORS, ...errors(503) },
    }),
    handler(async (c, scope) => c.json(await bots.ensureBotChat(scope.project, scope.actor, param(c, 'botId')), 200)),
  );

  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/bots/{botId}/runs',
      tags: ['bots'],
      summary: 'List a Bot\'s runs',
      description: 'Newest first. `configure`: every run. Otherwise the caller\'s own runs and the runs of channels the caller sees. Flag `kortix_bot`.',
      ...auth,
      request: { params: botParams },
      responses: { 200: json(BotRunListResponseSchema, 'The runs'), ...BOT_ERRORS },
    }),
    handler(async (c, scope) => c.json({ runs: await bots.listBotRuns(scope.project, scope.actor, param(c, 'botId')) }, 200)),
  );

  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/bots/{botId}/inbox',
      tags: ['bots'],
      summary: 'List a Bot\'s inbox',
      description: 'Newest first: the items for the caller and the items for anyone who can use the Bot. `?status=open|resolved` filters. Flag `kortix_bot`.',
      ...auth,
      request: { params: botParams, query: z.object({ status: z.enum(['open', 'resolved']).optional() }) },
      responses: { 200: json(BotInboxListResponseSchema, 'The items'), ...BOT_ERRORS },
    }),
    handler(async (c, scope) => {
      const raw = c.req.query('status');
      if (raw !== undefined && raw !== 'open' && raw !== 'resolved') return c.json({ error: '`status` is open or resolved.', code: 'bot_invalid' }, 400);
      return c.json({ items: await bots.listBotInbox(scope.project, scope.actor, param(c, 'botId'), raw) }, 200);
    }),
  );

  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/bots/{botId}/inbox',
      tags: ['bots'],
      summary: 'Raise an inbox item',
      description:
        'Only the Bot\'s own session (a session credential whose session is a run of this Bot or the chat\'s current session). A chat or channel item is for ' +
        'anyone who can use the Bot; a child run\'s item is for the person who asked for it. A `decision` needs two or more `options`. Flag `kortix_bot`.',
      ...auth,
      request: { params: botParams, body: { content: { 'application/json': { schema: lenientBody(BotInboxCreateInputSchema.shape) } } } },
      responses: { 201: json(BotInboxItemSchema, 'The item'), ...BOT_ERRORS },
    }),
    handler(async (c, scope) => {
      const body = await parseBody(c, BotInboxCreateInputSchema);
      if (body instanceof Response) return body;
      return c.json(await bots.createBotInboxItem(scope.project, scope.actor, param(c, 'botId'), body), 201);
    }),
  );

  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/bots/{botId}/inbox/{itemId}/resolve',
      tags: ['bots'],
      summary: 'Answer an inbox item',
      description:
        'The answer reaches the session that raised the item as the message "Inbox answer for <title>: <answer>". A `decision` needs an answer. ' +
        'An item already resolved is returned unchanged. Flag `kortix_bot`.',
      ...auth,
      request: { params: itemParams, body: { content: { 'application/json': { schema: lenientBody(BotInboxResolveInputSchema.shape) } } } },
      responses: { 200: json(BotInboxItemSchema, 'The item'), ...BOT_ERRORS },
    }),
    handler(async (c, scope) => {
      const body = await parseBody(c, BotInboxResolveInputSchema);
      if (body instanceof Response) return body;
      return c.json(await bots.resolveBotInboxItem(scope.project, scope.actor, param(c, 'botId'), param(c, 'itemId'), body.answer), 200);
    }),
  );

  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/bots/{botId}/channels',
      tags: ['bots'],
      summary: 'List a Bot\'s channels',
      description: 'The channels the Bot is a member of that the caller sees. Flag `kortix_bot`.',
      ...auth,
      request: { params: botParams },
      responses: { 200: json(BotChannelListResponseSchema, 'The channels'), ...BOT_ERRORS },
    }),
    handler(async (c, scope) => c.json({ channels: await bots.listBotChannels(scope.project, scope.actor, param(c, 'botId')) }, 200)),
  );

  projectsApp.openapi(
    createRoute({
      method: 'put',
      path: '/{workspaceId}/bots/{botId}/channels/{spaceId}',
      tags: ['bots'],
      summary: 'Add a Bot to a channel',
      description: 'Needs `configure`, and the caller sees the channel (a member of a private one). A DM is not a channel: `400`. Idempotent. Flag `kortix_bot`.',
      ...auth,
      request: { params: channelParams },
      responses: { 200: json(BotChannelSchema, 'The membership'), ...BOT_ERRORS },
    }),
    handler(async (c, scope) => c.json(await bots.addBotChannel(scope.project, scope.actor, param(c, 'botId'), param(c, 'spaceId')), 200)),
  );

  projectsApp.openapi(
    createRoute({
      method: 'delete',
      path: '/{workspaceId}/bots/{botId}/channels/{spaceId}',
      tags: ['bots'],
      summary: 'Remove a Bot from a channel',
      description: 'Needs `configure`. Removing a channel the Bot is not in is a no-op. Flag `kortix_bot`.',
      ...auth,
      request: { params: channelParams },
      responses: { 204: { description: 'Removed' }, ...BOT_ERRORS },
    }),
    handler(async (c, scope) => {
      await bots.removeBotChannel(scope.project, scope.actor, param(c, 'botId'), param(c, 'spaceId'));
      return c.body(null, 204);
    }),
  );

  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/bots/{botId}/members',
      tags: ['bots'],
      summary: 'List the people and groups a Bot is shared with',
      description: 'Oldest first. The owner has no row. Needs `use` or `share`. Flag `kortix_bot`.',
      ...auth,
      request: { params: botParams },
      responses: { 200: json(BotMemberListResponseSchema, 'The members'), ...BOT_ERRORS },
    }),
    handler(async (c, scope) => c.json({ members: await bots.listBotMembers(scope.project, scope.actor, param(c, 'botId')) }, 200)),
  );

  projectsApp.openapi(
    createRoute({
      method: 'put',
      path: '/{workspaceId}/bots/{botId}/members/{principalType}/{principalId}',
      tags: ['bots'],
      summary: 'Share a Bot with a person or a group',
      description:
        'Needs `share`. `member`: a user of the workspace; `group`: a group of the workspace\'s account; anything else is `400 bot_invalid`. ' +
        'The Bot\'s chat sessions are shared with the new member. At most 100 members. Idempotent. Flag `kortix_bot`.',
      ...auth,
      request: { params: memberParams },
      responses: { 200: json(BotMemberSchema, 'The member'), ...BOT_ERRORS },
    }),
    handler(async (c, scope) =>
      c.json(await bots.addBotMember(scope.project, scope.actor, param(c, 'botId'), param(c, 'principalType'), param(c, 'principalId')), 200),
    ),
  );

  projectsApp.openapi(
    createRoute({
      method: 'delete',
      path: '/{workspaceId}/bots/{botId}/members/{principalType}/{principalId}',
      tags: ['bots'],
      summary: 'Stop sharing a Bot with a person or a group',
      description:
        'Needs `share`; a person may also remove themselves. The Bot\'s chat sessions stop being shared with them. Removing a principal that is not a ' +
        'member is a no-op. Flag `kortix_bot`.',
      ...auth,
      request: { params: memberParams },
      responses: { 204: { description: 'Removed' }, ...BOT_ERRORS },
    }),
    handler(async (c, scope) => {
      await bots.removeBotMember(scope.project, scope.actor, param(c, 'botId'), param(c, 'principalType'), param(c, 'principalId'));
      return c.body(null, 204);
    }),
  );
}
