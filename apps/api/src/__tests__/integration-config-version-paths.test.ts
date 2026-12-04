/**
 * Integration test (real Postgres): the path index of config volumes
 * (`kortix.config_version_paths`, Config Volume Plan P3.3). No Platinum call.
 *
 * - A version's rows carry the time the caller gave, the author and the
 *   message cleaned as the save cleans them for Platinum; an id with nothing
 *   visible in it is stored as null.
 * - A bad path is refused before any write; a version with no path stores
 *   no row; two records of one version keep one row per path. A failed write
 *   throws an error that holds none of the values.
 * - Pages are keyed on (created_at, version_id), newest first.
 */
import { beforeAll, describe, expect, test } from 'bun:test';

const { eq } = await import('drizzle-orm');
const { configVersionPaths } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { seedProject } = await import('./helpers/integration-fixtures');
const { recordVersionPaths, listVersionsOfPath } = await import('../projects/config-volume/paths');

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-config-version-paths');
});

const person = { kind: 'person' as const, id: 'user-1', label: 'Example Person' };
const at = (minute: number) => new Date(Date.UTC(2026, 11, 1, 12, minute));
const rowsOf = async (projectId: string) =>
  (await db.select().from(configVersionPaths).where(eq(configVersionPaths.projectId, projectId))).sort((a, b) => (a.versionId + a.path < b.versionId + b.path ? -1 : 1));

describe('config_version_paths', () => {
  test('a record carries the given version time and the cleaned author and message; a system author keeps a null id', async () => {
    const p = await seedProject('cvp-record');
    await recordVersionPaths(p.project_id, 'vc_1', ['./agents//a.md', 'kortix.yaml', 'agents/a.md'], { kind: 'person', id: 'user-1', label: 'Ex\u0000ample\u202e Person\uD800' }, 'fix\u0000 it\n', at(1));
    await recordVersionPaths(p.project_id, 'vc_2', ['kortix.yaml'], { kind: 'system', id: null, label: 'Kortix' }, '', at(2));
    const rows = await rowsOf(p.project_id);
    expect(rows.map((r) => [r.versionId, r.path, r.authorKind, r.authorId, r.authorLabel, r.message, r.createdAt.toISOString()])).toEqual([
      ['vc_1', 'agents/a.md', 'person', 'user-1', 'Example Person', 'fix it', at(1).toISOString()],
      ['vc_1', 'kortix.yaml', 'person', 'user-1', 'Example Person', 'fix it', at(1).toISOString()],
      ['vc_2', 'kortix.yaml', 'system', null, 'Kortix', '', at(2).toISOString()],
    ]);
  });

  test('an author id with nothing visible in it is stored as null, not as the kind the save sends in its place', async () => {
    const p = await seedProject('cvp-empty-id');
    await recordVersionPaths(p.project_id, 'vc_1', ['a.md'], { kind: 'person', id: '', label: 'Example Person' }, 'm', at(1));
    await recordVersionPaths(p.project_id, 'vc_2', ['a.md'], { kind: 'agent', id: ' \u200b\u0000 ', label: '' }, 'm', at(2));
    const rows = await rowsOf(p.project_id);
    expect(rows.map((r) => [r.versionId, r.authorKind, r.authorId, r.authorLabel])).toEqual([
      ['vc_1', 'person', null, 'Example Person'],
      ['vc_2', 'agent', null, 'agent'],
    ]);
    const [newest] = await listVersionsOfPath(p.project_id, 'a.md', { limit: 1 });
    expect(newest!.author).toEqual({ kind: 'agent', id: null, label: 'agent' });
  });

  test('a failed write throws an error with the SQLSTATE and none of the paths, the author or the message', async () => {
    const mark = { path: 'agents/PATH_MARK_7c1.md', id: 'ID_MARK_7c1', label: 'LABEL_MARK_7c1', message: 'MESSAGE_MARK_7c1' };
    // A workspace that does not exist: the insert fails on the project's key (23503).
    const err = (await recordVersionPaths(crypto.randomUUID(), 'vc_1', [mark.path], { kind: 'person', id: mark.id, label: mark.label }, mark.message, at(1)).catch(
      (e: unknown) => e,
    )) as Error & { code?: string; cause?: unknown };
    expect([err.name, err.code, err.cause]).toEqual(['ConfigVersionPathsStoreError', '23503', undefined]);
    const fields = Object.getOwnPropertyNames(err).map((key) => String((err as unknown as Record<string, unknown>)[key]));
    const text = [...fields, Bun.inspect(err), JSON.stringify(err)].join('\n');
    for (const value of Object.values(mark)) expect(text).not.toContain(value);
  });

  test('a path over 1,024 bytes or one that names no file is refused before any write; the database refuses it too', async () => {
    const p = await seedProject('cvp-refuse');
    const long = `a/${'é'.repeat(512)}`; // 1,026 bytes
    for (const bad of [long, '../x', '']) {
      const err = await recordVersionPaths(p.project_id, 'vc_1', ['kortix.yaml', bad], person, 'm', at(1)).catch((e: unknown) => e);
      expect((err as Error).name).toBe('ConfigPathInvalidError');
    }
    expect(await rowsOf(p.project_id)).toEqual([]);
    await recordVersionPaths(p.project_id, 'vc_1', [`a/${'x'.repeat(1022)}`], person, 'm', at(1)); // 1,024 bytes: kept
    const direct = await db
      .insert(configVersionPaths)
      .values({ projectId: p.project_id, versionId: 'vc_2', path: long, authorKind: 'person', authorId: 'u', authorLabel: 'u', message: '', createdAt: at(2) })
      .catch((e: unknown) => e);
    expect(JSON.stringify(direct)).toContain('config_version_paths_path_bytes_check');
    expect((await rowsOf(p.project_id)).length).toBe(1);
  });

  test('a version that changed no path stores no row; two concurrent records of one version keep one row per path and the first time', async () => {
    const p = await seedProject('cvp-concurrent');
    await recordVersionPaths(p.project_id, 'vc_0', [], person, 'empty', at(0));
    await Promise.all([
      recordVersionPaths(p.project_id, 'vc_1', ['a.md', 'b.md'], person, 'one', at(1)),
      recordVersionPaths(p.project_id, 'vc_1', ['b.md', 'c.md'], person, 'one', at(1)),
    ]);
    const rows = await rowsOf(p.project_id);
    expect(rows.map((r) => [r.versionId, r.path, r.createdAt.toISOString()])).toEqual([
      ['vc_1', 'a.md', at(1).toISOString()],
      ['vc_1', 'b.md', at(1).toISOString()],
      ['vc_1', 'c.md', at(1).toISOString()],
    ]);
  });

  test('pages run newest first on (created_at, version_id), across versions that did not change the path and ties in time; a limit that is not a number throws', async () => {
    const p = await seedProject('cvp-pages');
    await recordVersionPaths(p.project_id, 'vc_1', ['kortix.yaml'], person, '1', at(1));
    await recordVersionPaths(p.project_id, 'vc_2', ['other.md'], person, '2', at(2)); // no row for kortix.yaml
    await recordVersionPaths(p.project_id, 'vc_3', ['kortix.yaml'], person, '3', at(3));
    await recordVersionPaths(p.project_id, 'vc_4a', ['kortix.yaml'], person, '4a', at(4));
    await recordVersionPaths(p.project_id, 'vc_4b', ['kortix.yaml'], person, '4b', at(4)); // same time: version id breaks the tie
    const ids = (page: Array<{ versionId: string }>) => page.map((r) => r.versionId);
    const first = await listVersionsOfPath(p.project_id, './kortix.yaml', { limit: 2 });
    expect(ids(first)).toEqual(['vc_4b', 'vc_4a']);
    // A page that ends inside the tie: the next one starts at the other version of that minute.
    const [newest] = await listVersionsOfPath(p.project_id, 'kortix.yaml', { limit: 1 });
    expect(ids(await listVersionsOfPath(p.project_id, 'kortix.yaml', { limit: 1, before: newest! }))).toEqual(['vc_4a']);
    const second = await listVersionsOfPath(p.project_id, 'kortix.yaml', { limit: 2, before: first.at(-1)! });
    expect(ids(second)).toEqual(['vc_3', 'vc_1']);
    expect(second[0]).toEqual({ versionId: 'vc_3', path: 'kortix.yaml', author: person, message: '3', createdAt: at(3).toISOString() });
    expect(await listVersionsOfPath(p.project_id, 'kortix.yaml', { before: second.at(-1)! })).toEqual([]);
    for (const limit of [Number.NaN, Infinity]) {
      await expect(listVersionsOfPath(p.project_id, 'kortix.yaml', { limit })).rejects.toThrow(RangeError);
    }
    expect(ids(await listVersionsOfPath(p.project_id, 'kortix.yaml', { limit: 0 }))).toEqual(['vc_4b']);
  });
});
