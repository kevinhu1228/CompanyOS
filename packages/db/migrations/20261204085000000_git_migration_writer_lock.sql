-- Migration: git_migration_writer_lock
-- Session and CR writes cannot race a repository history migration. Locks are
-- transaction-scoped and release automatically on disconnect/rollback.
-- Only a write that starts a writer takes the shared lock: a new row, a session
-- turning active from an inactive state, a change request (re)opening. The
-- active set is ACTIVE_SESSION_STATUSES (apps/api/src/projects/lib/session-status.ts). Other updates (account-wide
-- status sweeps, batch backfills) never wait on, or fail for, a migration.
-- LOCKS: short SHARE ROW EXCLUSIVE while adding triggers; no row backfill.
-- Rollback: DROP TRIGGER the four triggers below, then
-- DROP FUNCTION kortix.guard_git_migration_writer().
SET lock_timeout = '5s';
SET statement_timeout = '30s';

CREATE FUNCTION kortix.guard_git_migration_writer() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NOT pg_try_advisory_xact_lock_shared(hashtextextended(NEW.project_id::text, 5409)) THEN
    RAISE EXCEPTION 'Repository migration in progress; retry later' USING ERRCODE = '55P03';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER guard_git_migration_session_insert
BEFORE INSERT ON kortix.project_sessions
FOR EACH ROW EXECUTE FUNCTION kortix.guard_git_migration_writer();

CREATE TRIGGER guard_git_migration_session_activate
BEFORE UPDATE OF status ON kortix.project_sessions
FOR EACH ROW
WHEN (NEW.status::text IN ('queued', 'branching', 'provisioning', 'running')
  AND OLD.status::text NOT IN ('queued', 'branching', 'provisioning', 'running'))
EXECUTE FUNCTION kortix.guard_git_migration_writer();

CREATE TRIGGER guard_git_migration_change_request_insert
BEFORE INSERT ON kortix.change_requests
FOR EACH ROW EXECUTE FUNCTION kortix.guard_git_migration_writer();

CREATE TRIGGER guard_git_migration_change_request_open
BEFORE UPDATE OF status ON kortix.change_requests
FOR EACH ROW
WHEN (NEW.status::text = 'open' AND OLD.status::text IS DISTINCT FROM 'open')
EXECUTE FUNCTION kortix.guard_git_migration_writer();
