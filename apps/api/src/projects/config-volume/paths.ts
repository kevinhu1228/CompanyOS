/**
 * The path index of config volumes (`kortix.config_version_paths`, Config
 * Volume Plan P3.3): which paths each version changed, who made it and why.
 * Postgres holds it because Platinum stores no author and no message in
 * production yet, and "the history of this file" must not walk Platinum's
 * versions.
 *
 * Rows are kept for the lifetime of the workspace and go with the project.
 * The import records the version it saves (P3.8), and the write path (P4.1)
 * records each save. The file routes read it for the history of a path and
 * the author and message of a version (P3.8). It checks no flag.
 */
import type { ConfigAuthor } from '@kortix/api-contract';
import { configVersionPaths } from '@kortix/db';
import { and, desc, eq, inArray, or, sql } from 'drizzle-orm';
import { db } from '../../shared/db';
import { errorSqlstate } from '../../shared/error-cause';
import { ConfigPathInvalidError } from '../config-source/types';
import { normalizeTreePath } from '../git/mirror';
import { cleanAuthorId, configAttribution } from './attribution';

/** One version that changed a path. */
export interface ConfigPathChange {
  versionId: string;
  path: string;
  author: ConfigAuthor;
  message: string;
  /** ISO 8601: the version's time, as the caller recorded it. */
  createdAt: string;
}

/** A page cursor: the last row of the previous page. */
export interface ConfigPathCursor {
  createdAt: string | Date;
  versionId: string;
}

/** The longest path the index keeps, in bytes (`config_version_paths_path_bytes_check`). */
export const CONFIG_PATH_MAX_BYTES = 1024;
/** Rows per INSERT: 8 parameters each, so 16,000 per statement, far below Postgres's 65,535. A larger save takes more statements in one transaction. */
const INSERT_CHUNK = 2_000;
const LIST_DEFAULT = 50;
const LIST_MAX = 200;

/** A config path as the index keys it (`./agents//a.md` → `agents/a.md`); throws {@link ConfigPathInvalidError} for a path that names no file or is over {@link CONFIG_PATH_MAX_BYTES}. */
function indexPath(path: string): string {
  let normalized: string | null;
  try {
    normalized = normalizeTreePath(path);
  } catch {
    normalized = null;
  }
  if (normalized === null || Buffer.byteLength(normalized, 'utf8') > CONFIG_PATH_MAX_BYTES) throw new ConfigPathInvalidError(path);
  return normalized;
}

/**
 * Record that version `versionId` changed `paths`, for `author` with
 * `message`, at `createdAt` (the version's time from Platinum: every row of
 * the version carries it). The author and the message are cleaned as the
 * save cleans them for Platinum (`configAttribution`): no control character,
 * no lone surrogate, Platinum's length limits. The id is null when nothing
 * visible is left of it (a `system` author, an empty id): the save sends the
 * kind in its place because Platinum needs one, the index keeps no invented
 * id. Idempotent: a path already recorded for the version keeps its row; with
 * `replaceAttribution` (the writer of the version records it) the row takes
 * this author and message, over what a path-index fill recorded from
 * Platinum first (production Platinum names neither yet). A version that
 * changed no path stores no row. Throws
 * `ConfigPathInvalidError` before any write for a path that names no file or
 * is over 1,024 bytes. A failed write throws an error that carries the
 * SQLSTATE and none of the values: a database error's message holds every
 * parameter, the paths, the author and the message with them.
 */
export async function recordVersionPaths(
  projectId: string,
  versionId: string,
  paths: string[],
  author: ConfigAuthor,
  message: string,
  createdAt: Date,
  opts: { replaceAttribution?: boolean } = {},
): Promise<void> {
  const unique = [...new Set(paths.map(indexPath))];
  if (unique.length === 0) return;
  const said = configAttribution(author, message);
  const values = {
    projectId,
    versionId,
    authorKind: said.on_behalf_of.kind,
    authorId: cleanAuthorId(author.id),
    authorLabel: said.on_behalf_of.label,
    message: said.message ?? '',
    createdAt,
  };
  try {
    const target = [configVersionPaths.projectId, configVersionPaths.versionId, configVersionPaths.path];
    await db.transaction(async (tx) => {
      for (let i = 0; i < unique.length; i += INSERT_CHUNK) {
        const insert = tx.insert(configVersionPaths).values(unique.slice(i, i + INSERT_CHUNK).map((path) => ({ ...values, path })));
        await (opts.replaceAttribution
          ? insert.onConflictDoUpdate({
              target,
              set: { authorKind: values.authorKind, authorId: values.authorId, authorLabel: values.authorLabel, message: values.message },
            })
          : insert.onConflictDoNothing({ target }));
      }
    });
  } catch (err) {
    const sqlstate = errorSqlstate(err);
    throw Object.assign(new Error(`Recording the changed paths of config version ${versionId} of project ${projectId} failed (SQLSTATE ${sqlstate ?? 'unknown'})`), {
      name: 'ConfigVersionPathsStoreError',
      code: sqlstate,
    });
  }
}

/**
 * The versions that changed `path`, newest first: `limit` of them (default
 * 50, at most 200; a value that is not a finite number throws), after the
 * cursor `before` (the last row of the previous page) when given. One query:
 * a backward scan of `idx_config_version_paths_path`.
 */
export async function listVersionsOfPath(
  projectId: string,
  path: string,
  opts: { limit?: number; before?: ConfigPathCursor } = {},
): Promise<ConfigPathChange[]> {
  const normalized = indexPath(path);
  if (opts.limit !== undefined && !Number.isFinite(opts.limit)) throw new RangeError(`limit must be a finite number, not ${String(opts.limit)}`);
  const limit = Math.min(Math.max(1, Math.trunc(opts.limit ?? LIST_DEFAULT)), LIST_MAX);
  const t = configVersionPaths;
  const before = opts.before;
  const older = before
    ? sql`(${t.createdAt}, ${t.versionId}) < (${new Date(before.createdAt).toISOString()}::timestamptz, ${before.versionId}::text)`
    : undefined;
  const rows = await db
    .select()
    .from(t)
    .where(and(eq(t.projectId, projectId), eq(t.path, normalized), older))
    .orderBy(desc(t.createdAt), desc(t.versionId))
    .limit(limit);
  return rows.map(changeOf);
}

type PathRow = typeof configVersionPaths.$inferSelect;

const changeOf = (row: PathRow): ConfigPathChange => ({
  versionId: row.versionId,
  path: row.path,
  author: { kind: row.authorKind as ConfigAuthor['kind'], id: row.authorId, label: row.authorLabel },
  message: row.message,
  createdAt: row.createdAt.toISOString(),
});

/**
 * The versions that changed `path` or, when it names a folder, a file under
 * it, newest first and each version once (the file history of the file
 * routes, `git log -- <path>`): `limit` of them (default 50, at most 200)
 * after the newest `skip`, and only those at or before `through` when given.
 * One query on the project's rows of the index.
 */
export async function listVersionsTouching(
  projectId: string,
  path: string,
  opts: { limit?: number; skip?: number; through?: ConfigPathCursor } = {},
): Promise<ConfigPathChange[]> {
  const normalized = indexPath(path);
  const limit = Math.min(Math.max(1, Math.trunc(Number.isFinite(opts.limit) ? opts.limit! : LIST_DEFAULT)), LIST_MAX);
  const skip = Math.max(0, Math.trunc(Number.isFinite(opts.skip) ? opts.skip! : 0));
  const t = configVersionPaths;
  const through = opts.through
    ? sql`(${t.createdAt}, ${t.versionId}) <= (${new Date(opts.through.createdAt).toISOString()}::timestamptz, ${opts.through.versionId}::text)`
    : undefined;
  const rows = await db
    .selectDistinctOn([t.createdAt, t.versionId])
    .from(t)
    .where(and(eq(t.projectId, projectId), or(eq(t.path, normalized), sql`starts_with(${t.path}, ${`${normalized}/`})`), through))
    .orderBy(desc(t.createdAt), desc(t.versionId))
    .limit(limit)
    .offset(skip);
  return rows.map(changeOf);
}

/** Who made each of `versionIds` and why, as the index recorded it; a version with no row is absent. One query. */
export async function versionRecords(projectId: string, versionIds: readonly string[]): Promise<Map<string, ConfigPathChange>> {
  if (versionIds.length === 0) return new Map();
  const t = configVersionPaths;
  const rows = await db
    .selectDistinctOn([t.versionId])
    .from(t)
    .where(and(eq(t.projectId, projectId), inArray(t.versionId, [...new Set(versionIds)])))
    .orderBy(t.versionId, t.path);
  return new Map(rows.map((row) => [row.versionId, changeOf(row)]));
}

/** True when the index holds a row for the project. One query. */
export async function hasVersionPaths(projectId: string): Promise<boolean> {
  const t = configVersionPaths;
  const [row] = await db.select({ versionId: t.versionId }).from(t).where(eq(t.projectId, projectId)).limit(1);
  return row !== undefined;
}

/**
 * The paths the index recorded for `versionIds` (what each changed against
 * the version before it), as one list in byte order; null when one of them
 * has no row. One query. A diff reads only these files.
 */
export async function versionPaths(projectId: string, versionIds: readonly string[]): Promise<string[] | null> {
  const ids = [...new Set(versionIds)];
  if (ids.length === 0) return null;
  const t = configVersionPaths;
  const rows = await db
    .select({ versionId: t.versionId, path: t.path })
    .from(t)
    .where(and(eq(t.projectId, projectId), inArray(t.versionId, ids)));
  if (new Set(rows.map((row) => row.versionId)).size < ids.length) return null;
  return [...new Set(rows.map((row) => row.path))].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
}

/**
 * The paths the index recorded for each of `versionIds`, each list in byte
 * order; a version with no row is not in the map. One query. The version list
 * (`GET /config/versions`) names each version's paths with it.
 */
export async function versionPathLists(projectId: string, versionIds: readonly string[]): Promise<Map<string, string[]>> {
  const ids = [...new Set(versionIds)];
  if (ids.length === 0) return new Map();
  const t = configVersionPaths;
  const rows = await db
    .select({ versionId: t.versionId, path: t.path })
    .from(t)
    .where(and(eq(t.projectId, projectId), inArray(t.versionId, ids)));
  const lists = new Map<string, string[]>();
  for (const row of rows) lists.set(row.versionId, [...(lists.get(row.versionId) ?? []), row.path]);
  for (const list of lists.values()) list.sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  return lists;
}
