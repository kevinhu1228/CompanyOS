/**
 * Integration test (real Postgres, Platinum faked at `fetch`, git from a local
 * upstream): building config releases from config volume versions (Config
 * Volume Plan P3.6).
 *
 * - Flag off: the git release, as before, and no Platinum call.
 * - Flag on with a volume head: the release of the head version. Every read
 *   names that version, no git call runs, and the id names the version.
 * - Exact bytes and modes, deterministic archives, a mode-only change is another tree.
 * - Over the archive cap: no release, a named error, read once.
 * - The tree memo keeps a tree within its budget.
 * - A one-agent build reads only what it ships; a list that stops on its
 *   budget is "too large", one that stops on its wall time is busy.
 */
import { describe, expect, spyOn, test } from 'bun:test';
import { gzipSync, gunzipSync } from 'node:zlib';
import type { TestProject } from './helpers/config-release-volume';

const { V, BINARY, VERSION_1, VERSION_2, HEX64, gitBlobSha256, fake, store, workspace, counted, desired, archiveMembers, contentReads, useVolumeReleaseFixture } = await import('./helpers/config-release-volume');
const { logger } = await import('../lib/logger');
const { buildConfigRelease, configReleaseId, __clearConfigReleaseCachesForTests } = await import('../config-releases/builder');
const { knownVolumeOutcome: volumeOutcomeOf } = await import('../config-releases/builder');
const releaseTree = await import('../config-releases/release-tree');
const { ConfigArchiveTooLargeError, ConfigListTimeoutError, ListBudget, MAX_CONFIG_TAR_BYTES } = await import('../config-releases/release-tree');
const volumeRelease = await import('../config-releases/volume-release');
const { __clearVolumeTreesForTests, __setVolumeListingMemoFilesForTests, __setVolumeTreeMemoBudgetForTests, VolumeReleaseTooLargeError, buildVolumeArchive, readVolumeAgentFiles, readVolumeTree, volumeBlobId, volumeReleaseId, volumeSourceCommit, volumeTreeId } = await import('../config-releases/volume-release');
const { serveVolumeArchive } = await import('../config-releases/serve-archive');
const { configArchiveKey } = await import('../config-releases/store');
const { MemoryConfigArchiveStore } = await import('../config-releases/__tests__/fakes');

useVolumeReleaseFixture('integration-config-release-volume-build');

describe('flag off: the git release, unchanged', () => {
  test('the desired release is built from the git tip: a git id, git files, no Platinum call', async () => {
    const w = await workspace('crv-off', false);
    const run = await counted(() => desired(w.project));
    const { descriptor, baseSha } = run.value;
    expect(baseSha).toBe(w.sha);
    expect(descriptor.source_commit).toBe(w.sha);
    expect(descriptor.source_version).toBeUndefined();
    expect(descriptor.config_tree_id).toMatch(/^[0-9a-f]{40}$/);
    expect(descriptor.release_id).toBe(configReleaseId(descriptor.config_tree_id, descriptor.compiled_governance_etag));
    expect(descriptor.files!.map(([path]) => path).sort()).toEqual(['README.md', 'agents/from-git.md', 'kortix.yaml']);
    expect(run.platinum).toBe(0);
    expect(run.git).toBeGreaterThan(0);
  });

  test('a git sha builds the same release with the flag off and on: same id, files, archive bytes', async () => {
    const off = await workspace('crv-sha-off', false);
    const on = { ...off.project, metadata: { experimental: { config_volume: true } } };
    const a = await buildConfigRelease(off.project, off.sha, 'project', { store, noCache: true });
    const storeB = new MemoryConfigArchiveStore();
    __clearConfigReleaseCachesForTests();
    const b = await counted(() => buildConfigRelease(on, off.sha, 'project', { store: storeB, noCache: true }));
    expect([b.value.release_id, b.value.files]).toEqual([a.release_id, a.files]);
    const key = configArchiveKey(off.project.projectId, a.config_tree_id!);
    expect(storeB.objects.get(key)!.equals(store.objects.get(key)!)).toBe(true);
    expect(b.platinum).toBe(0);
  });
});

describe('flag on with a volume head: the release of the head version', () => {
  test('every read names the head version, no git call, and the id names the version', async () => {
    const w = await workspace('crv-on', true);
    const from = fake.reads.length;
    const run = await counted(() => desired(w.project));
    const { descriptor, baseSha } = run.value;
    expect(baseSha).toBe(V(2));
    expect(run.git).toBe(0);
    const reads = fake.reads.slice(from);
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.every((read) => read.at === V(2))).toBe(true);
    // Every shipped file's bytes were read at V(2).
    const contentPaths = new Set(reads.filter((read) => read.route === 'content').map((read) => read.path.replace(/^\//, '')));
    for (const [path] of descriptor.files!) expect(contentPaths.has(path)).toBe(true);

    expect(descriptor.source_version).toBe(V(2));
    expect(descriptor.source_commit).toBe(volumeSourceCommit(V(2)));
    expect(descriptor.source_commit).toMatch(HEX64);
    expect(descriptor.config_tree_id).toMatch(HEX64);
    expect(descriptor.release_id).toBe(volumeReleaseId(descriptor.config_tree_id!, descriptor.compiled_governance_etag, V(2)));
    expect(descriptor.archive!.url).toBe(`/v1/projects/${w.projectId}/config-archives/${descriptor.config_tree_id}?version=${V(2)}`);
    expect(store.objects.has(configArchiveKey(w.projectId, descriptor.config_tree_id!))).toBe(true);
    // The governance compiled from the volume at V(2).
    expect(JSON.parse(descriptor.compiled_governance!).agent['from-volume'].prompt).toBe('You read the second config version.\n');
    expect(descriptor.files!.map(([path]) => path)).not.toContain('.kortix/opencode/opencode.json');
    // The descriptor is what today's daemon parses: a 64-hex object id for source_commit and every blob.
    expect(descriptor.files!.every(([, , blob]) => HEX64.test(blob))).toBe(true);
  });

  test('a new version is a new release, also when its bytes equal the previous version', async () => {
    const w = await workspace('crv-new-id', true, { [V(1)]: VERSION_1, [V(2)]: VERSION_2, [V(3)]: VERSION_2 });
    const two = await buildConfigRelease(w.project, V(2), 'project', { store, noCache: true });
    const three = await buildConfigRelease(w.project, V(3), 'project', { store, noCache: true });
    expect(three.config_tree_id).toBe(two.config_tree_id);
    expect(three.release_id).not.toBe(two.release_id);
    const one = await buildConfigRelease(w.project, V(1), 'project', { store, noCache: true });
    expect(one.config_tree_id).not.toBe(two.config_tree_id);
  });

  test('a one-agent release is built from the volume too: its files, no git call', async () => {
    const w = await workspace('crv-agent', true);
    const run = await counted(() => buildConfigRelease(w.project, V(2), 'agent:from-volume', { store, noCache: true }));
    expect(run.git).toBe(0);
    expect(run.value.release_id).toMatch(HEX64);
    expect(run.value.tools_only).toBe(true);
    expect(run.value.files!.map(([path]) => path)).toEqual(['AGENTS.md']);
    expect(run.value.archive!.url).toContain(`?version=${V(2)}&agent=from-volume`);
  });
});

describe('exact bytes and modes', () => {
  test('a binary file keeps its bytes and an executable keeps its mode, in the file list and the archive', async () => {
    const w = await workspace('crv-bytes', true);
    const release = await buildConfigRelease(w.project, V(2), 'project', { store, noCache: true });
    const files = new Map(release.files!.map(([path, mode, blob]) => [path, { mode, blob }]));
    expect(files.get('assets/logo.bin')).toEqual({ mode: '100644', blob: gitBlobSha256(BINARY) });
    expect(files.get('tools/run.sh')!.mode).toBe('100755');
    expect(files.get('kortix.yaml')!.mode).toBe('100644');
    const members = await archiveMembers(store.objects.get(configArchiveKey(w.projectId, release.config_tree_id!))!);
    expect([...members.keys()].sort()).toEqual([...files.keys()].sort());
    expect(members.get('assets/logo.bin')!.bytes.equals(Buffer.from(BINARY))).toBe(true);
    expect(members.get('tools/run.sh')!.mode & 0o777).toBe(0o755);
    expect(members.get('kortix.yaml')!.mode & 0o777).toBe(0o644);
    for (const [path, member] of members) expect(volumeBlobId(member.bytes)).toBe(files.get(path)!.blob);
  });

  test('a path over 100 bytes and a non-ASCII path keep their names in the archive', async () => {
    const long = `skills/${'a'.repeat(120)}/SKILL.md`;
    const w = await workspace('crv-paths', true, { [V(1)]: { ...VERSION_1, [long]: 'long\n', 'skills/café/SKILL.md': 'accent\n' } });
    const release = await buildConfigRelease(w.project, V(1), 'project', { store, noCache: true });
    const members = await archiveMembers(store.objects.get(configArchiveKey(w.projectId, release.config_tree_id!))!);
    expect(members.get(long)!.bytes.toString()).toBe('long\n');
    expect(members.get('skills/café/SKILL.md')!.bytes.toString()).toBe('accent\n');
  });
});

describe('determinism', () => {
  test('two builds of one version give byte-identical archives', async () => {
    const w = await workspace('crv-determinism', true);
    const a = await buildConfigRelease(w.project, V(2), 'project', { store, noCache: true });
    const first = store.objects.get(configArchiveKey(w.projectId, a.config_tree_id!))!;
    __clearConfigReleaseCachesForTests();
    __clearVolumeTreesForTests();
    store.reset();
    const b = await buildConfigRelease(w.project, V(2), 'project', { store, noCache: true });
    const second = store.objects.get(configArchiveKey(w.projectId, b.config_tree_id!))!;
    expect(b.release_id).toBe(a.release_id);
    expect(second.equals(first)).toBe(true);
    // The input order does not matter either.
    const tree = await readVolumeTree(w.project, V(2));
    const items = [...tree.files.values()];
    expect((await buildVolumeArchive(V(2), [...items].reverse())).equals(await buildVolumeArchive(V(2), items))).toBe(true);
  });

  test('the gzip off the event loop gives the bytes the synchronous gzip gave', async () => {
    const w = await workspace('crv-gzip', true);
    const archive = await buildVolumeArchive(V(2), [...(await readVolumeTree(w.project, V(2))).files.values()]);
    const before = gzipSync(gunzipSync(archive), { level: 6 });
    before[9] = 0xff;
    expect(archive.equals(before)).toBe(true);
  });

  test('a change of mode alone is another tree', async () => {
    const w = await workspace('crv-mode', true, { [V(1)]: VERSION_2, [V(2)]: VERSION_2 });
    const one = await buildConfigRelease(w.project, V(1), 'project', { store, noCache: true });
    fake.modes.set('tools/run.sh', 0o644);
    try {
      const two = await buildConfigRelease(w.project, V(2), 'project', { store, noCache: true });
      expect(two.files!.find(([path]) => path === 'tools/run.sh')![1]).toBe('100644');
      expect(two.config_tree_id).not.toBe(one.config_tree_id);
      const same = one.files!.map(([path, , blob]): [string, '100644', string] => [path, '100644', blob]);
      expect(volumeTreeId(same)).toBe(two.config_tree_id!);
    } finally {
      fake.modes.set('tools/run.sh', 0o755);
    }
  });
});

describe('over the archive cap', () => {
  test('no release: a named error, and a log line with the size', async () => {
    const w = await workspace('crv-cap', true);
    const warn = spyOn(logger, 'warn');
    try {
      const release = await buildConfigRelease(w.project, V(2), 'project', { store, noCache: true, archiveLimit: 64 });
      expect(release.release_id).toBeNull();
      expect(release.reason).toStartWith('VolumeReleaseTooLargeError: ');
      expect(store.puts).toBe(0);
      const line = warn.mock.calls.find(([message]) => String(message).includes('over the archive limit'));
      expect(line?.[1]).toMatchObject({ version: V(2), limit: 64 });
      expect((line?.[1] as { bytes: number }).bytes).toBeGreaterThan(64);
    } finally {
      warn.mockRestore();
    }
  });

  test('an over-cap version is read once: the next resolve answers from memory', async () => {
    const w = await workspace('crv-cap-once', true);
    const first = await buildConfigRelease(w.project, V(2), 'project', { store, archiveLimit: 64 });
    expect(first.reason).toStartWith('VolumeReleaseTooLargeError: ');
    __clearVolumeTreesForTests();
    const before = fake.calls.length;
    const second = await buildConfigRelease(w.project, V(2), 'project', { store, archiveLimit: 64 });
    expect(second.reason).toBe(first.reason);
    expect(fake.calls.length - before).toBe(0);
  });
});

describe('the tree memo', () => {
  const TINY = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`notes/n${i}.md`, `${i}\n`]));
  async function readsOfSecondRead(label: string): Promise<number> {
    const w = await workspace(label, true, { [V(3)]: { ...VERSION_1, ...TINY } });
    __clearVolumeTreesForTests();
    await readVolumeTree(w.project, V(3));
    const before = fake.calls.length;
    await readVolumeTree(w.project, V(3));
    return fake.calls.length - before;
  }

  test('a kept tree is not read again', async () => {
    expect(await readsOfSecondRead('crv-memo-kept')).toBe(0);
  });

  test('each file counts past its content: a tree of many tiny files over the budget is read again, not kept', async () => {
    // 9 files of under 1 KiB of content in all: within 8 KiB by content alone, over it at 1 KiB a file.
    __setVolumeTreeMemoBudgetForTests(8 * 1024);
    try {
      expect(await readsOfSecondRead('crv-memo-files')).toBeGreaterThan(0);
    } finally {
      __setVolumeTreeMemoBudgetForTests();
    }
  });
});

describe('a volume build reads only what it ships', () => {
  const serve = (project: TestProject, treeId: string, version: string, variant: Parameters<typeof serveVolumeArchive>[3] = null) =>
    serveVolumeArchive(project, treeId, version, variant, { store, publicOverride: null });


  test('an agent build reads only the files it ships: a version over the whole-volume cap still gives the agent a release', async () => {
    const version = {
      'kortix.yaml': [
        'default_agent: helper',
        'tools:',
        '  lookup: tools/lookup.ts',
        'skills:',
        '  demo: skills/demo',
        'agents:',
        '  helper:',
        '    primary: true',
        '    description: helper',
        '    prompt: You help.',
        '    tools: all',
        '    skills: all',
        '',
      ].join('\n'),
      'tools/lookup.ts': "import { x } from './lib/x'\nexport default { description: 'l', parameters: { type: 'object' }, execute: () => x }\n",
      'tools/lib/x.ts': 'export const x = 1\n',
      'skills/demo/SKILL.md': '---\nname: demo\ndescription: Demo.\n---\nSee [ref](../../shared/ref.md).\n',
      'shared/ref.md': 'More.\n',
      'AGENTS.md': '# Rules\n',
      'notes/unrelated.md': 'not shipped\n',
      // Over the 128 MiB listing cap of a whole version on its own: never read.
      'assets/huge.bin': new Uint8Array(MAX_CONFIG_TAR_BYTES + 1),
    };
    const w = await workspace('crv-c3-agent', true, { [V(1)]: version });
    const whole = await buildConfigRelease(w.project, V(1), 'project', { store, noCache: true });
    expect(whole.release_id).toBeNull();
    expect(whole.reason).toStartWith('VolumeReleaseTooLargeError: ');
    // The first build compiles the governance; the second finds it compiled, so it reads only files.
    const first = await buildConfigRelease(w.project, V(1), 'agent:helper', { store, noCache: true });
    expect(first.release_id).toMatch(HEX64);
    const selected = first.files!.map(([path]) => path);
    expect(selected).toEqual(['AGENTS.md', 'shared/ref.md', 'skills/demo/SKILL.md', 'tools/lib/x.ts', 'tools/lookup.ts']);
    __clearConfigReleaseCachesForTests();
    const from = fake.reads.length;
    const second = await buildConfigRelease(w.project, V(1), 'agent:helper', { store: new MemoryConfigArchiveStore(), noCache: true });
    expect(second.release_id).toBe(first.release_id);
    expect(contentReads(from).sort()).toEqual(selected);
    // The archive holds exactly the selected files, with their bytes and blob ids.
    const members = await archiveMembers(store.objects.get(configArchiveKey(w.projectId, first.config_tree_id!))!);
    expect([...members.keys()].sort()).toEqual(selected);
    for (const [path, , blob] of first.files!) expect(volumeBlobId(members.get(path)!.bytes)).toBe(blob);
  });

  test('a list that stops on its budget is no release with the too-large reason: the build does not throw', async () => {
    const w = await workspace('crv-list-budget', true);
    const budget = spyOn(releaseTree, 'agentReleaseFilesFrom').mockRejectedValueOnce(new ConfigArchiveTooLargeError(MAX_CONFIG_TAR_BYTES));
    try {
      const release = await buildConfigRelease(w.project, V(2), 'agent:from-volume', { store, noCache: true });
      expect(release.release_id).toBeNull();
      expect(release.reason).toStartWith('VolumeReleaseTooLargeError: ');
    } finally {
      budget.mockRestore();
    }
  });

  test('a wall-time stop is a busy build, not "too large": deferred, never remembered as over the cap, built after its busy window', async () => {
    const w = await workspace('crv-d2-time', true);
    let now = Date.now();
    const clock = spyOn(Date, 'now').mockImplementation(() => now);
    const slow = spyOn(releaseTree, 'agentReleaseFilesFrom').mockRejectedValueOnce(new ConfigListTimeoutError());
    try {
      const release = await buildConfigRelease(w.project, V(2), 'agent:from-volume', { store, noCache: true });
      expect([release.release_id, release.deferred]).toEqual([null, true]);
      expect(volumeOutcomeOf(w.projectId, V(2), 'agent:from-volume')?.tooLarge).toBeUndefined();
      // Inside its 1 min busy window: deferred again, with no provider request and no file list.
      const before = fake.calls.length;
      const busy = await buildConfigRelease(w.project, V(2), 'agent:from-volume', { store, noCache: true });
      expect([busy.deferred, fake.calls.length - before, slow.mock.calls.length]).toEqual([true, 0, 1]);
      now += 61_000;
      const next = await buildConfigRelease(w.project, V(2), 'agent:from-volume', { store, noCache: true });
      expect(next.release_id).toMatch(HEX64);
    } finally {
      slow.mockRestore();
      clock.mockRestore();
    }
  });

  test('the wall time of an agent build counts only its own work: a slow provider listing and slow reads never stop it', async () => {
    const w = await workspace('crv-f3-wall', true, { [V(1)]: {
      ...VERSION_1,
      'tools/lookup.ts': "import { x } from './lib/x'\nexport default { description: 'l', parameters: { type: 'object' }, execute: () => x }\n",
      'tools/lib/x.ts': 'export const x = 1\n',
    } });
    // Each provider request takes 30 s on this clock: the listing and every content read.
    const budget = new ListBudget(() => fake.calls.length * 30_000);
    const input = { toolModules: ['tools/lookup.ts'], skillFolders: [], packageSources: [], rootFiles: [], scope: 'exact' as const };
    const from = fake.calls.length;
    const files = await readVolumeAgentFiles(w.project, V(1), input, budget);
    expect(files.map(({ file }) => file[0])).toEqual(['tools/lib/x.ts', 'tools/lookup.ts']);
    expect(fake.calls.length - from).toBeGreaterThan(2);
    budget.spend('work', 1_000_000);
    expect(await budget.pace().then(() => 'within the bound', (error: unknown) => error)).toBe('within the bound');
  });

  test('agent variants of one version share one listing of it', async () => {
    const w = await workspace('crv-cr2-listing', true);
    await buildConfigRelease(w.project, V(2), 'agent:from-volume', { store, noCache: true });
    __clearConfigReleaseCachesForTests();
    const from = fake.reads.length;
    const second = await buildConfigRelease(w.project, V(2), 'repo-agent:from-volume', { store, noCache: true });
    expect(second.release_id).toMatch(HEX64);
    expect(fake.reads.slice(from).filter((read) => read.route === 'list').length).toBe(0);
  });

  /** The provider listings of `version` that one more agent build makes, after the release caches (not the listing memo) are cleared. */
  async function listsOfRebuild(project: TestProject, version: string) {
    __clearConfigReleaseCachesForTests();
    const from = fake.reads.length;
    const release = await buildConfigRelease(project, version, 'agent:from-volume', { store, noCache: true });
    expect(release.release_id).toMatch(HEX64);
    return fake.reads.slice(from).filter((read) => read.route === 'list').length;
  }

  test('the listing memo keeps the last 16 versions: the 17th listed pushes the first out', async () => {
    const versions = Object.fromEntries(Array.from({ length: 17 }, (_, at) => [V(at + 1), { ...VERSION_1, 'notes/n.md': `Version ${at + 1}.\n` }]));
    const w = await workspace('crv-r8-listings', true, versions);
    for (let at = 1; at <= 17; at += 1) await buildConfigRelease(w.project, V(at), 'agent:from-volume', { store, noCache: true });
    expect(await listsOfRebuild(w.project, V(17))).toBe(0);
    expect(await listsOfRebuild(w.project, V(1))).toBe(1);
  });

  test('a listing of more files than its bound is not kept: the next build lists the version again', async () => {
    const w = await workspace('crv-r9-listing-files', true, { [V(1)]: VERSION_1 });
    __setVolumeListingMemoFilesForTests(2);
    try {
      expect(Object.keys(VERSION_1).length).toBe(3);
      expect(await listsOfRebuild(w.project, V(1))).toBeGreaterThan(0);
      // The agent config compiled at V(1) stays memoized; only the file list lists the version again.
      expect(await listsOfRebuild(w.project, V(1))).toBe(1);
    } finally {
      __setVolumeListingMemoFilesForTests();
    }
  });

  test('a volume build keeps its parse and link memos out of the shared git memos', async () => {
    const w = await workspace('crv-f6-memo', true, { [V(1)]: {
      'kortix.yaml': ['default_agent: helper', 'tools:', '  lookup: tools/lookup.ts', 'skills:', '  demo: skills/demo', 'agents:', '  helper:', '    primary: true', '    description: helper', '    prompt: You help.', '    tools: all', '    skills: all', ''].join('\n'),
      'tools/lookup.ts': "import { x } from './lib/x'\nexport default { description: 'l', parameters: { type: 'object' }, execute: () => x }\n",
      'tools/lib/x.ts': 'export const x = 1\n',
      'skills/demo/SKILL.md': '---\nname: demo\ndescription: Demo.\n---\nSee [ref](../../shared/ref.md).\n',
      'shared/ref.md': 'More.\n',
    } });
    releaseTree.__clearReleaseTreeMemosForTests();
    const release = await buildConfigRelease(w.project, V(1), 'agent:helper', { store, noCache: true });
    expect(release.files!.map(([path]) => path)).toEqual(['shared/ref.md', 'skills/demo/SKILL.md', 'tools/lib/x.ts', 'tools/lookup.ts']);
    expect(releaseTree.__releaseTreeMemoSizesForTests()).toEqual({ imports: 0, references: 0 });
  });

  test('an empty project variant does not answer "repository access withheld"', async () => {
    const w = await workspace('crv-c8-empty', true);
    const empty = spyOn(volumeRelease, 'readVolumeTree').mockResolvedValueOnce({ version: V(2), files: new Map() });
    try {
      const release = await buildConfigRelease(w.project, V(2), 'project', { store, noCache: true });
      expect(release.reason).not.toBe('repository access withheld');
    } finally {
      empty.mockRestore();
    }
  });
});
