/**
 * Integration test (real Postgres, Platinum stubbed at `fetch`): the
 * `kortix.config_volumes` row of a workspace's config volume.
 *
 * - The row lives as long as its workspace: a get-or-create makes one row
 *   and one volume, also when two requests race; the head moves only from
 *   the head the writer read.
 * - A delete of the workspace (its project row) or of its account cascades to
 *   the row, and the trigger queues the volume for deletion, with its region,
 *   in `platinum_volume_deletions` (drained by worker/jobs/drive.ts).
 * - The project reference has its R2a twin into workspaces: NO ACTION,
 *   deferred to commit. A row for a missing workspace fails with 23503, the
 *   code ensureConfigVolume reads before it deletes a volume.
 * - One volume belongs to one workspace: a second row naming it fails with 23505.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

const { eq, sql } = await import('drizzle-orm');
const { accounts, configVolumes, platinumVolumeDeletions, projects } = await import('@kortix/db');
const { config } = await import('../config');
const { db } = await import('../shared/db');
const { errorSqlstate } = await import('../shared/error-cause');
const { seedProject } = await import('./helpers/integration-fixtures');
const { ensureConfigVolume, configVolumeName } = await import('../projects/config-volume');
const { findConfigVolumeRow, insertConfigVolumeRow, moveConfigVolumeHead } = await import('../projects/config-volume/rows');

const PT = 'https://api.platinum.test';
const original = { PLATINUM_API_URL: config.PLATINUM_API_URL, PLATINUM_API_KEY: config.PLATINUM_API_KEY };
const realFetch = globalThis.fetch;
/** Platinum's volumes by name: an open of a name that exists answers the same volume. */
const opened = new Map<string, string>();
let opens = 0;
/** Holds each open until this many opens are in flight: the race is real, with no timer. */
let openBarrier: { want: number; release: Array<() => void> } | null = null;

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only config-volume-rows');
  config.PLATINUM_API_URL = PT;
  config.PLATINUM_API_KEY = 'pt_synthetic_config_volume';
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (url.origin !== PT) return realFetch(input, init);
    const name = decodeURIComponent(url.pathname.split('/')[3] ?? '');
    if ((init?.method ?? 'GET').toUpperCase() !== 'PUT' || url.pathname.split('/').length !== 4) {
      return Response.json({ error: 'unhandled', code: 'unhandled' }, { status: 400 });
    }
    opens++;
    const barrier = openBarrier;
    if (barrier) {
      // Both racing opens are in flight before either answers.
      await new Promise<void>((resolve) => {
        barrier.release.push(resolve);
        if (barrier.release.length >= barrier.want) for (const go of barrier.release) go();
      });
    }
    const id = opened.get(name) ?? `vol_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`;
    opened.set(name, id);
    return Response.json({ id, type: 'block', head_commit_id: `vc_${id.slice(4, 12)}` });
  }) as typeof fetch;
});

afterAll(() => {
  globalThis.fetch = realFetch;
  config.PLATINUM_API_URL = original.PLATINUM_API_URL;
  config.PLATINUM_API_KEY = original.PLATINUM_API_KEY;
  // The suite's database is its own (pnpm test -- --db-only): no row cleanup.
});

const queued = async (volumeName: string) =>
  db.select().from(platinumVolumeDeletions).where(eq(platinumVolumeDeletions.volumeName, volumeName));

describe('config_volumes', () => {
  test('get-or-create makes one row and one volume when two requests race; the head moves only from the head read', async () => {
    const p = await seedProject('config-volume-race');
    openBarrier = { want: 2, release: [] };
    const [a, b] = await Promise.all([ensureConfigVolume(p.project_id), ensureConfigVolume(p.project_id)]);
    openBarrier = null;
    expect(opens).toBe(2);
    expect(a.volume).toEqual(b.volume);
    const rows = await db.select().from(configVolumes).where(eq(configVolumes.projectId, p.project_id));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ volumeId: opened.get(configVolumeName(p.project_id)), region: null, headVersionId: a.head });

    // A second insert for the same workspace inserts nothing.
    expect(await insertConfigVolumeRow({ projectId: p.project_id, volumeId: 'vol_other', headVersionId: null, region: null })).toBeNull();
    // The head moves from the head the writer read, and from no other.
    expect(await moveConfigVolumeHead(p.project_id, 'vc_not_the_head', 'vc_new')).toBe(false);
    expect(await moveConfigVolumeHead(p.project_id, a.head, 'vc_new')).toBe(true);
    expect((await findConfigVolumeRow(p.project_id))?.headVersionId).toBe('vc_new');

    const empty = await seedProject('config-volume-null-head');
    await insertConfigVolumeRow({ projectId: empty.project_id, volumeId: 'vol_null_head', headVersionId: null, region: null });
    expect(await moveConfigVolumeHead(empty.project_id, null, 'vc_first')).toBe(true);
  });

  test('deleting the workspace deletes the row and queues its volume, with its region', async () => {
    const p = await seedProject('config-volume-delete');
    await insertConfigVolumeRow({ projectId: p.project_id, volumeId: 'vol_cfg_delete_us', headVersionId: 'vc_1', region: 'us-east' });
    await db.delete(projects).where(eq(projects.projectId, p.project_id));
    expect(await findConfigVolumeRow(p.project_id)).toBeNull();
    expect(await queued('vol_cfg_delete_us')).toEqual([
      expect.objectContaining({ volumeName: 'vol_cfg_delete_us', region: 'us-east', reason: 'config_volume_deleted', attempts: 0 }),
    ]);
  });

  test('erasing the account cascades to the row and queues its volume', async () => {
    const p = await seedProject('config-volume-erasure');
    await insertConfigVolumeRow({ projectId: p.project_id, volumeId: 'vol_cfg_erasure', headVersionId: null, region: null });
    await db.delete(accounts).where(eq(accounts.accountId, p.account_id));
    expect(await findConfigVolumeRow(p.project_id)).toBeNull();
    expect(await queued('vol_cfg_erasure')).toEqual([expect.objectContaining({ region: null, reason: 'config_volume_deleted' })]);
  });

  test('a row for a workspace that does not exist fails with 23503', async () => {
    const err = await insertConfigVolumeRow({ projectId: crypto.randomUUID(), volumeId: 'vol_cfg_orphan', headVersionId: null, region: null }).catch((e: unknown) => e);
    expect(errorSqlstate(err)).toBe('23503');
  });

  test('a second workspace row naming the same volume fails with 23505', async () => {
    const one = await seedProject('config-volume-unique-one');
    const two = await seedProject('config-volume-unique-two');
    await insertConfigVolumeRow({ projectId: one.project_id, volumeId: 'vol_cfg_shared', headVersionId: null, region: null });
    const err = await insertConfigVolumeRow({ projectId: two.project_id, volumeId: 'vol_cfg_shared', headVersionId: null, region: null }).catch((e: unknown) => e);
    expect(errorSqlstate(err)).toBe('23505');
    expect(await findConfigVolumeRow(two.project_id)).toBeNull();
  });

  test('the project reference has its NO ACTION twin into workspaces, deferred to commit', async () => {
    const rows = await db.execute<{ name: string; on_delete: string; deferrable: boolean; deferred: boolean }>(sql`
      select conname as name, confdeltype::text as on_delete, condeferrable as deferrable, condeferred as deferred
        from pg_constraint
       where conrelid = 'kortix.config_volumes'::regclass and contype = 'f'
       order by conname`);
    expect([...rows]).toEqual([
      { name: 'config_volumes_project_id_projects_project_id_fk', on_delete: 'c', deferrable: false, deferred: false },
      { name: 'config_volumes_project_id_workspaces_fk', on_delete: 'a', deferrable: true, deferred: true },
    ]);
  });
});
