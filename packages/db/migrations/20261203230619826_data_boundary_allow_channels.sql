-- Migration: data_boundary_allow_channels
--
-- SAFETY HEADER (house rules -- see packages/db/MIGRATIONS.md#zero-downtime-rules).
set lock_timeout = '2s';
set statement_timeout = '30s';

-- EU data boundary: chat channels (Slack, Teams, Telegram, Discord, the email
-- inbox) work while the switch is on, through services in the United States
-- (decision 2026-12-04, apps/api/src/accounts/data-boundary.ts). The API no
-- longer refuses a channel install, and a connected channel no longer blocks
-- the turn-on. This drops the guard that refused a chat_installs row while
-- the switch is on (20261202205151102_data_boundary_write_guard). The guard
-- function keeps its chat_installs branch: no trigger calls it any more.
--
-- LOCKS: DROP TRIGGER takes ACCESS EXCLUSIVE on chat_installs for a catalog
-- change only: no scan, no rewrite. The table is small and written only when
-- a channel is installed. lock_timeout above bounds the wait.
--
-- mixed-version-safe: the old API refuses a channel install in the route before any chat_installs write, so old code still running behaves as before; only the database stops refusing.
--
-- ROLL BACK: create the trigger again as in 20261202205151102:
--   CREATE TRIGGER refuse_outside_data_boundary BEFORE INSERT ON "kortix"."chat_installs"
--     FOR EACH ROW EXECUTE FUNCTION kortix.refuse_write_outside_data_boundary();

DROP TRIGGER IF EXISTS refuse_outside_data_boundary ON "kortix"."chat_installs";
