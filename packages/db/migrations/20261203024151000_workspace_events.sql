-- Migration: workspace_events
--
-- SAFETY HEADER (house rules -- see packages/db/MIGRATIONS.md#zero-downtime-rules).
-- Tune these down further for large/hot tables; raise statement_timeout only
-- for an operation you've deliberately reasoned about (e.g. a NOT VALID
-- constraint's later VALIDATE, or a batched backfill with its own paging).
set lock_timeout = '2s';
set statement_timeout = '30s';

-- The workspace event log (flag `event_log`): every occurrence in a workspace
-- is written here first, and every handler reacts to a row of it
-- (.agents/skills/learnings/work/event-core/). Additive only: three new, empty
-- tables, one sequence and three functions. Code from before this migration never reads
-- them. The FKs into projects and workspaces take a brief SHARE ROW EXCLUSIVE
-- lock on each (bounded by lock_timeout). RLS is on with no policy: only the
-- API (owner role) reads them.
--
-- workspace_events is RANGE-partitioned by recorded_at, one partition per
-- week, with a DEFAULT partition, as kortix.audit_events is
-- (20261001225732505): the hot set stays the newest partition and an old week
-- leaves by detach, not DELETE. recorded_at is the commit-side now(), so a row
-- reaches the DEFAULT partition only when the partition job has fallen behind.
-- The primary key carries the partition key. `position` comes from one
-- sequence: unique, rising, with gaps, for display only. Readers that must not
-- miss a row (the tail, catch-up) page on (tx_id, position) and read only
-- rows whose transaction ended before every running one began
-- (tx_id < pg_snapshot_xmin(pg_current_snapshot())): a late commit is never
-- skipped. No per-workspace lock: appends of one workspace run in parallel.
--
-- Audience: NULL is the whole workspace; otherwise a list of grants (user:,
-- session:, thread:, runs) the API resolves per reader (projects/events/visibility.ts).
-- Retention: kortix.workspace_events_drop_partitions(keep_weeks), run by the
-- maintenance job. workspace_event_usage counts a workspace's emits per UTC
-- day; the API bumps it after commit, outside the append's transaction.
--
-- ROLL BACK: a forward migration that drops the three tables and the functions.

CREATE TABLE "kortix"."workspace_event_usage" (
	"project_id" uuid NOT NULL,
	"day" date NOT NULL,
	"custom_count" integer DEFAULT 0 NOT NULL,
	"bytes" bigint DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workspace_event_usage_pkey" PRIMARY KEY ("project_id", "day")
);
--> statement-breakpoint
ALTER TABLE "kortix"."workspace_event_usage" ADD CONSTRAINT "workspace_event_usage_project_id_projects_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "kortix"."projects"("project_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "kortix"."workspace_event_usage" ADD CONSTRAINT "workspace_event_usage_project_id_workspaces_fk" FOREIGN KEY ("project_id") REFERENCES "kortix"."workspaces"("workspace_id") ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED;--> statement-breakpoint
ALTER TABLE "kortix"."workspace_event_usage" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint

CREATE SEQUENCE "kortix"."workspace_events_position_seq" AS bigint;--> statement-breakpoint

CREATE TABLE "kortix"."workspace_event_keys" (
	"project_id" uuid NOT NULL,
	"dedup_key" text NOT NULL,
	"event_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workspace_event_keys_pkey" PRIMARY KEY ("project_id", "dedup_key"),
	CONSTRAINT "workspace_event_keys_dedup_key_check" CHECK (char_length("dedup_key") between 1 and 512)
);
--> statement-breakpoint
ALTER TABLE "kortix"."workspace_event_keys" ADD CONSTRAINT "workspace_event_keys_project_id_projects_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "kortix"."projects"("project_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "kortix"."workspace_event_keys" ADD CONSTRAINT "workspace_event_keys_project_id_workspaces_fk" FOREIGN KEY ("project_id") REFERENCES "kortix"."workspaces"("workspace_id") ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED;--> statement-breakpoint
CREATE INDEX "idx_workspace_event_keys_created" ON "kortix"."workspace_event_keys" USING btree ("created_at");--> statement-breakpoint
ALTER TABLE "kortix"."workspace_event_keys" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint

CREATE TABLE "kortix"."workspace_events" (
	"project_id" uuid NOT NULL,
	"position" bigint DEFAULT nextval('kortix.workspace_events_position_seq') NOT NULL,
	"tx_id" xid8 DEFAULT pg_current_xact_id() NOT NULL,
	"event_id" uuid DEFAULT kortix.uuid_v7() NOT NULL,
	"type" text NOT NULL,
	"source" text NOT NULL,
	"subject" text,
	"occurred_at" timestamp with time zone NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	"data" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"actor_type" text,
	"actor_id" text,
	"session_id" text,
	"caused_by" uuid,
	"root_id" uuid NOT NULL,
	"depth" integer DEFAULT 0 NOT NULL,
	"audience" text[],
	"dedup_key" text,
	CONSTRAINT "workspace_events_pkey" PRIMARY KEY ("project_id", "position", "recorded_at"),
	CONSTRAINT "workspace_events_type_check" CHECK (char_length("type") between 3 and 200),
	CONSTRAINT "workspace_events_source_check" CHECK (char_length("source") between 1 and 300),
	CONSTRAINT "workspace_events_subject_check" CHECK ("subject" IS NULL OR char_length("subject") <= 512),
	CONSTRAINT "workspace_events_depth_check" CHECK ("depth" >= 0)
) PARTITION BY RANGE ("recorded_at");
--> statement-breakpoint
CREATE TABLE "kortix"."workspace_events_default" PARTITION OF "kortix"."workspace_events" DEFAULT;--> statement-breakpoint
ALTER SEQUENCE "kortix"."workspace_events_position_seq" OWNED BY "kortix"."workspace_events"."position";--> statement-breakpoint
ALTER TABLE "kortix"."workspace_events" ADD CONSTRAINT "workspace_events_project_id_projects_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "kortix"."projects"("project_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "kortix"."workspace_events" ADD CONSTRAINT "workspace_events_project_id_workspaces_fk" FOREIGN KEY ("project_id") REFERENCES "kortix"."workspaces"("workspace_id") ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED;--> statement-breakpoint
-- The feed and the type filter. text_pattern_ops serves the `type LIKE 'x.%'` of a glob prefix.
-- The tail and catch-up: (tx_id, position) after a cursor, below the snapshot's xmin.
CREATE INDEX "idx_workspace_events_cursor" ON "kortix"."workspace_events" USING btree ("project_id", "tx_id", "position");--> statement-breakpoint
CREATE INDEX "idx_workspace_events_type" ON "kortix"."workspace_events" USING btree ("project_id", "type" text_pattern_ops, "position");--> statement-breakpoint
CREATE INDEX "idx_workspace_events_subject" ON "kortix"."workspace_events" USING btree ("project_id", "subject", "position") WHERE "subject" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_workspace_events_session" ON "kortix"."workspace_events" USING btree ("project_id", "session_id", "position") WHERE "session_id" IS NOT NULL;--> statement-breakpoint
-- UUIDv7 ids rise with time: inserts land on the right-most leaf of these three.
CREATE INDEX "idx_workspace_events_event_id" ON "kortix"."workspace_events" USING btree ("event_id");--> statement-breakpoint
CREATE INDEX "idx_workspace_events_caused_by" ON "kortix"."workspace_events" USING btree ("caused_by") WHERE "caused_by" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_workspace_events_root" ON "kortix"."workspace_events" USING btree ("root_id");--> statement-breakpoint
ALTER TABLE "kortix"."workspace_events" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint

-- Immutable: an UPDATE is refused. A DELETE stays possible for the workspace
-- cascade, account erasure and the archive.
CREATE OR REPLACE FUNCTION kortix.workspace_events_reject_update()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'kortix.workspace_events is append-only: an event is never updated'
    USING ERRCODE = 'restrict_violation';
END;
$$;--> statement-breakpoint
CREATE TRIGGER workspace_events_append_only
BEFORE UPDATE ON kortix.workspace_events
FOR EACH ROW EXECUTE FUNCTION kortix.workspace_events_reject_update();--> statement-breakpoint

-- Weekly partitions, Monday 00:00 UTC, created with LIKE and ATTACHed: ATTACH
-- takes only SHARE UPDATE EXCLUSIVE on the parent, so appends keep flowing
-- (the reasoning of kortix.audit_events_ensure_partitions). Rows that landed in
-- the DEFAULT partition for a week move into that week's partition first.
CREATE OR REPLACE FUNCTION kortix.workspace_events_ensure_partitions(
  first_week date,
  weeks_ahead integer
)
RETURNS integer
LANGUAGE plpgsql
SET search_path = kortix, public
AS $$
DECLARE
  week_start date := date_trunc('week', first_week)::date;
  last_week date := date_trunc('week', now() AT TIME ZONE 'UTC')::date + weeks_ahead * 7;
  range_from text;
  range_to text;
  partition_name text;
  created integer := 0;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('kortix.workspace_events_ensure_partitions', 0));
  WHILE week_start <= last_week LOOP
    partition_name := 'workspace_events_p' || to_char(week_start, 'YYYYMMDD');
    range_from := to_char(week_start, 'YYYY-MM-DD') || ' 00:00:00+00';
    range_to := to_char(week_start + 7, 'YYYY-MM-DD') || ' 00:00:00+00';
    IF to_regclass(format('kortix.%I', partition_name)) IS NULL THEN
      EXECUTE format(
        'CREATE TABLE kortix.%I (LIKE kortix.workspace_events INCLUDING DEFAULTS INCLUDING CONSTRAINTS)',
        partition_name);
      EXECUTE format(
        'WITH moved AS (DELETE FROM kortix.workspace_events_default WHERE recorded_at >= %L AND recorded_at < %L RETURNING *)
         INSERT INTO kortix.%I SELECT * FROM moved',
        range_from, range_to, partition_name);
      EXECUTE format(
        'ALTER TABLE kortix.workspace_events ATTACH PARTITION kortix.%I FOR VALUES FROM (%L) TO (%L)',
        partition_name, range_from, range_to);
      created := created + 1;
    END IF;
    week_start := week_start + 7;
  END LOOP;
  RETURN created;
END;
$$;--> statement-breakpoint

SELECT kortix.workspace_events_ensure_partitions(current_date, 8);--> statement-breakpoint

-- mixed-version-safe: this migration drops nothing; the DROP TABLE below runs only inside
-- workspace_events_drop_partitions, which the maintenance job calls on weekly partitions
-- past retention, never on a table any code version still writes.
-- Retention: drop the weekly partitions that ended more than keep_weeks weeks
-- ago (DETACH, then DROP: an old week leaves without a DELETE). The DEFAULT
-- partition stays. Returns how many weeks it dropped.
CREATE OR REPLACE FUNCTION kortix.workspace_events_drop_partitions(keep_weeks integer)
RETURNS integer
LANGUAGE plpgsql
SET search_path = kortix, public
AS $$
DECLARE
  cutoff date := date_trunc('week', now() AT TIME ZONE 'UTC')::date - keep_weeks * 7;
  part record;
  dropped integer := 0;
BEGIN
  IF keep_weeks < 1 THEN
    RAISE EXCEPTION 'keep_weeks must be at least 1';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('kortix.workspace_events_ensure_partitions', 0));
  FOR part IN
    SELECT c.relname
      FROM pg_inherits i
      JOIN pg_class c ON c.oid = i.inhrelid
      JOIN pg_class p ON p.oid = i.inhparent
      JOIN pg_namespace n ON n.oid = p.relnamespace
     WHERE n.nspname = 'kortix' AND p.relname = 'workspace_events'
       AND c.relname ~ '^workspace_events_p[0-9]{8}$'
  LOOP
    -- A week starting at its name's date ends 7 days later.
    IF to_date(substring(part.relname from 19), 'YYYYMMDD') + 7 <= cutoff THEN
      EXECUTE format('ALTER TABLE kortix.workspace_events DETACH PARTITION kortix.%I', part.relname);
      EXECUTE format('DROP TABLE kortix.%I', part.relname);
      dropped := dropped + 1;
    END IF;
  END LOOP;
  RETURN dropped;
END;
$$;
