-- Migration: phone_usage_charges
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

-- A new table and a nullable column on a table this branch also creates
-- (20261203135953000_phone_channel): no lock on a populated table. RLS is on
-- with no policy and the default grants are revoked: only the API reads charges.
CREATE TABLE "kortix"."phone_usage_charges" (
	"record_id" text PRIMARY KEY NOT NULL,
	"record_type" varchar(32) NOT NULL,
	"project_id" uuid NOT NULL,
	"amount_usd" numeric(14, 6) NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"charged_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "kortix"."phone_calls" ADD COLUMN "call_leg_id" text;--> statement-breakpoint
ALTER TABLE "kortix"."phone_usage_charges" ADD CONSTRAINT "phone_usage_charges_project_id_projects_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "kortix"."projects"("project_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_phone_usage_charges_project" ON "kortix"."phone_usage_charges" USING btree ("project_id","occurred_at");--> statement-breakpoint
ALTER TABLE "kortix"."phone_usage_charges" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
REVOKE ALL ON TABLE "kortix"."phone_usage_charges" FROM anon, authenticated;
