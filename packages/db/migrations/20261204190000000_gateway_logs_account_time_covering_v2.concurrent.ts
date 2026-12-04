// Migration: gateway_logs_account_time_covering_v2  (NON-TRANSACTIONAL -- CONCURRENTLY escape hatch)
//
// The CONCURRENTLY escape hatch: CREATE INDEX CONCURRENTLY cannot run inside
// a transaction. See
// 20261008012757000_gateway_logs_account_time_covering.concurrent.ts for the
// full house rules for this file class.

export const shorthands = undefined;

// Step 1 of 3 of a replace: build, drop the old, take back its name.
//
// GET /v1/usage/cost-summary now also groups the account+window LLM scan by
// (day, actor_user_id), so the Usage chart can show spend per member. The
// scan must stay index-only (integration-cost-rollups-covering-index.test.ts):
// every column it reads must be in the covering index's INCLUDE list, and
// actor_user_id is not in the v1 list. This builds the same index with
// actor_user_id added (a uuid, fixed 16 bytes, so no tuple-size risk).
//
// The next two migrations drop the v1 index
// (20261204190000100) and rename this one to the canonical name
// (20261204190000200), so packages/db/src/schema/kortix.ts and the drizzle
// snapshot keep declaring idx_gateway_logs_account_time_covering.
/** @param {import('node-pg-migrate').MigrationBuilder} pgm */
export const up = (pgm) => {
  pgm.noTransaction();
  // One statement per call: a multi-statement string is an implicit
  // transaction block, which defeats noTransaction().
  pgm.sql(`set lock_timeout = '180s'`);
  pgm.sql(`set statement_timeout = '30min'`);
  pgm.sql(`
    create index concurrently if not exists idx_gateway_logs_account_time_covering_v2
      on kortix.gateway_request_logs (account_id, created_at) include (
        session_id,
        project_id,
        provider,
        resolved_model,
        billing_mode,
        ok,
        final_cost_precise,
        upstream_cost_precise,
        input_tokens,
        output_tokens,
        cached_tokens,
        cache_write_tokens,
        actor_user_id
      )
  `);
};

export const down = false;
