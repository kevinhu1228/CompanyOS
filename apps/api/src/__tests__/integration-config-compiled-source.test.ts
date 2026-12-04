/**
 * Integration test (real Postgres, Platinum faked at `fetch`): the compile
 * record of config volumes (`kortix.config_compiled.source`, Config Volume
 * Plan P3.3), what it reads and what it refuses.
 *
 * - The record keeps the text as read: U+0000, lone surrogates, a byte order
 *   mark and legacy formats derive the same value after a Postgres round trip.
 * - A derive that asks for what the record lacks (a changed `manifest_path`,
 *   a file newer code reads) or a record of another format answers
 *   `uncompiled`; the next compile reads only the missing part and stores the
 *   union. A folder's own listing holds its own files only.
 * - Only Platinum's `path_not_found` is "absent"; any other failure throws and
 *   stores nothing. A name the volume cannot hold makes the version invalid
 *   with the import issue git gives, stored once. A file over 5 MB is never
 *   read.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

const { eq, sql } = await import('drizzle-orm');
const { configCompiled } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { fakePlatinum, workspaceWithVolume } = await import('./helpers/fake-config-volume');
const { compileConfigVersion, readCompiledConfig, resetCompiledMemo, CONFIG_FILE_MAX_BYTES } = await import('../projects/config-volume/compiled');

const fake = fakePlatinum();
beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-config-compiled-source');
  fake.install();
});
afterAll(() => fake.uninstall());

const M = { manifestPath: 'kortix.yaml' };
/** Version `n` in Platinum's form (`vc_` and 26 characters): a head of any other form serves nothing (`servableVolumeHead`). */
const V = (n: number) => `vc_${String(n).padStart(26, '0')}`;
const VALID ='default_agent: worker\nagents:\n  worker:\n    mode: primary\n';
const rows = async (projectId: string) => db.select().from(configCompiled).where(eq(configCompiled.projectId, projectId));

/** Compile, then read from Postgres with an empty memo: the two values, as JSON text. */
async function roundTrip(label: string, files: Record<string, string | Uint8Array>, manifestPath = 'kortix.yaml') {
  const { projectId, cv } = await workspaceWithVolume(fake, label, { [V(1)]: files });
  const compiled = await compileConfigVersion(cv, V(1), { manifestPath });
  resetCompiledMemo();
  const read = await readCompiledConfig(projectId, { manifestPath, at: V(1) });
  return { compiled, read, projectId, same: JSON.stringify(compiled.manifest) === JSON.stringify((read as { manifest?: unknown }).manifest) };
}

describe('the compile record', () => {
  test('U+0000, a lone surrogate and a raw NUL are stored and read back equal', async () => {
    const imported = (description: string) => ({
      'kortix.yaml': 'imports: [team]\ndefault_agent: worker\nagents:\n  worker:\n    mode: primary\n',
      'team/helpers.yaml': `agents:\n  helper:\n    mode: subagent\n    description: "${description}"\n`,
    });
    for (const [label, files] of [
      ['cs-nul-escape', imported('a\\0b')],
      ['cs-surrogate', imported('a\\uD800b')],
      ['cs-nul-raw', { 'kortix.yaml': `# a\u0000b\n${VALID}` }],
    ] as const) {
      const r = await roundTrip(label, files);
      expect([label, r.compiled.valid, r.read?.status, r.same]).toEqual([label, true, 'compiled', true]);
    }
    const r = await roundTrip('cs-nul-check', imported('a\\0b'));
    const agents = (r.read as unknown as { manifest: { imports: { raw: { agents: Record<string, { description: string }> } } } }).manifest.imports.raw.agents;
    expect(agents.helper!.description).toBe('a\u0000b');
  });

  test('kortix.yml, kortix.toml, kortix_version 2 and a byte order mark read as on git, and back from Postgres equal', async () => {
    const yml = await roundTrip('cs-yml', { 'kortix.yml': VALID });
    expect([yml.compiled.manifest?.path, yml.same]).toEqual(['kortix.yml', true]);
    const wins = await roundTrip('cs-yaml-wins', { 'kortix.yml': 'default_agent: other\n', 'kortix.yaml': VALID, 'kortix.toml': 'kortix_version = 1\n' });
    expect(wins.compiled.manifest?.path).toBe('kortix.yaml');
    const toml = await roundTrip('cs-toml', { 'kortix.toml': 'kortix_version = 1\n\n[project]\nname = "Example"\n' });
    expect([toml.compiled.manifest?.path, toml.compiled.manifest?.legacy?.from, toml.compiled.manifest?.legacy?.deletes, toml.same]).toEqual(['kortix.toml', 1, ['kortix.toml'], true]);
    const v2 = await roundTrip('cs-v2', { 'kortix.yaml': `kortix_version: 2\n${VALID}`, 'agents/worker.md': '---\ndescription: a worker\n---\nDo the work.\n' });
    expect([v2.compiled.valid, v2.compiled.manifest?.legacy?.from, Object.keys(v2.compiled.manifest?.legacy?.overlay ?? {}), v2.same]).toEqual([true, 2, ['agents/worker.md'], true]);
    const bom = await roundTrip('cs-bom', { 'kortix.yaml': new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode(VALID)]) });
    expect([bom.compiled.valid, bom.compiled.manifest?.rootContent.startsWith('\uFEFF'), bom.same]).toEqual([true, true, true]);
  });

  test('a changed manifest_path answers uncompiled until a compile reads the new path; the old path still derives', async () => {
    const other = 'default_agent: other\nagents:\n  other:\n    mode: primary\n';
    const { projectId, cv } = await workspaceWithVolume(fake, 'cs-manifest-path', { [V(1)]: { 'kortix.yaml': VALID, 'apps/x/kortix.yaml': other } });
    await compileConfigVersion(cv, V(1), M);
    const moved = { manifestPath: 'apps/x/kortix.yaml' };
    expect(await readCompiledConfig(projectId, moved)).toEqual({ status: 'uncompiled', versionId: V(1) });
    const before = fake.calls.length;
    await compileConfigVersion(cv, V(1), moved);
    expect(fake.calls.slice(before)).toEqual(['list /apps/x', 'content /apps/x/kortix.yaml']);
    resetCompiledMemo();
    expect(await readCompiledConfig(projectId, moved)).toMatchObject({ status: 'compiled', manifest: { path: 'apps/x/kortix.yaml', content: other } });
    expect(await readCompiledConfig(projectId, M)).toMatchObject({ status: 'compiled', manifest: { path: 'kortix.yaml', content: VALID } });
    expect(await rows(projectId)).toHaveLength(1);
  });

  test('a record of a format this code does not know answers uncompiled; the next compile reads the version again', async () => {
    const { projectId, cv } = await workspaceWithVolume(fake, 'cs-format', { [V(1)]: { 'kortix.yaml': VALID } });
    await compileConfigVersion(cv, V(1), M);
    // As if newer code had stored a format 2 in the same shape.
    await db.execute(
      sql`update kortix.config_compiled set source = json_build_object('format', 2, 'lists', source->'lists', 'files', json_build_object('kortix.yaml', json_build_array('default_agent: newer', 'x'))) where project_id = ${projectId}`,
    );
    resetCompiledMemo();
    expect(await readCompiledConfig(projectId, M)).toEqual({ status: 'uncompiled', versionId: V(1) });
    const before = fake.calls.length;
    expect((await compileConfigVersion(cv, V(1), M)).manifest?.content).toBe(VALID);
    expect(fake.calls.slice(before)).toEqual(['list /', 'content /kortix.yaml']);
  });

  test("a folder's own listing holds its own files only; an imported folder is listed once, with everything under it", async () => {
    const { projectId, cv } = await workspaceWithVolume(fake, 'cs-listings', {
      [V(1)]: {
        'kortix.yaml': 'imports: [team]\ndefault_agent: a\n',
        'team/a.yaml': 'agents:\n  a:\n    mode: primary\n',
        'team/sub/b.yaml': 'agents:\n  b:\n    mode: subagent\n',
        'agents/x.md': 'x\n',
      },
    });
    expect(await compileConfigVersion(cv, V(1), M)).toMatchObject({ valid: true });
    const [row] = await rows(projectId);
    const lists = (row!.source as { lists: Record<string, Array<[string, number]>> }).lists;
    expect(Object.fromEntries(Object.entries(lists).map(([key, entries]) => [key, entries.map(([path]) => path)]))).toEqual({
      'd:': ['kortix.yaml'],
      'r:team': ['team/a.yaml', 'team/sub/b.yaml'],
    });
  });

  test('a record that lacks one file the derive asks for answers uncompiled; the next compile reads only that file', async () => {
    const { projectId, cv } = await workspaceWithVolume(fake, 'cs-record-miss', {
      [V(1)]: { 'kortix.yaml': 'imports: [team]\ndefault_agent: worker\n', 'team/a.yaml': 'agents:\n  a:\n    mode: primary\n' },
    });
    const first = await compileConfigVersion(cv, V(1), M);
    // As if older code had not read team/a.yaml.
    await db.execute(sql`update kortix.config_compiled set source = json_build_object('format', 1, 'lists', source->'lists', 'files', json_build_object('kortix.yaml', source->'files'->'kortix.yaml')) where project_id = ${projectId}`);
    resetCompiledMemo();
    expect(await readCompiledConfig(projectId, M)).toEqual({ status: 'uncompiled', versionId: V(1) });
    const before = fake.calls.length;
    const again = await compileConfigVersion(cv, V(1), M);
    expect(fake.calls.slice(before)).toEqual(['content /team/a.yaml']);
    expect(JSON.stringify(again)).toBe(JSON.stringify(first));
  });

  test('only path_not_found is absent: another 404 on a candidate or a listing, or a listed file that reads as missing, throws and stores nothing', async () => {
    const cases: Array<[string, RegExp, number, string]> = [
      ['cs-404-candidate', /^content \/kortix\.yaml$/, 404, 'not_found'],
      ['cs-404-listing', /^list \/$/, 404, 'not_found'],
      ['cs-listed-missing', /^content \/kortix\.yaml$/, 404, 'path_not_found'],
      ['cs-404-import-listing', /^list \/team$/, 404, 'not_found'],
      // A Platinum failure during import resolution is a failure, not an import issue.
      ['cs-500-import-listing', /^list \/team$/, 500, 'internal'],
      ['cs-500-import-read', /^content \/team\/a\.yaml$/, 500, 'internal'],
      // Platinum answers a cursor fault with 400 too: a 400 for a name its path rule accepts is a failure, never an empty folder.
      ['cs-400-import-listing', /^list \/team$/, 400, 'bad_request'],
      ['cs-409-other-listing', /^list \/team$/, 409, 'conflict'],
    ];
    for (const [label, match, status, code] of cases) {
      const { projectId, cv } = await workspaceWithVolume(fake, label, {
        [V(1)]: { 'kortix.yaml': 'imports: [team]\ndefault_agent: worker\n', 'team/a.yaml': 'agents:\n  a:\n    mode: primary\n' },
      });
      fake.inject(match, status, code, 99);
      const result = await compileConfigVersion(cv, V(1), M).then(
        (row) => `stored valid=${row.valid}`,
        () => 'threw',
      );
      fake.clearFaults();
      expect([label, result, (await rows(projectId)).length]).toEqual([label, 'threw', 0]);
    }
  });

  test('an import name the volume cannot hold makes the version invalid with the import issue, stored once: a read and a compile after it call Platinum no more', async () => {
    const agent = 'agents:\n  a:\n    mode: primary\n';
    const noMatch = 'matches no .yaml or .yml file';
    const cases: Array<[string, Record<string, string>, string]> = [
      // A file used as a folder: Platinum answers 409 not_a_directory for the listing.
      ['cs-name-file-as-folder', { 'kortix.yaml': 'imports: [kortix.yaml/extra]\ndefault_agent: a\n' }, noMatch],
      ['cs-name-file-as-parent', { 'kortix.yaml': 'imports: [team/helpers.yaml]\ndefault_agent: a\n', team: 'not a folder\n' }, noMatch],
      // `..` inside a name is a name: one the version does not hold matches nothing, as on git.
      ['cs-name-dots-missing', { 'kortix.yaml': 'imports: [team/x..y.yaml]\ndefault_agent: a\n', 'team/a.yaml': agent }, noMatch],
      // Platinum's path rule (400 bad_request): a name over 255 bytes, a path over 4,096 bytes, a NUL byte.
      ['cs-name-long', { 'kortix.yaml': `imports: [team/${'x'.repeat(300)}.yaml]\ndefault_agent: a\n`, 'team/a.yaml': agent }, noMatch],
      ['cs-name-long-path', { 'kortix.yaml': `imports: [${Array.from({ length: 17 }, () => 'y'.repeat(250)).join('/')}.yaml]\ndefault_agent: a\n`, 'team/a.yaml': agent }, noMatch],
      ['cs-name-nul', { 'kortix.yaml': 'imports: ["team/a\\0b.yaml"]\ndefault_agent: a\n', 'team/a.yaml': agent }, noMatch],
    ];
    for (const [label, files, message] of cases) {
      const { projectId, cv } = await workspaceWithVolume(fake, label, { [V(1)]: files });
      const row = await compileConfigVersion(cv, V(1), M);
      expect([label, row.valid, row.issues.length, row.issues[0]?.code, row.issues[0]?.message.includes(message)]).toEqual([label, false, 1, 'manifest_import', true]);
      expect([label, (await rows(projectId)).length]).toEqual([label, 1]);
      resetCompiledMemo();
      const before = fake.calls.length;
      expect(await readCompiledConfig(projectId, M)).toEqual({ status: 'invalid', versionId: V(1), issues: row.issues, manifest: row.manifest });
      resetCompiledMemo();
      expect(JSON.stringify(await compileConfigVersion(cv, V(1), M))).toBe(JSON.stringify(row));
      expect([label, fake.calls.length - before]).toEqual([label, 0]);
    }
    // A name both git and the volume hold (a space, `#`, `&`, a letter outside ASCII) reads as on git.
    const control = await workspaceWithVolume(fake, 'cs-name-control', { [V(1)]: { 'kortix.yaml': 'imports: ["my team/überblick #1 & co.yaml"]\ndefault_agent: a\n', 'my team/überblick #1 & co.yaml': agent } });
    const read = await compileConfigVersion(control.cv, V(1), M);
    expect([read.valid, read.manifest?.imports?.files.map((f) => f.path)]).toEqual([true, ['kortix.yaml', 'my team/überblick #1 & co.yaml']]);
    // A `..` inside a name (not a `..` segment) is read as git reads it: named, and in an imported folder.
    for (const [label, imports] of [['cs-name-dots-listed', 'team/v1..2.yaml'], ['cs-name-dots-in-folder', 'team']] as const) {
      const dots = await workspaceWithVolume(fake, label, { [V(1)]: { 'kortix.yaml': `imports: [${imports}]\ndefault_agent: a\n`, 'team/v1..2.yaml': agent } });
      const got = await compileConfigVersion(dots.cv, V(1), M);
      expect([label, got.valid, got.manifest?.imports?.files.map((f) => f.path)]).toEqual([label, true, ['kortix.yaml', 'team/v1..2.yaml']]);
    }
  });

  test('a file over 5 MB is not read: the version is not valid and names it', async () => {
    const big = 'x'.repeat(CONFIG_FILE_MAX_BYTES + 1);
    const { projectId, cv } = await workspaceWithVolume(fake, 'cs-too-large', {
      [V(1)]: { 'kortix.yaml': `# ${big}\n` },
      [V(2)]: { 'kortix.yaml': 'imports: [team]\ndefault_agent: worker\n', 'team/a.yaml': `# ${big}\nagents: {}\n` },
    });
    const before = fake.calls.length;
    const root = await compileConfigVersion(cv, V(1), M);
    expect(root).toMatchObject({ valid: false, manifest: null, issues: [{ code: 'file_too_large', file: 'kortix.yaml' }] });
    const imported = await compileConfigVersion(cv, V(2), M);
    expect(imported).toMatchObject({ valid: false, issues: [{ code: 'file_too_large', file: 'team/a.yaml' }] });
    expect(fake.calls.slice(before).filter((c) => c === 'content /kortix.yaml' || c === 'content /team/a.yaml')).toEqual(['content /kortix.yaml']);
    expect((await rows(projectId)).length).toBe(2);
  });
});
