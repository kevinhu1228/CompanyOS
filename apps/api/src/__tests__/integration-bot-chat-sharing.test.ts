/**
 * Integration test (real local DB): the sharing of a Bot's chat (flag
 * `kortix_bot`) and what it allows.
 *
 * - A one-person chat stays `private`: the owner's personal (member-owned)
 *   connector account resolves in the chat and in a child it started.
 * - Once the chat has more than one person (a member grant, or the Bot made
 *   `workspace`), the chat and its children are shared and the owner's
 *   personal account no longer resolves in either, the rule behind
 *   `PERSONAL_CONNECTOR_CONNECTION_REQUIRES_PRIVATE_SESSION`. The last other
 *   person removed: `private` again, and the account resolves again.
 * - A sharing change is all or nothing: a failure on an earlier session rolls
 *   back the grant and every session, the current one included, so the next
 *   open's `repairBotChat` finds the current session stale and repairs it.
 * - `repairBotChat`: an open that keeps the session repairs sharing a failed
 *   sync left stale, and queues a missing handoff (generation > 1) once the
 *   session is past the grace period; it leaves a brief that was ever queued
 *   alone (its row in any state, or the session's marker after the row went).
 * - `settleLostBotChatCreate`: a create that lost the generation
 *   compare-and-set leaves no `running` chat run, so neither the repair nor
 *   the earlier-session listing picks it; its box is stopped.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  accountMembers,
  accounts,
  botMembers,
  botRuns,
  bots,
  connectorConnections,
  connectors,
  projectMembers,
  projectSessionConnectorBindings,
  projectSessionGrants,
  projectSessions,
  projects,
  sessionLifecycleCommands,
} from '@kortix/db';
import { and, eq, sql } from 'drizzle-orm';
import { upsertConnectionCredential } from '../connectors/credentials';
import { countWorkspaceMembers } from '../iam/membership-read';
import { BOT_HANDOFF_QUEUED_KEY, markBotHandoffQueued } from '../projects/lib/bots/handoff';
import { botChatSharingIntent, syncBotChatSharing, withBotChatSharing } from '../projects/lib/bots/members';
import { repairBotChat, settleLostBotChatCreate } from '../projects/lib/bots/service';
import { resolveSessionConnectorConnection } from '../projects/lib/session-connector-bindings';
import type { ProjectRow } from '../projects/lib/serializers';
import { db } from '../shared/db';
import { insertIntoView } from './helpers/compat-views';

const ACCOUNT = crypto.randomUUID();
const PROJECT = crypto.randomUUID();
const OWNER = crypto.randomUUID();
const MEMBER = crypto.randomUUID();
/** In the account, with no role on the project. */
const OUTSIDER = crypto.randomUUID();
const BOT = crypto.randomUUID();
const CONNECTOR = crypto.randomUUID();
const PERSONAL = crypto.randomUUID();
const sid = () => crypto.randomUUID();
const S = { chat: sid(), child: sid(), grandchild: sid(), oldChat: sid(), other: sid(), lost: sid() };

async function botRow() {
  const [row] = await db.select().from(bots).where(eq(bots.botId, BOT));
  return row!;
}

async function sharingOf(sessionId: string) {
  const [row] = await db.select({ visibility: projectSessions.visibility }).from(projectSessions).where(eq(projectSessions.sessionId, sessionId));
  const grants = await db
    .select({ principalId: projectSessionGrants.principalId })
    .from(projectSessionGrants)
    .where(eq(projectSessionGrants.sessionId, sessionId));
  return { visibility: row?.visibility, grants: grants.map((grant) => grant.principalId).sort() };
}

/** The owner's own connector call in `sessionId`, as the gateway resolves it. */
const resolveAsOwner = (sessionId: string) =>
  resolveSessionConnectorConnection({ accountId: ACCOUNT, projectId: PROJECT, sessionId, alias: 'veyris', actingUserId: OWNER });

beforeAll(async () => {
  for (const id of [OWNER, MEMBER, OUTSIDER]) {
    await db.execute(sql`
      insert into auth.users (id, email, instance_id, aud, role, raw_user_meta_data)
      values (${id}::uuid, ${`${id.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', '{}'::jsonb)`);
  }
  await db.insert(accounts).values({ accountId: ACCOUNT, name: 'bot-chat-sharing' });
  await db.insert(projects).values({
    projectId: PROJECT,
    accountId: ACCOUNT,
    name: 'Bots',
    repoUrl: 'https://example.test/s.git',
    metadata: { experimental: { kortix_bot: true }, default_agent: 'kortix' },
  });
  await insertIntoView(db, accountMembers, [
    { userId: OWNER, accountId: ACCOUNT, accountRole: 'owner' as const, isSuperAdmin: false },
    ...[MEMBER, OUTSIDER].map((userId) => ({ userId, accountId: ACCOUNT, accountRole: 'member' as const, isSuperAdmin: false })),
  ]);
  await insertIntoView(db, projectMembers, [{ accountId: ACCOUNT, projectId: PROJECT, userId: MEMBER, projectRole: 'member' }]);
  const session = (sessionId: string, extra: Record<string, unknown> = {}) => ({
    sessionId,
    accountId: ACCOUNT,
    projectId: PROJECT,
    branchName: sessionId,
    agentName: 'kortix',
    status: 'running' as const,
    createdBy: OWNER,
    visibility: 'private' as const,
    spaceId: null,
    metadata: { source: 'bot' },
    ...extra,
  });
  await db.insert(projectSessions).values([
    session(S.oldChat),
    session(S.chat),
    session(S.child, { parentSessionId: S.chat, metadata: {} }),
    session(S.grandchild, { parentSessionId: S.child, metadata: {} }),
    session(S.other, { metadata: {} }),
    session(S.lost),
  ]);
  await db.insert(bots).values({ botId: BOT, projectId: PROJECT, name: 'Ops', ownerUserId: OWNER, visibility: 'private', currentSessionId: S.chat, generation: 2 });
  await db.insert(botRuns).values([
    { botId: BOT, sessionId: S.oldChat, trigger: 'chat', requestedByUserId: OWNER, status: 'done', createdAt: new Date(Date.now() - 3_600_000) },
    { botId: BOT, sessionId: S.chat, trigger: 'chat', requestedByUserId: OWNER, createdAt: new Date(Date.now() - 120_000) },
    { botId: BOT, sessionId: S.child, parentSessionId: S.chat, trigger: 'child', requestedByUserId: null },
    { botId: BOT, sessionId: S.grandchild, parentSessionId: S.child, trigger: 'child', requestedByUserId: null },
  ]);
  await db.insert(connectors).values({
    connectorId: CONNECTOR,
    accountId: ACCOUNT,
    projectId: PROJECT,
    slug: 'veyris',
    name: 'VEYRIS',
    providerType: 'http',
    config: { baseUrl: 'https://veyris.example.test', auth: { type: 'bearer' } },
  });
  await db.insert(connectorConnections).values({
    connectionId: PERSONAL,
    accountId: ACCOUNT,
    projectId: PROJECT,
    connectorId: CONNECTOR,
    ownerType: 'member',
    ownerId: OWNER,
    label: 'Owner personal',
  });
  await upsertConnectionCredential({ projectId: PROJECT, connectorId: CONNECTOR, connectionId: PERSONAL, value: 'owner-capability', createdBy: OWNER });
  // The owner's account pinned in the chat and its child, as the Bot's apps list binds it in a one-person chat.
  await db.insert(projectSessionConnectorBindings).values(
    [S.chat, S.child].map((sessionId) => ({
      sessionId,
      accountId: ACCOUNT,
      projectId: PROJECT,
      connectorAlias: 'veyris',
      connectorId: CONNECTOR,
      connectionId: PERSONAL,
      source: 'request' as const,
      createdBy: OWNER,
    })),
  );
});

afterAll(async () => {
  await db.delete(projectSessionConnectorBindings).where(eq(projectSessionConnectorBindings.projectId, PROJECT));
  await db.delete(projects).where(eq(projects.projectId, PROJECT));
  await db.delete(accounts).where(eq(accounts.accountId, ACCOUNT));
  for (const id of [OWNER, MEMBER, OUTSIDER]) await db.execute(sql`delete from auth.users where id = ${id}::uuid`);
});

describe('a one-person Bot chat stays private', () => {
  test('the intent is private for the owner alone', () => {
    expect(botChatSharingIntent({ ownerUserId: OWNER, visibility: 'private' }, [])).toEqual({ mode: 'private', ownerId: OWNER });
    // A grant naming the owner is no second person.
    expect(botChatSharingIntent({ ownerUserId: OWNER, visibility: 'private' }, [{ principalType: 'member', principalId: OWNER }])).toEqual({
      mode: 'private',
      ownerId: OWNER,
    });
  });

  test('synced: chat, child and grandchild private; the owner\'s personal account resolves in the chat and the child', async () => {
    await syncBotChatSharing(await botRow());
    for (const sessionId of [S.chat, S.child, S.grandchild, S.oldChat]) expect(await sharingOf(sessionId)).toEqual({ visibility: 'private', grants: [] });
    expect(await resolveAsOwner(S.chat)).toMatchObject({ connectionId: PERSONAL, ownerType: 'member' });
    expect(await resolveAsOwner(S.child)).toMatchObject({ connectionId: PERSONAL, ownerType: 'member' });
  });
});

describe('a Bot chat with more than one person refuses the owner\'s personal accounts', () => {
  test('a member grant: chat and children restricted to owner + member; the personal account resolves nowhere', async () => {
    await db.insert(botMembers).values({ botId: BOT, principalType: 'member', principalId: MEMBER, addedByUserId: OWNER });
    await syncBotChatSharing(await botRow());
    const shared = { visibility: 'restricted' as const, grants: [OWNER, MEMBER].sort() };
    for (const sessionId of [S.chat, S.child, S.grandchild, S.oldChat]) expect(await sharingOf(sessionId)).toEqual(shared);
    expect(await resolveAsOwner(S.chat)).toBeNull();
    expect(await resolveAsOwner(S.child)).toBeNull();
    // A session in no Bot keeps its own sharing.
    expect(await sharingOf(S.other)).toEqual({ visibility: 'private', grants: [] });
  });

  test('the last other person removed: private again, and the personal account resolves again', async () => {
    await db.delete(botMembers).where(and(eq(botMembers.botId, BOT), eq(botMembers.principalId, MEMBER)));
    await syncBotChatSharing(await botRow());
    expect(await sharingOf(S.chat)).toEqual({ visibility: 'private', grants: [] });
    expect(await resolveAsOwner(S.chat)).toMatchObject({ connectionId: PERSONAL });
    expect(await resolveAsOwner(S.child)).toMatchObject({ connectionId: PERSONAL });
  });

  test('a workspace Bot: chat and children project-wide; the personal account resolves nowhere', async () => {
    await db.update(bots).set({ visibility: 'workspace' }).where(eq(bots.botId, BOT));
    await syncBotChatSharing(await botRow());
    for (const sessionId of [S.chat, S.child]) expect(await sharingOf(sessionId)).toEqual({ visibility: 'project', grants: [] });
    expect(await resolveAsOwner(S.chat)).toBeNull();
    expect(await resolveAsOwner(S.child)).toBeNull();
    await db.update(bots).set({ visibility: 'private' }).where(eq(bots.botId, BOT));
    await syncBotChatSharing(await botRow());
  });
});

describe('a sharing change is all or nothing (one transaction under the Bot\'s lock)', () => {
  // A trigger that fails every sharing write to the earlier chat session: the sync reaches it after the current one.
  const injectFailure = () =>
    db.execute(
      sql.raw(`
        create or replace function kortix.test_fail_bot_chat_sync() returns trigger language plpgsql as $$
        begin raise exception 'injected sharing failure'; end $$;
        create trigger test_fail_bot_chat_sync before update on kortix.project_sessions
          for each row when (new.session_id = '${S.oldChat}') execute function kortix.test_fail_bot_chat_sync();`),
    );
  const removeFailure = () =>
    db.execute(sql.raw(`drop trigger if exists test_fail_bot_chat_sync on kortix.project_sessions; drop function if exists kortix.test_fail_bot_chat_sync();`));
  const memberRows = () => db.select().from(botMembers).where(and(eq(botMembers.botId, BOT), eq(botMembers.principalId, MEMBER)));

  afterAll(removeFailure);

  test('a grant whose sync fails on an earlier session: the grant and every session roll back, the current one included', async () => {
    await injectFailure();
    await expect(
      withBotChatSharing(BOT, (tx) => tx.insert(botMembers).values({ botId: BOT, principalType: 'member', principalId: MEMBER, addedByUserId: OWNER })),
    ).rejects.toThrow();
    expect(await memberRows()).toHaveLength(0);
    for (const sessionId of [S.chat, S.child, S.grandchild, S.oldChat]) expect(await sharingOf(sessionId)).toEqual({ visibility: 'private', grants: [] });
  });

  test('a sync that fails on an earlier session leaves the current session stale; the next open repairs every session', async () => {
    await db.insert(botMembers).values({ botId: BOT, principalType: 'member', principalId: MEMBER, addedByUserId: OWNER });
    await expect(syncBotChatSharing({ botId: BOT })).rejects.toThrow();
    // No partial state: the current session was written first and rolled back too.
    for (const sessionId of [S.chat, S.child, S.oldChat]) expect(await sharingOf(sessionId)).toEqual({ visibility: 'private', grants: [] });
    await removeFailure();
    const [row] = await db.select().from(projects).where(eq(projects.projectId, PROJECT));
    // Generation 1 here: this test checks only the sharing repair.
    await repairBotChat(row as unknown as ProjectRow, { ...(await botRow()), generation: 1, members: [{ principalType: 'member', principalId: MEMBER }] }, S.chat);
    const shared = { visibility: 'restricted' as const, grants: [OWNER, MEMBER].sort() };
    for (const sessionId of [S.chat, S.child, S.grandchild, S.oldChat]) expect(await sharingOf(sessionId)).toEqual(shared);
    // Back to the one-person chat the next tests start from.
    await withBotChatSharing(BOT, (tx) => tx.delete(botMembers).where(and(eq(botMembers.botId, BOT), eq(botMembers.principalId, MEMBER))));
    for (const sessionId of [S.chat, S.child, S.oldChat]) expect(await sharingOf(sessionId)).toEqual({ visibility: 'private', grants: [] });
  });
});

describe('repairBotChat: an open repairs what a failed rotation left', () => {
  const project = async () => {
    const [row] = await db.select().from(projects).where(eq(projects.projectId, PROJECT));
    return row as unknown as ProjectRow;
  };
  type HandoffCall = { fromSessionId: string; toSessionId: string; reason: string };
  const fakeHandoff = (calls: HandoffCall[]) => async (input: HandoffCall) => {
    calls.push({ fromSessionId: input.fromSessionId, toSessionId: input.toSessionId, reason: input.reason });
    return { summary: Promise.resolve(), stop: Promise.resolve('skipped' as const) };
  };

  test('stale sharing (a member granted, the sync failed): repaired to owner + member', async () => {
    await db.insert(botMembers).values({ botId: BOT, principalType: 'member', principalId: MEMBER, addedByUserId: OWNER });
    expect(await sharingOf(S.chat)).toEqual({ visibility: 'private', grants: [] });
    const calls: HandoffCall[] = [];
    await repairBotChat(await project(), { ...(await botRow()), members: [{ principalType: 'member', principalId: MEMBER }] }, S.chat, {
      startHandoff: fakeHandoff(calls) as never,
    });
    expect(await sharingOf(S.chat)).toEqual({ visibility: 'restricted', grants: [OWNER, MEMBER].sort() });
    expect(await sharingOf(S.child)).toEqual({ visibility: 'restricted', grants: [OWNER, MEMBER].sort() });
    // Generation 2 with no `bot-handoff:<chat>` row and a chat session 2 minutes old: the missing brief is queued.
    expect(calls).toEqual([{ fromSessionId: S.oldChat, toSessionId: S.chat, reason: 'continues' }]);
  });

  test('a queued handoff is left alone', async () => {
    await db.insert(sessionLifecycleCommands).values({
      commandType: 'continue_session',
      source: 'bot',
      status: 'succeeded',
      projectId: PROJECT,
      accountId: ACCOUNT,
      sessionId: S.chat,
      actorUserId: OWNER,
      idempotencyKey: `bot-handoff:${S.chat}`,
    });
    const calls: HandoffCall[] = [];
    await repairBotChat(await project(), { ...(await botRow()), members: [{ principalType: 'member', principalId: MEMBER }] }, S.chat, {
      startHandoff: fakeHandoff(calls) as never,
    });
    expect(calls).toEqual([]);
    await db.delete(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.idempotencyKey, `bot-handoff:${S.chat}`));
  });

  test('a brief row in any state is left alone (failed, dead-lettered, still queued)', async () => {
    for (const status of ['failed', 'dead_lettered', 'queued'] as const) {
      await db.insert(sessionLifecycleCommands).values({
        commandType: 'continue_session',
        source: 'bot',
        status,
        projectId: PROJECT,
        accountId: ACCOUNT,
        sessionId: S.chat,
        actorUserId: OWNER,
        idempotencyKey: `bot-handoff:${S.chat}`,
      });
      const calls: HandoffCall[] = [];
      await repairBotChat(await project(), { ...(await botRow()), members: [{ principalType: 'member', principalId: MEMBER }] }, S.chat, {
        startHandoff: fakeHandoff(calls) as never,
      });
      expect({ status, calls }).toEqual({ status, calls: [] });
      await db.delete(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.idempotencyKey, `bot-handoff:${S.chat}`));
    }
  });

  test('a brief a person removed (the row is gone, the session keeps its queued marker) is not queued again', async () => {
    await markBotHandoffQueued(S.chat);
    const calls: HandoffCall[] = [];
    await repairBotChat(await project(), { ...(await botRow()), members: [{ principalType: 'member', principalId: MEMBER }] }, S.chat, {
      startHandoff: fakeHandoff(calls) as never,
    });
    expect(calls).toEqual([]);
    await db
      .update(projectSessions)
      .set({ metadata: sql`${projectSessions.metadata} - ${BOT_HANDOFF_QUEUED_KEY}::text` })
      .where(eq(projectSessions.sessionId, S.chat));
  });

  test('a chat session inside the grace period (a rotation still queueing its brief) is left alone', async () => {
    await db.update(botRuns).set({ createdAt: new Date() }).where(eq(botRuns.sessionId, S.chat));
    const calls: HandoffCall[] = [];
    await repairBotChat(await project(), { ...(await botRow()), members: [] }, S.chat, { startHandoff: fakeHandoff(calls) as never });
    expect(calls).toEqual([]);
  });

  test('generation 1 never hands off', async () => {
    await db.update(botRuns).set({ createdAt: new Date(Date.now() - 120_000) }).where(eq(botRuns.sessionId, S.chat));
    const calls: HandoffCall[] = [];
    await repairBotChat(await project(), { ...(await botRow()), generation: 1, members: [] }, S.chat, { startHandoff: fakeHandoff(calls) as never });
    expect(calls).toEqual([]);
  });

  test('a handoff that throws never fails the open', async () => {
    await repairBotChat(await project(), { ...(await botRow()), members: [] }, S.chat, {
      startHandoff: (async () => {
        throw new Error('queue down');
      }) as never,
    });
  });

  test('a create that lost the compare-and-set: its run goes, its box stops, it turns private, and the repair never hands off from it', async () => {
    // The loser's create recorded a running chat run, newer than the real earlier session, and the chat's sharing.
    await db.insert(botRuns).values({ botId: BOT, sessionId: S.lost, trigger: 'chat', requestedByUserId: OWNER, createdAt: new Date(Date.now() - 60_000) });
    await syncBotChatSharing({ botId: BOT });
    expect(await sharingOf(S.lost)).toEqual({ visibility: 'restricted', grants: [OWNER, MEMBER].sort() });
    const stops: string[] = [];
    const stopSession = (async (input: { sessionId: string }) => {
      stops.push(input.sessionId);
      return { status: 200, body: {} };
    }) as never;
    const settled = await settleLostBotChatCreate({ project: await project(), bot: await botRow(), sessionId: S.lost }, { stopSession });
    expect(await settled.stop).toBe('stopped');
    expect(stops).toEqual([S.lost]);
    expect(await db.select().from(botRuns).where(eq(botRuns.sessionId, S.lost))).toHaveLength(0);
    expect(await sharingOf(S.lost)).toEqual({ visibility: 'private', grants: [] });
    // A later sync leaves it alone; the repair hands off from the real earlier session.
    await syncBotChatSharing({ botId: BOT });
    expect(await sharingOf(S.lost)).toEqual({ visibility: 'private', grants: [] });
    const calls: HandoffCall[] = [];
    await repairBotChat(await project(), { ...(await botRow()), members: [{ principalType: 'member', principalId: MEMBER }] }, S.chat, {
      startHandoff: fakeHandoff(calls) as never,
    });
    expect(calls).toEqual([{ fromSessionId: S.oldChat, toSessionId: S.chat, reason: 'continues' }]);
  });

  test('a session that was the chat (its run settled) or is the chat now is never settled as a lost create', async () => {
    const stops: string[] = [];
    const stopSession = (async (input: { sessionId: string }) => {
      stops.push(input.sessionId);
      return { status: 200, body: {} };
    }) as never;
    for (const sessionId of [S.oldChat, S.chat]) {
      const before = await sharingOf(sessionId);
      const settled = await settleLostBotChatCreate({ project: await project(), bot: await botRow(), sessionId }, { stopSession });
      expect(await settled.stop).toBe('skipped');
      expect(await db.select().from(botRuns).where(eq(botRuns.sessionId, sessionId))).toHaveLength(1);
      expect(await sharingOf(sessionId)).toEqual(before);
    }
    expect(stops).toEqual([]);
  });
});

describe('countWorkspaceMembers (a workspace Bot\'s member_count, one query)', () => {
  test('counts the account owner and a project member, not an account member with no role on the project', async () => {
    const rows = await countWorkspaceMembers(ACCOUNT, PROJECT);
    expect(Number(rows[0]?.n)).toBe(2);
  });
});
