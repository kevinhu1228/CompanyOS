-- Migration: dpa_agreements
--
-- SAFETY HEADER (house rules -- see packages/db/MIGRATIONS.md#zero-downtime-rules).
-- Tune these down further for large/hot tables; raise statement_timeout only
-- for an operation you've deliberately reasoned about (e.g. a NOT VALID
-- constraint's later VALIDATE, or a batched backfill with its own paging).
set lock_timeout = '2s';
set statement_timeout = '30s';

-- Self-serve Data Processing Addendum signing (apps/api/src/legal/dpa.ts):
-- one row per DPA document an account started in Documenso. Additive: the
-- table is new and empty, so its indexes build on nothing and the FK takes a
-- brief SHARE ROW EXCLUSIVE lock on kortix.accounts, bounded by lock_timeout.
-- RLS is on with no policy: only the API reads it. No backfill. The account
-- delete cascades here (signer name and email are personal data).
-- Rollback: a forward migration that drops the table.

CREATE TABLE "kortix"."dpa_agreements" (
	"agreement_id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_id" uuid NOT NULL,
	"envelope_id" text NOT NULL,
	"template_id" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"company_name" text NOT NULL,
	"signer_user_id" uuid,
	"signer_name" text NOT NULL,
	"signer_email" text NOT NULL,
	"customer_signed_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "dpa_agreements_status_check" CHECK ("kortix"."dpa_agreements"."status" IN ('pending', 'signed', 'declined', 'cancelled'))
);
--> statement-breakpoint
ALTER TABLE "kortix"."dpa_agreements" ADD CONSTRAINT "dpa_agreements_account_id_accounts_account_id_fk" FOREIGN KEY ("account_id") REFERENCES "kortix"."accounts"("account_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "dpa_agreements_envelope_id_key" ON "kortix"."dpa_agreements" USING btree ("envelope_id");--> statement-breakpoint
CREATE UNIQUE INDEX "dpa_agreements_one_pending_key" ON "kortix"."dpa_agreements" USING btree ("account_id") WHERE "kortix"."dpa_agreements"."status" = 'pending';--> statement-breakpoint
CREATE INDEX "dpa_agreements_account_created_idx" ON "kortix"."dpa_agreements" USING btree ("account_id","created_at");
--> statement-breakpoint
ALTER TABLE "kortix"."dpa_agreements" ENABLE ROW LEVEL SECURITY;
