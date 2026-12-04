/**
 * Integration test (real Postgres, Platinum faked at `fetch`, git from a
 * local upstream): a read with a version id goes to the store that made the
 * id, whatever the flag says (Config Volume Plan P3.4).
 *
 * - A volume id (`vc_…`) reads the config volume, also with the flag off; a
 *   workspace with no config volume head refuses it, never reads git.
 * - Any other id reads git, also with the flag on: every pin made before the
 *   flag is a git sha.
 * - `prefetchFiles` warms git only when the reads it warms go to git.
 * - `readFileBytes` answers the exact bytes on both stores.
 * - `readTree` on the volume answers as the git store: byte order, and a
 *   prefix that names a file lists that file.
 * - A failed flag lookup fails closed under `rethrowReadErrors`, and a read
 *   path with a `..` segment is refused before any Platinum call.
 *
 * Every workspace here has both stores: its git upstream and its config
 * volume hold different manifests, so each answer names the store it came from.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';

const { eq } = await import('drizzle-orm');
const { projects } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { projectsView } = await import('../workspaces/rows');
const { fakePlatinum, workspaceWithVolume } = await import('./helpers/fake-config-volume');
const { createLocalGitUpstream } = await import('./helpers/local-git-upstream');
const { seedProject } = await import('./helpers/integration-fixtures');
const { insertConfigVolumeRow } = await import('../projects/config-volume/rows');
const { configSourceFor, resetConfigSourceWarnings, ConfigPathInvalidError, ConfigVersionInvalidError } = await import('../projects/config-source');
const { gitConfigSource } = await import('../projects/config-source/git');
const gitApi = await import('../projects/git');
const { RepoFileNotFoundError } = await import('../projects/git/files');
const { runWithContext } = await import('../lib/request-context');
const { stageSnapshot } = await import('../lib/server-timing');

const V = (n: number) => `vc_${String(n).padStart(26, '0')}`;
const GIT_MANIFEST = 'default_agent: from-git\nagents:\n  from-git:\n    mode: primary\n';
const VOLUME_MANIFEST = 'default_agent: worker\nagents:\n  worker:\n    mode: primary\n';
/** Not valid UTF-8: a PNG signature, then 0xff 0xfe 0x00 0x80. A text read replaces these bytes. */
const BINARY = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe, 0x00, 0x80]);
const VOLUME_BINARY = new Uint8Array([...BINARY, 0xc3]);
/** Names whose byte order differs from `localeCompare` order: upper case, `_`, a space, a non-ASCII letter. */
const TREE = { 'agents/B.md': 'b\n', 'agents/a.md': 'a\n', 'agents/ä.md': 'u\n', 'agents/_x.md': 'x\n', 'agents/sub/c.md': 'c\n', 'Z.md': 'z\n', 'a b.md': 's\n' };

const upstream = createLocalGitUpstream('config-volume-routing', { 'kortix.yaml': GIT_MANIFEST, 'logo.png': BINARY, ...TREE });
const fake = fakePlatinum();
beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-config-volume-source-routing');
  fake.install();
});
afterAll(() => {
  fake.uninstall();
  upstream.remove();
});
afterEach(() => resetConfigSourceWarnings());

const rowOf = async (projectId: string) => (await db.select().from(projectsView).where(eq(projectsView.projectId, projectId)))[0]!;
const flagged = (on: boolean) => ({ experimental: { config_volume: on } });

/** A workspace whose git upstream and config volume (versions 1 and 2, head 2) are both readable. */
async function bothStores(label: string, flag: boolean) {
  const w = await workspaceWithVolume(fake, label, {
    [V(1)]: { 'README.md': `# config-volume-routing\n`, 'kortix.yaml': VOLUME_MANIFEST, 'logo.png': BINARY, ...TREE },
    [V(2)]: { 'README.md': `# config-volume-routing\n`, 'kortix.yaml': `${VOLUME_MANIFEST}# 2\n`, 'logo.png': VOLUME_BINARY, ...TREE },
  });
  await db.update(projects).set({ repoUrl: upstream.repoUrl, metadata: flagged(flag) }).where(eq(projects.projectId, w.projectId));
  const row = await rowOf(w.projectId);
  return { ...w, row, sha: await gitConfigSource(row).head() };
}

/** A workspace with a git upstream and no config volume head (no row, or a row with no head). */
async function gitOnly(label: string, flag: boolean, withRow: boolean) {
  const p = await seedProject(label, { metadata: flagged(flag) });
  await db.update(projects).set({ repoUrl: upstream.repoUrl }).where(eq(projects.projectId, p.project_id));
  if (withRow) await insertConfigVolumeRow({ projectId: p.project_id, volumeId: `vol_${label.replace(/[^a-z0-9]/g, '')}`, headVersionId: null, region: null });
  const row = await rowOf(p.project_id);
  return { projectId: p.project_id, row, sha: await gitConfigSource(row).head() };
}

async function cost<T>(work: () => Promise<T>): Promise<{ value: T; queries: number; platinum: number }> {
  const calls = fake.calls.length;
  return runWithContext('GET', '/test/config-volume-routing', async () => {
    const value = await work();
    return { value, queries: stageSnapshot().db?.count ?? 0, platinum: fake.calls.length - calls };
  });
}

const paths = (entries: Array<{ path: string }>) => entries.map((e) => e.path);

describe('a version id names its store, whatever the flag', () => {
  test('flag on with a head: every read at a git sha reads git with no Platinum call; at a volume id, the volume', async () => {
    const w = await bothStores('cvr-on', true);
    const source = configSourceFor(w.row);
    const atGit = await cost(async () => ({
      file: await source.readFile('kortix.yaml', { at: w.sha }),
      bytes: await source.readFileBytes('logo.png', { at: w.sha }),
      tree: await source.readTree({ at: w.sha, prefix: 'agents' }),
      manifest: await source.readManifestAt(w.sha),
    }));
    expect(atGit.value.file).toBe(GIT_MANIFEST);
    expect(atGit.value.bytes).toEqual(BINARY);
    expect(paths(atGit.value.tree)).toEqual(['agents/B.md', 'agents/_x.md', 'agents/a.md', 'agents/sub/c.md', 'agents/ä.md']);
    expect(atGit.value.manifest).toMatchObject({ commit: w.sha, rootContent: GIT_MANIFEST });
    expect(atGit.platinum).toBe(0);

    expect(await source.readFile('kortix.yaml', { at: V(1) })).toBe(VOLUME_MANIFEST);
    expect(await source.readFileBytes('logo.png', { at: V(1) })).toEqual(BINARY);
    expect(await source.readTree({ at: V(1), prefix: 'agents/sub' })).toEqual([{ path: 'agents/sub/c.md', type: 'file', size: 2 }]);
    expect(await source.readManifestAt(V(1))).toMatchObject({ commit: V(1), rootContent: VOLUME_MANIFEST });
    // No `at`: the flag and the head decide (the volume head, version 2).
    expect(await source.readFile('kortix.yaml')).toBe(`${VOLUME_MANIFEST}# 2\n`);
    expect(await source.head()).toBe(V(2));
  });

  test('flag off: a volume id still reads the volume (a pinned session or release keeps working); no `at` and a git sha read git', async () => {
    const w = await bothStores('cvr-off', false);
    const source = configSourceFor(w.row);
    expect(await source.readFile('kortix.yaml', { at: V(1) })).toBe(VOLUME_MANIFEST);
    expect(await source.readFileBytes('logo.png', { at: V(2) })).toEqual(VOLUME_BINARY);
    expect(paths(await source.readTree({ at: V(1), prefix: 'agents/sub' }))).toEqual(['agents/sub/c.md']);
    expect((await source.readManifestAt(V(1)))?.commit).toBe(V(1));
    const viaGit = await cost(async () => [await source.readFile('kortix.yaml'), await source.readFile('kortix.yaml', { at: w.sha }), await source.head()]);
    expect(viaGit.value).toEqual([GIT_MANIFEST, GIT_MANIFEST, w.sha]);
    expect(viaGit.platinum).toBe(0);
  });

  test('a volume id for a workspace with no config volume head is refused, never read from git; readManifestAt is null unless strictRef', async () => {
    for (const [label, flag, withRow] of [['cvr-none-on', true, false], ['cvr-none-off', false, false], ['cvr-nohead-on', true, true]] as const) {
      const g = await gitOnly(label, flag, withRow);
      const source = configSourceFor(g.row);
      const before = fake.calls.length;
      await expect(source.readFile('kortix.yaml', { at: V(1) })).rejects.toBeInstanceOf(ConfigVersionInvalidError);
      await expect(source.readFileBytes('logo.png', { at: V(1) })).rejects.toBeInstanceOf(ConfigVersionInvalidError);
      await expect(source.readTree({ at: V(1) })).rejects.toBeInstanceOf(ConfigVersionInvalidError);
      expect(await source.readManifestAt(V(1))).toBeNull();
      await expect(source.readManifestAt(V(1), { strictRef: true })).rejects.toBeInstanceOf(ConfigVersionInvalidError);
      expect(fake.calls.length).toBe(before);
      // The same store still reads git at its own sha.
      expect(await source.readFile('kortix.yaml', { at: g.sha })).toBe(GIT_MANIFEST);
    }
  });

  test('an id that names neither store goes to git, which refuses it before any I/O', async () => {
    const w = await bothStores('cvr-shapes', true);
    const source = configSourceFor(w.row);
    for (const bad of ['', 'head', 'HEAD', 'main', 'vc_1', 'vc_01m3rpakbq6j155y51s53p3xfy', 'A'.repeat(40)]) {
      const run = await cost(async () => {
        await expect(source.readFile('kortix.yaml', { at: bad })).rejects.toBeInstanceOf(ConfigVersionInvalidError);
        await expect(source.readFileBytes('logo.png', { at: bad })).rejects.toBeInstanceOf(ConfigVersionInvalidError);
        await expect(source.readTree({ at: bad })).rejects.toBeInstanceOf(ConfigVersionInvalidError);
        await expect(source.readManifestAt(bad)).rejects.toBeInstanceOf(ConfigVersionInvalidError);
      });
      expect([run.queries, run.platinum]).toEqual([0, 0]);
    }
    await expect(source.readManifestAt(undefined as unknown as string)).rejects.toBeInstanceOf(ConfigVersionInvalidError);
  });
});

describe('prefetchFiles', () => {
  test('the git warmup runs when the reads it warms go to git, and nothing runs when they go to the volume', async () => {
    const warmup = spyOn(gitApi, 'prefetchRepoFiles');
    try {
      const on = await bothStores('cvr-prefetch-on', true);
      const off = await bothStores('cvr-prefetch-off', false);
      const noHead = await gitOnly('cvr-prefetch-nohead', true, true);
      const bare = { projectId: 'not-a-uuid', repoUrl: upstream.repoUrl, defaultBranch: 'main', manifestPath: 'kortix.yaml' };
      const cases: Array<[string, () => Promise<void>, boolean]> = [
        ['flag on, a git sha', () => configSourceFor(on.row).prefetchFiles(['kortix.yaml'], { at: on.sha }), true],
        ['flag on, a volume id', () => configSourceFor(on.row).prefetchFiles(['kortix.yaml'], { at: V(1) }), false],
        ['flag on, a head, no at', () => configSourceFor(on.row).prefetchFiles(['kortix.yaml']), false],
        ['flag off, no at', () => configSourceFor(off.row).prefetchFiles(['kortix.yaml']), true],
        ['flag off, a volume id', () => configSourceFor(off.row).prefetchFiles(['kortix.yaml'], { at: V(1) }), false],
        ['flag on, no head, no at', () => configSourceFor(noHead.row).prefetchFiles(['kortix.yaml']), true],
        ['a failed flag lookup, no at', () => configSourceFor(bare).prefetchFiles(['kortix.yaml']), false],
      ];
      const ran: Record<string, boolean> = {};
      const expected: Record<string, boolean> = {};
      for (const [name, run, warms] of cases) {
        warmup.mockClear();
        const done = await cost(run);
        ran[name] = warmup.mock.calls.length === 1;
        expected[name] = warms;
        expect(done.platinum).toBe(0);
      }
      expect(ran).toEqual(expected);
      // A volume id costs nothing at all.
      expect(await cost(() => configSourceFor(on.row).prefetchFiles(['kortix.yaml'], { at: V(1) }))).toEqual({ value: undefined, queries: 0, platinum: 0 });
      // A git `at` the git store cannot name: its own refusal.
      await expect(configSourceFor(on.row).prefetchFiles(['kortix.yaml'], { at: 'main' })).rejects.toBeInstanceOf(ConfigVersionInvalidError);
    } finally {
      warmup.mockRestore();
    }
  });
});

describe('readFileBytes', () => {
  test('the exact bytes of a file that is not UTF-8, on both stores, at a version and at the head; the errors of readFile', async () => {
    const w = await bothStores('cvr-bytes', true);
    const source = configSourceFor(w.row);
    const git = gitConfigSource(w.row);
    // Volume: the head (version 2) and version 1.
    expect(await source.readFileBytes('logo.png')).toEqual(VOLUME_BINARY);
    expect(await source.readFileBytes('logo.png', { at: V(1) })).toEqual(BINARY);
    // The text read replaces the bytes that are not UTF-8: the reason this read exists.
    expect(new TextEncoder().encode(await source.readFile('logo.png', { at: V(1) }))).not.toEqual(BINARY);
    // Git: the head and the sha.
    expect(await git.readFileBytes('logo.png')).toEqual(BINARY);
    expect(await source.readFileBytes('logo.png', { at: w.sha })).toEqual(BINARY);
    expect(Object.getPrototypeOf(await git.readFileBytes('logo.png'))).toBe(Uint8Array.prototype);
    // A missing file, on each store, throws what readFile throws.
    await expect(source.readFileBytes('missing.png')).rejects.toBeInstanceOf(RepoFileNotFoundError);
    await expect(source.readFileBytes('missing.png', { at: w.sha })).rejects.toBeInstanceOf(RepoFileNotFoundError);
    // An unknown version: the volume refuses it; git throws what its readFile throws.
    await expect(source.readFileBytes('logo.png', { at: V(9) })).rejects.toBeInstanceOf(ConfigVersionInvalidError);
    const unknownSha = 'b'.repeat(40);
    const textErr = await source.readFile('logo.png', { at: unknownSha }).catch((e: unknown) => e);
    const bytesErr = await source.readFileBytes('logo.png', { at: unknownSha }).catch((e: unknown) => e);
    expect(textErr).toBeInstanceOf(Error);
    expect((bytesErr as Error).constructor).toBe((textErr as Error).constructor);
  });
});

describe('readTree answers as the git store', () => {
  test('the same tree on both stores: the same paths in byte order, for every prefix form', async () => {
    const w = await bothStores('cvr-tree', true);
    const volume = configSourceFor(w.row);
    const git = gitConfigSource(w.row);
    const prefixes = [undefined, 'agents', 'agents/', 'kortix.yaml', 'agents/a.md', 'agents/a.md/', 'agents/sub/c.md', 'missing', 'agents/missing.md'];
    for (const prefix of prefixes) {
      const opts = prefix === undefined ? {} : { prefix };
      const fromGit = await git.readTree(opts);
      const fromVolume = await volume.readTree({ ...opts, at: V(1) });
      expect({ prefix, tree: fromVolume.map(({ path, type }) => ({ path, type })) }).toEqual({ prefix, tree: fromGit.map(({ path, type }) => ({ path, type })) });
    }
    // What git answers, recorded: byte order, and a file prefix lists that file.
    expect(paths(await git.readTree())).toEqual([
      'README.md', 'Z.md', 'a b.md', 'agents/B.md', 'agents/_x.md', 'agents/a.md', 'agents/sub/c.md', 'agents/ä.md', 'kortix.yaml', 'logo.png',
    ]);
    expect(paths(await git.readTree({ prefix: 'agents/a.md' }))).toEqual(['agents/a.md']);
    // The volume entry for a file prefix keeps its size.
    expect(await volume.readTree({ prefix: 'agents/a.md' })).toEqual([{ path: 'agents/a.md', type: 'file', size: 2 }]);
  });
});

describe('the fail-closed reads', () => {
  test('a flag lookup that fails: readManifest answers null, and throws under rethrowReadErrors', async () => {
    // The flag query of a bare project fails on an id that is not a uuid.
    const bare = { projectId: 'not-a-uuid', repoUrl: upstream.repoUrl, defaultBranch: 'main', manifestPath: 'kortix.yaml' };
    expect(await configSourceFor(bare).readManifest()).toBeNull();
    const err = await configSourceFor(bare).readManifest({ rethrowReadErrors: true }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(Error);
    await expect(configSourceFor(bare).readFile('kortix.yaml')).rejects.toBeInstanceOf(Error);
  });

  test('a read path with a ".." segment is refused with ConfigPathInvalidError, with no Platinum call', async () => {
    const w = await bothStores('cvr-dotdot', true);
    const source = configSourceFor(w.row);
    const before = fake.calls.length;
    for (const path of ['../kortix.yaml', 'agents/../kortix.yaml', 'agents/..']) {
      await expect(source.readFile(path)).rejects.toBeInstanceOf(ConfigPathInvalidError);
      await expect(source.readFileBytes(path, { at: V(1) })).rejects.toBeInstanceOf(ConfigPathInvalidError);
    }
    await expect(source.readTree({ prefix: 'agents/..' })).rejects.toBeInstanceOf(ConfigPathInvalidError);
    expect(fake.calls.length).toBe(before);
    // A ".." inside a name is a name.
    await expect(source.readFile('agents/v1..2.md')).rejects.toBeInstanceOf(RepoFileNotFoundError);
  });
});
