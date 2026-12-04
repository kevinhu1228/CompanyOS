-- Migration: change_request_revert_pending_list
--
-- SAFETY HEADER (house rules -- see packages/db/MIGRATIONS.md#zero-downtime-rules).
-- Tune these down further for large/hot tables; raise statement_timeout only
-- for an operation you've deliberately reasoned about (e.g. a NOT VALID
-- constraint's later VALIDATE, or a batched backfill with its own paging).
set lock_timeout = '2s';
set statement_timeout = '30s';

-- Every revert commit the service built for one merge, each stored before its
-- push (POST .../change-requests/:crId/revert), at most a few per merge. Two
-- reverts of one merge at once each store their own commit: a list keeps the
-- commit of the push that landed when the other attempt stores after it. A
-- later revert that builds nothing records whichever stored commit the base
-- branch holds. One nullable column with no default: ADD COLUMN changes the
-- catalog only and rewrites no row. No backfill: null means no revert commit
-- is in flight. The single-commit column revert_pending_commit_sha stays: an
-- API build that writes it may run during the deploy. New code never reads it.

ALTER TABLE "kortix"."change_requests" ADD COLUMN "revert_pending_commit_shas" text[];
