-- Migration: data_boundary_write_guard
--
-- SAFETY HEADER (house rules -- see packages/db/MIGRATIONS.md#zero-downtime-rules).
-- Tune these down further for large/hot tables; raise statement_timeout only
-- for an operation you've deliberately reasoned about (e.g. a NOT VALID
-- constraint's later VALIDATE, or a batched backfill with its own paging).
set lock_timeout = '2s';
set statement_timeout = '30s';

-- EU data boundary write guard (accounts.data_boundary, 20261202205151101).
--
-- The switch turns on only while nothing keeps or sends data outside the EU on
-- its own: a Composio or Pipedream connection, a chat channel install, Files
-- in another region, a session sandbox outside the EU
-- (apps/api/src/accounts/data-boundary.ts dataBoundaryBlockers). The API
-- refuses those features while the switch is on, route by route. These
-- triggers refuse the rows themselves, so a route that forgets the check, and
-- a write racing the turn-on, cannot leave one behind.
--
-- A sandbox is outside the EU when it runs on a provider other than Platinum,
-- or Platinum reports a region that does not start with "eu"
-- (session_sandboxes.metadata.platinumRegion; NULL = the home region, EU).
-- Since no such sandbox exists once the switch is on, a restart, resume or
-- wake only ever starts a box in the EU.
--
-- The race: the turn-on locks the account row FOR UPDATE, reads the blockers,
-- and writes the switch in one transaction. Each guarded write first takes
-- FOR KEY SHARE on the same row. So a write either commits before the turn-on
-- reads its blockers (the turn-on then answers 409), or it waits for the
-- turn-on to commit and then reads the switch as on (the write is refused).
-- FOR KEY SHARE does not conflict with an ordinary UPDATE of the account row.
--
-- A refusal raises SQLSTATE KB001 with the refused feature in DETAIL. The API
-- answers it as 403 data_boundary (apps/api/src/http-errors.ts).
--
-- LOCKS: CREATE TRIGGER takes SHARE ROW EXCLUSIVE on each table for a catalog
-- change only: no table scan, no rewrite. lock_timeout above bounds the wait.
--
-- MIXED VERSIONS: old code never turns the switch on, and every account's
-- data_boundary is NULL until new code sets it, so old writers pass.
--
-- The connector guard reads the connector's provider type with FOR SHARE, and
-- a change of that type to Composio or Pipedream is itself guarded: a manifest
-- sync cannot turn a live connection into a Composio one, and the two writes
-- cannot pass each other (write skew).
--
-- ROLL BACK: drop the triggers and the function.

CREATE OR REPLACE FUNCTION kortix.refuse_write_outside_data_boundary()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = kortix
AS $$
DECLARE
  owner_account uuid;
  feature text;
  boundary text;
  connector_type text;
BEGIN
  IF TG_TABLE_NAME IN ('connector_connections', 'connectors') THEN
    owner_account := NEW.account_id;
    feature := 'connectors';
  ELSIF TG_TABLE_NAME = 'chat_installs' THEN
    SELECT p.account_id INTO owner_account FROM kortix.projects p WHERE p.project_id = NEW.project_id;
    feature := 'channels';
  ELSIF TG_TABLE_NAME = 'session_sandboxes' THEN
    owner_account := NEW.account_id;
    feature := CASE WHEN NEW.provider <> 'platinum' THEN 'sandbox_provider' ELSE 'sandbox_region' END;
  ELSE
    owner_account := NEW.account_id;
    feature := 'sandbox_region';
  END IF;
  IF owner_account IS NULL THEN
    RETURN NEW;
  END IF;
  -- Always lock, also when the switch is off: the lock is what orders this
  -- write against a turn-on in flight.
  SELECT a.data_boundary INTO boundary FROM kortix.accounts a WHERE a.account_id = owner_account FOR KEY SHARE;
  IF boundary IS NULL THEN
    RETURN NEW;
  END IF;
  IF TG_TABLE_NAME = 'connector_connections' THEN
    -- Only the providers that run outside the EU. Native connectors call
    -- their service from the sandbox and pass the boundary's other gates.
    -- FOR SHARE on the row by id, then the type: a concurrent change of the
    -- connector's provider type waits for this write, or this read waits for
    -- it and sees the new type. (A filter on the type would skip the lock.)
    SELECT c.provider_type::text INTO connector_type
    FROM kortix.connectors c WHERE c.connector_id = NEW.connector_id
    FOR SHARE;
    IF connector_type IS NULL OR connector_type NOT IN ('composio', 'pipedream') THEN
      RETURN NEW;
    END IF;
  ELSIF TG_TABLE_NAME = 'connectors' THEN
    -- The type may change while no live connection uses the connector.
    IF NOT EXISTS (
      SELECT 1 FROM kortix.connector_connections cc
      WHERE cc.connector_id = NEW.connector_id AND cc.status <> 'revoked'
    ) THEN
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION 'The EU data boundary refuses this write (%).', feature
    USING ERRCODE = 'KB001', DETAIL = feature;
END;
$$;--> statement-breakpoint
DROP TRIGGER IF EXISTS refuse_outside_data_boundary ON "kortix"."connector_connections";--> statement-breakpoint
-- A connection that becomes usable: a new row, or a status change. Revoking stays free.
CREATE TRIGGER refuse_outside_data_boundary
  BEFORE INSERT OR UPDATE OF status, connector_id ON "kortix"."connector_connections"
  FOR EACH ROW WHEN (NEW.status <> 'revoked')
  EXECUTE FUNCTION kortix.refuse_write_outside_data_boundary();--> statement-breakpoint
DROP TRIGGER IF EXISTS refuse_outside_data_boundary ON "kortix"."chat_installs";--> statement-breakpoint
-- A channel install: every platform writes its chat_installs row first.
CREATE TRIGGER refuse_outside_data_boundary
  BEFORE INSERT ON "kortix"."chat_installs"
  FOR EACH ROW
  EXECUTE FUNCTION kortix.refuse_write_outside_data_boundary();--> statement-breakpoint
DROP TRIGGER IF EXISTS refuse_outside_data_boundary ON "kortix"."drives";--> statement-breakpoint
-- Files in a region other than the home region (NULL = home).
CREATE TRIGGER refuse_outside_data_boundary
  BEFORE INSERT OR UPDATE OF platinum_volume_region ON "kortix"."drives"
  FOR EACH ROW WHEN (NEW.platinum_volume_region IS NOT NULL)
  EXECUTE FUNCTION kortix.refuse_write_outside_data_boundary();;--> statement-breakpoint
DROP TRIGGER IF EXISTS refuse_outside_data_boundary ON "kortix"."connectors";--> statement-breakpoint
-- A connector that moves to a provider outside the EU (a kortix.yaml sync
-- rewrites provider_type in place).
CREATE TRIGGER refuse_outside_data_boundary
  BEFORE UPDATE OF provider_type ON "kortix"."connectors"
  FOR EACH ROW WHEN (
    NEW.provider_type IN ('composio', 'pipedream')
    AND OLD.provider_type IS DISTINCT FROM NEW.provider_type
  )
  EXECUTE FUNCTION kortix.refuse_write_outside_data_boundary();--> statement-breakpoint
DROP TRIGGER IF EXISTS refuse_outside_data_boundary ON "kortix"."session_sandboxes";--> statement-breakpoint
-- A new sandbox outside the EU. The WHEN clause keeps the function off the
-- hot path: an EU sandbox never calls it.
CREATE TRIGGER refuse_outside_data_boundary
  BEFORE INSERT ON "kortix"."session_sandboxes"
  FOR EACH ROW WHEN (
    NEW.status <> 'archived'
    AND (NEW.provider <> 'platinum' OR coalesce(NEW.metadata->>'platinumRegion', 'eu') NOT LIKE 'eu%')
  )
  EXECUTE FUNCTION kortix.refuse_write_outside_data_boundary();--> statement-breakpoint
DROP TRIGGER IF EXISTS refuse_moving_outside_data_boundary ON "kortix"."session_sandboxes";--> statement-breakpoint
-- A sandbox that moves outside the EU: another provider, another region, or
-- a deleted (archived) row brought back. Ordinary lease and status writes on
-- a sandbox that stays where it is never call the function.
CREATE TRIGGER refuse_moving_outside_data_boundary
  BEFORE UPDATE OF provider, metadata, status ON "kortix"."session_sandboxes"
  FOR EACH ROW WHEN (
    NEW.status <> 'archived'
    AND (NEW.provider <> 'platinum' OR coalesce(NEW.metadata->>'platinumRegion', 'eu') NOT LIKE 'eu%')
    AND (
      OLD.status = 'archived'
      OR OLD.provider IS DISTINCT FROM NEW.provider
      OR (OLD.metadata->>'platinumRegion') IS DISTINCT FROM (NEW.metadata->>'platinumRegion')
    )
  )
  EXECUTE FUNCTION kortix.refuse_write_outside_data_boundary();
