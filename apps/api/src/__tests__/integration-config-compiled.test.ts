/**
 * Integration test (real Postgres, Platinum faked at `fetch`): the rules of
 * the compiled config cache of config volumes (Config Volume Plan P3.3).
 *
 * - A valid version serves its manifest; a row loaded from Postgres derives
 *   the same value as the compile returned, key order included.
 * - An invalid head serves the last valid version, marked fallback with the
 *   head's issues; the pointer never moves to an invalid version or off the
 *   head. It moves with the head to a version compiled before it was
 *   published, and a head read repairs it. A missing last-valid row answers
 *   `uncompiled`; a last valid version that is not valid, or that has no
 *   manifest, answers `invalid`.
 * - One row per version when two compiles race; one compile per version on a
 *   replica, and a failed one is not kept; a memo hit reads nothing; old rows
 *   are pruned, and a prune never waits for a row another compile holds.
 *
 * The record (encodings, record misses, 404s, names the volume refuses,
 * legacy formats, the size bound) is covered by
 * integration-config-compiled-source.test.ts. No real sleep: the prune takes
 * `now`; a lock wait is seen in `pg_stat_activity`.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

const { and, eq, sql } = await import('drizzle-orm');
const { configCompiled } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { fakePlatinum, workspaceWithVolume } = await import('./helpers/fake-config-volume');
const { findConfigVolumeRow, moveConfigVolumeHead } = await import('../projects/config-volume/rows');
const { compileConfigVersion, readCompiledConfig, resetCompiledMemo } = await import('../projects/config-volume/compiled');
const { runWithContext } = await import('../lib/request-context');
const { stageSnapshot } = await import('../lib/server-timing');

const fake = fakePlatinum();
beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-config-compiled');
  fake.install();
});
afterAll(() => fake.uninstall());

const M = { manifestPath: 'kortix.yaml' };
/** Version `n` in Platinum's form (`vc_` and 26 characters): a head of any other form serves nothing (`servableVolumeHead`). */
const V = (n: number) => `vc_${String(n).padStart(26, '0')}`;
const VALID = 'default_agent: worker\nagents:\n  worker:\n    mode: primary\n';
const BROKEN = 'default_agent: worker\nagents:\n  worker: [unclosed\n';
const lastValid = async (projectId: string) => (await findConfigVolumeRow(projectId))?.lastValidVersionId ?? null;
const rowIds = async (projectId: string) =>
  (await db.select({ v: configCompiled.versionId }).from(configCompiled).where(eq(configCompiled.projectId, projectId))).map((r) => r.v).sort();
const queries = (read: () => Promise<unknown>) =>
  runWithContext('GET', '/test/config-compiled', async () => {
    await read();
    return stageSnapshot().db?.count ?? 0;
  });
const day = (n: number) => ({ ...M, now: new Date(Date.UTC(2026, 11, 1 + n)) });
/** Sessions of this test database that wait for a lock now. */
const lockWaits = async () => {
  const [row] = (await db.execute(sql`select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`)) as unknown as Array<{ n: number }>;
  return row?.n ?? 0;
};
/** Wait, with no clock, until `work` settles or a session of this database waits for a lock; say which came first. */
async function settledOrWaiting(work: Promise<unknown>): Promise<'settled' | 'waiting'> {
  let settled = false;
  void work.then(
    () => (settled = true),
    () => (settled = true),
  );
  for (;;) {
    if (settled) return 'settled';
    if ((await lockWaits()) > 0) return 'waiting';
  }
}

describe('config_compiled', () => {
  test('a valid version serves its manifest file; a row loaded from Postgres derives the same value, key order included', async () => {
    const files = {
      'kortix.yaml': 'imports: [team]\ndefault_agent: worker\nagents:\n  worker:\n    mode: primary\n',
      // Keys out of order, `.inf` and `.nan`: what jsonb would have reordered or nulled.
      'team/helpers.yaml': 'triggers: []\nagents:\n  zeta:\n    mode: subagent\n    model: x/y\n  qa:\n    skills: "*"\n    mode: subagent\n    temperature: .inf\n    top_p: .nan\n',
    };
    const { projectId, cv } = await workspaceWithVolume(fake, 'cc-valid', { [V(1)]: files });
    const row = await compileConfigVersion(cv, V(1), M);
    expect(row).toMatchObject({ versionId: V(1), valid: true, issues: [] });
    const manifest = row.manifest!;
    expect(manifest).toMatchObject({ path: 'kortix.yaml', candidatePaths: ['kortix.yaml', 'kortix.yml'], commit: V(1), rootContent: files['kortix.yaml'] });
    expect(manifest.sha).toBe(new Bun.CryptoHasher('sha256').update(files['kortix.yaml']).digest('hex'));
    expect(manifest.imports!.files.map((f) => f.path)).toEqual(['kortix.yaml', 'team/helpers.yaml']);
    expect(Object.keys(manifest.imports!.files[1]!.raw)).toEqual(['triggers', 'agents']);
    expect(await lastValid(projectId)).toBe(V(1));

    resetCompiledMemo();
    const read = await readCompiledConfig(projectId, M);
    expect(read).toMatchObject({ status: 'compiled', versionId: V(1), fallback: null });
    expect(JSON.stringify(read!.status === 'compiled' ? read!.manifest : null)).toBe(JSON.stringify(manifest));
    const qa = (read as { manifest: typeof manifest }).manifest.imports!.files[1]!.raw.agents as Record<string, Record<string, unknown>>;
    expect([qa.qa!.temperature, Number.isNaN(qa.qa!.top_p)]).toEqual([Infinity, true]);
  });

  test('an invalid head keeps serving the last valid config and reports its issues; an explicit version shows its broken file', async () => {
    const { projectId, cv } = await workspaceWithVolume(fake, 'cc-fallback', { [V(1)]: { 'kortix.yaml': VALID }, [V(2)]: { 'kortix.yaml': BROKEN } });
    await moveConfigVolumeHead(projectId, V(2), V(1));
    const good = await compileConfigVersion(cv, V(1), M);
    await moveConfigVolumeHead(projectId, V(1), V(2));
    const broken = await compileConfigVersion(cv, V(2), M);
    expect(broken).toMatchObject({ versionId: V(2), valid: false, issues: [{ code: 'manifest_syntax', file: 'kortix.yaml', line: expect.any(Number) }] });
    expect(await lastValid(projectId)).toBe(V(1));
    for (const cold of [true, false]) {
      if (cold) resetCompiledMemo();
      expect(await readCompiledConfig(projectId, M)).toEqual({ status: 'compiled', versionId: V(1), manifest: good.manifest!, fallback: { brokenVersionId: V(2), issues: broken.issues } });
    }
    const at = await readCompiledConfig(projectId, { ...M, at: V(2) });
    expect(at).toMatchObject({ status: 'invalid', versionId: V(2), issues: broken.issues, manifest: { path: 'kortix.yaml', content: BROKEN, rootContent: BROKEN } });

    const never = await workspaceWithVolume(fake, 'cc-never-valid', { [V(1)]: { 'kortix.yaml': BROKEN } });
    await compileConfigVersion(never.cv, V(1), M);
    expect(await readCompiledConfig(never.projectId, M)).toMatchObject({ status: 'invalid', versionId: V(1) });
  });

  test('an invalid head after a version with no manifest answers invalid, never the blank manifest: git stops at that version too', async () => {
    // A workspace with no manifest, then a first manifest that does not parse.
    const first = await workspaceWithVolume(fake, 'cc-first-broken', { [V(1)]: { 'README.md': 'a new workspace\n' }, [V(2)]: { 'README.md': 'a new workspace\n', 'kortix.yaml': BROKEN } });
    await moveConfigVolumeHead(first.projectId, V(2), V(1));
    expect(await compileConfigVersion(first.cv, V(1), M)).toMatchObject({ valid: true, manifest: null });
    expect(await lastValid(first.projectId)).toBe(V(1));
    const broken = await compileConfigVersion(first.cv, V(2), M);
    await moveConfigVolumeHead(first.projectId, V(1), V(2));
    resetCompiledMemo();
    expect(await readCompiledConfig(first.projectId, M)).toEqual({ status: 'invalid', versionId: V(2), issues: broken.issues, manifest: broken.manifest });

    // A valid manifest, then the manifest deleted, then a manifest that does not parse.
    const deleted = await workspaceWithVolume(fake, 'cc-deleted-broken', { [V(1)]: { 'kortix.yaml': VALID }, [V(2)]: { 'README.md': 'x\n' }, [V(3)]: { 'kortix.yaml': BROKEN } });
    let from = V(3);
    for (const v of [V(1), V(2), V(3)]) {
      await moveConfigVolumeHead(deleted.projectId, from, v);
      await compileConfigVersion(deleted.cv, v, M);
      from = v;
    }
    expect(await lastValid(deleted.projectId)).toBe(V(2));
    resetCompiledMemo();
    expect(await readCompiledConfig(deleted.projectId, M)).toMatchObject({ status: 'invalid', versionId: V(3), issues: [{ code: 'manifest_syntax' }], manifest: { content: BROKEN } });
    // The version asked for by id still answers what it holds: no manifest.
    expect(await readCompiledConfig(deleted.projectId, { ...M, at: V(2) })).toEqual({ status: 'compiled', versionId: V(2), manifest: null, fallback: null });
  });

  test('a head read moves a pointer that lags a valid head (walk c); a version compiled only after a newer head never moves it (walk b)', async () => {
    // (c) V(2) is the head and its row is stored, but the pointer still names V(1): a replica stopped between its store and its UPDATE.
    const c = await workspaceWithVolume(fake, 'cc-walk-c', { [V(1)]: { 'kortix.yaml': VALID }, [V(2)]: { 'kortix.yaml': `${VALID}# v2\n` }, [V(3)]: { 'kortix.yaml': BROKEN } });
    await moveConfigVolumeHead(c.projectId, V(3), V(1));
    await compileConfigVersion(c.cv, V(1), M);
    await moveConfigVolumeHead(c.projectId, V(1), V(2));
    await compileConfigVersion(c.cv, V(2), M);
    await db.execute(sql`update kortix.config_volumes set last_valid_version_id = ${V(1)} where project_id = ${c.projectId}`);
    resetCompiledMemo();
    expect(await readCompiledConfig(c.projectId, M)).toMatchObject({ status: 'compiled', versionId: V(2) });
    expect(await lastValid(c.projectId)).toBe(V(2));
    await moveConfigVolumeHead(c.projectId, V(2), V(3));
    await compileConfigVersion(c.cv, V(3), M);
    expect(await readCompiledConfig(c.projectId, M)).toMatchObject({ status: 'compiled', versionId: V(2), fallback: { brokenVersionId: V(3) } });

    // (b) V(2) is compiled only after V(3) became the head: it never was the head with a stored row, so the pointer stays at V(1).
    const b = await workspaceWithVolume(fake, 'cc-walk-b', { [V(1)]: { 'kortix.yaml': VALID }, [V(2)]: { 'kortix.yaml': `${VALID}# v2\n` }, [V(3)]: { 'kortix.yaml': BROKEN } });
    await moveConfigVolumeHead(b.projectId, V(3), V(1));
    await compileConfigVersion(b.cv, V(1), M);
    await moveConfigVolumeHead(b.projectId, V(1), V(3));
    await compileConfigVersion(b.cv, V(2), M);
    await compileConfigVersion(b.cv, V(3), M);
    expect(await lastValid(b.projectId)).toBe(V(1));
    expect(await readCompiledConfig(b.projectId, M)).toMatchObject({ status: 'compiled', versionId: V(1), fallback: { brokenVersionId: V(3) } });
  });

  test('an invalid head with a missing last-valid row answers uncompiled for that row; with a last-valid version that is not valid, invalid', async () => {
    const { projectId, cv } = await workspaceWithVolume(fake, 'cc-missing-last', { [V(1)]: { 'kortix.yaml': VALID }, [V(2)]: { 'kortix.yaml': BROKEN } });
    await moveConfigVolumeHead(projectId, V(2), V(1));
    await compileConfigVersion(cv, V(1), M);
    await moveConfigVolumeHead(projectId, V(1), V(2));
    await compileConfigVersion(cv, V(2), M);
    await db.delete(configCompiled).where(and(eq(configCompiled.projectId, projectId), eq(configCompiled.versionId, V(1))));
    resetCompiledMemo();
    expect(await readCompiledConfig(projectId, M)).toEqual({ status: 'uncompiled', versionId: V(1) });
    await compileConfigVersion(cv, V(1), M);
    expect(await readCompiledConfig(projectId, M)).toMatchObject({ status: 'compiled', versionId: V(1), fallback: { brokenVersionId: V(2) } });

    // A pointer written by other code names a version the running code finds not valid.
    const w = await workspaceWithVolume(fake, 'cc-invalid-last', { [V(1)]: { 'kortix.yaml': BROKEN }, [V(2)]: { 'kortix.yaml': `${BROKEN}# 2\n` } });
    await compileConfigVersion(w.cv, V(1), M);
    const head = await compileConfigVersion(w.cv, V(2), M);
    await db.execute(sql`update kortix.config_volumes set last_valid_version_id = ${V(1)} where project_id = ${w.projectId}`);
    expect(await readCompiledConfig(w.projectId, M)).toMatchObject({ status: 'invalid', versionId: V(2), issues: head.issues });
  });

  test('a version compiled before it is published moves the pointer with the head, so a broken version published next falls back to it with no read between', async () => {
    const { projectId, cv } = await workspaceWithVolume(fake, 'cc-publish', {
      [V(1)]: { 'kortix.yaml': VALID },
      [V(2)]: { 'kortix.yaml': `${VALID}# 2\n` },
      [V(3)]: { 'kortix.yaml': BROKEN },
      [V(4)]: { 'kortix.yaml': `${VALID}# 4\n` },
    });
    await moveConfigVolumeHead(projectId, V(4), V(1));
    await compileConfigVersion(cv, V(1), M);
    // Compile, then publish: the row of a version that is not the head leaves the pointer; the head move takes it along.
    await compileConfigVersion(cv, V(2), M);
    expect(await lastValid(projectId)).toBe(V(1));
    expect(await moveConfigVolumeHead(projectId, V(1), V(2))).toBe(true);
    expect(await lastValid(projectId)).toBe(V(2));
    await compileConfigVersion(cv, V(3), M);
    await moveConfigVolumeHead(projectId, V(2), V(3));
    expect(await lastValid(projectId)).toBe(V(2));
    resetCompiledMemo();
    expect(await readCompiledConfig(projectId, M)).toMatchObject({ status: 'compiled', versionId: V(2), fallback: { brokenVersionId: V(3) } });
    // Publish, then compile: the head has no row at the move; the compile of the head moves the pointer.
    await moveConfigVolumeHead(projectId, V(3), V(4));
    expect(await lastValid(projectId)).toBe(V(2));
    expect(await readCompiledConfig(projectId, M)).toEqual({ status: 'uncompiled', versionId: V(4) });
    await compileConfigVersion(cv, V(4), M);
    expect(await lastValid(projectId)).toBe(V(4));
  });

  test('a compile that stores the record while the head moves to it still moves the pointer: the mover looks again after the move', async () => {
    const { projectId, cv } = await workspaceWithVolume(fake, 'cc-publish-race', { [V(1)]: { 'kortix.yaml': VALID }, [V(2)]: { 'kortix.yaml': `${VALID}# 2\n` } });
    await moveConfigVolumeHead(projectId, V(2), V(1));
    await compileConfigVersion(cv, V(1), M);
    await compileConfigVersion(cv, V(2), M);
    const ofVc2 = and(eq(configCompiled.projectId, projectId), eq(configCompiled.versionId, V(2)));
    const [stored] = await db.select().from(configCompiled).where(ofVc2);
    await db.delete(configCompiled).where(ofVc2);
    let move!: Promise<boolean>;
    let first = '';
    await db.transaction(async (tx) => {
      await tx.execute(sql`select 1 from kortix.config_volumes where project_id = ${projectId} for update`);
      // The mover finds no record of V(2), then waits for this row lock before its UPDATE.
      move = moveConfigVolumeHead(projectId, V(1), V(2));
      first = await settledOrWaiting(move);
      // The compile of V(2) stores its record now, while V(2) is not the head yet.
      await tx.insert(configCompiled).values(stored!);
    });
    expect(first).toBe('waiting');
    expect(await move).toBe(true);
    expect(await lastValid(projectId)).toBe(V(2));
  });

  test('two compiles of one version that race (two replicas) store one row; ten on one replica share one compile', async () => {
    const { projectId, cv } = await workspaceWithVolume(fake, 'cc-race', { [V(1)]: { 'kortix.yaml': VALID } });
    // Two memo keys (manifest paths `kortix.yaml` and `kortix.yml` name the same candidates): two compiles in flight, as on two replicas.
    const gate = fake.gate();
    const both = Promise.all([compileConfigVersion(cv, V(1), M), compileConfigVersion(cv, V(1), { manifestPath: 'kortix.yml' })]);
    while (gate.pending() < 2) await db.execute(sql`select 1`);
    gate.release();
    const [a, b] = await both;
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    expect(await rowIds(projectId)).toEqual([V(1)]);

    const herd = await workspaceWithVolume(fake, 'cc-herd', { [V(1)]: { 'kortix.yaml': 'imports: [parts]\ndefault_agent: worker\n', 'parts/a.yaml': 'agents:\n  a:\n    mode: primary\n' } });
    const start = fake.calls.length;
    const held = fake.gate();
    const ten = Promise.all(Array.from({ length: 10 }, () => compileConfigVersion(herd.cv, V(1), M)));
    // Let every caller run as far as it can: without one shared compile each would reach Platinum here.
    for (let i = 0; i < 20; i++) await db.execute(sql`select 1`);
    held.release();
    await ten;
    // One compile: the root listing, kortix.yaml, the listing of parts/, parts/a.yaml.
    expect(fake.calls.slice(start)).toEqual(['list /', 'content /kortix.yaml', 'list /parts', 'content /parts/a.yaml']);
  });

  test('a failed compile is not kept: the callers that shared it get its one error, and the next compile reads again', async () => {
    const { projectId, cv } = await workspaceWithVolume(fake, 'cc-flight-fail', { [V(1)]: { 'kortix.yaml': VALID } });
    fake.inject(/^list \/$/, 500, 'internal', 1);
    const three = await Promise.allSettled([1, 2, 3].map(() => compileConfigVersion(cv, V(1), M)));
    const reasons = three.map((r) => (r.status === 'rejected' ? (r.reason as Error) : null));
    expect(reasons[0]?.name).toBe('DriveStorageError');
    expect(reasons[1]).toBe(reasons[0]!);
    expect(reasons[2]).toBe(reasons[0]!);
    expect(await rowIds(projectId)).toEqual([]);
    const before = fake.calls.length;
    expect(await compileConfigVersion(cv, V(1), M)).toMatchObject({ versionId: V(1), valid: true });
    expect(fake.calls.slice(before)).toEqual(['list /', 'content /kortix.yaml']);
    expect(await rowIds(projectId)).toEqual([V(1)]);
  });

  test('a memo hit reads no row; the memo keeps the most recently read versions; a served value cannot be edited', async () => {
    const { projectId, cv } = await workspaceWithVolume(fake, 'cc-memo', { [V(1)]: { 'kortix.yaml': VALID }, [V(2)]: { 'kortix.yaml': `${VALID}# 2\n` }, [V(3)]: { 'kortix.yaml': `${VALID}# 3\n` } });
    for (const v of [V(1), V(2), V(3)]) await compileConfigVersion(cv, v, M);
    resetCompiledMemo({ entries: 2 });
    const at = (v: string) => queries(() => readCompiledConfig(projectId, { ...M, at: v }));
    expect(await at(V(1))).toBe(1);
    expect(await at(V(1))).toBe(0);
    expect(await at(V(2))).toBe(1);
    expect(await at(V(1))).toBe(0); // V(1) is now the most recently read
    expect(await at(V(3))).toBe(1); // evicts V(2), the least recently read
    expect(await at(V(1))).toBe(0);
    expect(await at(V(2))).toBe(1);
    // The head (V(3)) left the memo; once read again, a head read costs the pointers query only.
    expect(await at(V(3))).toBe(1);
    expect(await queries(() => readCompiledConfig(projectId, M))).toBe(1);

    const read = await readCompiledConfig(projectId, { ...M, at: V(1) });
    const manifest = (read as { manifest: { content: string; candidatePaths: string[] } }).manifest;
    expect(() => {
      manifest.content = 'edited';
    }).toThrow(TypeError);
    expect(() => manifest.candidatePaths.push('x')).toThrow(TypeError);
    resetCompiledMemo();
  });

  test('a compile prunes the rows older than 7 days that are neither the head nor the last valid version', async () => {
    const w = await workspaceWithVolume(fake, 'cc-prune-2', { [V(1)]: { 'kortix.yaml': VALID }, [V(2)]: { 'kortix.yaml': BROKEN } });
    await moveConfigVolumeHead(w.projectId, V(2), V(1));
    await compileConfigVersion(w.cv, V(1), day(0));
    await moveConfigVolumeHead(w.projectId, V(1), V(2));
    await compileConfigVersion(w.cv, V(2), day(30)); // V(1) is 30 days old but the last valid version
    expect(await rowIds(w.projectId)).toEqual([V(1), V(2)]);
    expect(await readCompiledConfig(w.projectId, M)).toMatchObject({ status: 'compiled', versionId: V(1) });

    const p = await workspaceWithVolume(fake, 'cc-prune-3', {
      [V(1)]: { 'kortix.yaml': VALID },
      [V(2)]: { 'kortix.yaml': `${VALID}# 2\n` },
      [V(3)]: { 'kortix.yaml': `${VALID}# 3\n` },
      [V(4)]: { 'kortix.yaml': `${VALID}# 4\n` },
    });
    await moveConfigVolumeHead(p.projectId, V(4), V(1));
    await compileConfigVersion(p.cv, V(1), day(0));
    await moveConfigVolumeHead(p.projectId, V(1), V(2));
    await compileConfigVersion(p.cv, V(2), day(0));
    // 6 days later V(1) is neither the head nor the last valid version, but younger than 7 days: it stays.
    await compileConfigVersion(p.cv, V(4), day(6));
    expect(await rowIds(p.projectId)).toEqual([V(1), V(2), V(4)]);
    await moveConfigVolumeHead(p.projectId, V(2), V(3));
    await compileConfigVersion(p.cv, V(3), day(8));
    // V(1): 8 days, neither head (V(3)) nor last valid (V(2) when the prune ran): gone. V(2) is as old and stays.
    expect(await rowIds(p.projectId)).toEqual([V(2), V(3), V(4)]);
    resetCompiledMemo();
    expect(await readCompiledConfig(p.projectId, { ...M, at: V(1) })).toEqual({ status: 'uncompiled', versionId: V(1) });

    // A head that stays the head for 8 days while another version is compiled keeps its row, so the head read still falls back.
    const h = await workspaceWithVolume(fake, 'cc-prune-head', { [V(1)]: { 'kortix.yaml': VALID }, [V(3)]: { 'kortix.yaml': VALID }, [V(2)]: { 'kortix.yaml': BROKEN } });
    await moveConfigVolumeHead(h.projectId, V(2), V(1));
    await compileConfigVersion(h.cv, V(1), day(0));
    await moveConfigVolumeHead(h.projectId, V(1), V(2));
    await compileConfigVersion(h.cv, V(2), day(0));
    await compileConfigVersion(h.cv, V(3), day(8));
    expect(await rowIds(h.projectId)).toEqual([V(1), V(2), V(3)]);
    resetCompiledMemo();
    expect(await readCompiledConfig(h.projectId, M)).toMatchObject({ status: 'compiled', versionId: V(1), fallback: { brokenVersionId: V(2) } });
  });

  test('a prune never waits for a row another compile holds, so a store and a prune in one workspace never deadlock', async () => {
    const files = { 'kortix.yaml': VALID };
    const w = await workspaceWithVolume(fake, 'cc-prune-lock', { [V(1)]: files, [V(2)]: files, [V(5)]: files, [V(9)]: files });
    // V(9) is the head and the last valid version; V(1) and V(2) are 30 days old at the next compile.
    for (const v of [V(9), V(1), V(2)]) await compileConfigVersion(w.cv, v, day(0));
    let compile!: Promise<string>;
    let first = '';
    await db.transaction(async (tx) => {
      // Another compile stores V(2) again and has not committed: it holds the row of V(2) until its own prune ends.
      await tx.update(configCompiled).set({ createdAt: day(30).now }).where(and(eq(configCompiled.projectId, w.projectId), eq(configCompiled.versionId, V(2))));
      compile = compileConfigVersion(w.cv, V(5), day(30)).then(
        (row) => `valid=${row.valid}`,
        (err: Error & { code?: string }) => `${err.name} ${err.code}`,
      );
      // A prune that waited for V(2) while it held V(1) would deadlock with the other prune below (40P01).
      first = await settledOrWaiting(compile);
      // The other compile's prune deletes V(1).
      await tx.delete(configCompiled).where(and(eq(configCompiled.projectId, w.projectId), eq(configCompiled.versionId, V(1))));
    });
    expect(first).toBe('settled');
    expect(await compile).toBe('valid=true');
    expect(await rowIds(w.projectId)).toEqual([V(2), V(5), V(9)]);
  });

  test('a version the volume does not know stores nothing', async () => {
    const { projectId, cv } = await workspaceWithVolume(fake, 'cc-unknown', { [V(1)]: { 'kortix.yaml': VALID } });
    const err = await compileConfigVersion(cv, 'vc_nope', M).catch((e: unknown) => e);
    expect((err as Error).name).toBe('ConfigVersionInvalidError');
    expect(await rowIds(projectId)).toEqual([]);
  });
});
