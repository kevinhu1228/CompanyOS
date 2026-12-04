import { test, expect } from 'bun:test';
import postgres from 'postgres';

// Exercise the actual database functions/triggers with two independent connections.
test('migration excludes proxy pushes, session creation and CR writes across connections; rollback releases lock', async () => {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error('TEST_DATABASE_URL is required');
  const first = postgres(url, { max: 1 });
  const second = postgres(url, { max: 1 });
  const id = '00000000-0000-4000-a000-000000005409';
  const stopped = 'migration-stopped-session';
  const provisioning = 'migration-provisioning-session';
  try {
    // Session rows of the migrating project, without their parent rows.
    await first.begin(async tx => {
      await tx`set local session_replication_role = replica`;
      await tx`insert into kortix.project_sessions (session_id, account_id, project_id, branch_name, status) values (${stopped}, ${id}, ${id}, 'stopped', 'stopped')`;
      await tx`insert into kortix.project_sessions (session_id, account_id, project_id, branch_name, status) values (${provisioning}, ${id}, ${id}, 'provisioning', 'provisioning')`;
    });
    await first.begin(async tx => {
      await tx`select pg_advisory_xact_lock(hashtextextended(${id}, 5409))`;
      const [writer] = await second`select pg_try_advisory_xact_lock_shared(hashtextextended(${id}, 5409)) as locked`;
      expect(writer?.locked).toBe(false);
      // BEFORE triggers reject even before foreign keys/required fields run.
      // Promise.resolve sends the lazy postgres.js query; Bun 1.4.3's `rejects` never does.
      const refusal = (query: PromiseLike<unknown>) => Promise.resolve(query).then(() => 'accepted', (error: Error) => error.message);
      expect(await refusal(second`insert into kortix.project_sessions (session_id, project_id) values ('migration-race', ${id})`)).toContain('migration in progress');
      expect(await refusal(second`insert into kortix.change_requests (project_id) values (${id})`)).toContain('migration in progress');
      // Only a write that starts a writer waits for the migration: a stopped
      // session's other updates pass, its activation is refused.
      expect(await refusal(second`update kortix.project_sessions set metadata = '{"swept":true}' where session_id = ${stopped}`)).toBe('accepted');
      expect(await refusal(second`update kortix.project_sessions set status = 'stopped' where session_id = ${stopped}`)).toBe('accepted');
      expect(await refusal(second`update kortix.project_sessions set status = 'running' where session_id = ${stopped}`)).toContain('migration in progress');
      // A session already active only moves between active states: not a new writer.
      expect(await refusal(second`update kortix.project_sessions set status = 'running' where session_id = ${provisioning}`)).toBe('accepted');
      throw new Error('rollback');
    }).catch(error => { if (error.message !== 'rollback') throw error; });
    await second.begin(async tx => {
      const [writer] = await tx`select pg_try_advisory_xact_lock_shared(hashtextextended(${id}, 5409)) as locked`;
      expect(writer?.locked).toBe(true);
      const [migration] = await first`select pg_try_advisory_xact_lock(hashtextextended(${id}, 5409)) as locked`;
      expect(migration?.locked).toBe(false);
    });
    const [released] = await first`select pg_try_advisory_xact_lock(hashtextextended(${id}, 5409)) as locked`;
    expect(released?.locked).toBe(true);
  } finally {
    await first`delete from kortix.project_sessions where session_id in (${stopped}, ${provisioning})`;
    await first.end(); await second.end();
  }
});
