/**
 * Integration test (real Postgres, Platinum faked at `fetch`, git from a local
 * bare repository): the config readers of Config Volume Plan P3.7 that no
 * route answers from read the config volume of a workspace served from it,
 * and git otherwise. The Slack agent picker, the goal agent (from the saved
 * summary, and from the store before a summary exists), the skill
 * descriptions with no reader passed, the sandbox templates and their
 * Dockerfile, the release agent roster, the App grants, and the connector
 * specs. A template sync whose manifest read fails keeps the workspace's
 * default sandbox.
 *
 * Git-only: the skill writes. A served workspace refuses them (409
 * `served_from_config_volume`) before any read; with the flag off they commit
 * to git.
 *
 * The fixtures are `helpers/config-volume-readers.ts`. The flag-on cases run
 * first, before any git read, so each one proves that the API started no git
 * process at all (`KORTIX_GIT_TRACE`).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

const { V1, readerFixtures, sideOf } = await import('./helpers/config-volume-readers');
const { SERVED } = await import('./helpers/config-volume-write-refusal');
const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { eq } = await import('drizzle-orm');
const { connectors, projects } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { withProjectGitAuth } = await import('../projects/lib/git');
const { loadProjectAgentGovernance } = await import('../channels/slack/selection');
const { goalAgentConfig } = await import('../projects/goals/service');
const { readConfigSummary } = await import('../projects/config-summary/service');
const { readProjectSkillDescriptions } = await import('../projects/git/config');
const { listTemplatesForProject, resolveUserDockerfile } = await import('../snapshots/templates');
const { loadAgentRosterAtCommit } = await import('../config-releases/agent-roster');
const { readAgentsGrantingApp } = await import('../apps/agent-grants');
const { discoverConnectorAuthFromSource, resolveCatalog, syncProjectConnectors } = await import('../connectors/sync');
type Workspace = Awaited<ReturnType<ReturnType<typeof readerFixtures>['workspace']>>;
type CatalogSpec = Parameters<typeof resolveCatalog>[1];

const fake = fakePlatinum();
const fx = readerFixtures(fake, 'kortix-cv-reader-jobs-');

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-config-volume-reader-jobs');
  fx.install();
});
afterAll(() => fx.remove());

/** Each reader, as the text of what it answered for `w`. `version` is the config version it read: the volume head or the git tip. */
const READERS: Array<[string, (w: Workspace, version: string) => Promise<unknown>]> = [
  ['Slack agent picker: loadProjectAgentGovernance', (w) => loadProjectAgentGovernance(w.projectId)],
  ['goal agent: goalAgentConfig', async (w) => goalAgentConfig(await fx.rowOf(w))],
  // The key names no store: only the description read from the store can.
  ['skill descriptions, no reader passed: readProjectSkillDescriptions', async (w) => readProjectSkillDescriptions(await fx.rowOf(w), { a: `skills/${w.side}-skill` })],
  [
    'sandbox templates and the Dockerfile: listTemplatesForProject, resolveUserDockerfile',
    async (w, version) => {
      const project = await withProjectGitAuth(await fx.rowOf(w));
      const template = (await listTemplatesForProject(project, { forceTomlSync: true })).find((t) => t.dockerfilePath);
      const built = await resolveUserDockerfile(project, template!);
      expect(built.commit).toBe(version);
      return { slug: template!.slug, built };
    },
  ],
  ['release agent roster at the version: loadAgentRosterAtCommit', async (w, version) => loadAgentRosterAtCommit(await withProjectGitAuth(await fx.rowOf(w)), version)],
  ['App grants: readAgentsGrantingApp', async (w) => readAgentsGrantingApp(await fx.rowOf(w), 'synthetic-app')],
  [
    'connector specs: resolveCatalog (openapi, http), discoverConnectorAuthFromSource',
    async (w) => {
      const project = await withProjectGitAuth(await fx.rowOf(w));
      const spec = (provider: string, path: string) => ({ slug: `catalog-${provider}`, provider, spec: path }) as unknown as CatalogSpec;
      const openapi = await resolveCatalog(project, spec('openapi', `specs/${w.side}.yaml`));
      const http = await resolveCatalog(project, spec('http', `specs/${w.side}-routes.yaml`));
      const auth = await discoverConnectorAuthFromSource(project, { provider: 'openapi', spec: `specs/${w.side}.yaml` });
      expect(openapi.actions.length * http.actions.length * auth.candidates.length).toBeGreaterThan(0);
      return { openapi: openapi.actions.map((a) => a.name), http: http.actions.map((a) => a.name), auth: auth.candidates };
    },
  ],
  [
    'connector sync: the manifest syncProjectConnectors reads',
    async (w) => {
      const result = await syncProjectConnectors(w.projectId, w.accountId);
      expect(result.errors).toEqual([]);
      return db.select({ slug: connectors.slug }).from(connectors).where(eq(connectors.projectId, w.projectId));
    },
  ],
];

describe('flag on and a volume head: the volume, and no git process', () => {
  let w: Workspace;
  beforeAll(async () => {
    w = await fx.workspace('on');
  });

  for (const [name, read] of READERS) {
    test(name, async () => {
      const got = await fx.measured(() => read(w, V1));
      expect(sideOf(JSON.stringify(got.value))).toBe('volside');
      expect(fx.gitCalls()).toBe(0);
    });
  }

  test('goal agent of a new workspace, before its summary is saved: goalAgentConfig reads the volume head', async () => {
    const fresh = await fx.workspace('on');
    const row = await fx.rowOf(fresh);
    expect(await readConfigSummary(fresh.projectId, row.defaultBranch)).toBeNull();
    const got = await fx.measured(() => goalAgentConfig(row));
    expect(sideOf(JSON.stringify(got.value))).toBe('volside');
    expect(fx.gitCalls()).toBe(0);
  });

  test('sandbox templates: a manifest read that fails keeps the default sandbox; a manifest read that names none clears it', async () => {
    const fresh = await fx.workspace('on');
    const metadata = ((await fx.rowOf(fresh)).metadata ?? {}) as Record<string, unknown>;
    await db.update(projects).set({ metadata: { ...metadata, default_sandbox_slug: `${fresh.side}-env` } }).where(eq(projects.projectId, fresh.projectId));
    const defaultSandbox = async () => ((await fx.rowOf(fresh)).metadata as Record<string, unknown> | null)?.default_sandbox_slug ?? null;
    const project = await withProjectGitAuth(await fx.rowOf(fresh));
    // The provider fails every call: the manifest of the volume head cannot be read.
    fake.inject(/./, 500, 'internal', Number.MAX_SAFE_INTEGER);
    try {
      await listTemplatesForProject(project, { forceTomlSync: true });
    } finally {
      fake.clearFaults();
    }
    const afterFailedRead = await defaultSandbox();
    // Read: the volume's kortix.yaml names no `default_environment`.
    await listTemplatesForProject(project, { forceTomlSync: true });
    expect({ afterFailedRead, afterRead: await defaultSandbox() }).toEqual({ afterFailedRead: 'volside-env', afterRead: null });
    expect(fx.gitCalls()).toBe(0);
  });

  test(`git-only: adding or removing a skill answers 409 ${SERVED} before any read, and git is unchanged`, async () => {
    const tip = fx.tipOf(w.bare);
    const add = await fx.request(w, 'POST', `/v1/projects/${w.projectId}/skills`, { name: 'synthetic-added', description: 'Synthetic.' });
    const remove = await fx.request(w, 'POST', `/v1/projects/${w.projectId}/skills/remove`, { folder: 'skills/gitside-skill', confirm: true });
    for (const got of [add, remove]) {
      expect({ status: got.status, code: JSON.parse(got.text).code }).toEqual({ status: 409, code: SERVED });
    }
    expect(fx.gitCalls()).toBe(0);
    expect(fx.tipOf(w.bare)).toBe(tip);
  });
});

describe('flag off with a volume head, and flag on with none: git', () => {
  const workspaces: Workspace[] = [];
  beforeAll(async () => {
    workspaces.push(await fx.workspace('off'), await fx.workspace('nohead'));
  });

  for (const [name, read] of READERS) {
    test(name, async () => {
      for (const w of workspaces) {
        const got = await fx.measured(() => read(w, fx.tipOf(w.bare)));
        expect({ mode: w.mode, side: sideOf(JSON.stringify(got.value)) }).toEqual({ mode: w.mode, side: 'gitside' });
      }
    });
  }

  test('git-only: flag off, adding a skill commits it to git', async () => {
    const w = await fx.workspace('off', { ownRepo: true });
    const got = await fx.request(w, 'POST', `/v1/projects/${w.projectId}/skills`, { name: 'synthetic-added', description: 'Synthetic.' });
    expect(got.status).toBe(201);
    expect(got.git).toBeGreaterThan(0);
    expect(fx.fileAt(w.bare, 'skills/synthetic-added/SKILL.md')).toContain('synthetic-added');
  });
});
