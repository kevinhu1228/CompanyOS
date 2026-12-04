-- Migration: gateway_budget_agent_group_scope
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

-- Agent and group gateway budgets (KRTX-1843). Additive only: two enum values,
-- two nullable columns with no default (catalog-only, no rewrite, no backfill)
-- and a foreign key on a column every existing row holds NULL in.
--
-- enum-value-checked: two new values that no environment can hold yet, so no faked or rebaselined baseline skipped them; every env gets them from this file through `pnpm --filter @kortix/db migrate`, and IF NOT EXISTS makes a re-run a no-op.
-- mixed-version-safe: code from before this migration never reads the new columns, and the only writer of the 'agent' and 'group' values is the PUT /gateway/budgets body of the same release. During the rollout an old API process reads such a row as a project budget, so set agent and group budgets after the rollout finishes.
--
-- Rolling the code back: old code applies an 'agent' or 'group' row to the
-- whole project with the whole project's spend. Before old code serves
-- traffic, export the rows (\copy (select * from kortix.gateway_budgets where
-- scope in ('agent','group')) to 'gateway_budgets_agent_group.csv' csv header),
-- delete them (delete from kortix.gateway_budgets where scope in
-- ('agent','group')), and check that none is left. After a roll forward,
-- \copy them back. The enum values and columns can stay.
ALTER TYPE "kortix"."gateway_budget_scope" ADD VALUE IF NOT EXISTS 'agent';--> statement-breakpoint
ALTER TYPE "kortix"."gateway_budget_scope" ADD VALUE IF NOT EXISTS 'group';--> statement-breakpoint
ALTER TABLE "kortix"."gateway_budgets" ADD COLUMN IF NOT EXISTS "subject_agent_name" text;--> statement-breakpoint
ALTER TABLE "kortix"."gateway_budgets" ADD COLUMN IF NOT EXISTS "subject_group_id" uuid;--> statement-breakpoint
-- NOT VALID: every existing row holds NULL, so there is nothing to scan; new rows are checked.
ALTER TABLE "kortix"."gateway_budgets" ADD CONSTRAINT "gateway_budgets_subject_group_id_account_groups_group_id_fk" FOREIGN KEY ("subject_group_id") REFERENCES "kortix"."account_groups"("group_id") ON DELETE cascade ON UPDATE no action NOT VALID;
