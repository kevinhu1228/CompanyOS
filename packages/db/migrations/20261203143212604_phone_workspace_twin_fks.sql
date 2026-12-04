-- Migration: phone_workspace_twin_fks
--
-- The phone channel tables (20261203135953000, 20261203135954000) reference
-- kortix.projects(project_id) but have no twin into kortix.workspaces. During
-- workspace R2a every foreign key into projects has a deferred NO ACTION twin
-- (the learnings ledger, 2026-11-20: "Add workspace twin foreign keys when
-- adding a project reference"; enforced by
-- packages/db/scripts/workspaces-twin-foreign-keys.integration.test.ts).
-- The twins are added NOT VALID: no scan, a brief lock on each new table and
-- on kortix.workspaces. Every row these tables can hold names a project that
-- has its workspaces row.
set lock_timeout = '2s';
set statement_timeout = '30s';

ALTER TABLE "kortix"."phone_calls" ADD CONSTRAINT "phone_calls_project_id_workspaces_fk" FOREIGN KEY ("project_id") REFERENCES "kortix"."workspaces"("workspace_id") ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED NOT VALID;
ALTER TABLE "kortix"."phone_messages" ADD CONSTRAINT "phone_messages_project_id_workspaces_fk" FOREIGN KEY ("project_id") REFERENCES "kortix"."workspaces"("workspace_id") ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED NOT VALID;
ALTER TABLE "kortix"."phone_usage_charges" ADD CONSTRAINT "phone_usage_charges_project_id_workspaces_fk" FOREIGN KEY ("project_id") REFERENCES "kortix"."workspaces"("workspace_id") ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED NOT VALID;
