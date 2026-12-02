/**
 * The `kortix.config_volumes` row of a workspace: the only SQL of the config
 * volume. A delete of the row (any path, cascades included) queues the volume
 * for deletion through a trigger (migration 20261202162857715_config_volumes).
 */
import { configVolumes } from '@kortix/db';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '../../shared/db';
import { errorSqlstate } from '../../shared/error-cause';

export type ConfigVolumeRow = typeof configVolumes.$inferSelect;

export async function findConfigVolumeRow(projectId: string): Promise<ConfigVolumeRow | null> {
  const [row] = await db.select().from(configVolumes).where(eq(configVolumes.projectId, projectId)).limit(1);
  return row ?? null;
}

/**
 * Insert the row unless the workspace has one; null when another request
 * inserted it first. A row naming a volume another workspace holds fails
 * with 23505.
 *
 * Two concurrent first uses insert the same row. Postgres checks the
 * `volume_id` index (not the ON CONFLICT target) against the winner's row
 * and raises 23505 there, so a 23505 whose re-read row names this volume is
 * the lost race, not an error.
 */
export async function insertConfigVolumeRow(row: {
  projectId: string;
  volumeId: string;
  headVersionId: string | null;
  region: string | null;
}): Promise<ConfigVolumeRow | null> {
  try {
    const [created] = await db.insert(configVolumes).values(row).onConflictDoNothing({ target: configVolumes.projectId }).returning();
    return created ?? null;
  } catch (err) {
    if (errorSqlstate(err) === '23505' && (await findConfigVolumeRow(row.projectId))?.volumeId === row.volumeId) return null;
    throw err;
  }
}

/**
 * Move the head from `from` to `to`, only while the row still holds `from`.
 * False when another write moved it first, or the row is gone.
 */
export async function moveConfigVolumeHead(projectId: string, from: string | null, to: string): Promise<boolean> {
  const moved = await db
    .update(configVolumes)
    .set({ headVersionId: to })
    .where(and(eq(configVolumes.projectId, projectId), sql`${configVolumes.headVersionId} is not distinct from ${from}::text`))
    .returning({ projectId: configVolumes.projectId });
  return moved.length > 0;
}
