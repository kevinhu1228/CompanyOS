-- Migration: phone_channel
--
-- SAFETY HEADER (house rules -- see packages/db/MIGRATIONS.md#zero-downtime-rules).
-- Tune these down further for large/hot tables; raise statement_timeout only
-- for an operation you've deliberately reasoned about (e.g. a NOT VALID
-- constraint's later VALIDATE, or a batched backfill with its own paging).
set lock_timeout = '2s';
set statement_timeout = '30s';

-- REVIEW THE GENERATED SQL BELOW. drizzle-kit writes it from the diff between
-- kortix.ts and the snapshot; it knows the target shape, not how to reach it
-- without downtime. Check the same list `migrate:create` prints:
--   [ ] Bare NOT NULL added to an existing populated table (needs a backfill first).
--   [ ] Plain CREATE INDEX / DROP INDEX on an EXISTING table -- move it to
--       `pnpm migrate:create <slug> --concurrent`; it blocks writes here.
--   [ ] New FK/constraint on an existing table -- add NOT VALID, VALIDATE after.
--   [ ] A DROP/RENAME/ALTER ... TYPE the generator proposed from a STALE
--       snapshot. Delete anything already applied by an earlier migration.
--   [ ] Any DROP/RENAME/ALTER ... TYPE/DROP NOT NULL needs the enforced line:
-- mixed-version-safe: <why old code tolerates this change, or why it cannot still be running>
--   [ ] Any ALTER TYPE ... ADD VALUE needs:
-- enum-value-checked: <how you verified every env, including any faked baseline, has this value>

-- New, empty tables: no lock on an existing table. RLS is on with no policy and
-- the default grants are revoked: only the API (owner role) reads text
-- messages and calls, never a browser through PostgREST.
CREATE TABLE "kortix"."phone_calls" (
	"call_id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"connection_id" uuid NOT NULL,
	"number" varchar(20) NOT NULL,
	"counterpart" varchar(20) NOT NULL,
	"direction" varchar(8) NOT NULL,
	"mode" varchar(16) NOT NULL,
	"status" varchar(16) NOT NULL,
	"call_control_id" text NOT NULL,
	"call_session_id" text,
	"session_id" text,
	"hangup_cause" varchar(64),
	"answered_by" varchar(16),
	"recordings" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"transcript" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"answered_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	"cost_usd" numeric(14, 6),
	"charged_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "kortix"."phone_messages" (
	"message_id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"connection_id" uuid NOT NULL,
	"number" varchar(20) NOT NULL,
	"counterpart" varchar(20) NOT NULL,
	"direction" varchar(8) NOT NULL,
	"provider_message_id" text NOT NULL,
	"text" text DEFAULT '' NOT NULL,
	"media" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"status" varchar(32) NOT NULL,
	"error" text,
	"parts" integer,
	"session_id" text,
	"cost_usd" numeric(14, 6),
	"charged_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "kortix"."phone_calls" ADD CONSTRAINT "phone_calls_project_id_projects_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "kortix"."projects"("project_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "kortix"."phone_messages" ADD CONSTRAINT "phone_messages_project_id_projects_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "kortix"."projects"("project_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "idx_phone_calls_call_control" ON "kortix"."phone_calls" USING btree ("call_control_id");--> statement-breakpoint
CREATE INDEX "idx_phone_calls_project" ON "kortix"."phone_calls" USING btree ("project_id","number","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_phone_messages_provider" ON "kortix"."phone_messages" USING btree ("provider_message_id");--> statement-breakpoint
CREATE INDEX "idx_phone_messages_conversation" ON "kortix"."phone_messages" USING btree ("project_id","number","counterpart","created_at");--> statement-breakpoint
ALTER TABLE "kortix"."phone_messages" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "kortix"."phone_calls" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
REVOKE ALL ON TABLE "kortix"."phone_messages" FROM anon, authenticated;--> statement-breakpoint
REVOKE ALL ON TABLE "kortix"."phone_calls" FROM anon, authenticated;
