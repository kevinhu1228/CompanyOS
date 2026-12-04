-- Migration: dpa_agreements_drop
--
-- SAFETY HEADER (house rules -- see packages/db/MIGRATIONS.md#zero-downtime-rules).
set lock_timeout = '2s';
set statement_timeout = '30s';

-- The DPA is signed through a Documenso link since #13530, which removed the
-- in-app signing of #13518 and every reader and writer of this table. This
-- drops the table that 20261202200730525_dpa_agreements created. It is empty
-- on dev (0 rows, 2026-12-03); staging and prod create and drop it in the
-- same deploy.
-- No CASCADE: nothing references this table, and an unknown dependent object
-- must fail this migration, not vanish with it.
-- Locks: the DROP removes the table's foreign-key triggers on kortix.accounts,
-- a brief ACCESS EXCLUSIVE lock bounded by lock_timeout. A 55P03 is retried by
-- rerunning the migration job.
-- mixed-version-safe: no code reads or writes kortix.dpa_agreements since #13530 (8b9ad3ce42), live on dev before this; v0.16.10 in prod never knew it.
DROP TABLE "kortix"."dpa_agreements";
