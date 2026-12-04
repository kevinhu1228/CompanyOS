/**
 * Integration test (real local DB): a Bot chat shared with a second person
 * marks the chat and every session it started (connectors/share.ts
 * `setSessionSharing`, drives/session-reach.ts `markSessionAndStarted`),
 * including a session its agent started that no Bot run lists. The marks stay
 * after the chat turns private again and after the Bot is deleted: none of
 * these sessions is its creator's own again (`sessionFilesScopeFor`).
 *
 * Negative control: a Bot chat that only its owner was ever in marks nothing.
 */
import { beforeAll, describe, expect, test } from 'bun:test';
import { accountMembers, accounts, botMembers, botRuns, bots, projectMembers, projectSessions, projects } from '@kortix/db';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { sessionFilesScopeFor } from '../drives/service';
import { syncBotChatSharing } from '../projects/lib/bots/members';
import { db } from '../shared/db';
import { insertIntoView } from './helpers/compat-views';

const ACCOUNT = crypto.randomUUID();
const PROJECT = crypto.randomUUID();
const OWNER = crypto.randomUUID();
const MEMBER = crypto.randomUUID();

/** A Bot whose chat started a child (a Bot run) and a session its agent spawned that no run lists. */
async function botWithChat() {
  const botId = crypto.randomUUID();
  const ids = { chat: crypto.randomUUID(), child: crypto.randomUUID(), spawned: crypto.randomUUID() };
  const session = (sessionId: string, extra: Record<string, unknown> = {}) => ({
    sessionId,
    accountId: ACCOUNT,
    projectId: PROJECT,
    branchName: sessionId,
    agentName: 'kortix',
    status: 'running' as const,
    createdBy: OWNER,
    origin: 'user' as const,
    visibility: 'private' as const,
    metadata: { source: 'bot' },
    ...extra,
  });
  await db.insert(projectSessions).values([
    session(ids.chat),
    session(ids.child, { parentSessionId: ids.chat, metadata: {} }),
    session(ids.spawned, { metadata: { spawned_by_session: ids.child } }),
  ]);
  await db.insert(bots).values({ botId, projectId: PROJECT, name: `Ops ${botId.slice(0, 4)}`, ownerUserId: OWNER, visibility: 'private', currentSessionId: ids.chat, generation: 1 });
  await db.insert(botRuns).values([
    { botId, sessionId: ids.chat, trigger: 'chat', requestedByUserId: OWNER },
    { botId, sessionId: ids.child, parentSessionId: ids.chat, trigger: 'child', requestedByUserId: null },
  ]);
  return { botId, ids, all: [ids.chat, ids.child, ids.spawned] };
}

async function marks(sessionIds: string[]): Promise<boolean[]> {
  const rows = await db
    .select({ sessionId: projectSessions.sessionId, at: projectSessions.reachedByOthersAt })
    .from(projectSessions)
    .where(inArray(projectSessions.sessionId, sessionIds));
  return sessionIds.map((id) => rows.find((row) => row.sessionId === id)?.at != null);
}

beforeAll(async () => {
  for (const id of [OWNER, MEMBER]) {
    await db.execute(sql`
      insert into auth.users (id, email, instance_id, aud, role, raw_user_meta_data)
      values (${id}::uuid, ${`${id.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', '{}'::jsonb)`);
  }
  await db.insert(accounts).values({ accountId: ACCOUNT, name: 'bot-chat-reach' });
  await db.insert(projects).values({
    projectId: PROJECT,
    accountId: ACCOUNT,
    name: 'Bots',
    repoUrl: 'https://example.test/bot-chat-reach.git',
    metadata: { experimental: { kortix_bot: true }, default_agent: 'kortix' },
  });
  await insertIntoView(db, accountMembers, [
    { userId: OWNER, accountId: ACCOUNT, accountRole: 'owner' as const, isSuperAdmin: false },
    { userId: MEMBER, accountId: ACCOUNT, accountRole: 'member' as const, isSuperAdmin: false },
  ]);
  await insertIntoView(db, projectMembers, [{ accountId: ACCOUNT, projectId: PROJECT, userId: MEMBER, projectRole: 'member' }]);
});
// The runner drops this file's database after the run (tests/bin/db-suites.ts): no cleanup.

describe('a Bot chat shared with a second person marks the sessions it started', () => {
  test('a member added, then removed, then the Bot deleted: the chat, its child and the session its agent spawned stay marked and not personal', async () => {
    const { botId, all } = await botWithChat();
    await db.insert(botMembers).values({ botId, principalType: 'member', principalId: MEMBER, addedByUserId: OWNER });
    await syncBotChatSharing({ botId });
    expect(await marks(all)).toEqual([true, true, true]);
    await db.delete(botMembers).where(and(eq(botMembers.botId, botId), eq(botMembers.principalId, MEMBER)));
    await syncBotChatSharing({ botId });
    const [chat] = await db.select({ visibility: projectSessions.visibility }).from(projectSessions).where(eq(projectSessions.sessionId, all[0]!));
    expect(chat?.visibility).toBe('private');
    await db.delete(botRuns).where(eq(botRuns.botId, botId));
    await db.delete(bots).where(eq(bots.botId, botId));
    expect(await marks(all)).toEqual([true, true, true]);
    for (const sessionId of all) expect((await sessionFilesScopeFor(sessionId, OWNER))?.scope).toBe('session');
  });

  test('negative control: a chat only its owner was ever in marks nothing', async () => {
    const { botId, all } = await botWithChat();
    await syncBotChatSharing({ botId });
    expect(await marks(all)).toEqual([false, false, false]);
  });
});
