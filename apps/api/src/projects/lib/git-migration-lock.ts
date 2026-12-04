import { sql } from 'drizzle-orm';
import { db, withDbTransaction } from '../../shared/db';

export class GitMigrationBusyError extends Error {}

/** Shared with the session/change-request DB triggers, including other API replicas. */
export async function withProjectGitWrite<T>(projectId: string, action: () => Promise<T>): Promise<T> {
  return withDbTransaction(async () => {
    const result = await db.execute(sql`select pg_try_advisory_xact_lock_shared(hashtextextended(${projectId}, 5409)) as locked`);
    if (!result[0]?.locked) throw new GitMigrationBusyError('Repository migration in progress; retry later');
    return action();
  });
}
