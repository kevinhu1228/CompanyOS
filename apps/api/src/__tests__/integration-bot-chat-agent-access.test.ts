/**
 * Integration test (real local DB, real routes): a person who may use a Bot
 * prompts the Bot's chat without an agent grant (flag `kortix_bot`).
 *
 * People: OWNER (account owner, owns the Bot), MEMBER and OUTSIDER (project
 * `member` role, no agent grant at all). MEMBER holds a `bot_members` grant;
 * OUTSIDER does not. Agents are deny-by-default for a project member, so
 * before the Bot-chat exception MEMBER got `403 no_agent_access` on every
 * prompt to the chat.
 *
 * - MEMBER prompts the current chat session: 202. An older chat session is
 *   read-only for members (D4): its prompt and its `/start` are refused 403.
 * - Nothing widens beyond the chat's own agent: another agent named on the
 *   prompt, a child run of the Bot, a session in no Bot, flag off.
 * - OUTSIDER (no `use`) is refused by the gate itself (403) and cannot see the
 *   chat at all (404).
 * - After MEMBER is removed from the Bot: 404 on the chat, 403 from the gate.
 * - A Bot runs its agent only while its OWNER may run it: a workspace Bot
 *   MEMBER owns (no agent grant) opens no agent for anyone, and MEMBER cannot
 *   create a Bot on an agent they may not run.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { accountMembers, accounts, botMembers, botRuns, bots, projectMembers, projectSessions, projects } from '@kortix/db';
import { and, eq, sql } from 'drizzle-orm';
import { app } from '../index';
import { actorForUser } from '../iam/actor';
import { resolveAndAuthorizeAgentAs } from '../projects/lib/agent-access';
import { syncBotChatSharing } from '../projects/lib/bots/members';
import { createBot } from '../projects/lib/bots/service';
import { createAccountToken } from '../repositories/account-tokens';
import { db } from '../shared/db';
import { insertIntoView } from './helpers/compat-views';

const ACCOUNT = crypto.randomUUID();
const PROJECT = crypto.randomUUID();
const FLAG_OFF_PROJECT = crypto.randomUUID();
const OWNER = crypto.randomUUID();
const MEMBER = crypto.randomUUID();
const OUTSIDER = crypto.randomUUID();
const USERS = [OWNER, MEMBER, OUTSIDER];
const BOT = crypto.randomUUID();
const FLAG_OFF_BOT = crypto.randomUUID();
/** Bot B: private, no grant for MEMBER. Its chat is shared project-wide here so MEMBER sees it and the gate alone decides. */
const OTHER_BOT = crypto.randomUUID();
/** A `workspace` Bot owned by MEMBER, who holds no agent grant. */
const MEMBER_OWNED_BOT = crypto.randomUUID();
const sid = () => crypto.randomUUID();
const S = { chat: sid(), oldChat: sid(), child: sid(), plain: sid(), flagOffChat: sid(), otherBotChat: sid(), memberOwnedChat: sid() };
const minted: string[] = [];
const keys: Record<string, string> = {};

async function mint(userId: string): Promise<string> {
  const t = await createAccountToken({ accountId: ACCOUNT, userId, name: 'bot-chat-agent-access-test', agentGrant: null as any });
  minted.push(t.tokenId);
  return t.secretKey;
}

async function req(method: string, path: string, secret: string, body?: unknown, project = PROJECT) {
  const res = await app.request(`/v1/projects/${project}${path}`, {
    method,
    headers: { Authorization: `Bearer ${secret}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let parsed: any = text;
  try {
    parsed = JSON.parse(text);
  } catch {}
  return { status: res.status, body: parsed };
}

const wireMessageId = () => `msg_${Date.now().toString(16).padStart(12, '0').slice(-12)}aAbBcCdDeEfF12`;
const prompt = (sessionId: string, secret: string, agent?: string, project = PROJECT) =>
  req(
    'POST',
    `/sessions/${sessionId}/prompts`,
    secret,
    {
      client_message_id: crypto.randomUUID(),
      message_id: wireMessageId(),
      parts: [{ type: 'text', text: 'hello Bot' }],
      ...(agent ? { overrides: { agent } } : {}),
    },
    project,
  );

/** The gate alone, as `userId`, on `sessionId`'s stored agent. */
async function gate(userId: string, sessionId: string, requested: string | null = null, project = PROJECT) {
  const [row] = await db.select().from(projects).where(eq(projects.projectId, project));
  return resolveAndAuthorizeAgentAs(actorForUser(userId, ACCOUNT), undefined, { row, userId }, project, requested, 'kortix', undefined, null, sessionId);
}

async function gateStatus(userId: string, sessionId: string, requested: string | null = null, project = PROJECT): Promise<number | 'ok'> {
  try {
    await gate(userId, sessionId, requested, project);
    return 'ok';
  } catch (error) {
    return (error as { status?: number }).status ?? 500;
  }
}

beforeAll(async () => {
  await db.insert(accounts).values({ accountId: ACCOUNT, name: 'bot-chat-agent-access' });
  await db.insert(projects).values([
    { splitPending: true, projectId: PROJECT, accountId: ACCOUNT, name: 'Bots', repoUrl: 'https://example.test/b.git', metadata: { experimental: { kortix_bot: true }, default_agent: 'kortix' } },
    { splitPending: true, projectId: FLAG_OFF_PROJECT, accountId: ACCOUNT, name: 'Off', repoUrl: 'https://example.test/o.git', metadata: { default_agent: 'kortix' } },
  ]);
  for (const id of USERS) {
    await db.execute(sql`
      insert into auth.users (id, email, instance_id, aud, role, raw_user_meta_data)
      values (${id}::uuid, ${`${id.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', '{}'::jsonb)`);
  }
  await insertIntoView(db, accountMembers, [
    { userId: OWNER, accountId: ACCOUNT, accountRole: 'owner' as const, isSuperAdmin: false },
    ...[MEMBER, OUTSIDER].map((userId) => ({ userId, accountId: ACCOUNT, accountRole: 'member' as const, isSuperAdmin: false })),
  ]);
  await insertIntoView(db, projectMembers, [
    { accountId: ACCOUNT, projectId: PROJECT, userId: MEMBER, projectRole: 'member' },
    { accountId: ACCOUNT, projectId: PROJECT, userId: OUTSIDER, projectRole: 'member' },
    { accountId: ACCOUNT, projectId: FLAG_OFF_PROJECT, userId: MEMBER, projectRole: 'member' },
  ]);
  for (const id of USERS) keys[id] = await mint(id);
  const session = (sessionId: string, projectId = PROJECT, extra: Record<string, unknown> = {}) => ({
    sessionId, accountId: ACCOUNT, projectId, branchName: sessionId, agentName: 'kortix', status: 'running' as const,
    createdBy: OWNER, visibility: 'private' as const, spaceId: null, metadata: {}, ...extra,
  });
  await db.insert(projectSessions).values([
    session(S.chat),
    session(S.oldChat),
    session(S.child, PROJECT, { parentSessionId: S.chat, visibility: 'project' as const }),
    session(S.plain, PROJECT, { visibility: 'project' as const }),
    session(S.flagOffChat, FLAG_OFF_PROJECT),
    session(S.otherBotChat, PROJECT, { visibility: 'project' as const }),
    session(S.memberOwnedChat, PROJECT, { createdBy: MEMBER, visibility: 'project' as const }),
  ]);
  await db.insert(bots).values([
    { botId: BOT, projectId: PROJECT, name: 'Ops', ownerUserId: OWNER, visibility: 'private', currentSessionId: S.chat, generation: 2 },
    { botId: FLAG_OFF_BOT, projectId: FLAG_OFF_PROJECT, name: 'Off', ownerUserId: OWNER, visibility: 'private', currentSessionId: S.flagOffChat, generation: 1 },
    { botId: OTHER_BOT, projectId: PROJECT, name: 'Legal', ownerUserId: OWNER, visibility: 'private', currentSessionId: S.otherBotChat, generation: 1 },
    { botId: MEMBER_OWNED_BOT, projectId: PROJECT, name: 'Side', ownerUserId: MEMBER, visibility: 'workspace', currentSessionId: S.memberOwnedChat, generation: 1 },
  ]);
  await db.insert(botMembers).values([
    { botId: BOT, principalType: 'member', principalId: MEMBER, addedByUserId: OWNER },
    { botId: FLAG_OFF_BOT, principalType: 'member', principalId: MEMBER, addedByUserId: OWNER },
  ]);
  await db.insert(botRuns).values([
    { botId: BOT, sessionId: S.chat, trigger: 'chat', requestedByUserId: OWNER },
    { botId: BOT, sessionId: S.oldChat, trigger: 'chat', requestedByUserId: OWNER, status: 'done' },
    { botId: BOT, sessionId: S.child, parentSessionId: S.chat, trigger: 'child', requestedByUserId: MEMBER },
    { botId: OTHER_BOT, sessionId: S.otherBotChat, trigger: 'chat', requestedByUserId: OWNER },
    { botId: MEMBER_OWNED_BOT, sessionId: S.memberOwnedChat, trigger: 'chat', requestedByUserId: MEMBER },
  ]);
  // The Bot's sharing, as `ensureBotChat` and the member routes leave it.
  for (const botId of [BOT, FLAG_OFF_BOT]) {
    const [bot] = await db.select().from(bots).where(eq(bots.botId, botId));
    await syncBotChatSharing(bot!);
  }
});

afterAll(async () => {
  for (const tokenId of minted) await db.execute(sql`delete from kortix.account_tokens where token_id = ${tokenId}`);
  await db.delete(projects).where(eq(projects.accountId, ACCOUNT));
  await db.delete(accounts).where(eq(accounts.accountId, ACCOUNT));
  for (const id of USERS) await db.execute(sql`delete from auth.users where id = ${id}::uuid`);
});

describe('a Bot member with no agent grant prompts the Bot chat', () => {
  test('the current chat session queues on the Bot agent (202)', async () => {
    const res = await prompt(S.chat, keys[MEMBER]!);
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ state: 'queued' });
  });

  test('an older chat session of the Bot is read-only for a member: prompt 403, /start 403, the gate refuses', async () => {
    const res = await prompt(S.oldChat, keys[MEMBER]!);
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ code: 'no_agent_access' });
    const start = await req('POST', `/sessions/${S.oldChat}/start`, keys[MEMBER]!, {});
    expect(start.status).toBe(403);
    expect(start.body).toMatchObject({ code: 'no_agent_access' });
    expect(await gateStatus(MEMBER, S.oldChat)).toBe(403);
  });

  test('the older chat session stays readable for the member', async () => {
    const res = await req('GET', `/sessions/${S.oldChat}`, keys[MEMBER]!);
    expect(res.status).toBe(200);
  });

  test('the gate names the Bot-chat exception', async () => {
    expect(await gate(MEMBER, S.chat)).toMatchObject({ agentName: 'kortix', memberTier: true, viaBot: true });
  });
});

describe('nothing widens beyond the Bot chat agent', () => {
  test('a prompt that switches the chat to another agent is refused', async () => {
    const res = await prompt(S.chat, keys[MEMBER]!, 'legal');
    expect(res.status).toBe(403);
    expect(await gateStatus(MEMBER, S.chat, 'legal')).toBe(403);
  });

  test('a child run of the Bot is no chat: refused', async () => {
    const res = await prompt(S.child, keys[MEMBER]!);
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ code: 'no_agent_access' });
  });

  test('a session in no Bot is refused', async () => {
    const res = await prompt(S.plain, keys[MEMBER]!);
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ code: 'no_agent_access' });
  });

  test('a member of Bot A prompting the chat of Bot B (no grant on B) is refused 403', async () => {
    expect(await gateStatus(MEMBER, S.otherBotChat)).toBe(403);
    const res = await prompt(S.otherBotChat, keys[MEMBER]!);
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ code: 'no_agent_access' });
  });

  test('flag off: the Bot chat gets no exception', async () => {
    expect(await gateStatus(MEMBER, S.flagOffChat, null, FLAG_OFF_PROJECT)).toBe(403);
  });

  test('the gate with no session id is unchanged', async () => {
    const [row] = await db.select().from(projects).where(eq(projects.projectId, PROJECT));
    const denied = await resolveAndAuthorizeAgentAs(actorForUser(MEMBER, ACCOUNT), undefined, { row, userId: MEMBER }, PROJECT, null, 'kortix', undefined, null).catch(
      (error: { status?: number }) => error.status,
    );
    expect(denied).toBe(403);
  });
});

describe('a person who may not use the Bot', () => {
  test('a workspace member with no Bot grant is refused by the gate (403) and cannot see the chat (404)', async () => {
    expect(await gateStatus(OUTSIDER, S.chat)).toBe(403);
    const res = await prompt(S.chat, keys[OUTSIDER]!);
    expect(res.status).toBe(404);
  });

  test('a removed member: 404 on the chat, 403 from the gate', async () => {
    await db.delete(botMembers).where(and(eq(botMembers.botId, BOT), eq(botMembers.principalId, MEMBER)));
    const [bot] = await db.select().from(bots).where(eq(bots.botId, BOT));
    await syncBotChatSharing(bot!);
    expect(await gateStatus(MEMBER, S.chat)).toBe(403);
    const res = await prompt(S.chat, keys[MEMBER]!);
    expect(res.status).toBe(404);
  });
});

describe('a Bot runs its agent only while its owner may run it', () => {
  test('a workspace Bot owned by a member with no agent grant opens the agent to nobody: its owner and its users get 403', async () => {
    expect(await gateStatus(MEMBER, S.memberOwnedChat)).toBe(403);
    expect(await gateStatus(OUTSIDER, S.memberOwnedChat)).toBe(403);
    const res = await prompt(S.memberOwnedChat, keys[OUTSIDER]!);
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ code: 'no_agent_access' });
  });

  test('a member with no agent grant cannot create a Bot on the default agent (403); the owner can (201)', async () => {
    const denied = await req('POST', '/bots', keys[OUTSIDER]!, { name: 'Escalate' });
    expect(denied.status).toBe(403);
    const created = await req('POST', '/bots', keys[OWNER]!, { name: 'Allowed' });
    expect(created.status).toBe(201);
  });

  test('a Bot session cannot create a Bot, even in the name of an owner who may (403)', async () => {
    const [row] = await db.select().from(projects).where(eq(projects.projectId, PROJECT));
    const actor = { userId: OWNER, isAdmin: true, groupIds: [], sessionId: null, sessionBound: true };
    await expect(createBot(row!, actor, { name: 'From a session' } as never)).rejects.toMatchObject({ status: 403 });
  });
});
