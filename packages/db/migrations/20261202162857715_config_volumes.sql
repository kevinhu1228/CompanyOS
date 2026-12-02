-- Migration: config_volumes
--
-- SAFETY HEADER (house rules -- see packages/db/MIGRATIONS.md#zero-downtime-rules).
-- Tune these down further for large/hot tables; raise statement_timeout only
-- for an operation you've deliberately reasoned about (e.g. a NOT VALID
-- constraint's later VALIDATE, or a batched backfill with its own paging).
set lock_timeout = '2s';
set statement_timeout = '30s';

-- The config volume of a workspace (Config Volume Plan P3.1): one row per
-- project that has one, created on first use. Additive: the table is new and
-- empty, so its two foreign keys scan nothing; each takes a brief SHARE ROW
-- EXCLUSIVE lock on its parent (projects, workspaces), bounded by
-- lock_timeout. RLS is on with no policy: only the API reads it. No backfill.
-- Rollback: a forward migration that drops the trigger, the function and the
-- table (queue the volumes first: the trigger is what deletes them).

CREATE TABLE "kortix"."config_volumes" (
	"project_id" uuid PRIMARY KEY NOT NULL,
	"volume_id" text NOT NULL,
	"head_version_id" text,
	"region" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "config_volumes_volume_id_key" UNIQUE("volume_id")
);
--> statement-breakpoint
ALTER TABLE "kortix"."config_volumes" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "kortix"."config_volumes" ADD CONSTRAINT "config_volumes_project_id_projects_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "kortix"."projects"("project_id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
-- The R2a workspace twin of the project reference (learning
-- 2026-11-20T094605Z): NO ACTION, checked at commit, after the
-- project-to-workspace reconciliation triggers ran. The projects key keeps
-- the cascade.
ALTER TABLE "kortix"."config_volumes"
  ADD CONSTRAINT "config_volumes_project_id_workspaces_fk"
  FOREIGN KEY ("project_id") REFERENCES "kortix"."workspaces" ("workspace_id")
  ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED NOT VALID;
--> statement-breakpoint
-- Every delete path of the row (a workspace delete, an account erasure, the
-- retention backstop: each deletes the project, which cascades here) queues
-- the volume, in its region; the API's drive worker drains the queue
-- (worker/jobs/drive.ts, DELETE ?missing_ok=true). Platinum addresses a volume
-- by id or by name, so the queue's volume_name holds the volume id.
CREATE OR REPLACE FUNCTION kortix.queue_config_volume_deletion() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO kortix.platinum_volume_deletions (volume_name, region, reason)
  VALUES (OLD.volume_id, OLD.region, 'config_volume_deleted')
  ON CONFLICT (volume_name) DO NOTHING;
  RETURN OLD;
END
$$;
--> statement-breakpoint
CREATE TRIGGER config_volumes_queue_volume_deletion
AFTER DELETE ON kortix.config_volumes
FOR EACH ROW EXECUTE FUNCTION kortix.queue_config_volume_deletion();
