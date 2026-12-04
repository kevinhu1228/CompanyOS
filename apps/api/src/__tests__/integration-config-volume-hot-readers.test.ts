/**
 * Integration test (real Postgres, Platinum faked at `fetch`, git from a
 * local upstream): the hot-path config readers read through
 * `configSourceFor(project)` (Config Volume Plan P3.5).
 *
 * Reader groups, each in three workspaces:
 * - `off`: a config volume head and the flag `config_volume` off: git, as before;
 * - `on`: a config volume head and the flag on: the volume, and 0 git calls;
 * - `nohead`: the flag on and no config volume: git.
 *
 * 1. Connector token grant (`reconcileStoredSessionAgentGrant`), also after a
 *    grant read from git while the flag was off (the ancestry check).
 * 2. Prompt env push and secret grant (`loadSessionSecretContext().grantEnv`,
 *    `remintGrantForAgentSwitch`).
 * 3. Agent switch (`agentLaunchableInProject`, the turn-start agent check).
 * 4. Session create (the roster read and the config pin, and the reload's
 *    config-dir staleness).
 * 5. Webhooks (`POST /v1/webhooks/projects/:id/:slug`).
 *
 * The git upstream and the config volume hold different manifests, so every
 * answer names the store it came from. Git calls are counted with
 * `KORTIX_GIT_TRACE` (one line per git process the API starts).
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { eq, sql } = await import('drizzle-orm');
const { accountMembers, configVolumes, projectSessions, projects } = await import('@kortix/db');
const { config } = await import('../config');
const { db } = await import('../shared/db');
const { projectsView } = await import('../workspaces/rows');
const { logger } = await import('../lib/logger');
const { runWithContext } = await import('../lib/request-context');
const { stageSnapshot } = await import('../lib/server-timing');
const { fakePlatinum, workspaceWithVolume } = await import('./helpers/fake-config-volume');
const { createLocalGitUpstream } = await import('./helpers/local-git-upstream');
const { seedProject, seedSession } = await import('./helpers/integration-fixtures');
const { resetConfigSourceWarnings } = await import('../projects/config-source');
const { ConfigReadDeadlineError, ConfigVolumeNoManifestError, setConfigReadDeadlineTimer } = await import('../projects/config-source/volume');
const { gitConfigSource } = await import('../projects/config-source/git');
const { loadProjectAgents } = await import('../projects/agents');
const { reconcileStoredSessionAgentGrant, remintGrantForAgentSwitch, agentLaunchableInProject } = await import('../projects/lib/session-token-grant');
const { loadSessionSecretContext } = await import('../projects/lib/session-secret-context');
const { isAgentLaunchableForProject, resolveSessionSecretGrant } = await import('../projects/lib/secret-grant');
const { readAccessManifest, servedConfigVolumeHead } = await import('../projects/lib/config-volume-head');
const { isSessionConfigDirStale } = await import('../projects/lib/session-reload');
const { buildSessionSandboxEnvVars } = await import('../projects/lib/session-sandbox-env-build');
const { SESSION_CONFIG_VERSION_KEY } = await import('../projects/lib/session-create');
const { app } = await import('../index');
const { insertIntoView } = await import('./helpers/compat-views');
const { createAccountToken } = await import('../repositories/account-tokens');

type Mode = 'off' | 'on' | 'nohead';
const MODES: Mode[] = ['off', 'on', 'nohead'];
const V = (n: number) => `vc_${String(n).padStart(26, '0')}`;

/**
 * The same agent `worker` in both stores, with a different grant; one agent and
 * one webhook each store alone declares. `worker` runs a program
 * (`program_agents`), so a session create needs no model.
 */
const manifest = (side: 'git' | 'vol') => {
  const key = side.toUpperCase();
  return `default_agent: worker
agents:
  worker:
    run: echo synthetic
    connectors: [${side}-conn]
    secrets: [${key}_KEY]
  ${side}-only:
    connectors: []
connectors:
  - slug: ${side}-conn
    provider: mcp
    url: http://127.0.0.1:9/mcp
triggers:
  - slug: ${side}-hook
    type: webhook
    secret_env: ${key}_HOOK_SECRET
    prompt: synthetic
`;
};

const upstream = createLocalGitUpstream('config-volume-hot-readers', { 'kortix.yaml': manifest('git') });
const fake = fakePlatinum();
const traceDir = mkdtempSync(join(tmpdir(), 'kortix-git-trace-'));
const traceFile = join(traceDir, 'git.trace');
const previousTrace = config.KORTIX_GIT_TRACE;
const previousUrl = config.KORTIX_URL;

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-config-volume-hot-readers');
  fake.install();
  config.KORTIX_GIT_TRACE = traceFile;
  // A loopback KORTIX_URL refuses a session create (the box could not call back).
  config.KORTIX_URL = 'https://api.example.test';
});
afterAll(() => {
  config.KORTIX_URL = previousUrl;
  config.KORTIX_GIT_TRACE = previousTrace;
  fake.uninstall();
  upstream.remove();
  rmSync(traceDir, { recursive: true, force: true });
});

/** Git processes the API started so far (`KORTIX_GIT_TRACE`). */
const gitCalls = () => (existsSync(traceFile) ? readFileSync(traceFile, 'utf8').split('\n').filter(Boolean).length : 0);

/** `work`'s answer, its git calls, its Platinum calls and its SQL statements. */
async function measured<T>(work: () => Promise<T>): Promise<{ value: T; git: number; platinum: number; queries: number }> {
  const git = gitCalls();
  const platinum = fake.calls.length;
  return runWithContext('POST', '/test/config-volume-hot-readers', async () => {
    const value = await work();
    return { value, git: gitCalls() - git, platinum: fake.calls.length - platinum, queries: stageSnapshot().db?.count ?? 0 };
  });
}

const rowOf = async (projectId: string) => (await db.select().from(projectsView).where(eq(projectsView.projectId, projectId)))[0]!;
const setFlag = (projectId: string, on: boolean) =>
  db.update(projects).set({ metadata: { experimental: { config_volume: on, program_agents: true } } }).where(eq(projects.projectId, projectId));

let labels = 0;
/** A workspace in `mode`: its git upstream holds `manifest('git')`; its config volume, when it has one, `manifest('vol')` at V(1). */
async function workspace(mode: Mode, volumeFiles: Record<string, string> = { 'kortix.yaml': manifest('vol') }) {
  const label = `cvhot-${mode}-${++labels}`;
  let projectId: string;
  let accountId: string;
  if (mode === 'nohead') {
    const p = await seedProject(label);
    projectId = p.project_id;
    accountId = p.account_id;
  } else {
    const w = await workspaceWithVolume(fake, label, { [V(1)]: volumeFiles });
    projectId = w.projectId;
    accountId = (await rowOf(projectId)).accountId;
  }
  await db.update(projects).set({ repoUrl: upstream.repoUrl }).where(eq(projects.projectId, projectId));
  await setFlag(projectId, mode !== 'off');
  resetConfigSourceWarnings();
  return { projectId, accountId, seeded: { project_id: projectId, account_id: accountId } };
}

/** The reason the route rejected an unsigned delivery: `trigger_not_found` when the manifest it read has no such webhook. */
async function rejectReason(projectId: string, slug: string) {
  const warn = spyOn(logger, 'warn');
  try {
    const res = await app.request(`/v1/webhooks/projects/${projectId}/${slug}`, {
      method: 'POST',
      headers: { 'x-kortix-token': 'synthetic', 'content-type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(401);
    const call = warn.mock.calls.find(([message]) => String(message).includes('[trigger-webhook] rejected'));
    return (call?.[1] as { reason?: string } | undefined)?.reason ?? null;
  } finally {
    warn.mockRestore();
  }
}

/** A token of a new account owner of `w`, a user in `auth.users` (the session token is minted on its behalf). */
async function ownerToken(w: Awaited<ReturnType<typeof workspace>>) {
  const owner = crypto.randomUUID();
  await db.execute(
    sql`INSERT INTO auth.users (id, email, instance_id, aud, role) VALUES (${owner}::uuid, ${`cvhot-${owner.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`,
  );
  await insertIntoView(db, accountMembers, { userId: owner, accountId: w.accountId, accountRole: 'owner' });
  return (await createAccountToken({ accountId: w.accountId, userId: owner, name: 'synthetic-config-pin' })).secretKey;
}

/** POST /v1/projects/:id/sessions in `w` as its account owner, with `metadata` when given. */
async function createIn(w: Awaited<ReturnType<typeof workspace>>, metadata?: Record<string, unknown>) {
  const token = await ownerToken(w);
  const res = await app.request(`/v1/projects/${w.projectId}/sessions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(metadata ? { metadata } : {}),
  });
  const body = (await res.json()) as Record<string, unknown>;
  return { res, body, w, token };
}

/** The id of the one session in `projectId`. */
const sessionIdOf = async (projectId: string) =>
  (await db.select().from(projectSessions).where(eq(projectSessions.projectId, projectId)))[0]!.sessionId;

/** The stored metadata of the one session in `projectId`. */
const sessionMetadata = async (projectId: string) =>
  ((await db.select().from(projectSessions).where(eq(projectSessions.projectId, projectId)))[0]?.metadata ?? {}) as Record<string, unknown>;

/** The store a reader must have used in `mode`, and the git calls it may make. */
function expectStore(mode: Mode, got: { git: number }, sideOfAnswer: 'git' | 'vol') {
  if (mode === 'on') {
    expect(sideOfAnswer).toBe('vol');
    expect(got.git).toBe(0);
  } else {
    expect(sideOfAnswer).toBe('git');
    expect(got.git).toBeGreaterThan(0);
  }
}

const sideOf = (values: readonly string[] | 'all' | undefined | null): 'git' | 'vol' => {
  const text = JSON.stringify(values).toLowerCase();
  if (text.includes('vol')) return 'vol';
  if (text.includes('git')) return 'git';
  throw new Error(`no store named in ${text}`);
};

describe('1. connector token grant: reconcileStoredSessionAgentGrant', () => {
  for (const mode of MODES) {
    test(`${mode}: reads ${mode === 'on' ? 'the volume with 0 git calls' : 'git'}`, async () => {
      const w = await workspace(mode);
      const got = await measured(() =>
        reconcileStoredSessionAgentGrant({
          projectId: w.projectId,
          sessionId: crypto.randomUUID(),
          storedGrant: { agent: 'worker', connectors: [], permissions: [] },
        }),
      );
      expectStore(mode, got, sideOf(got.value?.connectors));
      if (mode === 'on') expect(got.value?.manifestCommit).toBe(V(1));
    });
  }

  test('a grant read from git while the flag was off, then the flag on: the volume, and no git ancestry check', async () => {
    const w = await workspace('off');
    const sessionId = crypto.randomUUID();
    const fromGit = await reconcileStoredSessionAgentGrant({ projectId: w.projectId, sessionId, storedGrant: { agent: 'worker', connectors: [], permissions: [] } });
    expect(fromGit?.connectors).toEqual(['git-conn']);
    expect(fromGit?.manifestCommit).toMatch(/^[0-9a-f]{40}$/);
    await setFlag(w.projectId, true);
    // The stored grant names a git commit, the volume read a volume version: without the
    // guard, `git merge-base --is-ancestor` runs against the mirror the first read made.
    const got = await measured(() => reconcileStoredSessionAgentGrant({ projectId: w.projectId, sessionId, storedGrant: fromGit }));
    expect(got.value?.connectors).toEqual(['vol-conn']);
    expect(got.value?.manifestCommit).toBe(V(1));
    expect(got.git).toBe(0);
  });
});

describe('2. prompt env push and secret grant', () => {
  for (const mode of MODES) {
    test(`${mode}: the secret grant and the per-prompt re-mint read ${mode === 'on' ? 'the volume with 0 git calls' : 'git'}`, async () => {
      const w = await workspace(mode);
      const sessionId = await seedSession(w.seeded, crypto.randomUUID());
      const env = await measured(async () => (await loadSessionSecretContext(w.projectId, sessionId, null)).grantEnv());
      expectStore(mode, env, sideOf(env.value));
      const remint = await measured(() => remintGrantForAgentSwitch({ projectId: w.projectId, sessionId, sessionAgent: 'worker', requestedAgent: null }));
      const grant = remint.value.action === 'write' || remint.value.action === 'keep' ? remint.value.grant : null;
      // The session token holds no grant yet: the re-mint writes the running agent's.
      expect(remint.value.action).toBe('write');
      expectStore(mode, mode === 'on' ? remint : { git: env.git }, sideOf(grant?.connectors));
      if (mode === 'on') expect(remint.git).toBe(0);
    });
  }

  test('on: a caller that omits the row\'s metadata still reads the volume (the store reads the flag itself)', async () => {
    const w = await workspace('on');
    const row = await rowOf(w.projectId);
    const bare = { projectId: w.projectId, repoUrl: row.repoUrl, defaultBranch: row.defaultBranch, manifestPath: row.manifestPath };
    expect(await resolveSessionSecretGrant({ ...bare, sessionAgent: 'worker' })).toEqual(['VOL_KEY']);
    expect(await isAgentLaunchableForProject({ ...bare, agentName: 'vol-only' })).toBe(true);
  });
});

describe('3. agent switch: agentLaunchableInProject', () => {
  for (const mode of MODES) {
    test(`${mode}: an agent only ${mode === 'on' ? 'the volume' : 'git'} declares is launchable, the other is not`, async () => {
      const w = await workspace(mode);
      const got = await measured(async () => ({
        vol: await agentLaunchableInProject(w.projectId, 'vol-only'),
        git: await agentLaunchableInProject(w.projectId, 'git-only'),
      }));
      expect(got.value).toEqual(mode === 'on' ? { vol: true, git: false } : { vol: false, git: true });
      expectStore(mode, got, got.value.vol ? 'vol' : 'git');
    });
  }
});

describe('4. session create: the roster, the config pin and the config-dir staleness', () => {
  for (const mode of MODES) {
    test(`${mode}: the roster reads ${mode === 'on' ? 'the volume and the pin is the volume head' : 'git and there is no pin'}`, async () => {
      const w = await workspace(mode);
      const row = await rowOf(w.projectId);
      const got = await measured(async () => ({
        roster: (await loadProjectAgents(row, { forceRefresh: 'tip-proof', rethrowReadErrors: true })).specs.map((s) => s.name),
        pin: await servedConfigVolumeHead(row),
      }));
      expectStore(mode, got, got.value.roster.includes('vol-only') ? 'vol' : 'git');
      expect(got.value.pin).toBe(mode === 'on' ? V(1) : null);
    });
  }

  test('on: the box env compiles at the session pin, not at a newer head', async () => {
    const later = manifest('vol').replace('  vol-only:', '  later-only:');
    const w = await workspaceWithVolume(fake, `cvhot-pin-${++labels}`, { [V(1)]: { 'kortix.yaml': manifest('vol') }, [V(2)]: { 'kortix.yaml': later } });
    await setFlag(w.projectId, true);
    const row = await rowOf(w.projectId);
    const sessionId = await seedSession({ project_id: w.projectId, account_id: row.accountId }, crypto.randomUUID());
    const build = (configPin: string | null) =>
      buildSessionSandboxEnvVars({
        accountId: row.accountId, projectId: w.projectId, sessionId, userId: crypto.randomUUID(),
        repoUrl: row.repoUrl, baseRef: row.defaultBranch, agentName: 'worker',
        defaultBranch: row.defaultBranch, manifestPath: row.manifestPath, projectMetadata: row.metadata, configPin,
      }).then((env) => JSON.stringify(env));
    const pinned = await build(V(1));
    expect(pinned).toContain('vol-only');
    expect(pinned).not.toContain('later-only');
    // No pin (a session created before the flag): the branch reads the head.
    expect(await build(null)).toContain('later-only');
  });

  test('the pin key is config_version', () => {
    expect(SESSION_CONFIG_VERSION_KEY).toBe('config_version');
  });

  test('flag off: the pin reads nothing (no query, no git call, no Platinum call)', async () => {
    const w = await workspace('off');
    const row = await rowOf(w.projectId);
    const got = await measured(() => servedConfigVolumeHead(row));
    expect(got).toMatchObject({ value: null, git: 0, platinum: 0, queries: 0 });
  });

  test('on: the config-dir staleness of a daemon without config releases answers null and reads no git', async () => {
    const w = await workspace('on');
    const row = await rowOf(w.projectId);
    const sha = await gitConfigSource({ ...row, metadata: null }).head();
    const project = { projectId: w.projectId, repoUrl: row.repoUrl, defaultBranch: row.defaultBranch, manifestPath: row.manifestPath, gitAuthToken: null, metadata: row.metadata };
    const got = await measured(() => isSessionConfigDirStale({ project, baseRef: row.defaultBranch, configDirSha: sha, commitSha: sha }));
    expect(got.value).toBeNull();
    expect(got.git).toBe(0);
    // Flag off, the same box: git answers (same commit, not stale).
    await setFlag(w.projectId, false);
    const offMetadata = (await rowOf(w.projectId)).metadata;
    const off = await measured(() => isSessionConfigDirStale({ project: { ...project, metadata: offMetadata }, baseRef: row.defaultBranch, configDirSha: sha, commitSha: sha }));
    expect(off.value).toBe(false);
    expect(off.git).toBeGreaterThan(0);
  });
});

describe('5. webhooks: POST /v1/webhooks/projects/:id/:slug', () => {
  for (const mode of MODES) {
    test(`${mode}: the route finds the webhook ${mode === 'on' ? 'the volume' : 'git'} declares`, async () => {
      const w = await workspace(mode);
      const got = await measured(async () => ({ vol: await rejectReason(w.projectId, 'vol-hook'), git: await rejectReason(w.projectId, 'git-hook') }));
      const found = mode === 'on' ? got.value.vol : got.value.git;
      const missing = mode === 'on' ? got.value.git : got.value.vol;
      expect(missing).toBe('trigger_not_found');
      expect(found).not.toBe('trigger_not_found');
      expect(found).not.toBeNull();
      expectStore(mode, got, mode === 'on' ? 'vol' : 'git');
    });
  }
});

describe('cost: statements of one connector call and one prompt, the second read (compiled memo hit, warm mirror)', () => {
  /** One connector call's grant read, and one prompt's secret grant and re-mint. */
  async function costs(projectId: string, sessionId: string) {
    const connector = () => reconcileStoredSessionAgentGrant({ projectId, sessionId, storedGrant: { agent: 'worker', connectors: [], permissions: [] } });
    const prompt = async () => {
      await (await loadSessionSecretContext(projectId, sessionId, null)).grantEnv();
      await remintGrantForAgentSwitch({ projectId, sessionId, sessionAgent: 'worker', requestedAgent: null });
    };
    await connector();
    await prompt();
    return { connector: await measured(connector), prompt: await measured(prompt) };
  }

  test('flag on: no Platinum call, no git call, and one statement more per manifest read than git (the compiled pointers)', async () => {
    const off = await workspace('off');
    const on = await workspace('on');
    const offCost = await costs(off.projectId, await seedSession(off.seeded, crypto.randomUUID()));
    const onCost = await costs(on.projectId, await seedSession(on.seeded, crypto.randomUUID()));
    expect([onCost.connector.platinum, onCost.prompt.platinum, onCost.connector.git, onCost.prompt.git]).toEqual([0, 0, 0, 0]);
    // A connector call reads the manifest once; a prompt twice (the secret grant and the re-mint).
    expect(onCost.connector.queries).toBe(offCost.connector.queries + 1);
    expect(onCost.prompt.queries).toBe(offCost.prompt.queries + 2);
  });
});

describe('4b. session create over HTTP: the pin is written with the session row', () => {

  for (const mode of MODES) {
    test(`${mode}: ${mode === 'on' ? 'metadata.config_version is the volume head' : 'no config_version key'}`, async () => {
      const { res, body, w } = await createIn(await workspace(mode));
      expect({ status: res.status, body }).toMatchObject({ status: 201 });
      // The request's own git stage (Server-Timing): none on a workspace its volume serves.
      const timing = res.headers.get('server-timing') ?? '';
      if (mode === 'on') expect(timing).not.toContain('git;');
      else expect(timing).toContain('git;');
      const metadata = await sessionMetadata(w.projectId);
      if (mode === 'on') expect(metadata[SESSION_CONFIG_VERSION_KEY]).toBe(V(1));
      else expect(SESSION_CONFIG_VERSION_KEY in metadata).toBe(false);
    });
  }

  test('an invalid head with a last valid version: the pin is the version the roster was read at, and the box compiles at it', async () => {
    // V(2) is the head, but its manifest imports a file that does not exist; V(1) is the last valid version.
    const broken = manifest('vol').replace('default_agent: worker', 'imports: [missing.yaml]\ndefault_agent: worker').replace('  vol-only:', '  later-only:');
    const w = await workspaceWithVolume(fake, `cvhot-lastvalid-${++labels}`, { [V(1)]: { 'kortix.yaml': manifest('vol') }, [V(2)]: { 'kortix.yaml': broken } });
    await db.update(configVolumes).set({ lastValidVersionId: V(1) }).where(eq(configVolumes.projectId, w.projectId));
    await db.update(projects).set({ repoUrl: upstream.repoUrl }).where(eq(projects.projectId, w.projectId));
    await setFlag(w.projectId, true);
    const row = await rowOf(w.projectId);
    expect(await servedConfigVolumeHead(row)).toBe(V(2));
    const created = await createIn({ projectId: w.projectId, accountId: row.accountId, seeded: { project_id: w.projectId, account_id: row.accountId } });
    expect({ status: created.res.status, body: created.body }).toMatchObject({ status: 201 });
    const pin = (await sessionMetadata(w.projectId))[SESSION_CONFIG_VERSION_KEY];
    expect(pin).toBe(V(1));
    const env = await buildSessionSandboxEnvVars({
      accountId: row.accountId, projectId: w.projectId, sessionId: await sessionIdOf(w.projectId), userId: crypto.randomUUID(),
      repoUrl: row.repoUrl, baseRef: row.defaultBranch, agentName: 'worker',
      defaultBranch: row.defaultBranch, manifestPath: row.manifestPath, projectMetadata: row.metadata, configPin: pin as string,
    });
    expect(JSON.stringify(env)).toContain('vol-only');
  });

  test('a caller cannot write the pin: POST and PATCH with metadata.config_version answer 400, the stored pin is unchanged', async () => {
    const refused = await createIn(await workspace('on'), { [SESSION_CONFIG_VERSION_KEY]: V(9) });
    expect({ status: refused.res.status, body: refused.body }).toMatchObject({ status: 400, body: { error: `metadata key is server-managed: ${SESSION_CONFIG_VERSION_KEY}` } });
    const { w, token } = await createIn(await workspace('on'));
    const sessionId = await sessionIdOf(w.projectId);
    for (const value of [V(9), null]) {
      const res = await app.request(`/v1/projects/${w.projectId}/sessions/${sessionId}`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ metadata: { [SESSION_CONFIG_VERSION_KEY]: value } }),
      });
      expect(res.status).toBe(400);
    }
    expect((await sessionMetadata(w.projectId))[SESSION_CONFIG_VERSION_KEY]).toBe(V(1));
  });

  test('a roster read past the read deadline: 503 config_read_timeout, no session', async () => {
    const w = await workspace('on');
    const expiries: Array<() => void> = [];
    setConfigReadDeadlineTimer(() => {
      let expire!: () => void;
      const expired = new Promise<void>((resolve) => (expire = resolve));
      expiries.push(expire);
      return { expired, cancel: () => {} };
    });
    const held = fake.gate();
    try {
      const outcome = createIn(w);
      for (let i = 0; i < 500 && held.pending() === 0; i++) await new Promise((r) => setTimeout(r, 0));
      expect(held.pending()).toBeGreaterThan(0);
      for (const expire of expiries) expire();
      const { res, body } = await outcome;
      expect({ status: res.status, body }).toMatchObject({ status: 503, body: { code: 'config_read_timeout' } });
    } finally {
      held.release();
      setConfigReadDeadlineTimer();
    }
    expect(await db.select().from(projectSessions).where(eq(projectSessions.projectId, w.projectId))).toHaveLength(0);
  });
});

describe('no manifest on the volume: every reader refuses with the flag on, reads git with it off', () => {
  /** A workspace whose config volume head holds no kortix.yaml; git holds `manifest('git')`. */
  const empty = (flag: 'on' | 'off') => workspace(flag, { 'README.md': '# synthetic\n' });

  /** The error `work` threw, or null when it answered. */
  const thrown = (work: () => Promise<unknown>) => work().then(() => null, (err: unknown) => err as Error);
  /** `err` is `ConfigVolumeNoManifestError`, or an error whose `cause` chain holds one. */
  const noManifest = (err: unknown): boolean =>
    err instanceof ConfigVolumeNoManifestError || (err instanceof Error && err.cause !== undefined && noManifest(err.cause));

  test('connector token grant: flag on, no grant read from it (a stored grant is kept, none fails closed); flag off is git\'s grant', async () => {
    const stored = { agent: 'worker', connectors: ['old-conn'], permissions: [] as string[] };
    const read = (projectId: string, storedGrant: typeof stored | null) =>
      reconcileStoredSessionAgentGrant({ projectId, sessionId: crypto.randomUUID(), storedGrant });
    const on = await empty('on');
    // An unreadable manifest's rule: the last-known-good grant, never the blank manifest's.
    expect(await read(on.projectId, stored)).toEqual(stored);
    expect(noManifest(await thrown(() => read(on.projectId, null)))).toBe(true);
    const off = await empty('off');
    expect((await read(off.projectId, stored))?.connectors).toEqual(['git-conn']);
  });

  test('prompt env push and secret grant: flag on refuses (no secret, no grant written); flag off is git\'s', async () => {
    const on = await empty('on');
    const onSession = await seedSession(on.seeded, crypto.randomUUID());
    expect(noManifest(await thrown(async () => (await loadSessionSecretContext(on.projectId, onSession, null)).grantEnv()))).toBe(true);
    expect(noManifest(await thrown(() => remintGrantForAgentSwitch({ projectId: on.projectId, sessionId: onSession, sessionAgent: 'worker', requestedAgent: null })))).toBe(true);
    const off = await empty('off');
    const offSession = await seedSession(off.seeded, crypto.randomUUID());
    expect(await (await loadSessionSecretContext(off.projectId, offSession, null)).grantEnv()).toEqual(['GIT_KEY']);
  });

  test('agent switch: flag on, no agent is launchable; flag off, git\'s agents are', async () => {
    const on = await empty('on');
    expect(await agentLaunchableInProject(on.projectId, 'worker')).toBe(false);
    const off = await empty('off');
    expect(await agentLaunchableInProject(off.projectId, 'worker')).toBe(true);
  });

  test('session create: flag on answers 409 config_volume_no_manifest and writes no session; flag off creates it from git', async () => {
    const on = await createIn(await empty('on'));
    expect({ status: on.res.status, body: on.body }).toMatchObject({ status: 409, body: { code: 'config_volume_no_manifest' } });
    expect(await db.select().from(projectSessions).where(eq(projectSessions.projectId, on.w.projectId))).toHaveLength(0);
    const off = await createIn(await empty('off'));
    expect(off.res.status).toBe(201);
  });

  test('a failed volume read is reported as a read failure, never as a missing manifest', async () => {
    const w = await workspace('on');
    const row = await rowOf(w.projectId);
    // Every manifest read fails: the lenient read answers null, the strict one throws the store's error.
    fake.inject(/kortix\.yaml/, 500, 'internal', 10);
    try {
      const err = await thrown(() => readAccessManifest(row));
      expect(err).not.toBeNull();
      expect(noManifest(err)).toBe(false);
    } finally {
      fake.clearFaults();
    }
  });

  test('webhook: flag on, no webhook exists; flag off, git\'s webhook does', async () => {
    const on = await empty('on');
    expect(await rejectReason(on.projectId, 'git-hook')).toBe('trigger_not_found');
    expect(await rejectReason(on.projectId, 'vol-hook')).toBe('trigger_not_found');
    const off = await empty('off');
    expect(await rejectReason(off.projectId, 'git-hook')).not.toBe('trigger_not_found');
  });
});
