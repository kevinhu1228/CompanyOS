-- Migration: session_reached_by_others
--
-- When a person other than the session's creator could first reach it (its
-- sharing, a Space, a session up its chain of starters). The API sets it once
-- and never clears it (apps/api/src/drives/session-reach.ts): a marked session
-- never mounts its creator's personal folders again. A nullable column with no
-- default: a catalog-only change, no table rewrite. The existing rows are
-- marked by the batched pass 20261204075143788_session_reached_by_others_backfill.concurrent.ts.
set lock_timeout = '2s';
set statement_timeout = '30s';

ALTER TABLE "kortix"."project_sessions" ADD COLUMN "reached_by_others_at" timestamp with time zone;
