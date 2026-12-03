/**
 * Integration test (real local DB): the `bot-runs` sweep settles a running
 * Bot run whose session ended without a subagent notice. A completed session
 * settles `done`, a failed or deleted one `failed`, and one stopped for more
 * than 6 h `done`. A session stopped less than 6 h ago, a running session and
 * the Bot chat run stay running.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { accounts, botRuns, bots, projectSessions, projects } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import { sweepStaleBotRuns } from '../projects/lib/bots/runs';
import { db } from '../shared/db';

const ACCOUNT = crypto.randomUUID();
const PROJECT = crypto.randomUUID();
const OWNER = crypto.randomUUID();
const BOT = crypto.randomUUID();
const NOW = new Date('2026-12-02T12:00:00Z');
const HOUR = 60 * 60_000;

const S = {
  chat: crypto.randomUUID(),
  completed: crypto.randomUUID(),
  failed: crypto.randomUUID(),
  deleted: crypto.randomUUID(),
  softDeleted: crypto.randomUUID(),
  stoppedOld: crypto.randomUUID(),
  stoppedRecent: crypto.randomUUID(),
  running: crypto.randomUUID(),
  nullDeletedAt: crypto.randomUUID(),
};

type SessionStatus = 'running' | 'stopped' | 'failed' | 'completed';
const session = (sessionId: string, status: SessionStatus, updatedAt: Date, metadata: Record<string, unknown> = {}) => ({
  sessionId,
  accountId: ACCOUNT,
  projectId: PROJECT,
  branchName: sessionId.slice(0, 8),
  createdBy: OWNER,
  agentName: 'kortix',
  visibility: 'private' as const,
  parentSessionId: S.chat,
  status,
  updatedAt,
  metadata,
});

const run = (sessionId: string, trigger: 'chat' | 'child' | 'schedule' | 'channel') => ({
  botId: BOT,
  sessionId,
  parentSessionId: trigger === 'chat' ? null : S.chat,
  trigger,
  requestedByUserId: trigger === 'schedule' ? null : OWNER,
});

beforeAll(async () => {
  await db.execute(
    sql`INSERT INTO auth.users (id, email, instance_id, aud, role) VALUES (${OWNER}::uuid, ${`bot-runs-${OWNER.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`,
  );
  await db.insert(accounts).values({ accountId: ACCOUNT, name: 'bot-runs-sweep' });
  await db.insert(projects).values({ projectId: PROJECT, accountId: ACCOUNT, name: 'bot-runs-sweep', repoUrl: 'https://example.test/r.git', metadata: { experimental: { kortix_bot: true } } });
  await db.insert(bots).values({ botId: BOT, projectId: PROJECT, name: 'Ops', ownerUserId: OWNER, visibility: 'private', currentSessionId: S.chat });
  await db.insert(projectSessions).values([
    { ...session(S.chat, 'completed', new Date(NOW.getTime() - 24 * HOUR)), parentSessionId: null },
    session(S.completed, 'completed', NOW),
    session(S.failed, 'failed', NOW),
    session(S.softDeleted, 'running', NOW, { deletedAt: NOW.toISOString() }),
    session(S.stoppedOld, 'stopped', new Date(NOW.getTime() - 7 * HOUR)),
    session(S.stoppedRecent, 'stopped', new Date(NOW.getTime() - 1 * HOUR)),
    session(S.running, 'running', new Date(NOW.getTime() - 48 * HOUR)),
    // `deletedAt: null` is no tombstone (`sessionIsTombstoned` needs a string).
    session(S.nullDeletedAt, 'running', NOW, { deletedAt: null }),
  ]);
  // S.deleted has no session row: the session was deleted for good.
  await db
    .insert(botRuns)
    .values([
      run(S.chat, 'chat'),
      run(S.completed, 'child'),
      run(S.failed, 'schedule'),
      run(S.deleted, 'channel'),
      run(S.softDeleted, 'child'),
      run(S.stoppedOld, 'child'),
      run(S.stoppedRecent, 'child'),
      run(S.running, 'child'),
      run(S.nullDeletedAt, 'child'),
    ]);
});

afterAll(async () => {
  await db.delete(projects).where(eq(projects.projectId, PROJECT));
  await db.delete(accounts).where(eq(accounts.accountId, ACCOUNT));
  await db.execute(sql`DELETE FROM auth.users WHERE id = ${OWNER}::uuid`);
});

const statusOf = async (sessionId: string) => {
  const [row] = await db.select({ status: botRuns.status, finishedAt: botRuns.finishedAt }).from(botRuns).where(eq(botRuns.sessionId, sessionId));
  return row;
};

describe('sweepStaleBotRuns', () => {
  test('settles every running run whose session ended, and only those', async () => {
    const result = await sweepStaleBotRuns(NOW);
    expect(result).toEqual({ settled: 5 });

    expect((await statusOf(S.completed))?.status).toBe('done');
    expect((await statusOf(S.failed))?.status).toBe('failed');
    expect((await statusOf(S.deleted))?.status).toBe('failed');
    expect((await statusOf(S.softDeleted))?.status).toBe('failed');
    expect((await statusOf(S.stoppedOld))?.status).toBe('done');
    for (const id of [S.completed, S.failed, S.deleted, S.softDeleted, S.stoppedOld]) {
      expect((await statusOf(id))?.finishedAt).not.toBeNull();
    }

    // A session stopped 1 h ago may still resume; a running session is live; the chat is never swept.
    for (const id of [S.stoppedRecent, S.running, S.nullDeletedAt, S.chat]) {
      const row = await statusOf(id);
      expect(row?.status).toBe('running');
      expect(row?.finishedAt).toBeNull();
    }
  });

  test('a second tick settles nothing: a settled run keeps its first result', async () => {
    expect(await sweepStaleBotRuns(NOW)).toEqual({ settled: 0 });
    expect((await statusOf(S.completed))?.status).toBe('done');
  });
});
