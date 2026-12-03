/**
 * Integration test (real local DB): the idempotency key of a Bot chat create.
 * A create that failed or was dead-lettered must not poison the Bot: the next
 * open makes a fresh attempt under a new key. A create that is still queued or
 * running keeps its key, so two concurrent first opens converge on one session.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { accounts, projects, sessionLifecycleCommands } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import { botChatCreateKey } from '../projects/lib/bots/chat-key';
import { db } from '../shared/db';

const ACCOUNT = crypto.randomUUID();
const PROJECT = crypto.randomUUID();
const OTHER_ACCOUNT = crypto.randomUUID();
const OTHER_PROJECT = crypto.randomUUID();
const OWNER = crypto.randomUUID();

type Status = 'queued' | 'running' | 'succeeded' | 'failed' | 'dead_lettered';

async function seed(key: string, status: Status, opts: { other?: boolean; commandType?: string } = {}) {
  await db.insert(sessionLifecycleCommands).values({
    commandType: opts.commandType ?? 'create_session',
    source: 'bot',
    status,
    projectId: opts.other ? OTHER_PROJECT : PROJECT,
    accountId: opts.other ? OTHER_ACCOUNT : ACCOUNT,
    actorUserId: OWNER,
    idempotencyKey: key,
    lastError: status === 'dead_lettered' || status === 'failed' ? 'KORTIX_URL_UNREACHABLE' : null,
  });
}

beforeAll(async () => {
  await db.execute(
    sql`INSERT INTO auth.users (id, email, instance_id, aud, role) VALUES (${OWNER}::uuid, ${`bot-chat-key-${OWNER.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`,
  );
  await db.insert(accounts).values([
    { accountId: ACCOUNT, name: 'bot-chat-key' },
    { accountId: OTHER_ACCOUNT, name: 'bot-chat-key-2' },
  ]);
  await db.insert(projects).values([
    { projectId: PROJECT, accountId: ACCOUNT, name: 'bot-chat-key', repoUrl: 'https://example.test/k.git' },
    { projectId: OTHER_PROJECT, accountId: OTHER_ACCOUNT, name: 'bot-chat-key-2', repoUrl: 'https://example.test/k2.git' },
  ]);
});

afterAll(async () => {
  await db.delete(projects).where(eq(projects.projectId, PROJECT));
  await db.delete(projects).where(eq(projects.projectId, OTHER_PROJECT));
  await db.delete(accounts).where(eq(accounts.accountId, ACCOUNT));
  await db.delete(accounts).where(eq(accounts.accountId, OTHER_ACCOUNT));
  await db.execute(sql`DELETE FROM auth.users WHERE id = ${OWNER}::uuid`);
});

describe('botChatCreateKey', () => {
  test('no earlier create: the plain generation key', async () => {
    const bot = crypto.randomUUID();
    expect(await botChatCreateKey(PROJECT, bot, 1)).toBe(`bot-chat:${bot}:1`);
  });

  test('a dead-lettered create: the next open uses a new key', async () => {
    const bot = crypto.randomUUID();
    await seed(`bot-chat:${bot}:1`, 'dead_lettered');
    expect(await botChatCreateKey(PROJECT, bot, 1)).toBe(`bot-chat:${bot}:1:retry-1`);
  });

  test('a failed create: the next open uses a new key', async () => {
    const bot = crypto.randomUUID();
    await seed(`bot-chat:${bot}:1`, 'failed');
    expect(await botChatCreateKey(PROJECT, bot, 1)).toBe(`bot-chat:${bot}:1:retry-1`);
  });

  test('a queued or running create keeps its key, so concurrent opens dedupe', async () => {
    const queued = crypto.randomUUID();
    await seed(`bot-chat:${queued}:1`, 'queued');
    expect(await botChatCreateKey(PROJECT, queued, 1)).toBe(`bot-chat:${queued}:1`);

    const running = crypto.randomUUID();
    await seed(`bot-chat:${running}:1`, 'dead_lettered');
    await seed(`bot-chat:${running}:1:retry-1`, 'running');
    const [a, b] = await Promise.all([botChatCreateKey(PROJECT, running, 1), botChatCreateKey(PROJECT, running, 1)]);
    expect(a).toBe(`bot-chat:${running}:1:retry-1`);
    expect(b).toBe(a);
  });

  test('a succeeded create keeps its key, so its session is adopted', async () => {
    const bot = crypto.randomUUID();
    await seed(`bot-chat:${bot}:2`, 'succeeded');
    expect(await botChatCreateKey(PROJECT, bot, 2)).toBe(`bot-chat:${bot}:2`);
  });

  test('every failed attempt moves the key on by one', async () => {
    const bot = crypto.randomUUID();
    await seed(`bot-chat:${bot}:3`, 'dead_lettered');
    await seed(`bot-chat:${bot}:3:retry-1`, 'dead_lettered');
    expect(await botChatCreateKey(PROJECT, bot, 3)).toBe(`bot-chat:${bot}:3:retry-2`);
  });

  test('failures of another generation, another project, or another command type do not count', async () => {
    const bot = crypto.randomUUID();
    await seed(`bot-chat:${bot}:1`, 'dead_lettered');
    await seed(`bot-chat:${bot}:10`, 'dead_lettered');
    await seed(`bot-chat:${bot}:2`, 'dead_lettered', { other: true });
    await seed(`bot-chat:${bot}:2:retry-9`, 'dead_lettered', { commandType: 'send_message' });
    expect(await botChatCreateKey(PROJECT, bot, 2)).toBe(`bot-chat:${bot}:2`);
  });
});
