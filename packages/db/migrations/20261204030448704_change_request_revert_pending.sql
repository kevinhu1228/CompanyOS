-- Migration: change_request_revert_pending
--
-- SAFETY HEADER (house rules -- see packages/db/MIGRATIONS.md#zero-downtime-rules).
-- Tune these down further for large/hot tables; raise statement_timeout only
-- for an operation you've deliberately reasoned about (e.g. a NOT VALID
-- constraint's later VALIDATE, or a batched backfill with its own paging).
set lock_timeout = '2s';
set statement_timeout = '30s';

-- The revert commit the service built, stored before its push
-- (POST .../change-requests/:crId/revert). A later revert that builds nothing
-- records this commit when the base branch holds it: the push landed and the
-- record write after it failed. One nullable column with no default: ADD
-- COLUMN changes the catalog only and rewrites no row. No backfill: null
-- means no revert commit is in flight. Code that predates it never reads the
-- column.

ALTER TABLE "kortix"."change_requests" ADD COLUMN "revert_pending_commit_sha" text;
