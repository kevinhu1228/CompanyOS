// Migration: gateway_logs_account_time_covering_drop_v1  (NON-TRANSACTIONAL -- CONCURRENTLY escape hatch)
//
// The CONCURRENTLY escape hatch: DROP INDEX CONCURRENTLY cannot run inside a
// transaction. See
// 20261008012757000_gateway_logs_account_time_covering.concurrent.ts for the
// full house rules for this file class.

export const shorthands = undefined;

// Step 2 of 3 of the replace started in 20261204190000000: the v2 index has
// the same keys and a superset of the INCLUDE columns, so v1 is dominated by
// it, and keeping both doubles the write cost on an insert-heavy table.
//
// mixed-version-safe: the replacement index was built first
// (20261204190000000), so at every moment from here on an index carrying at
// least the old column set exists. The planner matches indexes by definition,
// never by name, and no code references index names, so old and new code are
// served identically before and after this drop.

/** @param {import('node-pg-migrate').MigrationBuilder} pgm */
export const up = (pgm) => {
  pgm.noTransaction();
  // One statement per call: a multi-statement string is an implicit
  // transaction block, which defeats noTransaction().
  pgm.sql(`set lock_timeout = '180s'`);
  pgm.sql(`set statement_timeout = '30min'`);
  pgm.sql(`drop index concurrently if exists kortix.idx_gateway_logs_account_time_covering`);
};

export const down = false;
