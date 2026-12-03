/**
 * Integration test (real local DB): a prompt to a Bot chat is stamped with
 * its sender (`botSenderPrefix`) only when the platform recorded the session
 * as that chat: the Bot's `current_session_id`, or a `chat` run of an older
 * generation. A session whose metadata names a Bot (`bot_id`, a client wrote
 * it) is never stamped, nor is a child run or a service account's prompt.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { accounts, botRuns, bots, projectSessions, projects, serviceAccounts } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import { botSenderPrefix } from '../projects/lib/bots/sender';
import { db } from '../shared/db';

const ACCOUNT = crypto.randomUUID();
const PROJECT = crypto.randomUUID();
const OWNER = crypto.randomUUID();
const SERVICE = crypto.randomUUID();
const BOT = crypto.randomUUID();
const CHAT = crypto.randomUUID();
const OLD_CHAT = crypto.randomUUID();
const CHILD = crypto.randomUUID();
const FORGED = crypto.randomUUID();

const session = (sessionId: string, metadata: Record<string, unknown> = {}) => ({
  sessionId,
  accountId: ACCOUNT,
  projectId: PROJECT,
  branchName: sessionId.slice(0, 8),
  createdBy: OWNER,
  agentName: 'kortix',
  visibility: 'private' as const,
  metadata,
});

beforeAll(async () => {
  await db.execute(
    sql`INSERT INTO auth.users (id, email, instance_id, aud, role) VALUES (${OWNER}::uuid, ${`bot-sender-${OWNER.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`,
  );
  await db.insert(accounts).values({ accountId: ACCOUNT, name: 'bot-sender' });
  await db.insert(projects).values({ projectId: PROJECT, accountId: ACCOUNT, name: 'bot-sender', repoUrl: 'https://example.test/s.git', metadata: { experimental: { kortix_bot: true } } });
  await db.insert(bots).values({ botId: BOT, projectId: PROJECT, name: 'Ops', ownerUserId: OWNER, visibility: 'private', currentSessionId: CHAT });
  await db.insert(projectSessions).values([
    // A chat created before Part B carried `bot_id`; the stamp no longer reads it.
    session(CHAT),
    session(OLD_CHAT, { bot_id: BOT, source: 'bot' }),
    { ...session(CHILD), parentSessionId: CHAT },
    // A client wrote `bot_id` and `source: bot` into its own session's metadata.
    session(FORGED, { bot_id: BOT, source: 'bot' }),
  ]);
  await db.insert(botRuns).values([
    { botId: BOT, sessionId: OLD_CHAT, trigger: 'chat', requestedByUserId: OWNER, status: 'done' },
    { botId: BOT, sessionId: CHILD, parentSessionId: CHAT, trigger: 'child', requestedByUserId: OWNER },
  ]);
  await db.insert(serviceAccounts).values({ serviceAccountId: SERVICE, accountId: ACCOUNT, name: 'bot-sender-sa', secretHash: 'x', publicPrefix: `ksa_${SERVICE.slice(0, 8)}`, createdBy: OWNER });
});

afterAll(async () => {
  await db.delete(serviceAccounts).where(eq(serviceAccounts.serviceAccountId, SERVICE));
  await db.delete(projects).where(eq(projects.projectId, PROJECT));
  await db.delete(accounts).where(eq(accounts.accountId, ACCOUNT));
  await db.execute(sql`DELETE FROM auth.users WHERE id = ${OWNER}::uuid`);
});

describe('botSenderPrefix', () => {
  test('the Bot’s current chat and an older chat run are stamped with the person', async () => {
    expect((await botSenderPrefix(CHAT, OWNER))?.id).toBe(OWNER);
    expect((await botSenderPrefix(OLD_CHAT, OWNER))?.id).toBe(OWNER);
  });

  test('a session whose metadata names a Bot, with no record, is not stamped', async () => {
    expect(await botSenderPrefix(FORGED, OWNER)).toBeNull();
  });

  test('a child run, a prompt with no person, and a service account are not stamped', async () => {
    expect(await botSenderPrefix(CHILD, OWNER)).toBeNull();
    expect(await botSenderPrefix(CHAT, null)).toBeNull();
    expect(await botSenderPrefix(CHAT, SERVICE)).toBeNull();
  });
});
