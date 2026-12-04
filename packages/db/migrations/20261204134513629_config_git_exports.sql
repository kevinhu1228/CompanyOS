-- Migration: config_git_exports
--
-- SAFETY HEADER (house rules -- see packages/db/MIGRATIONS.md#zero-downtime-rules).
-- Tune these down further for large/hot tables; raise statement_timeout only
-- for an operation you've deliberately reasoned about (e.g. a NOT VALID
-- constraint's later VALIDATE, or a batched backfill with its own paging).
set lock_timeout = '2s';
set statement_timeout = '30s';

-- The git export status of a workspace's config volume (Config Volume Plan
-- P7.1): one row per project the export job (worker/jobs/config-git-export.ts)
-- looked at. Expand-only: the table is new and empty, so its two foreign keys
-- scan nothing; each takes a brief SHARE ROW EXCLUSIVE lock on its parent
-- (projects, workspaces), bounded by lock_timeout. RLS is on with no policy:
-- only the API reads it. No backfill: the job writes a row the first time it
-- looks at a project. Rollback: a forward migration that drops the table (git
-- keeps what was exported; the job reads its trailer again).

CREATE TABLE "kortix"."config_git_exports" (
	"project_id" uuid PRIMARY KEY NOT NULL,
	"last_version_id" text,
	"last_commit_sha" text,
	"status" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone,
	"last_error_code" text,
	"failed_head_version_id" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "config_git_exports_status_check" CHECK ("kortix"."config_git_exports"."status" IN ('ok', 'retrying', 'failed', 'skipped'))
);
--> statement-breakpoint
ALTER TABLE "kortix"."config_git_exports" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "kortix"."config_git_exports" ADD CONSTRAINT "config_git_exports_project_id_projects_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "kortix"."projects"("project_id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
-- The R2a workspace twin of the project reference (learning
-- 2026-11-20T094605Z): NO ACTION, checked at commit, after the
-- project-to-workspace reconciliation triggers ran. The projects key keeps
-- the cascade.
ALTER TABLE "kortix"."config_git_exports"
  ADD CONSTRAINT "config_git_exports_project_id_workspaces_fk"
  FOREIGN KEY ("project_id") REFERENCES "kortix"."workspaces" ("workspace_id")
  ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED NOT VALID;
