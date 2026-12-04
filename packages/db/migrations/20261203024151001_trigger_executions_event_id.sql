-- Migration: trigger_executions_event_id
--
-- SAFETY HEADER (house rules -- see packages/db/MIGRATIONS.md#zero-downtime-rules).
-- Tune these down further for large/hot tables; raise statement_timeout only
-- for an operation you've deliberately reasoned about (e.g. a NOT VALID
-- constraint's later VALIDATE, or a batched backfill with its own paging).
set lock_timeout = '2s';
set statement_timeout = '30s';

-- The events-first cutover (.agents/skills/learnings/work/event-core/design.md,
-- phase 4): every handler run is a row of project_trigger_executions that
-- names the workspace event it reacts to, and the fire key its source named.
-- Two nullable columns on an existing table: a metadata-only change, no
-- rewrite. Code from before this migration never reads them. The index on
-- them is built CONCURRENTLY in the next migration.
--
-- ROLL BACK: a forward migration that drops the two columns.

ALTER TABLE "kortix"."project_trigger_executions" ADD COLUMN "event_id" uuid;--> statement-breakpoint
ALTER TABLE "kortix"."project_trigger_executions" ADD COLUMN "fire_key" text;
