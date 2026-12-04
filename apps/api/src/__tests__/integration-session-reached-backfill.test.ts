/**
 * Integration test (real Postgres): the batched data pass
 * packages/db/migrations/20261204075143788_session_reached_by_others_backfill.concurrent.ts
 * marks every session that a person other than its creator can reach today
 * (`reached_by_others_at`), and nothing else. It walks the table in
 * session_id order, 1,000 rows per statement, and a second run changes
 * nothing.
 *
 * The file's database ran the migration when it was made, on an empty table.
 * Each test writes rows with no mark and runs the pass's `up` again through a
 * node-pg-migrate stand-in that sends each statement to this database.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { type SQL, eq, sql } from 'drizzle-orm';

const { projectSessionGroups, projectSessions } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { cleanupFixtures } = await import('./helpers/config-import');
const { installFollowSuite, person, startSession, world } = await import('./helpers/project-folder-follow');

installFollowSuite('session-reached-backfill');
afterAll(cleanupFixtures);

const MIGRATION = join(import.meta.dir, '../../../../packages/db/migrations/20261204075143788_session_reached_by_others_backfill.concurrent.ts');

type Pgm = { noTransaction: () => void; db: { query: (text: string, values?: unknown[]) => Promise<{ rows: Record<string, unknown>[]; rowCount: number }> } };

/** Runs the pass's `up` against this database; answers the statements it sent. */
async function runBackfill(): Promise<string[]> {
  const { up } = (await import(MIGRATION)) as { up: (pgm: Pgm) => Promise<void> };
  const sent: string[] = [];
  let noTransaction = false;
  await up({
    noTransaction: () => {
      noTransaction = true;
    },
    db: {
      query: async (text, values = []) => {
        sent.push(text.trim().split('\n')[0]!.trim());
        // `$n` placeholders become bound parameters.
        const chunks: SQL[] = text.split(/\$(\d+)/).map((part, i) => (i % 2 ? sql`${values[Number(part) - 1]}` : sql.raw(part)));
        const rows = (await db.execute(sql.join(chunks, sql``))) as unknown as Record<string, unknown>[];
        return { rows, rowCount: rows.length };
      },
    },
  });
  expect(noTransaction).toBe(true);
  return sent;
}

async function markOf(sessionId: string): Promise<Date | null> {
  const [row] = await db.select({ at: projectSessions.reachedByOthersAt }).from(projectSessions).where(eq(projectSessions.sessionId, sessionId));
  return row?.at ?? null;
}

describe('session_reached_by_others_backfill', () => {
  test('marks the reachable rows with no mark, leaves a private never-reached row and an earlier mark alone, and a second run changes nothing', async () => {
    const w = await world('reached-backfill');
    const launcher = await person(w, 'launcher', { projectRole: 'manager' });
    const shared = (await startSession(w, launcher)).sessionId;
    const startedByShared = (await startSession(w, launcher)).sessionId;
    const inSpace = (await startSession(w, launcher)).sessionId;
    const own = (await startSession(w, launcher)).sessionId;
    const earlier = (await startSession(w, launcher)).sessionId;
    const [space] = await db
      .insert(projectSessionGroups)
      .values({ accountId: w.accountId, projectId: w.projectId, name: 'space-backfill', position: 0, visibility: 'project', createdBy: launcher.userId })
      .returning({ groupId: projectSessionGroups.groupId });
    await db.update(projectSessions).set({ visibility: 'project' }).where(eq(projectSessions.sessionId, shared));
    await db.update(projectSessions).set({ parentSessionId: shared }).where(eq(projectSessions.sessionId, startedByShared));
    await db.update(projectSessions).set({ groupId: space!.groupId }).where(eq(projectSessions.sessionId, inSpace));
    const firstMark = new Date('2026-01-02T03:04:05.000Z');
    await db.update(projectSessions).set({ reachedByOthersAt: firstMark }).where(eq(projectSessions.sessionId, earlier));
    // 2,100 shared rows more: the walk takes three statements of 1,000 rows and one past the end.
    await db.execute(sql`
      insert into kortix.project_sessions (session_id, account_id, project_id, branch_name, created_by, visibility, origin, agent_name, metadata)
      select 'bulk-' || lpad(i::text, 5, '0'), ${w.accountId}::uuid, ${w.projectId}::uuid, 'session/bulk-' || i, ${launcher.userId}::uuid, 'project', 'user', 'helper', '{}'::jsonb
        from generate_series(1, 2100) i`);

    const sent = await runBackfill();
    expect(sent.filter((s) => s.startsWith('with win as')).length).toBe(4);
    for (const id of [shared, startedByShared, inSpace]) expect(await markOf(id)).toBeInstanceOf(Date);
    expect(await markOf(own)).toBeNull();
    expect(await markOf(earlier)).toEqual(firstMark);
    const [bulk] = (await db.execute(sql`
      select count(*)::int as "all", count(reached_by_others_at)::int as marked
        from kortix.project_sessions where session_id like 'bulk-%'`)) as unknown as Array<{ all: number; marked: number }>;
    expect(bulk).toEqual({ all: 2100, marked: 2100 });

    const marks = async () =>
      (await db.execute(sql`select session_id, reached_by_others_at::text as at from kortix.project_sessions where project_id = ${w.projectId}::uuid order by session_id`)) as unknown as unknown[];
    const before = await marks();
    await runBackfill();
    expect(await marks()).toEqual(before);
  });
});
