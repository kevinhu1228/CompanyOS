-- Migration: gateway_logs_account_time_covering_restore_name
--
-- SAFETY HEADER (house rules -- see packages/db/MIGRATIONS.md#zero-downtime-rules).
set lock_timeout = '2s';
set statement_timeout = '30s';

-- Step 3 of 3 of the replace started in 20261204190000000. The v2 index
-- (INCLUDE extended with actor_user_id for the per-member cost series) takes
-- back the canonical name that packages/db/src/schema/kortix.ts declares by
-- relation only (INCLUDE lists are inexpressible there), so the drizzle
-- snapshot needs no change.
--
-- mixed-version-safe: this renames the index 20261204190000000 built; the
-- planner matches indexes by definition, never by name, and no code
-- references index names, so old and new code are served identically before
-- and after the rename. ALTER INDEX ... RENAME is a catalog-only change
-- under a brief lock on the index itself.

ALTER INDEX IF EXISTS "kortix"."idx_gateway_logs_account_time_covering_v2"
  RENAME TO "idx_gateway_logs_account_time_covering";
