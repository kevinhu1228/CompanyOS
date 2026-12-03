-- Migration: bots
--
-- SAFETY HEADER (house rules -- see packages/db/MIGRATIONS.md#zero-downtime-rules).
-- Tune these down further for large/hot tables; raise statement_timeout only
-- for an operation you've deliberately reasoned about (e.g. a NOT VALID
-- constraint's later VALIDATE, or a batched backfill with its own paging).
set lock_timeout = '2s';
set statement_timeout = '30s';

-- Bots (flag `kortix_bot`): a Bot, its runs (one session each), its inbox
-- ("needs you") and its Channel memberships. One chat per Bot: the Bot's
-- `current_session_id` is the one session every person who can use it
-- shares; `bot_members` invites people and groups; `blocked_connectors`
-- limits its apps. Additive only: the five tables are new and empty, so
-- their checks, indexes and FKs scan nothing, and code from before this
-- migration never reads them. The FKs to projects and project_spaces take a
-- brief SHARE ROW EXCLUSIVE lock on those tables (bounded by lock_timeout).
-- RLS is on with no policy: only the API (owner role) reads them, as for the
-- channel tables.

CREATE TABLE "kortix"."bot_channels" (
	"bot_id" uuid NOT NULL,
	"space_id" uuid NOT NULL,
	"added_by_user_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "bot_channels_bot_id_space_id_pk" PRIMARY KEY("bot_id","space_id")
);
--> statement-breakpoint
ALTER TABLE "kortix"."bot_channels" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "kortix"."bot_inbox_items" (
	"item_id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"bot_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"title" text NOT NULL,
	"body" text DEFAULT '' NOT NULL,
	"options" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"recommended" text,
	"link" text,
	"session_id" text NOT NULL,
	"for_user_id" uuid,
	"space_id" uuid,
	"status" text DEFAULT 'open' NOT NULL,
	"answer" text,
	"answered_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone,
	CONSTRAINT "bot_inbox_items_kind_check" CHECK ("kortix"."bot_inbox_items"."kind" in ('decision', 'review', 'permission', 'report')),
	CONSTRAINT "bot_inbox_items_status_check" CHECK ("kortix"."bot_inbox_items"."status" in ('open', 'resolved'))
);
--> statement-breakpoint
ALTER TABLE "kortix"."bot_inbox_items" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "kortix"."bot_members" (
	"bot_id" uuid NOT NULL,
	"principal_type" text NOT NULL,
	"principal_id" uuid NOT NULL,
	"added_by_user_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "bot_members_bot_id_principal_type_principal_id_pk" PRIMARY KEY("bot_id","principal_type","principal_id"),
	CONSTRAINT "bot_members_principal_type_check" CHECK ("kortix"."bot_members"."principal_type" in ('member', 'group'))
);
--> statement-breakpoint
ALTER TABLE "kortix"."bot_members" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "kortix"."bot_runs" (
	"run_id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"bot_id" uuid NOT NULL,
	"session_id" text NOT NULL,
	"parent_session_id" text,
	"trigger" text NOT NULL,
	"requested_by_user_id" uuid,
	"space_id" uuid,
	"title" text DEFAULT '' NOT NULL,
	"status" text DEFAULT 'running' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "bot_runs_trigger_check" CHECK ("kortix"."bot_runs"."trigger" in ('chat', 'channel', 'child', 'schedule')),
	CONSTRAINT "bot_runs_status_check" CHECK ("kortix"."bot_runs"."status" in ('running', 'done', 'failed'))
);
--> statement-breakpoint
ALTER TABLE "kortix"."bot_runs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "kortix"."bots" (
	"bot_id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"instructions" text DEFAULT '' NOT NULL,
	"agent_name" text,
	"owner_user_id" uuid NOT NULL,
	"visibility" text DEFAULT 'private' NOT NULL,
	"blocked_connectors" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"current_session_id" text,
	"generation" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"archived_at" timestamp with time zone,
	CONSTRAINT "bots_visibility_check" CHECK ("kortix"."bots"."visibility" in ('private', 'workspace'))
);
--> statement-breakpoint
ALTER TABLE "kortix"."bots" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "kortix"."bot_channels" ADD CONSTRAINT "bot_channels_bot_id_bots_bot_id_fk" FOREIGN KEY ("bot_id") REFERENCES "kortix"."bots"("bot_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "kortix"."bot_channels" ADD CONSTRAINT "bot_channels_space_id_project_spaces_space_id_fk" FOREIGN KEY ("space_id") REFERENCES "kortix"."project_spaces"("space_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "kortix"."bot_inbox_items" ADD CONSTRAINT "bot_inbox_items_bot_id_bots_bot_id_fk" FOREIGN KEY ("bot_id") REFERENCES "kortix"."bots"("bot_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "kortix"."bot_members" ADD CONSTRAINT "bot_members_bot_id_bots_bot_id_fk" FOREIGN KEY ("bot_id") REFERENCES "kortix"."bots"("bot_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "kortix"."bot_runs" ADD CONSTRAINT "bot_runs_bot_id_bots_bot_id_fk" FOREIGN KEY ("bot_id") REFERENCES "kortix"."bots"("bot_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "kortix"."bots" ADD CONSTRAINT "bots_project_id_projects_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "kortix"."projects"("project_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_bot_channels_space" ON "kortix"."bot_channels" USING btree ("space_id");--> statement-breakpoint
CREATE INDEX "idx_bot_inbox_items_bot" ON "kortix"."bot_inbox_items" USING btree ("bot_id","status","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "idx_bot_members_principal" ON "kortix"."bot_members" USING btree ("principal_type","principal_id");--> statement-breakpoint
CREATE UNIQUE INDEX "uniq_bot_runs_session" ON "kortix"."bot_runs" USING btree ("session_id");--> statement-breakpoint
CREATE INDEX "idx_bot_runs_bot" ON "kortix"."bot_runs" USING btree ("bot_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "idx_bots_project" ON "kortix"."bots" USING btree ("project_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_bot_runs_running" ON "kortix"."bot_runs" USING btree ("created_at") WHERE "kortix"."bot_runs"."status" = 'running';--> statement-breakpoint
CREATE UNIQUE INDEX "uniq_bots_current_session" ON "kortix"."bots" USING btree ("current_session_id") WHERE "kortix"."bots"."current_session_id" IS NOT NULL;
