/**
 * Integration test (real Postgres, Platinum faked at `fetch`): which store
 * `configSourceFor` serves a project from, and the file, tree, head and
 * explicit-version reads of the volume store (Config Volume Plan P3.4).
 *
 * - The volume serves only when the flag `config_volume` resolves on AND the
 *   workspace has a config volume head; otherwise git serves, with one
 *   warning per workspace when the flag is on. A flag-off row runs the SQL of
 *   the git store alone.
 * - A workspace served from its volume has a repository URL that cannot be
 *   read, so a git read would fail the assertion.
 *
 * The manifest read at the head is in integration-config-volume-source-manifest.test.ts;
 * the routing by version id, `prefetchFiles`, `readFileBytes` and the git
 * shape of `readTree` are in integration-config-volume-source-routing.test.ts.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';

const { eq } = await import('drizzle-orm');
const { projects } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { config } = await import('../config');
const { logger } = await import('../lib/logger');
const { projectsView } = await import('../workspaces/rows');
const { fakePlatinum, workspaceWithVolume } = await import('./helpers/fake-config-volume');
const { createLocalGitUpstream } = await import('./helpers/local-git-upstream');
const { seedProject } = await import('./helpers/integration-fixtures');
const { insertConfigVolumeRow, moveConfigVolumeHead } = await import('../projects/config-volume/rows');
const { compileConfigVersion, resetCompiledMemo } = await import('../projects/config-volume/compiled');
const { configSourceFor, resetConfigSourceWarnings, ConfigVersionInvalidError } = await import('../projects/config-source');
const { gitConfigSource } = await import('../projects/config-source/git');
const { RepoFileNotFoundError } = await import('../projects/git/files');
const { runWithContext } = await import('../lib/request-context');
const { stageSnapshot } = await import('../lib/server-timing');

const fake = fakePlatinum();
const GIT_MANIFEST = 'default_agent: from-git\nagents:\n  from-git:\n    mode: primary\n';
const upstream = createLocalGitUpstream('config-volume-source', { 'kortix.yaml': GIT_MANIFEST });
beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-config-volume-source');
  fake.install();
});
afterAll(() => {
  fake.uninstall();
  upstream.remove();
});
const SWITCH = config.KORTIX_CONFIG_VOLUMES;
afterEach(() => {
  config.KORTIX_CONFIG_VOLUMES = SWITCH;
  resetConfigSourceWarnings();
});

/** A Platinum commit id: `vc_` and 26 Crockford characters. */
const V = (n: number) => `vc_${String(n).padStart(26, '0')}`;
const VALID = 'default_agent: worker\nagents:\n  worker:\n    mode: primary\n';
const BROKEN = 'default_agent: worker\nagents:\n  worker: [unclosed\n';

const rowOf = async (projectId: string) => (await db.select().from(projectsView).where(eq(projectsView.projectId, projectId)))[0]!;
const flagged = (on: boolean | null) => (on === null ? {} : { experimental: { config_volume: on } });

/** A workspace with a config volume; its repository cannot be read, so a git read fails. */
async function volumeWorkspace(label: string, versions: Record<string, Record<string, string>>, flag: boolean | null = true) {
  const w = await workspaceWithVolume(fake, label, versions);
  await db.update(projects).set({ repoUrl: `/nonexistent/${label}.git`, metadata: flagged(flag) }).where(eq(projects.projectId, w.projectId));
  const row = await rowOf(w.projectId);
  return { ...w, row, compile: (v: string) => compileConfigVersion(w.cv, v, { manifestPath: row.manifestPath ?? null }) };
}

/** A workspace whose repository is the local git upstream (its manifest declares `from-git`); no config volume. */
async function gitWorkspace(label: string, flag: boolean | null) {
  const p = await seedProject(label, { metadata: flagged(flag) });
  await db.update(projects).set({ repoUrl: upstream.repoUrl }).where(eq(projects.projectId, p.project_id));
  return { projectId: p.project_id, row: await rowOf(p.project_id) };
}

/** SQL statements and Platinum calls of `work`. */
async function cost<T>(work: () => Promise<T>): Promise<{ value: T; queries: number; platinum: number }> {
  const calls = fake.calls.length;
  return runWithContext('GET', '/test/config-volume-source', async () => {
    const value = await work();
    return { value, queries: stageSnapshot().db?.count ?? 0, platinum: fake.calls.length - calls };
  });
}

describe('the store a project is served from', () => {
  test('flag off, a ProjectRow: git serves, with the same SQL as the git store alone and no Platinum call', async () => {
    for (const flag of [false, null]) {
      const g = await gitWorkspace(`cvs-off-${flag}`, flag);
      // The first read of a project fills the git store's own caches: compare warm reads.
      await gitConfigSource(g.row).readManifest({ rethrowReadErrors: true });
      const viaSeam = await cost(() => configSourceFor(g.row).readManifest({ rethrowReadErrors: true }));
      const viaGit = await cost(() => gitConfigSource(g.row).readManifest({ rethrowReadErrors: true }));
      expect(viaSeam.value?.raw.default_agent).toBe('from-git');
      expect(viaSeam.value).toEqual(viaGit.value);
      expect(viaSeam.queries).toBe(viaGit.queries);
      expect(viaSeam.platinum).toBe(0);
    }
    // A flag-off workspace that HAS a config volume head still reads git.
    const v = await volumeWorkspace('cvs-off-with-volume', { [V(1)]: { 'kortix.yaml': VALID } }, false);
    await db.update(projects).set({ repoUrl: upstream.repoUrl }).where(eq(projects.projectId, v.projectId));
    const row = await rowOf(v.projectId);
    const read = await cost(() => configSourceFor(row).readManifest());
    expect(read.value?.raw.default_agent).toBe('from-git');
    expect(read.platinum).toBe(0);
  });

  test('flag on with no volume row, and with a row that has no head: git serves, with one warning per workspace', async () => {
    const warn = spyOn(logger, 'warn');
    const calls = fake.calls.length;
    try {
      const noRow = await gitWorkspace('cvs-no-row', true);
      const noHead = await gitWorkspace('cvs-no-head', true);
      await insertConfigVolumeRow({ projectId: noHead.projectId, volumeId: 'vol_cvsnohead', headVersionId: null, region: null });
      for (const g of [noRow, noHead]) {
        for (let i = 0; i < 2; i++) {
          const source = configSourceFor(g.row);
          expect((await source.readManifest({ rethrowReadErrors: true }))?.raw.default_agent).toBe('from-git');
          expect(await source.head()).toMatch(/^[0-9a-f]{40}$/);
          expect(await source.readFile('kortix.yaml')).toBe(GIT_MANIFEST);
        }
        const warnings = warn.mock.calls.filter(([m]) => String(m).includes(g.projectId));
        expect(warnings).toHaveLength(1);
      }
      expect(fake.calls.length).toBe(calls);
    } finally {
      warn.mockRestore();
    }
  });

  test('the switch on makes the flag the default: a workspace with a head reads its volume; one without reads git', async () => {
    config.KORTIX_CONFIG_VOLUMES = 'on';
    const v = await volumeWorkspace('cvs-switch-on', { [V(1)]: { 'kortix.yaml': VALID } }, null);
    expect((await configSourceFor(v.row).readManifest({ rethrowReadErrors: true }))?.raw.default_agent).toBe('worker');
    const g = await gitWorkspace('cvs-switch-on-git', null);
    expect((await configSourceFor(g.row).readManifest({ rethrowReadErrors: true }))?.raw.default_agent).toBe('from-git');
  });

  test('the kill switch off with a stored true: git serves, and no flag query is made for a bare project', async () => {
    config.KORTIX_CONFIG_VOLUMES = 'off';
    const v = await volumeWorkspace('cvs-kill', { [V(1)]: { 'kortix.yaml': VALID } }, true);
    await db.update(projects).set({ repoUrl: upstream.repoUrl }).where(eq(projects.projectId, v.projectId));
    const row = await rowOf(v.projectId);
    const read = await cost(() => configSourceFor(row).readManifest({ rethrowReadErrors: true }));
    expect(read.value?.raw.default_agent).toBe('from-git');
    expect(read.platinum).toBe(0);
    const bare = { projectId: v.projectId, repoUrl: upstream.repoUrl, defaultBranch: 'main', manifestPath: 'kortix.yaml' };
    const bareRead = await cost(() => configSourceFor(bare).readManifest({ rethrowReadErrors: true }));
    expect(bareRead.value?.raw.default_agent).toBe('from-git');
    expect(bareRead.queries).toBe(0);
  });

  test('a bare project reads the flag by id, once per store; a head read on a memo hit is then one query', async () => {
    const v = await volumeWorkspace('cvs-bare', { [V(1)]: { 'kortix.yaml': VALID } }, true);
    await v.compile(V(1));
    const bare = { projectId: v.projectId, repoUrl: '/nonexistent/cvs-bare.git', defaultBranch: 'main', manifestPath: 'kortix.yaml' };
    await compileConfigVersion(v.cv, V(1), { manifestPath: 'kortix.yaml' });
    const source = configSourceFor(bare);
    const first = await cost(() => source.readManifest({ rethrowReadErrors: true }));
    const second = await cost(() => source.readManifest({ rethrowReadErrors: true }));
    expect(first.value?.raw.default_agent).toBe('worker');
    expect([first.queries, second.queries]).toEqual([2, 1]);
    expect([first.platinum, second.platinum]).toEqual([0, 0]);
    // A new store asks again.
    expect((await cost(() => configSourceFor(bare).readManifest())).queries).toBe(2);
  });
});

describe('head, readFile, readTree on the volume', () => {
  test('head() is the Postgres head, follows a moved head on the next call, and costs one query and no Platinum call', async () => {
    const v = await volumeWorkspace('cvs-head', { [V(1)]: { 'kortix.yaml': VALID }, [V(2)]: { 'kortix.yaml': `${VALID}# 2\n` } });
    const source = configSourceFor(v.row);
    const read = await cost(() => source.head());
    expect(read).toEqual({ value: V(2), queries: 1, platinum: 0 });
    await moveConfigVolumeHead(v.projectId, V(2), V(1));
    expect(await source.head()).toBe(V(1));
  });

  test('readFile and readTree read the head and an older version; a missing file and a prefix answer as on git', async () => {
    const v = await volumeWorkspace('cvs-files', {
      [V(1)]: { 'kortix.yaml': VALID, 'agents/worker.md': 'v1\n' },
      [V(2)]: { 'kortix.yaml': VALID, 'agents/worker.md': 'v2\n', 'agents/reviewer.md': 'r\n', 'skills/notes/SKILL.md': 's\n' },
    });
    const source = configSourceFor(v.row);
    const head = await cost(() => source.readFile('agents/worker.md'));
    expect(head).toEqual({ value: 'v2\n', queries: 1, platinum: 1 });
    expect(await source.readFile('agents/worker.md', { at: V(1) })).toBe('v1\n');
    await expect(source.readFile('agents/missing.md')).rejects.toBeInstanceOf(RepoFileNotFoundError);
    const paths = async (opts?: { at?: string; prefix?: string }) => (await source.readTree(opts)).map((e) => e.path);
    expect(await paths()).toEqual(['agents/reviewer.md', 'agents/worker.md', 'kortix.yaml', 'skills/notes/SKILL.md']);
    expect(await paths({ at: V(1) })).toEqual(['agents/worker.md', 'kortix.yaml']);
    expect(await paths({ prefix: 'agents' })).toEqual(['agents/reviewer.md', 'agents/worker.md']);
    expect(await paths({ prefix: 'agents/' })).toEqual(['agents/reviewer.md', 'agents/worker.md']);
    expect(await paths({ prefix: 'agent' })).toEqual([]);
    expect((await source.readTree({ prefix: 'skills' }))[0]).toEqual({ path: 'skills/notes/SKILL.md', type: 'file', size: 2 });
  });

  test('another workspace\'s version id names no version of this volume', async () => {
    const v = await volumeWorkspace('cvs-shapes', { [V(1)]: { 'kortix.yaml': VALID } });
    const other = await volumeWorkspace('cvs-shapes-other', { [V(7)]: { 'kortix.yaml': VALID } });
    const source = configSourceFor(v.row);
    await expect(source.readFile('kortix.yaml', { at: V(7) })).rejects.toBeInstanceOf(ConfigVersionInvalidError);
    expect(await source.readManifestAt(V(7))).toBeNull();
    await expect(source.readManifestAt(V(7), { strictRef: true })).rejects.toBeInstanceOf(ConfigVersionInvalidError);
    expect(await configSourceFor(other.row).readFile('kortix.yaml', { at: V(7) })).toBe(VALID);
  });
});

describe('readManifestAt on the volume', () => {
  const IMPORTS = 'imports: [team]\ndefault_agent: worker\n';
  const TEAM = 'agents:\n  worker:\n    mode: primary\n';

  test('a valid version: the manifest file, merged; resolveImports false answers the root file alone', async () => {
    const v = await volumeWorkspace('cvs-at-valid', { [V(1)]: { 'kortix.yaml': IMPORTS, 'team/a.yaml': TEAM }, [V(2)]: { 'kortix.yaml': VALID } });
    const source = configSourceFor(v.row);
    const file = await source.readManifestAt(V(1));
    expect(file).toMatchObject({ path: 'kortix.yaml', commit: V(1), rootContent: IMPORTS, candidatePaths: ['kortix.yaml', 'kortix.yml'] });
    expect(file!.content).toContain('worker:');
    expect(file!.content).not.toBe(IMPORTS);
    expect(file!.imports!.files.map((f) => f.path)).toEqual(['kortix.yaml', 'team/a.yaml']);
    // The served value is the caller's own copy, not the memo's frozen entry.
    file!.content = 'edited';
    expect((await source.readManifestAt(V(1)))!.content).not.toBe('edited');
    const root = await source.readManifestAt(V(1), { resolveImports: false });
    expect(root).toMatchObject({ content: IMPORTS, rootContent: IMPORTS, commit: V(1) });
    expect(root!.imports).toBeUndefined();
    // A version with no manifest: null.
    const none = await volumeWorkspace('cvs-at-none', { [V(1)]: { 'README.md': 'x\n' } });
    expect(await configSourceFor(none.row).readManifestAt(V(1))).toBeNull();
  });

  test('a version that does not parse answers its root file, as git; a broken import throws ManifestImportError, and resolveImports false answers the root', async () => {
    const broken = 'imports: [missing]\ndefault_agent: worker\n';
    const v = await volumeWorkspace('cvs-at-invalid', { [V(1)]: { 'kortix.yaml': BROKEN }, [V(2)]: { 'kortix.yaml': broken } });
    const source = configSourceFor(v.row);
    expect(await source.readManifestAt(V(1))).toMatchObject({ content: BROKEN, rootContent: BROKEN, commit: V(1) });
    const err = await source.readManifestAt(V(2)).catch((e: unknown) => e);
    expect((err as Error).name).toBe('ManifestImportError');
    expect(await source.readManifestAt(V(2), { resolveImports: false })).toMatchObject({ content: broken, rootContent: broken });
  });

  test('an unknown version: null, and with strictRef ConfigVersionInvalidError; nothing is stored', async () => {
    const v = await volumeWorkspace('cvs-at-unknown', { [V(1)]: { 'kortix.yaml': VALID } });
    const source = configSourceFor(v.row);
    expect(await source.readManifestAt(V(9))).toBeNull();
    await expect(source.readManifestAt(V(9), { strictRef: true })).rejects.toBeInstanceOf(ConfigVersionInvalidError);
    resetCompiledMemo();
    expect((await source.readManifestAt(V(1)))?.commit).toBe(V(1));
  });
});
