/**
 * The SQL of the `kortix.config_volumes` row of a workspace: its volume, its
 * head and its last-valid pointer. (The compiled config cache and the path
 * index keep their own SQL in compiled.ts, record.ts and paths.ts.) A delete
 * of the row (any path, cascades included) queues the volume for deletion
 * through a trigger (migration 20261202162857715_config_volumes).
 */
import { configVolumes } from '@kortix/db';
import { and, eq, sql } from 'drizzle-orm';
import { logger } from '../../lib/logger';
import { db } from '../../shared/db';
import { errorSqlstate } from '../../shared/error-cause';
import { storedVersionValid } from './record';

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
 *
 * The last-valid pointer moves with the head, in the same UPDATE, when the
 * stored compile record of `to` derives valid (`storedVersionValid`): a
 * version compiled before it is published is the last valid version from
 * the moment it is the head. When `to` has no usable record at the move, the
 * record is looked up once more after the move: a compile that stored it in
 * between did not move the pointer, because `to` was not the head yet. The
 * pointer is a hint: a lookup that fails never stops the head move.
 */
export async function moveConfigVolumeHead(projectId: string, from: string | null, to: string): Promise<boolean> {
  const valid = await validOrUnknown(projectId, to);
  const moved = await db
    .update(configVolumes)
    .set(valid ? { headVersionId: to, lastValidVersionId: to } : { headVersionId: to })
    .where(and(eq(configVolumes.projectId, projectId), sql`${configVolumes.headVersionId} is not distinct from ${from}::text`))
    .returning({ projectId: configVolumes.projectId });
  if (moved.length === 0) return false;
  if (valid === null && (await validOrUnknown(projectId, to))) {
    await moveLastValid(projectId, to).catch((err: unknown) => logger.warn(`[config-volume] the last-valid pointer did not move to ${to} (SQLSTATE ${errorSqlstate(err) ?? 'none'})`));
  }
  return true;
}

/** `storedVersionValid`, with null for a lookup that fails: the head move goes on, and a head read repairs the pointer. */
async function validOrUnknown(projectId: string, versionId: string): Promise<boolean | null> {
  try {
    return await storedVersionValid(projectId, versionId);
  } catch (err) {
    logger.warn(`[config-volume] the compile record of ${versionId} did not derive; the last-valid pointer stays (${err instanceof Error ? err.name : 'error'}, SQLSTATE ${errorSqlstate(err) ?? 'none'})`);
    return null;
  }
}

/**
 * Move the last-valid pointer to `versionId`, only while `versionId` is the
 * head, so the pointer never names a version older than one a head read
 * already served. False when it is not the head, the pointer is already
 * there, or the row is gone.
 */
export async function moveLastValid(projectId: string, versionId: string): Promise<boolean> {
  const moved = await db
    .update(configVolumes)
    .set({ lastValidVersionId: versionId })
    .where(
      and(
        eq(configVolumes.projectId, projectId),
        eq(configVolumes.headVersionId, versionId),
        sql`${configVolumes.lastValidVersionId} is distinct from ${versionId}::text`,
      ),
    )
    .returning({ projectId: configVolumes.projectId });
  return moved.length > 0;
}

/**
 * {@link moveLastValid} for the read path (read repair): best effort. A row
 * another transaction holds (a head move, a compile) is skipped, never waited
 * for (`SKIP LOCKED`), and a failure is logged, not thrown: the pointer is a
 * hint, and the next read or compile repairs it. True when it moved.
 */
export async function repairLastValid(projectId: string, versionId: string): Promise<boolean> {
  try {
    const moved = await db.execute(sql`
      update ${configVolumes} set last_valid_version_id = ${versionId}
       where project_id = (
         select v.project_id from ${configVolumes} v
          where v.project_id = ${projectId}
            and v.head_version_id = ${versionId}
            and v.last_valid_version_id is distinct from ${versionId}::text
          for update skip locked)
      returning project_id`);
    return (moved as unknown as unknown[]).length > 0;
  } catch (err) {
    logger.warn(`[config-volume] the read repair of the last-valid pointer failed (SQLSTATE ${errorSqlstate(err) ?? 'none'})`);
    return false;
  }
}

/**
 * Clear a last-valid pointer that names `versionId`, a version Platinum no
 * longer knows (its compile throws `ConfigVersionInvalidError`): with its row
 * pruned and its version gone, every head read would answer `uncompiled` for
 * it forever. Never clears a pointer that names the head. The next head read
 * then follows the rule for a workspace with no last valid version (`invalid`).
 * Best effort as {@link repairLastValid}: a held row is skipped, and a failure
 * is logged with its SQLSTATE and answers false. True when it cleared.
 */
export async function dropLastValid(projectId: string, versionId: string): Promise<boolean> {
  try {
    const dropped = await db.execute(sql`
      update ${configVolumes} set last_valid_version_id = null
       where project_id = (
         select v.project_id from ${configVolumes} v
          where v.project_id = ${projectId}
            and v.last_valid_version_id = ${versionId}
            and v.head_version_id is distinct from ${versionId}::text
          for update skip locked)
      returning project_id`);
    return (dropped as unknown as unknown[]).length > 0;
  } catch (err) {
    logger.warn(`[config-volume] clearing the last-valid pointer failed (SQLSTATE ${errorSqlstate(err) ?? 'none'})`);
    return false;
  }
}
