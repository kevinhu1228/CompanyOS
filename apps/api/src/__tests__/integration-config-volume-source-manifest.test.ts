/**
 * Integration test (real Postgres, Platinum faked at `fetch`): the manifest
 * read at the head of the volume `ConfigSource` (Config Volume Plan P3.4).
 *
 * - A hit is one query and no Platinum call; a miss compiles once, and ten
 *   concurrent reads share that compile.
 * - An invalid head serves the last valid version, marked `fallback`, for
 *   every kind of issue; with no last valid version it throws what git
 *   throws for the cause (`file_too_large` fails closed into repair mode).
 * - A read that failed because the volume is down (a Platinum 5xx, the 30 s
 *   deadline on a fake timer) throws `ConfigVolumeUnavailableError`, with or
 *   without `rethrowReadErrors`: an outage is never "no manifest". Any other
 *   failure answers null, or the error with `rethrowReadErrors`.
 * - The review items of P3.3 this task owns: a broken stored record, a
 *   pointer to a version Platinum lost, read repair under a held row lock,
 *   one load of the stored row on a record miss, `..` inside a name.
 * - The last-valid pointer: a transient compile failure never clears it,
 *   `dropLastValid` never clears a pointer that names the head, and a
 *   database error in it is logged and answers false.
 *
 * Every workspace's repository URL cannot be read: a git read would fail.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';

const { and, eq, sql } = await import('drizzle-orm');
const { configCompiled, projects } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { projectsView } = await import('../workspaces/rows');
const { fakePlatinum, workspaceWithVolume } = await import('./helpers/fake-config-volume');
const { dropLastValid, findConfigVolumeRow, moveConfigVolumeHead } = await import('../projects/config-volume/rows');
const { logger } = await import('../lib/logger');
const { CONFIG_FILE_MAX_BYTES, compileConfigVersion, readCompiledConfig, resetCompiledMemo } = await import('../projects/config-volume/compiled');
const { configSourceFor } = await import('../projects/config-source');
const { ConfigReadDeadlineError, setConfigReadDeadlineTimer } = await import('../projects/config-source/volume');
const { isManifestSyntaxError } = await import('@kortix/manifest-schema');
const { parseManifestString } = await import('../projects/manifest-io');
const { runWithContext } = await import('../lib/request-context');
const { stageSnapshot } = await import('../lib/server-timing');

const fake = fakePlatinum();
beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-config-volume-source-manifest');
  fake.install();
});
afterAll(() => fake.uninstall());
afterEach(() => {
  fake.clearFaults();
  setConfigReadDeadlineTimer();
});

const V = (n: number) => `vc_${String(n).padStart(26, '0')}`;
const VALID = 'default_agent: worker\nagents:\n  worker:\n    mode: primary\n';
const BROKEN = 'default_agent: worker\nagents:\n  worker: [unclosed\n';
const BROKEN_IMPORT = 'imports: [missing]\ndefault_agent: worker\n';
const OVERSIZED = { 'kortix.yaml': 'imports: [big.yaml]\ndefault_agent: worker\n', 'big.yaml': `# ${'x'.repeat(CONFIG_FILE_MAX_BYTES)}\n` };

/** A flag-on workspace whose head is the last version; its repository cannot be read. */
async function volumeWorkspace(label: string, versions: Record<string, Record<string, string>>) {
  const w = await workspaceWithVolume(fake, label, versions);
  await db
    .update(projects)
    .set({ repoUrl: `/nonexistent/${label}.git`, metadata: { experimental: { config_volume: true } } })
    .where(eq(projects.projectId, w.projectId));
  const [row] = await db.select().from(projectsView).where(eq(projectsView.projectId, w.projectId));
  const M = { manifestPath: row!.manifestPath ?? null };
  return { ...w, row: row!, M, source: () => configSourceFor(row!), compile: (v: string) => compileConfigVersion(w.cv, v, M) };
}

/** Make `valid` the last valid version and `head` the head, compiling only `valid`. */
async function pointerAt(w: Awaited<ReturnType<typeof volumeWorkspace>>, valid: string, head: string) {
  await moveConfigVolumeHead(w.projectId, head, valid);
  await w.compile(valid);
  await moveConfigVolumeHead(w.projectId, valid, head);
}

async function cost<T>(work: () => Promise<T>): Promise<{ value: T; queries: number; platinum: number }> {
  const calls = fake.calls.length;
  return runWithContext('GET', '/test/config-volume-source-manifest', async () => {
    const value = await work();
    return { value, queries: stageSnapshot().db?.count ?? 0, platinum: fake.calls.length - calls };
  });
}

const rowIds = async (projectId: string) =>
  (await db.select({ v: configCompiled.versionId }).from(configCompiled).where(eq(configCompiled.projectId, projectId))).map((r) => r.v).sort();

describe('hit and miss', () => {
  test('a hit is one query, no Platinum call, no git read; the manifest is built as the git read builds it', async () => {
    const w = await volumeWorkspace('cvm-hit', { [V(1)]: { 'kortix.yaml': VALID } });
    await w.compile(V(1));
    const read = await cost(() => w.source().readManifest({ rethrowReadErrors: true }));
    expect([read.queries, read.platinum]).toEqual([1, 0]);
    expect(read.value).toMatchObject({ path: 'kortix.yaml', commit: V(1), source: VALID, candidatePaths: ['kortix.yaml', 'kortix.yml'] });
    const sha = new Bun.CryptoHasher('sha256').update(VALID).digest('hex');
    expect(read.value).toEqual(parseManifestString(VALID, 'kortix.yaml', sha, ['kortix.yaml', 'kortix.yml'], V(1)));
    expect(read.value!.fallback).toBeUndefined();
    // The caller's own copy: an edit never reaches the memo.
    read.value!.raw.default_agent = 'edited';
    expect((await w.source().readManifest())!.raw.default_agent).toBe('worker');
  });

  test('a miss compiles once and the next read is a hit; ten concurrent reads share one compile', async () => {
    const w = await volumeWorkspace('cvm-miss', { [V(1)]: { 'kortix.yaml': VALID } });
    const miss = await cost(() => w.source().readManifest({ rethrowReadErrors: true }));
    expect(miss.value?.commit).toBe(V(1));
    expect(miss.platinum).toBe(2); // the root listing and kortix.yaml
    const hit = await cost(() => w.source().readManifest({ rethrowReadErrors: true }));
    expect([hit.queries, hit.platinum]).toEqual([1, 0]);

    const herd = await volumeWorkspace('cvm-herd', { [V(1)]: { 'kortix.yaml': 'imports: [parts]\ndefault_agent: worker\n', 'parts/a.yaml': 'agents:\n  a:\n    mode: primary\n' } });
    const start = fake.calls.length;
    const gate = fake.gate();
    const ten = Promise.all(Array.from({ length: 10 }, () => herd.source().readManifest({ rethrowReadErrors: true })));
    for (let i = 0; i < 40 && gate.pending() === 0; i++) await db.execute(sql`select 1`);
    for (let i = 0; i < 20; i++) await db.execute(sql`select 1`);
    gate.release();
    const reads = await ten;
    expect(reads.every((r) => r?.commit === V(1))).toBe(true);
    expect(fake.calls.slice(start)).toEqual(['list /', 'content /kortix.yaml', 'list /parts', 'content /parts/a.yaml']);
  });
});

describe('an invalid head', () => {
  test('with a last valid version: served with fallback, for a syntax issue, an import issue and an oversized file', async () => {
    for (const [kind, head] of [
      ['syntax', { 'kortix.yaml': BROKEN }],
      ['import', { 'kortix.yaml': BROKEN_IMPORT }],
      ['size', OVERSIZED],
    ] as const) {
      const w = await volumeWorkspace(`cvm-fallback-${kind}`, { [V(1)]: { 'kortix.yaml': VALID }, [V(2)]: head });
      await pointerAt(w, V(1), V(2));
      const got = await w.source().readManifest({ rethrowReadErrors: true });
      expect(got).toMatchObject({ commit: V(1), source: VALID, fallback: { brokenCommit: V(2), commit: V(1) } });
      expect(typeof got!.fallback!.error).toBe('string');
      if (kind === 'syntax') expect([typeof got!.fallback!.line, typeof got!.fallback!.column]).toEqual(['number', 'number']);
      else expect([got!.fallback!.line, got!.fallback!.column]).toEqual([undefined, undefined]);
      if (kind === 'import') expect(got!.fallback!.error).toContain('missing');
      if (kind === 'size') expect(got!.fallback!.error).toContain('big.yaml');
    }
  });

  test('with no last valid version: what git throws for the cause; an oversized file fails closed into repair mode', async () => {
    const syntax = await volumeWorkspace('cvm-invalid-syntax', { [V(1)]: { 'kortix.yaml': BROKEN } });
    const s = await syntax.source().readManifest().catch((e: unknown) => e);
    expect(isManifestSyntaxError(s)).toBe(true);
    expect([typeof (s as { line?: number }).line, typeof (s as { column?: number }).column]).toEqual(['number', 'number']);

    const imp = await volumeWorkspace('cvm-invalid-import', { [V(1)]: { 'kortix.yaml': BROKEN_IMPORT } });
    const i = await imp.source().readManifest().catch((e: unknown) => e);
    expect((i as Error).name).toBe('ManifestImportError');

    const big = await volumeWorkspace('cvm-invalid-size', { [V(1)]: OVERSIZED });
    const b = await big.source().readManifest().catch((e: unknown) => e);
    expect(isManifestSyntaxError(b)).toBe(true);
    expect((b as Error).message).toContain('big.yaml');
    // Never laundered: the same errors with rethrowReadErrors, never null.
    expect(isManifestSyntaxError(await big.source().readManifest({ rethrowReadErrors: true }).catch((e: unknown) => e))).toBe(true);
  });

  test('a version 1, 2 (no manifest), 3 (broken) history with 2 never compiled while the head falls back to 1 (P4.1 closes it)', async () => {
    const w = await volumeWorkspace('cvm-deleted', { [V(1)]: { 'kortix.yaml': VALID }, [V(2)]: { 'README.md': 'x\n' }, [V(3)]: { 'kortix.yaml': BROKEN } });
    await pointerAt(w, V(1), V(3));
    expect((await w.source().readManifest())?.fallback).toMatchObject({ brokenCommit: V(3), commit: V(1) });
  });
});

describe('a read that failed', () => {
  test('Platinum fails during the compile: an outage throws with or without rethrowReadErrors; a refusal answers null, or the error with it; nothing is stored', async () => {
    const w = await volumeWorkspace('cvm-platinum-fail', { [V(1)]: { 'kortix.yaml': VALID } });
    // A 5xx: the volume is down.
    fake.inject(/^list \/$/, 500, 'internal', 2);
    const outage = [await w.source().readManifest().catch((e: unknown) => e), await w.source().readManifest({ rethrowReadErrors: true }).catch((e: unknown) => e)];
    expect(outage.map((e) => [(e as Error).name, ((e as Error).cause as Error | undefined)?.name])).toEqual([
      ['ConfigVolumeUnavailableError', 'DriveStorageError'],
      ['ConfigVolumeUnavailableError', 'DriveStorageError'],
    ]);
    // A 400: a refusal that a retry gets again.
    fake.inject(/^list \/$/, 400, 'bad_request', 2);
    expect(await w.source().readManifest()).toBeNull();
    const err = await w.source().readManifest({ rethrowReadErrors: true }).catch((e: unknown) => e);
    expect([(err as Error).name, (err as { status?: number }).status]).toEqual(['DriveStorageError', 400]);
    expect(await rowIds(w.projectId)).toEqual([]);
    expect((await w.source().readManifest())?.commit).toBe(V(1));
  });

  test('the deadline ends the wait, not the compile: the compile stores its row later', async () => {
    let fire!: () => void;
    const asked: number[] = [];
    setConfigReadDeadlineTimer((ms) => {
      asked.push(ms);
      return { expired: new Promise<void>((resolve) => (fire = resolve)), cancel: () => undefined };
    });
    const w = await volumeWorkspace('cvm-deadline', { [V(1)]: { 'kortix.yaml': VALID } });
    const gate = fake.gate();
    const strict = w.source().readManifest({ rethrowReadErrors: true }).catch((e: unknown) => e);
    while (gate.pending() === 0) await db.execute(sql`select 1`);
    fire();
    const err = await strict;
    expect((err as Error).name).toBe('ConfigReadDeadlineError');
    expect(asked).toEqual([30_000]);
    expect(await rowIds(w.projectId)).toEqual([]);
    // Without rethrowReadErrors the same wait throws the same error: a deadline is an outage, never "no manifest".
    const lax = w.source().readManifest().catch((e: unknown) => e);
    while (asked.length < 2) await db.execute(sql`select 1`);
    fire();
    expect(((await lax) as Error).name).toBe('ConfigReadDeadlineError');
    gate.release();
    // The one compile in flight finishes and stores its row; joining it reads Platinum no more.
    await w.compile(V(1));
    expect(await rowIds(w.projectId)).toEqual([V(1)]);
    expect(fake.calls.filter((c) => c === 'content /kortix.yaml').length).toBeGreaterThanOrEqual(1);
  });
});

describe('the read deadline of a file and a tree read', () => {
  for (const kind of ['readFileBytes', 'readTree'] as const) {
    test(`${kind}: a read that never settles throws ConfigReadDeadlineError at the deadline`, async () => {
      let fire!: () => void;
      const asked: number[] = [];
      setConfigReadDeadlineTimer((ms) => {
        asked.push(ms);
        return { expired: new Promise<void>((resolve) => (fire = resolve)), cancel: () => undefined };
      });
      const w = await volumeWorkspace(`cvm-deadline-${kind.toLowerCase()}`, { [V(1)]: { 'kortix.yaml': VALID } });
      const gate = fake.gate();
      try {
        const read = (kind === 'readFileBytes' ? w.source().readFileBytes('kortix.yaml', { at: V(1) }) : w.source().readTree({ at: V(1) })).catch((e: unknown) => e);
        while (gate.pending() === 0) await db.execute(sql`select 1`);
        fire();
        const err = await read;
        expect(err).toBeInstanceOf(ConfigReadDeadlineError);
        expect((err as Error).message).toContain('was not read within 30000 ms');
        expect(asked).toEqual([30_000]);
      } finally {
        gate.release();
      }
    });
  }
});

describe('the P3.3 review items', () => {
  test('a stored record of a broken shape is treated as missing: compiled again and replaced', async () => {
    const w = await volumeWorkspace('cvm-broken-record', { [V(1)]: { 'kortix.yaml': VALID } });
    await db.insert(configCompiled).values({ projectId: w.projectId, versionId: V(1), source: { format: 1, lists: null, files: {} } });
    expect(await readCompiledConfig(w.projectId, w.M)).toEqual({ status: 'uncompiled', versionId: V(1) });
    const read = await cost(() => w.source().readManifest({ rethrowReadErrors: true }));
    expect(read.value?.commit).toBe(V(1));
    expect(read.platinum).toBe(2);
    resetCompiledMemo();
    expect(await readCompiledConfig(w.projectId, w.M)).toMatchObject({ status: 'compiled', versionId: V(1) });
  });

  test('a last-valid pointer to a version Platinum lost is cleared, so the head read answers its own issue, not uncompiled forever', async () => {
    const w = await volumeWorkspace('cvm-lost-pointer', { [V(1)]: { 'kortix.yaml': VALID }, [V(2)]: { 'kortix.yaml': BROKEN } });
    await pointerAt(w, V(1), V(2));
    await w.compile(V(2));
    await db.delete(configCompiled).where(and(eq(configCompiled.projectId, w.projectId), eq(configCompiled.versionId, V(1))));
    fake.volumes.get(w.cv.volume.name)!.delete(V(1));
    resetCompiledMemo();
    const err = await w.source().readManifest({ rethrowReadErrors: true }).catch((e: unknown) => e);
    expect(isManifestSyntaxError(err)).toBe(true);
    expect((await findConfigVolumeRow(w.projectId))?.lastValidVersionId).toBeNull();
  });

  test('read repair never waits for a held row lock; a later read repairs the pointer', async () => {
    const w = await volumeWorkspace('cvm-repair-lock', { [V(1)]: { 'kortix.yaml': VALID }, [V(2)]: { 'kortix.yaml': `${VALID}# 2\n` } });
    await pointerAt(w, V(1), V(2));
    await w.compile(V(2));
    await db.execute(sql`update kortix.config_volumes set last_valid_version_id = ${V(1)} where project_id = ${w.projectId}`);
    let read: unknown;
    await db.transaction(async (tx) => {
      await tx.execute(sql`select 1 from kortix.config_volumes where project_id = ${w.projectId} for update`);
      // A read that waited for the lock would never settle inside this transaction.
      read = await w.source().readManifest({ rethrowReadErrors: true });
    });
    expect((read as { commit: string }).commit).toBe(V(2));
    expect((await findConfigVolumeRow(w.projectId))?.lastValidVersionId).toBe(V(1));
    await w.source().readManifest();
    expect((await findConfigVolumeRow(w.projectId))?.lastValidVersionId).toBe(V(2));
  });

  test('a compile whose stored record misses a read loads the stored row once', async () => {
    const w = await volumeWorkspace('cvm-one-load', { [V(1)]: { 'kortix.yaml': VALID, 'other.yaml': VALID } });
    await w.compile(V(1));
    resetCompiledMemo();
    // Another manifest path reads a listing the record holds and a file it does not: a record miss.
    const run = await cost(() => compileConfigVersion(w.cv, V(1), { manifestPath: 'other.yaml' }));
    expect(run.value.manifest?.path).toBe('other.yaml');
    expect(run.platinum).toBe(1); // other.yaml only: the root listing is in the record
    // The select of the stored row (once), the store (insert and prune in one transaction), the pointer update.
    // The compile that loaded the row twice ran 6.
    expect(run.queries).toBe(5);
  });

  test('a ".." inside a name is a name: the version compiles as git reads it', async () => {
    const w = await volumeWorkspace('cvm-dotdot', { [V(1)]: { 'kortix.yaml': 'imports: [team]\ndefault_agent: worker\n', 'team/v1..2.yaml': 'agents:\n  worker:\n    mode: primary\n' } });
    const got = await w.source().readManifest({ rethrowReadErrors: true });
    expect(got?.imports?.files.map((f) => f.path)).toEqual(['kortix.yaml', 'team/v1..2.yaml']);
    expect(got?.fallback).toBeUndefined();
  });
});

describe('the last-valid pointer', () => {
  test('a transient compile failure of the last valid version (a 5xx) never clears the pointer', async () => {
    const w = await volumeWorkspace('cvm-transient', { [V(1)]: { 'kortix.yaml': VALID }, [V(2)]: { 'kortix.yaml': BROKEN } });
    await pointerAt(w, V(1), V(2));
    await w.compile(V(2));
    // Version 1's record is pruned: the head read compiles it again, and Platinum fails.
    await db.delete(configCompiled).where(and(eq(configCompiled.projectId, w.projectId), eq(configCompiled.versionId, V(1))));
    resetCompiledMemo();
    fake.inject(/^list \/$/, 500, 'internal', 5);
    const err = await w.source().readManifest({ rethrowReadErrors: true }).catch((e: unknown) => e);
    expect([(err as Error).name, ((err as Error).cause as Error | undefined)?.name]).toEqual(['ConfigVolumeUnavailableError', 'DriveStorageError']);
    expect((await findConfigVolumeRow(w.projectId))?.lastValidVersionId).toBe(V(1));
    fake.clearFaults();
    const served = await w.source().readManifest({ rethrowReadErrors: true });
    expect(served?.commit).toBe(V(1));
    expect(served?.fallback?.brokenCommit).toBe(V(2));
  });

  test('dropLastValid never clears a pointer that names the head; it clears one that names an older version', async () => {
    const w = await volumeWorkspace('cvm-drop-head', { [V(1)]: { 'kortix.yaml': VALID }, [V(2)]: { 'kortix.yaml': VALID } });
    await w.compile(V(2));
    expect((await findConfigVolumeRow(w.projectId))?.lastValidVersionId).toBe(V(2));
    expect(await dropLastValid(w.projectId, V(2))).toBe(false);
    expect((await findConfigVolumeRow(w.projectId))?.lastValidVersionId).toBe(V(2));
    await db.execute(sql`update kortix.config_volumes set last_valid_version_id = ${V(1)} where project_id = ${w.projectId}`);
    expect(await dropLastValid(w.projectId, V(1))).toBe(true);
    expect((await findConfigVolumeRow(w.projectId))?.lastValidVersionId).toBeNull();
  });

  test('a database error in dropLastValid is logged with its SQLSTATE and answers false: an unknown version reads as null', async () => {
    const w = await volumeWorkspace('cvm-drop-error', { [V(1)]: { 'kortix.yaml': VALID } });
    // A statement trigger refuses every update of the table, also one that matches no row: a real SQL error.
    await db.execute(sql`create function kortix.cvm_refuse_update() returns trigger language plpgsql as $$ begin raise exception 'refused by the test' using errcode = '40P01'; end $$`);
    await db.execute(sql`create trigger cvm_refuse_update before update on kortix.config_volumes for each statement execute function kortix.cvm_refuse_update()`);
    const warn = spyOn(logger, 'warn');
    try {
      expect(await dropLastValid(w.projectId, V(9))).toBe(false);
      // An unknown version compiles to ConfigVersionInvalidError, then asks to drop the pointer: absent, not a SQL error.
      expect(await w.source().readManifestAt(V(9))).toBeNull();
      expect(warn.mock.calls.filter(([m]) => String(m).includes('SQLSTATE 40P01')).length).toBe(2);
    } finally {
      warn.mockRestore();
      await db.execute(sql`drop trigger cvm_refuse_update on kortix.config_volumes`);
      await db.execute(sql`drop function kortix.cvm_refuse_update()`);
    }
  });
});
