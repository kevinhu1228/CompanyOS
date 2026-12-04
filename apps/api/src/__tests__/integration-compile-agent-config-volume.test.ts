/**
 * Integration test (real Postgres, Platinum faked at `fetch`, git from a
 * local upstream): the agent config compile reads at the ref it is given,
 * from the store that made it (Config Volume Plan P3.6).
 *
 * - A git sha reads git exactly as before, with the flag off and on: the git
 *   result, and no Platinum call.
 * - A config volume version id (`vc_…`) reads the volume: the volume's
 *   manifest and prompt files, and no git call.
 * - A branch name reads the volume head when the workspace is served from its
 *   volume (flag on and a volume head), and git otherwise.
 * - An unknown version id, a workspace with no config volume, and a failed
 *   Platinum read throw (a volume that is down: `ConfigVolumeUnavailableError`,
 *   the provider's error as its cause). None of them compiles as a project
 *   with no manifest.
 * - A short sha is a commit pin: git, with no flag lookup.
 * - One compile reads one version: the head once, every prompt at it.
 * - On the volume, at most 8 prompt reads run at once; a read that never
 *   settles stops at the read deadline and the compile fails closed.
 * - The flag costs no query for a row with `metadata`, one for a bare project.
 * - A volume version with no kortix.yaml fails closed; git keeps its rule.
 * - A prompt read that fails stops the other lanes.
 *
 * Every workspace has both stores, with different agents and prompts, so each
 * compile names the store it read.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';

const { eq } = await import('drizzle-orm');
const { projects } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { projectsView } = await import('../workspaces/rows');
const { fakePlatinum, workspaceWithVolume } = await import('./helpers/fake-config-volume');
const { createLocalGitUpstream } = await import('./helpers/local-git-upstream');
const { seedProject } = await import('./helpers/integration-fixtures');
const { ConfigVersionInvalidError, ConfigVolumeUnavailableError, resetConfigSourceWarnings } = await import('../projects/config-source');
const { gitConfigSource } = await import('../projects/config-source/git');
const gitApi = await import('../projects/git');
const gitFiles = await import('../projects/git/files');
const mirror = await import('../projects/git/mirror');
const { DriveStorageError } = await import('../drives/volumes');
const configVolume = await import('../projects/config-volume');
const forProject = await import('../feature-flags/for-project');
const { ConfigReadDeadlineError, ConfigVolumeNoManifestError, setConfigReadDeadlineTimer } = await import('../projects/config-source/volume');
const {
  __resetCompiledAtCommitForTests,
  resolveCompiledAgentConfigForSession,
  resolveManifestPiPackageLists,
  resolveSelectedAgentConfigForSession,
} = await import('../projects/lib/compile-agent-config');

const V = (n: number) => `vc_${String(n).padStart(26, '0')}`;
const manifest = (agent: string, pkg: string) =>
  `default_agent: ${agent}\nextensions:\n  pkg:\n    pi: npm:${pkg}@1.0.0\nagents:\n  ${agent}:\n    primary: true\n    description: ${agent} agent\n    prompt_file: agents/${agent}.md\n    extensions: [pkg]\n`;
const GIT = { 'kortix.yaml': manifest('from-git', 'git-pkg'), 'agents/from-git.md': 'You read git.\n' };
const VOLUME = { 'kortix.yaml': manifest('from-volume', 'volume-pkg'), 'agents/from-volume.md': 'You read the config volume.\n' };

const upstream = createLocalGitUpstream('compile-config-volume', GIT);
const fake = fakePlatinum();
beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-compile-agent-config-volume');
  fake.install();
});
afterAll(() => {
  fake.uninstall();
  upstream.remove();
});
beforeEach(() => __resetCompiledAtCommitForTests());
afterEach(() => {
  fake.clearFaults();
  resetConfigSourceWarnings();
});

const rowOf = async (projectId: string) => (await db.select().from(projectsView).where(eq(projectsView.projectId, projectId)))[0]!;
const gitProject = (row: Awaited<ReturnType<typeof rowOf>>) => ({
  projectId: row.projectId,
  repoUrl: row.repoUrl!,
  defaultBranch: row.defaultBranch,
  manifestPath: row.manifestPath ?? 'kortix.yaml',
  gitAuthToken: null,
});

const HEAD = { ...VOLUME, 'agents/from-volume.md': 'You read the config volume head.\n' };

/** A workspace whose git upstream and config volume (versions 1 and 2, head 2) are both readable. */
async function bothStores(label: string, flag: boolean) {
  const w = await workspaceWithVolume(fake, label, { [V(1)]: VOLUME, [V(2)]: HEAD });
  await db.update(projects).set({ repoUrl: upstream.repoUrl, metadata: { experimental: { config_volume: flag } } }).where(eq(projects.projectId, w.projectId));
  const row = await rowOf(w.projectId);
  return { project: gitProject(row), sha: await gitConfigSource(row).head() };
}

/**
 * Run `work` and count the calls it made: Platinum calls (the fake), and git
 * calls (every git read the compile can make, and every mirror refresh under them).
 */
async function counted<T>(work: () => Promise<T>): Promise<{ value: T; platinum: number; git: number }> {
  const spies = [
    spyOn(gitApi, 'readManifestFromRepo'),
    spyOn(gitApi, 'readRepoFile'),
    spyOn(gitFiles, 'prefetchRepoFiles'),
    spyOn(mirror, 'refreshMirror'),
  ];
  const before = fake.calls.length;
  try {
    const value = await work();
    return { value, platinum: fake.calls.length - before, git: spies.reduce((n, spy) => n + spy.mock.calls.length, 0) };
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}

const agentsOf = (compiled: string | null) => JSON.parse(compiled ?? 'null') as { default_agent?: string; agent: Record<string, { prompt?: string }> };

describe('the compile at a git sha reads git, whatever the flag', () => {
  for (const flag of [false, true]) {
    test(`flag ${flag ? 'on' : 'off'}: the git manifest and prompt, no Platinum call`, async () => {
      const w = await bothStores(`cacv-sha-${flag ? 'on' : 'off'}`, flag);
      const full = await counted(() => resolveCompiledAgentConfigForSession(w.project, w.sha));
      expect(agentsOf(full.value).default_agent).toBe('from-git');
      expect(agentsOf(full.value).agent['from-git']?.prompt).toBe('You read git.\n');
      expect(full.platinum).toBe(0);
      expect(full.git).toBeGreaterThan(0);
      const one = await counted(() => resolveSelectedAgentConfigForSession(w.project, 'from-git', w.sha));
      expect(agentsOf(one.value).agent['from-git']?.prompt).toBe('You read git.\n');
      expect(one.platinum).toBe(0);
      const lists = await counted(() => resolveManifestPiPackageLists(w.project, w.sha));
      expect(lists.value).toEqual([['npm:git-pkg@1.0.0']]);
      expect(lists.platinum).toBe(0);
    });
  }
});

describe('the compile at a config volume version id reads the volume', () => {
  for (const flag of [false, true]) {
    test(`flag ${flag ? 'on' : 'off'}: the volume manifest and prompt, no git call`, async () => {
      const w = await bothStores(`cacv-vc-${flag ? 'on' : 'off'}`, flag);
      const full = await counted(() => resolveCompiledAgentConfigForSession(w.project, V(1)));
      expect(agentsOf(full.value).default_agent).toBe('from-volume');
      expect(agentsOf(full.value).agent['from-volume']?.prompt).toBe('You read the config volume.\n');
      expect(full.git).toBe(0);
      expect(fake.calls).toContain('content /agents/from-volume.md');
      const one = await counted(() => resolveSelectedAgentConfigForSession(w.project, 'from-volume', V(1)));
      expect(agentsOf(one.value).agent['from-volume']?.prompt).toBe('You read the config volume.\n');
      expect(one.git).toBe(0);
      const lists = await counted(() => resolveManifestPiPackageLists(w.project, V(1)));
      expect(lists.value).toEqual([['npm:volume-pkg@1.0.0']]);
      expect(lists.git).toBe(0);
    });
  }
});

describe('the compile at a branch name', () => {
  test('flag on and a volume head: the volume head, one version for every file, no git call', async () => {
    const w = await bothStores('cacv-branch-volume', true);
    const full = await counted(() => resolveCompiledAgentConfigForSession(w.project, 'main'));
    expect(agentsOf(full.value).default_agent).toBe('from-volume');
    expect(agentsOf(full.value).agent['from-volume']?.prompt).toBe('You read the config volume head.\n');
    expect(full.git).toBe(0);
    const one = await counted(() => resolveSelectedAgentConfigForSession(w.project, 'from-volume', 'main'));
    expect(agentsOf(one.value).agent['from-volume']?.prompt).toBe('You read the config volume head.\n');
    expect(one.git).toBe(0);
    const lists = await counted(() => resolveManifestPiPackageLists(w.project, 'main'));
    expect([lists.value, lists.git]).toEqual([[['npm:volume-pkg@1.0.0']], 0]);
    // No ref: the default branch, the same rule.
    expect(agentsOf((await counted(() => resolveCompiledAgentConfigForSession(w.project))).value).default_agent).toBe('from-volume');
  });

  test('flag on and no volume: git at the branch, no Platinum call', async () => {
    const p = await seedProject('cacv-branch-novolume', { metadata: { experimental: { config_volume: true } } });
    await db.update(projects).set({ repoUrl: upstream.repoUrl }).where(eq(projects.projectId, p.project_id));
    const project = gitProject(await rowOf(p.project_id));
    const full = await counted(() => resolveCompiledAgentConfigForSession(project, 'main'));
    expect(agentsOf(full.value).agent['from-git']?.prompt).toBe('You read git.\n');
    expect(full.platinum).toBe(0);
    expect(full.git).toBeGreaterThan(0);
  });

  test('flag off: git at the branch, no Platinum call, for a bare project and for a row with metadata', async () => {
    const w = await bothStores('cacv-branch-off', false);
    const row = await rowOf(w.project.projectId);
    for (const project of [w.project, { ...w.project, metadata: row.metadata }]) {
      __resetCompiledAtCommitForTests();
      const full = await counted(() => resolveCompiledAgentConfigForSession(project, 'main'));
      expect(agentsOf(full.value).agent['from-git']?.prompt).toBe('You read git.\n');
      expect(full.platinum).toBe(0);
      expect(full.git).toBeGreaterThan(0);
    }
  });
});

describe('a version the volume cannot serve throws, never a blank config', () => {
  test('an unknown version id', async () => {
    const w = await bothStores('cacv-unknown', true);
    const run = await counted(async () => {
      await expect(resolveCompiledAgentConfigForSession(w.project, V(9))).rejects.toBeInstanceOf(ConfigVersionInvalidError);
      await expect(resolveSelectedAgentConfigForSession(w.project, 'from-volume', V(9))).rejects.toBeInstanceOf(ConfigVersionInvalidError);
    });
    expect(run.git).toBe(0);
  });

  test('a workspace with no config volume', async () => {
    const p = await seedProject('cacv-novolume', { metadata: { experimental: { config_volume: true } } });
    await db.update(projects).set({ repoUrl: upstream.repoUrl }).where(eq(projects.projectId, p.project_id));
    const project = gitProject(await rowOf(p.project_id));
    const run = await counted(() => resolveCompiledAgentConfigForSession(project, V(1)).then(() => null, (e: unknown) => e));
    expect(run.value).toBeInstanceOf(ConfigVersionInvalidError);
    expect([run.git, run.platinum]).toEqual([0, 0]);
  });

  test('a Platinum read that fails: the manifest read, then a prompt file read', async () => {
    const w = await bothStores('cacv-fault', true);
    fake.inject(/^content \/kortix\.yaml$/, 503, 'unavailable', 10);
    await expect(resolveCompiledAgentConfigForSession(w.project, V(1))).rejects.toBeInstanceOf(Error);
    fake.clearFaults();
    // The manifest compiles; the prompt file read fails. A missing prompt is
    // left out, but a failed read throws: no compile without its prompt.
    fake.inject(/^content \/agents\/from-volume\.md$/, 503, 'unavailable', 10);
    const err = await resolveCompiledAgentConfigForSession(w.project, V(1)).then(() => null, (e: unknown) => e);
    // The volume is down: the config store's outage error, the provider's error as its cause.
    expect(err).toBeInstanceOf(ConfigVolumeUnavailableError);
    expect((err as Error).cause).toBeInstanceOf(DriveStorageError);
  });
});

describe('a commit pin, one version per compile, and the read bounds', () => {
  test('a short sha (7 characters), flag on and a volume head: git, no Platinum call, no flag lookup', async () => {
    const w = await bothStores('cacv-short-sha', true);
    const flagLookups = spyOn(forProject, 'projectFeatureFlagEnabled');
    try {
      const short = await counted(() => resolveCompiledAgentConfigForSession(w.project, w.sha.slice(0, 7)));
      expect(agentsOf(short.value).agent['from-git']?.prompt).toBe('You read git.\n');
      expect([short.platinum, flagLookups.mock.calls.length]).toEqual([0, 0]);
      expect(short.git).toBeGreaterThan(0);
    } finally {
      flagLookups.mockRestore();
    }
  });

  test('the head moves after the manifest read: every prompt file still comes from the first head, read once', async () => {
    const w = await workspaceWithVolume(fake, 'cacv-one-version', {
      [V(1)]: VOLUME,
      [V(2)]: HEAD,
      [V(3)]: { ...VOLUME, 'agents/from-volume.md': 'You read the version after the head.\n' },
    });
    await db.update(projects).set({ repoUrl: upstream.repoUrl, metadata: { experimental: { config_volume: true } } }).where(eq(projects.projectId, w.projectId));
    const project = gitProject(await rowOf(w.projectId));
    // The first head read answers V(2); any later one sees the head moved to V(3).
    let heads = 0;
    const head = spyOn(configVolume, 'readConfigHead').mockImplementation(async () => (++heads === 1 ? V(2) : V(3)));
    const from = fake.reads.length;
    try {
      const compiled = await resolveCompiledAgentConfigForSession(project, 'main');
      expect(agentsOf(compiled).agent['from-volume']?.prompt).toBe('You read the config volume head.\n');
      expect(head.mock.calls.length).toBe(1);
      const contentReads = fake.reads.slice(from).filter((read) => read.route === 'content');
      expect(contentReads.length).toBeGreaterThan(0);
      expect(contentReads.every((read) => read.at === V(2))).toBe(true);
    } finally {
      head.mockRestore();
    }
  });

  test('20 prompt files on the volume: at most 8 reads in flight, also with no char bound', async () => {
    const names = Array.from({ length: 20 }, (_, i) => `agent${i}`);
    const many = {
      'kortix.yaml': `default_agent: agent0\nagents:\n${names.map((n) => `  ${n}:\n    primary: ${n === 'agent0'}\n    description: ${n}\n    prompt_file: agents/${n}.md\n`).join('')}`,
      ...Object.fromEntries(names.map((n) => [`agents/${n}.md`, `You are ${n}.\n`])),
    };
    const w = await workspaceWithVolume(fake, 'cacv-lanes', { [V(1)]: many });
    await db.update(projects).set({ repoUrl: upstream.repoUrl }).where(eq(projects.projectId, w.projectId));
    const project = gitProject(await rowOf(w.projectId));
    // The manifest compiles first, so the measured reads are the prompt reads only.
    await resolveCompiledAgentConfigForSession(project, V(1));
    __resetCompiledAtCommitForTests();
    fake.slow = true;
    fake.resetInFlight();
    try {
      const compiled = await resolveCompiledAgentConfigForSession(project, V(1));
      expect(Object.keys(agentsOf(compiled).agent).filter((n) => n.startsWith('agent'))).toHaveLength(20);
      expect(fake.maxInFlight).toBeGreaterThan(1);
      expect(fake.maxInFlight).toBeLessThanOrEqual(8);
    } finally {
      fake.slow = false;
    }
  });

  test('a prompt read that never settles stops at the read deadline: the compile throws', async () => {
    const w = await bothStores('cacv-deadline', true);
    // The manifest compiles first; the next compile reads only the prompt from Platinum.
    await resolveCompiledAgentConfigForSession(w.project, V(1));
    __resetCompiledAtCommitForTests();
    const expiries: Array<() => void> = [];
    setConfigReadDeadlineTimer(() => {
      let expire!: () => void;
      const expired = new Promise<void>((resolve) => (expire = resolve));
      expiries.push(expire);
      return { expired, cancel: () => {} };
    });
    const held = fake.gate();
    try {
      const outcome = resolveCompiledAgentConfigForSession(w.project, V(1)).then(() => null, (e: unknown) => e);
      for (let i = 0; i < 200 && held.pending() === 0; i++) await new Promise((r) => setTimeout(r, 0));
      expect(held.pending()).toBe(1);
      for (const expire of expiries) expire();
      expect(await outcome).toBeInstanceOf(ConfigReadDeadlineError);
    } finally {
      held.release();
      setConfigReadDeadlineTimer();
    }
  });

  test('the flag: no query for a row with metadata, one for a bare project', async () => {
    const w = await bothStores('cacv-flag-cost', false);
    const row = await rowOf(w.project.projectId);
    const flagLookups = spyOn(forProject, 'projectFeatureFlagEnabled');
    try {
      const withMetadata = { ...w.project, metadata: row.metadata };
      await resolveCompiledAgentConfigForSession(withMetadata, 'main');
      expect(flagLookups.mock.calls.length).toBe(0);
      __resetCompiledAtCommitForTests();
      await resolveCompiledAgentConfigForSession(w.project, 'main');
      expect(flagLookups.mock.calls.length).toBe(1);
    } finally {
      flagLookups.mockRestore();
    }
  });
});

describe('a volume version with no kortix.yaml fails closed', () => {
  const NO_MANIFEST = { 'agents/from-volume.md': 'A prompt with no manifest.\n' };

  test('the head of a branch, flag on, git holds a manifest: ConfigVolumeNoManifestError, no compiled config, no git call', async () => {
    const w = await workspaceWithVolume(fake, 'cacv-nomanifest-head', { [V(1)]: VOLUME, [V(2)]: NO_MANIFEST });
    await db.update(projects).set({ repoUrl: upstream.repoUrl, metadata: { experimental: { config_volume: true } } }).where(eq(projects.projectId, w.projectId));
    const project = gitProject(await rowOf(w.projectId));
    const run = await counted(async () => {
      const full = await resolveCompiledAgentConfigForSession(project, 'main').then(() => null, (e: unknown) => e);
      const one = await resolveSelectedAgentConfigForSession(project, 'from-volume', 'main').then(() => null, (e: unknown) => e);
      return [full, one];
    });
    for (const err of run.value) {
      expect(err).toBeInstanceOf(ConfigVolumeNoManifestError);
      expect((err as Error).message).toContain(V(2));
    }
    expect(run.git).toBe(0);
  });

  test('a vc_ pin of a version with no manifest throws the same', async () => {
    const w = await workspaceWithVolume(fake, 'cacv-nomanifest-pin', { [V(1)]: NO_MANIFEST, [V(2)]: VOLUME });
    await db.update(projects).set({ repoUrl: upstream.repoUrl }).where(eq(projects.projectId, w.projectId));
    const project = gitProject(await rowOf(w.projectId));
    const err = await resolveCompiledAgentConfigForSession(project, V(1)).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(ConfigVolumeNoManifestError);
  });

  test('flag off, the same workspace: git compiles its manifest as before', async () => {
    const w = await workspaceWithVolume(fake, 'cacv-nomanifest-off', { [V(1)]: NO_MANIFEST });
    await db.update(projects).set({ repoUrl: upstream.repoUrl, metadata: { experimental: { config_volume: false } } }).where(eq(projects.projectId, w.projectId));
    const project = gitProject(await rowOf(w.projectId));
    const run = await counted(() => resolveCompiledAgentConfigForSession(project, 'main'));
    expect(agentsOf(run.value).agent['from-git']?.prompt).toBe('You read git.\n');
    expect(run.platinum).toBe(0);
  });
});

describe('a prompt read that fails', () => {
  test('stops the other lanes: of 20 prompt files, the provider sees at most 8 reads', async () => {
    const names = Array.from({ length: 20 }, (_, i) => `agent${i}`);
    const many = {
      'kortix.yaml': `default_agent: agent0\nagents:\n${names.map((n) => `  ${n}:\n    primary: ${n === 'agent0'}\n    description: ${n}\n    prompt_file: agents/${n}.md\n`).join('')}`,
      ...Object.fromEntries(names.map((n) => [`agents/${n}.md`, `You are ${n}.\n`])),
    };
    const w = await workspaceWithVolume(fake, 'cacv-lane-stop', { [V(1)]: many });
    await db.update(projects).set({ repoUrl: upstream.repoUrl }).where(eq(projects.projectId, w.projectId));
    const project = gitProject(await rowOf(w.projectId));
    // The manifest compiles first, so the counted reads are prompt reads only.
    await resolveCompiledAgentConfigForSession(project, V(1));
    __resetCompiledAtCommitForTests();
    fake.slow = true;
    // A 403 is not sent again (a 503 is): one read fails at once.
    fake.inject(/^content \/agents\//, 403, 'forbidden', 1);
    const from = fake.reads.length;
    try {
      const err = await resolveCompiledAgentConfigForSession(project, V(1)).then(() => null, (e: unknown) => e);
      // The volume client reads a 403 that is no quota refusal as 503: an outage.
      expect(err).toBeInstanceOf(ConfigVolumeUnavailableError);
      expect((err as Error).cause).toBeInstanceOf(DriveStorageError);
      // The lanes still in flight finish; give them time, then count.
      for (let i = 0; i < 50; i++) await new Promise((r) => setTimeout(r, 0));
      const prompts = fake.reads.slice(from).filter((read) => read.route === 'content' && read.path.startsWith('/agents/'));
      expect(prompts.length).toBeGreaterThan(0);
      expect(prompts.length).toBeLessThanOrEqual(8);
    } finally {
      fake.slow = false;
    }
  });
});
