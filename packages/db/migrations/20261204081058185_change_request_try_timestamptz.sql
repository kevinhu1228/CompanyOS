-- Migration: change_request_try_timestamptz
--
-- SAFETY HEADER (house rules -- see packages/db/MIGRATIONS.md#zero-downtime-rules).
-- Tune these down further for large/hot tables; raise statement_timeout only
-- for an operation you've deliberately reasoned about (e.g. a NOT VALID
-- constraint's later VALIDATE, or a batched backfill with its own paging).
set lock_timeout = '2s';
set statement_timeout = '30s';

-- kortix.try_timestamptz(text): the text as a timestamptz, or NULL when it is
-- NULL, does not start with a calendar date (YYYY-MM-DD), does not parse, or is
-- not finite. The date shape refuses the words PostgreSQL reads as a time
-- ('now', 'today', 'tomorrow', 'yesterday', 'epoch', 'infinity'): Kortix writes
-- ISO 8601 times only, and a word is no time it recorded. This function is the
-- one place that decides what is a readable time: the code reads its result.
--
-- The change request expiry tick and the auto-merge lease read two timestamps
-- out of change_requests.metadata (last_activity_at and
-- auto_merge_lease.expires_at). A plain ::timestamptz cast of one unparsable
-- value fails the whole statement, so one bad row stopped every expiry tick.
-- Through this function an unparsable value counts as absent: the row falls
-- back to its creation time, and a lease with no readable end is not live.
--
-- STABLE, not IMMUTABLE: the text-to-timestamptz cast reads the session
-- TimeZone. The EXCEPTION block costs a subtransaction per call; the callers
-- run it only on open change requests of flagged projects.
--
-- LOCKS: CREATE FUNCTION is a catalog change only. No table is touched.
--
-- MIXED VERSIONS: additive. Old code does not call the function.

create or replace function kortix.try_timestamptz(value text)
returns timestamptz
language plpgsql
stable
set search_path = pg_catalog
as $$
declare
  parsed timestamptz;
begin
  if value !~ '^\d{4}-\d{2}-\d{2}' then
    return null;
  end if;
  parsed := value::timestamptz;
  if not isfinite(parsed) then
    return null;
  end if;
  return parsed;
exception when others then
  return null;
end;
$$;
