// Deleting a gallery folder sets its Apps' gallery_folder_id to null (the FK
// action) and the folder view lists the Apps in one folder: both read this index.
export const shorthands = undefined;
/** @param {import('node-pg-migrate').MigrationBuilder} pgm */
export const up = (pgm) => {
  pgm.noTransaction();
  pgm.sql(`set lock_timeout = '180s'`);
  pgm.sql(`set statement_timeout = '30min'`);
  pgm.sql(`create index concurrently if not exists idx_apps_gallery_folder on kortix.apps (gallery_folder_id) where gallery_folder_id is not null`);
};
