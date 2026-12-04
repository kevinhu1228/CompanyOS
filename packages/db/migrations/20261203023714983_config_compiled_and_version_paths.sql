-- Migration: config_compiled_and_version_paths
--
-- SAFETY HEADER (house rules -- see packages/db/MIGRATIONS.md#zero-downtime-rules).
-- Tune these down further for large/hot tables; raise statement_timeout only
-- for an operation you've deliberately reasoned about (e.g. a NOT VALID
-- constraint's later VALIDATE, or a batched backfill with its own paging).
set lock_timeout = '2s';
set statement_timeout = '30s';

-- The compiled config cache and the path index of config volumes (Config
-- Volume Plan P3.3; apps/api/src/projects/config-volume/compiled.ts, paths.ts).
-- config_compiled holds what one compile READ at a version (`source`, json);
-- the API derives the compiled config from it. Additive and safe while old
-- code runs: two new, empty tables and one nullable column with no default on
-- kortix.config_volumes (a catalog-only change; no API writes that table in
-- production yet). Locks: ACCESS EXCLUSIVE on config_volumes for the ADD
-- COLUMN, and a brief SHARE ROW EXCLUSIVE on projects and workspaces for each
-- new foreign key, all bounded by lock_timeout. The new tables are empty, so
-- the foreign keys and the index scan nothing. RLS is on with no policy: only
-- the API reads them. No backfill. Rollback: a forward migration that drops
-- both tables and the column (nothing reads them in production yet).

CREATE TABLE "kortix"."config_compiled" (
	"project_id" uuid NOT NULL,
	"version_id" text NOT NULL,
	"source" json NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "config_compiled_project_id_version_id_pk" PRIMARY KEY("project_id","version_id")
);
--> statement-breakpoint
ALTER TABLE "kortix"."config_compiled" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "kortix"."config_version_paths" (
	"project_id" uuid NOT NULL,
	"version_id" text NOT NULL,
	"path" text NOT NULL,
	"author_kind" text NOT NULL,
	"author_id" text,
	"author_label" text NOT NULL,
	"message" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "config_version_paths_project_id_version_id_path_pk" PRIMARY KEY("project_id","version_id","path"),
	CONSTRAINT "config_version_paths_author_kind_check" CHECK ("kortix"."config_version_paths"."author_kind" IN ('person', 'agent', 'system')),
	CONSTRAINT "config_version_paths_path_bytes_check" CHECK (octet_length("kortix"."config_version_paths"."path") <= 1024)
);
--> statement-breakpoint
ALTER TABLE "kortix"."config_version_paths" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "kortix"."config_volumes" ADD COLUMN "last_valid_version_id" text;--> statement-breakpoint
ALTER TABLE "kortix"."config_compiled" ADD CONSTRAINT "config_compiled_project_id_projects_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "kortix"."projects"("project_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "kortix"."config_version_paths" ADD CONSTRAINT "config_version_paths_project_id_projects_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "kortix"."projects"("project_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_config_version_paths_path" ON "kortix"."config_version_paths" USING btree ("project_id","path","created_at","version_id");
--> statement-breakpoint
-- The R2a workspace twins of both project references (learning
-- 2026-11-20T094605Z): NO ACTION, checked at commit, after the
-- project-to-workspace reconciliation triggers ran. The projects keys keep
-- the cascade.
ALTER TABLE "kortix"."config_compiled"
  ADD CONSTRAINT "config_compiled_project_id_workspaces_fk"
  FOREIGN KEY ("project_id") REFERENCES "kortix"."workspaces" ("workspace_id")
  ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED NOT VALID;
--> statement-breakpoint
ALTER TABLE "kortix"."config_version_paths"
  ADD CONSTRAINT "config_version_paths_project_id_workspaces_fk"
  FOREIGN KEY ("project_id") REFERENCES "kortix"."workspaces" ("workspace_id")
  ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED NOT VALID;
