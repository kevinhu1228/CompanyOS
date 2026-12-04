// Migration: trigger_executions_event_index  (NON-TRANSACTIONAL -- CONCURRENTLY escape hatch)
//
// CREATE INDEX CONCURRENTLY cannot run inside the batch transaction, so this
// file opts out with pgm.noTransaction() (see MIGRATIONS.md "Roll-forward
// safety" and 20260925013305458 for the full rules). One operation,
// IF NOT EXISTS, generous lock_timeout: the build waits for every older
// transaction and blocks no writer.
//
// The index answers "what happened to this event": the handler runs of one
// workspace event (GET /v1/workspaces/:id/events/:eventId). Partial: only
// rows written since the events-first cutover carry event_id.

export const shorthands = undefined;

/** @param {import('node-pg-migrate').MigrationBuilder} pgm */
export const up = (pgm) => {
  pgm.noTransaction();
  pgm.sql(`set lock_timeout = '180s'`);
  pgm.sql(`set statement_timeout = '30min'`);
  pgm.sql(`
    create index concurrently if not exists idx_project_trigger_executions_event
      on kortix.project_trigger_executions (project_id, event_id)
      where event_id is not null
  `);
};

export const down = false;
