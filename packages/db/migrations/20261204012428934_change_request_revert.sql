-- Migration: change_request_revert
--
-- SAFETY HEADER (house rules -- see packages/db/MIGRATIONS.md#zero-downtime-rules).
-- Tune these down further for large/hot tables; raise statement_timeout only
-- for an operation you've deliberately reasoned about (e.g. a NOT VALID
-- constraint's later VALIDATE, or a batched backfill with its own paging).
set lock_timeout = '2s';
set statement_timeout = '30s';

-- The revert record of a merged change request
-- (POST .../change-requests/:crId/revert). Three nullable columns with no
-- default: each ADD COLUMN changes the catalog only and rewrites no row. No
-- backfill: a request merged before this migration has no revert. Code that
-- predates it never reads the columns.

ALTER TABLE "kortix"."change_requests" ADD COLUMN "reverted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "kortix"."change_requests" ADD COLUMN "reverted_by" uuid;--> statement-breakpoint
ALTER TABLE "kortix"."change_requests" ADD COLUMN "revert_commit_sha" text;