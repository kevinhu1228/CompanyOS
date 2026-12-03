/**
 * The fixture of the config volume release suites
 * (`integration-config-release-volume-*.test.ts`): Platinum faked at `fetch`,
 * a local git upstream, workspaces with a config volume, one in-memory archive
 * store, and the helpers every suite of them uses.
 *
 * Call {@link useVolumeReleaseFixture} once at the top of a suite: it
 * registers the hooks and creates the upstream.
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, spyOn } from 'bun:test';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';

const tar = await import('tar');
const { eq } = await import('drizzle-orm');
const { projects } = await import('@kortix/db');
const { db } = await import('../../shared/db');
const { projectsView } = await import('../../workspaces/rows');
const { fakePlatinum, workspaceWithVolume } = await import('./fake-config-volume');
const { createLocalGitUpstream } = await import('./local-git-upstream');
const gitApi = await import('../../projects/git');
const gitFiles = await import('../../projects/git/files');
const mirror = await import('../../projects/git/mirror');
const commits = await import('../../projects/git/commits');
const { gitConfigSource } = await import('../../projects/config-source/git');
const { buildConfigRelease, __clearConfigReleaseCachesForTests, CONFIG_RELEASE_FORMAT_V3, treeJobs } = await import('../../config-releases/builder');
const { __clearVolumeTreesForTests } = await import('../../config-releases/volume-release');
const { servedConfigVolumeHead } = await import('../../projects/lib/config-volume-head');
const { resolveDesiredRelease } = await import('../../config-releases/desired');
const { loadAgentRosterAtCommit } = await import('../../config-releases/agent-roster');
const { MemoryConfigArchiveStore, MemoryConfigReleaseLedger } = await import('../../config-releases/__tests__/fakes');
const { __resetCompiledAtCommitForTests } = await import('../../projects/lib/compile-agent-config');
const publishModule = await import('../../config-releases/publish');

export const V = (n: number) => `vc_${String(n).padStart(26, '0')}`;
export const manifest = (agent: string) =>
  `default_agent: ${agent}\nagents:\n  ${agent}:\n    primary: true\n    description: ${agent} agent\n    prompt_file: agents/${agent}.md\n`;
export const GIT = { 'kortix.yaml': manifest('from-git'), 'agents/from-git.md': 'You read git.\n' };
/** Not UTF-8: a text read would replace these bytes, and the blob id would be wrong. */
export const BINARY = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0xfe, 0xc3, 0x28, 0x0a]);
export const VERSION_1: Record<string, string | Uint8Array> = {
  'kortix.yaml': manifest('from-volume'),
  'agents/from-volume.md': 'You read the config volume.\n',
  'AGENTS.md': '# Rules\n',
};
export const VERSION_2: Record<string, string | Uint8Array> = {
  ...VERSION_1,
  'agents/from-volume.md': 'You read the second config version.\n',
  'assets/logo.bin': BINARY,
  'tools/run.sh': '#!/bin/sh\necho run\n',
  // A leftover OpenCode config never ships, as in a git release.
  '.kortix/opencode/opencode.json': '{}\n',
};
export const HEX64 = /^[0-9a-f]{64}$/;
export const gitBlobSha256 = (bytes: Uint8Array) => createHash('sha256').update(`blob ${bytes.byteLength}\0`).update(bytes).digest('hex');
export const someTree = (seed: string) => createHash('sha256').update(seed).digest('hex');

export const fake = fakePlatinum();
/** The suite's archive store, emptied before each test. */
export const store = new MemoryConfigArchiveStore();
let upstream: ReturnType<typeof createLocalGitUpstream> | null = null;

/** Register the suite's hooks and create its git upstream. Call once, at the top of a suite. */
export function useVolumeReleaseFixture(label: string): void {
  upstream = createLocalGitUpstream(label, GIT);
  beforeAll(() => {
    if (!process.env.TEST_DATABASE_URL) throw new Error(`Run through pnpm test -- --db-only ${label}`);
    fake.install();
    fake.modes.set('tools/run.sh', 0o755);
    fake.modes.set('kortix.yaml', 0o644);
  });
  afterAll(() => {
    fake.uninstall();
    upstream?.remove();
  });
  beforeEach(() => {
    store.reset();
    __clearConfigReleaseCachesForTests();
    __clearVolumeTreesForTests();
    __resetCompiledAtCommitForTests();
  });
  afterEach(() => fake.clearFaults());
}

export const rowOf = async (projectId: string) => (await db.select().from(projectsView).where(eq(projectsView.projectId, projectId)))[0]!;
export const gitProject = (row: Awaited<ReturnType<typeof rowOf>>) => ({
  projectId: row.projectId,
  repoUrl: row.repoUrl!,
  defaultBranch: row.defaultBranch,
  manifestPath: row.manifestPath ?? 'kortix.yaml',
  gitAuthToken: null,
  metadata: row.metadata as unknown,
});
export type TestProject = ReturnType<typeof gitProject>;

/** A workspace with a git upstream and a config volume (head = the last version). */
export async function workspace(label: string, flag: boolean, versions: Record<string, Record<string, string | Uint8Array>> = { [V(1)]: VERSION_1, [V(2)]: VERSION_2 }) {
  const w = await workspaceWithVolume(fake, label, versions);
  await db.update(projects).set({ repoUrl: upstream!.repoUrl, metadata: { experimental: { config_volume: flag } } }).where(eq(projects.projectId, w.projectId));
  const row = await rowOf(w.projectId);
  return { ...w, project: gitProject(row), sha: await gitConfigSource(row).head() };
}

/** Every git entry point a release can reach: the mirror, the tree threads, the compile's git reads, the tip resolves. */
export async function counted<T>(work: () => Promise<T>): Promise<{ value: T; platinum: number; git: number }> {
  const spies = [
    spyOn(mirror, 'refreshMirror'),
    spyOn(mirror, 'runGitCapture'),
    spyOn(treeJobs, 'run'),
    spyOn(gitApi, 'readManifestFromRepo'),
    spyOn(gitApi, 'readRepoFile'),
    spyOn(gitFiles, 'prefetchRepoFiles'),
    spyOn(commits, 'resolveCommitSha'),
    spyOn(commits, 'readMirrorCommitSha'),
  ];
  const before = fake.calls.length;
  try {
    const value = await work();
    return { value, platinum: fake.calls.length - before, git: spies.reduce((n, spy) => n + spy.mock.calls.length, 0) };
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}

/** The desired release as the descriptor route resolves it, with this suite's store and ledger. */
export function desired(project: TestProject, ledger = new MemoryConfigReleaseLedger(), opts: { recordAssignment?: boolean; sessionAgent?: string | null } = {}) {
  return resolveDesiredRelease(
    {
      project,
      baseRef: 'main',
      sessionAgent: opts.sessionAgent ?? null,
      repositoryAccess: true,
      format: CONFIG_RELEASE_FORMAT_V3,
      recordAssignment: opts.recordAssignment ?? false,
    },
    {
      ledger,
      build: (p, commit, variant) => buildConfigRelease(p, commit, variant, { store }),
      resolveBase: commits.resolveCommitSha,
      readBase: commits.readMirrorCommitSha,
      checkBase: commits.resolveCommitSha,
      loadRoster: loadAgentRosterAtCommit,
      volumeHead: servedConfigVolumeHead,
    },
  );
}

type PublishDeps = NonNullable<Parameters<typeof publishModule.publishConfigRelease>[3]>;

/** Publish deps with this suite's store: the real tip rule, a wall clock, and no background publish unless given. */
export function publishDeps(overrides: Partial<PublishDeps> = {}): PublishDeps {
  return {
    build: (p, commit) => buildConfigRelease(p, commit, 'project', { store }),
    roster: loadAgentRosterAtCommit,
    resolveTip: (p, ref) => publishModule.resolvePublishTip(p, ref),
    store: () => store,
    ledger: new MemoryConfigReleaseLedger(),
    now: () => new Date(),
    schedule: () => {},
    ...overrides,
  };
}

/** Members of a release archive, read with the `tar` package and options the daemon reads it with (`boot-config.ts`). */
export async function archiveMembers(archive: Buffer): Promise<Map<string, { bytes: Buffer; mode: number }>> {
  const members = new Map<string, { bytes: Buffer; mode: number }>();
  for await (const entry of tar.entries(gunzipSync(archive), { strict: true })) {
    if (entry.type === 'Directory') continue;
    expect(entry.type).toBe('File');
    members.set(entry.path, { bytes: Buffer.from(await entry.bytes()), mode: entry.mode ?? 0 });
  }
  return members;
}

/** The paths of the content reads the fake provider served since `from`. */
export const contentReads = (from: number) => fake.reads.slice(from).filter((read) => read.route === 'content').map((read) => read.path.replace(/^\//, ''));
