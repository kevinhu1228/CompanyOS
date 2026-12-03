/**
 * Integration test (real local DB, fake Drive volume): a Bot session (its chat
 * and the children it starts) mounts the Bot's folder `/Bots/<id>` read-write
 * at /drives/bot (`planSessionDrives`); its turn lists the Bot's memory at the
 * mounted path (flag `kortix_bot`, spec D8), the personal layer only in a
 * one-person Bot chat (D5); a session that is no Bot session mounts and lists
 * nothing new.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { accounts, botMembers, botRuns, bots, projectSessionRuntimeContexts, projectSessions, projects, sessionSandboxes } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import { ensurePersonalFolder, ensureProjectDrive, isCallersPersonalSession, isPersonalSession, planSessionDrives, sessionFilesScopeFor } from '../drives/service';
import { memoryTurnContext } from '../memory/turn-context';
import { recordBotChatRun } from '../projects/lib/bots/runs';
import { setVolumeOpsForTests } from '../memory/volume-ops';
import { config } from '../config';
import { db } from '../shared/db';
import { FakeVolume } from './helpers/memory-fake-volume';

// This lane has no Platinum key; the fake volume stands in for the Drive, which needs one.
(config as { PLATINUM_API_KEY?: string }).PLATINUM_API_KEY ||= 'test-key';

const ACCOUNT = crypto.randomUUID();
const OFF_ACCOUNT = crypto.randomUUID();
const PROJECT = crypto.randomUUID();
const OFF_PROJECT = crypto.randomUUID();
const OWNER = crypto.randomUUID();
const SAM = crypto.randomUUID();
const BOT = crypto.randomUUID();
const OFF_BOT = crypto.randomUUID();
const CHAT = crypto.randomUUID();
const CHILD = crypto.randomUUID();
const PLAIN = crypto.randomUUID();
/** A session that names the Bot chat as its parent in the create body: no server-written spawn link. */
const FORGED_CHILD = crypto.randomUUID();
/** A child a non-Bot session started that names the Bot itself (a row written before session create dropped caller `kortix.bot.*` keys). */
const SPOOF_CHILD = crypto.randomUUID();
/** A session in no chain of the Bot that names the Bot: no run and not its current chat. */
const SPOOF_ROOT = crypto.randomUUID();
const OFF_CHAT = crypto.randomUUID();
/** A new chat session of the Bot whose box boots before `ensureBotChat` moves `current_session_id` to it. */
const NEW_CHAT = crypto.randomUUID();
const volume = new FakeVolume();
let ownerFolder = '';

const runtimeContext = (sessionId: string, botId: string) => {
  const context = { 'kortix.bot.id': botId };
  return { sessionId, context, byteSize: JSON.stringify(context).length };
};

beforeAll(async () => {
  setVolumeOpsForTests(volume);
  const user = (id: string) => sql`(${id}::uuid, ${`bot-memory-${id.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`;
  await db.execute(sql`INSERT INTO auth.users (id, email, instance_id, aud, role) VALUES ${sql.join([OWNER, SAM].map(user), sql`, `)}`);
  await db.insert(accounts).values([
    { accountId: ACCOUNT, name: 'bot-memory' },
    { accountId: OFF_ACCOUNT, name: 'bot-memory-off' },
  ]);
  // Channels off: a Bot's memory does not depend on them.
  await db.insert(projects).values([
    { projectId: PROJECT, accountId: ACCOUNT, name: 'bot-memory', repoUrl: 'https://example.test/b.git', metadata: { experimental: { kortix_bot: true, drives: true } } },
    { projectId: OFF_PROJECT, accountId: OFF_ACCOUNT, name: 'bot-memory-off', repoUrl: 'https://example.test/c.git', metadata: { experimental: { drives: true } } },
  ]);
  await db.insert(bots).values([
    { botId: BOT, projectId: PROJECT, name: 'Ops', ownerUserId: OWNER, visibility: 'private', currentSessionId: CHAT },
    { botId: OFF_BOT, projectId: OFF_PROJECT, name: 'Off', ownerUserId: OWNER, visibility: 'private', currentSessionId: OFF_CHAT },
  ]);
  await db.insert(projectSessions).values([
    { sessionId: CHAT, accountId: ACCOUNT, projectId: PROJECT, branchName: 'c', createdBy: OWNER, agentName: 'kortix', visibility: 'private' },
    { sessionId: CHILD, accountId: ACCOUNT, projectId: PROJECT, branchName: 'd', createdBy: OWNER, agentName: 'kortix', visibility: 'private', parentSessionId: CHAT, metadata: { spawned_by_session: CHAT } },
    { sessionId: FORGED_CHILD, accountId: ACCOUNT, projectId: PROJECT, branchName: 'j', createdBy: SAM, agentName: 'kortix', visibility: 'private', parentSessionId: CHAT },
    { sessionId: PLAIN, accountId: ACCOUNT, projectId: PROJECT, branchName: 'e', createdBy: OWNER, agentName: 'kortix', visibility: 'private' },
    { sessionId: SPOOF_CHILD, accountId: ACCOUNT, projectId: PROJECT, branchName: 'g', createdBy: SAM, agentName: 'kortix', visibility: 'private', parentSessionId: PLAIN },
    { sessionId: SPOOF_ROOT, accountId: ACCOUNT, projectId: PROJECT, branchName: 'h', createdBy: SAM, agentName: 'kortix', visibility: 'private' },
    { sessionId: OFF_CHAT, accountId: OFF_ACCOUNT, projectId: OFF_PROJECT, branchName: 'f', createdBy: OWNER, agentName: 'kortix', visibility: 'private' },
    { sessionId: NEW_CHAT, accountId: ACCOUNT, projectId: PROJECT, branchName: 'i', createdBy: OWNER, agentName: 'kortix', visibility: 'private', metadata: { source: 'bot', bot_id: BOT } },
  ]);
  await db.insert(projectSessionRuntimeContexts).values([runtimeContext(NEW_CHAT, BOT), runtimeContext(CHAT, BOT), runtimeContext(OFF_CHAT, OFF_BOT), runtimeContext(SPOOF_CHILD, BOT), runtimeContext(SPOOF_ROOT, BOT)]);
  const drive = await ensureProjectDrive(ACCOUNT, PROJECT);
  ownerFolder = await ensurePersonalFolder(drive, OWNER);
  // The mounts a Bot chat box records (`planSessionDrives` + `sessionVolumeMounts`): the Bot's folder only,
  // never the owner's own (`/drives/me`, final review I1).
  const mounts = [{ driveId: drive.driveId, kind: 'project', mountPath: '/drives/bot', readOnly: false, subdir: `/Bots/${BOT}`, role: 'drive' }];
  await db.insert(sessionSandboxes).values([
    { sandboxId: crypto.randomUUID(), sessionId: CHAT, accountId: ACCOUNT, projectId: PROJECT, externalId: 'sandbox-bot-chat', status: 'active', metadata: { driveMounts: mounts } },
    { sandboxId: crypto.randomUUID(), sessionId: CHILD, accountId: ACCOUNT, projectId: PROJECT, externalId: 'sandbox-bot-child', status: 'active', metadata: { driveMounts: mounts } },
  ]);
  await ensureProjectDrive(OFF_ACCOUNT, OFF_PROJECT);
  volume.put(`/Bots/${BOT}/Memory/conversation-summary.md`, '# Conversation summary\n\nThe chat so far.\n');
  volume.put(`/Bots/${BOT}/Memory/decisions/launch.md`, '# Launch\n');
  volume.put(`${ownerFolder}/Memory/bots/${BOT}/preferences.md`, '# Preferences\n\nShort answers.\n');
  volume.put(`/Bots/${OFF_BOT}/Memory/conversation-summary.md`, '# Summary\n');
});

afterAll(async () => {
  setVolumeOpsForTests(null);
  await db.delete(projects).where(eq(projects.projectId, PROJECT));
  await db.delete(projects).where(eq(projects.projectId, OFF_PROJECT));
  await db.delete(accounts).where(eq(accounts.accountId, ACCOUNT));
  await db.delete(accounts).where(eq(accounts.accountId, OFF_ACCOUNT));
  await db.execute(sql`DELETE FROM auth.users WHERE id = ANY(${`{${[OWNER, SAM].join(',')}}`}::uuid[])`);
});

const planned = async (projectId: string, accountId: string, sessionId: string) =>
  (await planSessionDrives({ accountId, projectId, sessionId, bootingUserId: OWNER, agentName: 'kortix', slots: 16 })).mounts.map(
    (m) => `${m.path}@${m.mountPath}${m.readOnly ? ':ro' : ''}`,
  );

describe('a Bot session mounts the Bot’s folder', () => {
  test('the Bot chat and a child it started mount /Bots/<id> read-write at /drives/bot', async () => {
    expect(await planned(PROJECT, ACCOUNT, CHAT)).toContain(`/Bots/${BOT}@/drives/bot`);
    expect(await planned(PROJECT, ACCOUNT, CHILD)).toContain(`/Bots/${BOT}@/drives/bot`);
  });

  test('a session that only names the Bot chat as its parent (no server-written spawn link) mounts no Bot folder', async () => {
    expect((await planned(PROJECT, ACCOUNT, FORGED_CHILD)).some((m) => m.startsWith('/Bots/'))).toBe(false);
  });

  test('a session that is no Bot session, and a Bot session with `kortix_bot` off, mount no Bot folder', async () => {
    expect((await planned(PROJECT, ACCOUNT, PLAIN)).some((m) => m.startsWith('/Bots/'))).toBe(false);
    expect((await planned(OFF_PROJECT, OFF_ACCOUNT, OFF_CHAT)).some((m) => m.startsWith('/Bots/'))).toBe(false);
  });
});

describe('a Bot session never mounts its creator\'s own folder', () => {
  test('the Bot chat and its child (private, created and booted by the owner) plan no /drives/me', async () => {
    for (const sessionId of [CHAT, CHILD]) expect((await planned(PROJECT, ACCOUNT, sessionId)).some((m) => m.endsWith('@/drives/me'))).toBe(false);
  });

  test('the owner\'s token in the Bot chat or its child has session Files scope, never person scope', async () => {
    for (const sessionId of [CHAT, CHILD]) {
      expect(await isCallersPersonalSession(sessionId, OWNER)).toBe(false);
      expect((await sessionFilesScopeFor(sessionId, OWNER))?.scope).toBe('session');
    }
    // The control: the owner's own plain private session is personal.
    expect(await isCallersPersonalSession(PLAIN, OWNER)).toBe(true);
    expect((await sessionFilesScopeFor(PLAIN, OWNER))?.scope).toBe('person');
  });

  test('a session with source `bot` is never personal, even before its Bot record exists', () => {
    const facts = { projectId: PROJECT, createdBy: OWNER, visibility: 'private', origin: 'user', agentName: 'kortix', metadata: { source: 'bot' } };
    expect(isPersonalSession(facts, OWNER)).toBe(false);
    expect(isPersonalSession({ ...facts, metadata: {} }, OWNER)).toBe(true);
  });
});

describe('a new chat session mounts /drives/bot even when its box boots before the chat moves to it (I5)', () => {
  test('no platform record yet: no Bot folder; the record the create writes (`recordBotChatRun`): /Bots/<id> at /drives/bot, never /drives/me', async () => {
    // The race the create closes: provisioning is fire-and-forget, `current_session_id` still names the older session.
    expect((await planned(PROJECT, ACCOUNT, NEW_CHAT)).some((m) => m.startsWith('/Bots/'))).toBe(false);
    await recordBotChatRun({ botId: BOT, sessionId: NEW_CHAT, userId: OWNER, title: 'Chat with Ops' });
    const mounts = await planned(PROJECT, ACCOUNT, NEW_CHAT);
    expect(mounts).toContain(`/Bots/${BOT}@/drives/bot`);
    expect(mounts.some((m) => m.endsWith('@/drives/me'))).toBe(false);
    const [run] = await db.select().from(botRuns).where(eq(botRuns.sessionId, NEW_CHAT));
    expect(run).toMatchObject({ botId: BOT, trigger: 'chat', status: 'running', requestedByUserId: OWNER });
    // A second record (ensureBotChat's own insert, or a replay) writes no second row.
    await recordBotChatRun({ botId: BOT, sessionId: NEW_CHAT, userId: SAM, title: null });
    expect(await db.select().from(botRuns).where(eq(botRuns.sessionId, NEW_CHAT))).toHaveLength(1);
    await db.delete(botRuns).where(eq(botRuns.sessionId, NEW_CHAT));
  });
});

describe('only a session the platform made a Bot session names its Bot', () => {
  test('a child of a non-Bot session, and a lone session, that name the Bot mount no Bot folder and list no Bot memory', async () => {
    for (const sessionId of [SPOOF_CHILD, SPOOF_ROOT]) {
      expect((await planned(PROJECT, ACCOUNT, sessionId)).some((m) => m.startsWith('/Bots/'))).toBe(false);
      expect(await memoryTurnContext(PROJECT, sessionId, SAM)).toBeNull();
    }
  });

  test('a session with the Bot’s run row is trusted: the Bot’s genuine child still mounts its folder', async () => {
    await db.insert(botRuns).values({ botId: BOT, sessionId: SPOOF_ROOT, trigger: 'child', title: 't' });
    try {
      expect(await planned(PROJECT, ACCOUNT, SPOOF_ROOT)).toContain(`/Bots/${BOT}@/drives/bot`);
    } finally {
      await db.delete(botRuns).where(eq(botRuns.sessionId, SPOOF_ROOT));
    }
    expect(await planned(PROJECT, ACCOUNT, CHILD)).toContain(`/Bots/${BOT}@/drives/bot`);
  });
});

describe('a Bot session’s turn lists the Bot’s memory', () => {
  test('the chat lists every shared page, the summary included; the owner’s personal layer in a one-person Bot is named, not mounted', async () => {
    const turn = (await memoryTurnContext(PROJECT, CHAT, OWNER))!;
    expect(turn).not.toBeNull();
    expect(turn.system).toContain('### Ops: /drives/bot/Memory/\n');
    expect(turn.system).toContain('(conversation-summary.md)');
    expect(turn.system).toContain('(decisions/launch.md)');
    // A Bot chat box never mounts `/drives/me` (I1), so the personal layer is not readable in the box.
    expect(turn.system).toContain('### Your memory with Ops: not mounted in this thread');
    expect(turn.system).not.toContain('/drives/me');
    expect(turn.system).not.toContain(`/Bots/${BOT}`);
    expect(turn.firstTurn).toBe(true);
    expect(turn.loaded.map((layer) => [layer.layer_id, layer.scope, layer.page_ids.length])).toEqual([
      [`bot:${BOT}`, 'channel', 2],
      [`bot:${BOT}:me`, 'dm', 0],
    ]);
  });

  test('a child session the Bot started lists the same shared memory', async () => {
    const turn = (await memoryTurnContext(PROJECT, CHILD, OWNER))!;
    expect(turn.system).toContain('### Ops: /drives/bot/Memory/\n');
    expect(turn.system).toContain('(conversation-summary.md)');
    // The child box mounts no person folder: the personal layer is named, never listed.
    expect(turn.system).toContain('### Your memory with Ops: not mounted in this thread');
    expect(turn.system).not.toContain('preferences.md');
  });

  test('a prompt by someone other than the owner gets no personal layer', async () => {
    const turn = (await memoryTurnContext(PROJECT, CHAT, SAM))!;
    expect(turn.system).toContain('(conversation-summary.md)');
    expect(turn.system).not.toContain('Your memory with');
  });

  test('a Bot with a second person: the personal layer is never listed, not even to the owner', async () => {
    await db.insert(botMembers).values({ botId: BOT, principalType: 'member', principalId: SAM, addedByUserId: OWNER });
    try {
      const turn = (await memoryTurnContext(PROJECT, CHAT, OWNER))!;
      expect(turn.system).toContain('(conversation-summary.md)');
      expect(turn.system).not.toContain('Your memory with');
      expect(turn.system).not.toContain('preferences.md');
    } finally {
      await db.delete(botMembers).where(eq(botMembers.botId, BOT));
    }
  });

  test('a workspace Bot: no personal layer', async () => {
    await db.update(bots).set({ visibility: 'workspace' }).where(eq(bots.botId, BOT));
    try {
      expect((await memoryTurnContext(PROJECT, CHAT, OWNER))!.system).not.toContain('Your memory with');
    } finally {
      await db.update(bots).set({ visibility: 'private' }).where(eq(bots.botId, BOT));
    }
  });
});

describe('other sessions are unchanged', () => {
  test('a session in no space that is no Bot session gets no memory list', async () => {
    expect(await memoryTurnContext(PROJECT, PLAIN, OWNER)).toBeNull();
  });

  test('a Bot session in a project with `kortix_bot` off gets no memory list', async () => {
    expect(await memoryTurnContext(OFF_PROJECT, OFF_CHAT, OWNER)).toBeNull();
  });
});
