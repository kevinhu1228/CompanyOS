-- Migration: data_boundary_workspace_volume_guard
--
-- SAFETY HEADER (house rules -- see packages/db/MIGRATIONS.md#zero-downtime-rules).
set lock_timeout = '2s';
set statement_timeout = '30s';

-- EU data boundary write guard for a session's /workspace volume
-- (project_sessions.metadata.workspace_volume.location; NULL = the Platinum
-- home region, EU). Every box of a session starts in its volume's region
-- (apps/api/src/platform/services/workspace-volume.ts), so a session on a
-- volume outside the EU is a turn-on blocker while it is not deleted
-- (apps/api/src/accounts/data-boundary.ts foreignSessionSandboxes).
--
-- POST /sessions opens the volume early and writes the session row later, in
-- its own transaction. A create in flight while the switch turns on would
-- otherwise record a volume outside the EU after the turn-on read its
-- blockers. These triggers refuse that row with the function and the account
-- row lock of 20261202205151102_data_boundary_write_guard (feature
-- sandbox_region, SQLSTATE KB001, answered as 403 data_boundary). The refused
-- create leaves no row, so the early open is deleted as unrecorded.
--
-- LOCKS: CREATE TRIGGER takes SHARE ROW EXCLUSIVE on project_sessions for a
-- catalog change only: no table scan, no rewrite. lock_timeout above bounds
-- the wait. The WHEN clauses keep the function off the hot path: a session in
-- the EU, and an ordinary metadata write that leaves the volume and the
-- tombstone as they are, never call it.
--
-- MIXED VERSIONS: old code writes the same rows; the switch refuses a volume
-- outside the EU at the create gate already, so old writers are refused only
-- in the race this closes.
--
-- ROLL BACK: drop the two triggers.

DROP TRIGGER IF EXISTS refuse_outside_data_boundary ON "kortix"."project_sessions";--> statement-breakpoint
-- A new session on a volume outside the EU.
CREATE TRIGGER refuse_outside_data_boundary
  BEFORE INSERT ON "kortix"."project_sessions"
  FOR EACH ROW WHEN (coalesce(NEW.metadata->'workspace_volume'->>'location', 'eu') NOT LIKE 'eu%')
  EXECUTE FUNCTION kortix.refuse_write_outside_data_boundary();--> statement-breakpoint
DROP TRIGGER IF EXISTS refuse_moving_outside_data_boundary ON "kortix"."project_sessions";--> statement-breakpoint
-- A session that moves its volume outside the EU, or a deleted session on a
-- volume outside the EU brought back (a restore lifts `deletedAt`).
CREATE TRIGGER refuse_moving_outside_data_boundary
  BEFORE UPDATE OF metadata ON "kortix"."project_sessions"
  FOR EACH ROW WHEN (
    coalesce(NEW.metadata->'workspace_volume'->>'location', 'eu') NOT LIKE 'eu%'
    AND NOT (NEW.metadata ? 'deletedAt')
    AND (
      (OLD.metadata ? 'deletedAt')
      OR (OLD.metadata->'workspace_volume'->>'location') IS DISTINCT FROM (NEW.metadata->'workspace_volume'->>'location')
    )
  )
  EXECUTE FUNCTION kortix.refuse_write_outside_data_boundary();
