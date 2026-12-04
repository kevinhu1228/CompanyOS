/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`,
 * git from local bare repositories): a workspace that git serves reads its
 * connector rules as before the config volume. Config Volume Plan P3.7
 * follow-up 3.
 *
 * Every reader of the rules reads `kortix.yaml` from the store that serves it
 * (`readRulesManifest`, connectors/manifest-policies.ts). Git serves it when
 * the flag `config_volume` is off, and when the flag is on and the workspace
 * has no config volume head. There a read that failed answers what it
 * answered before the config volume:
 * - git cannot read the repository, or its default branch has no commit:
 *   the git read answers no file, so the readers read the blank manifest
 *   (no connector, no rule, its one agent), never `409 git_ref_not_found`;
 * - the git credential cannot be resolved: each reader's answer for no
 *   manifest (no connector, an empty rule list, `allow_all`, no matrix).
 * A workspace that its config volume serves never reads a failed read as
 * "no rule": integration-config-volume-policy-outage.test.ts.
 *
 * These answers are the behavior from before the plan, kept by the flag rule
 * (flag off: nothing changes). They are not a security property: a later
 * task may change them on purpose.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { rmSync } from 'node:fs';
import type { Mode, Workspace } from './helpers/config-volume-readers';

const { readerFixtures } = await import('./helpers/config-volume-readers');
const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { git } = await import('./helpers/config-volume-write-refusal');
const { and, eq, sql } = await import('drizzle-orm');
const { connectorConnections, connectors } = await import('@kortix/db');
const { db } = await import('../shared/db');
const gitAuth = await import('../projects/lib/git');
const { kortixAgentMcpUrl } = await import('../connectors/kortix-agent/host');
const { provisionAgentVaults } = await import('../connectors/kortix-agent/provision');

const fake = fakePlatinum();
const fx = readerFixtures(fake, 'kortix-cv-rules-flag-off-');

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-config-volume-rules-flag-off');
  fx.install();
});
afterAll(() => fx.remove());

interface Answer {
  status: number;
  body: unknown;
}

const NO_CONNECTOR = { error: 'connector not found' };
const NO_CONNECTOR_CODED = { error: 'connector not found', code: 'connector_not_found' };
/** `GET /policies` of a workspace with no rule. */
const NO_RULES = { policies: [], defaultMode: 'allow_all', errors: [], connectorRules: [] };
/** The rules matrix of the blank manifest: no connector, and its one agent. */
const BLANK_MATRIX = { connectors: [], agents: [{ agent: 'worker', cells: {} }] };

/**
 * Each route that reads the rules, and what it answered before the config
 * volume when the git read answers no file (`blank`: the blank manifest) and
 * when the git credential cannot be resolved (`noCredential`). `gitside-api`
 * is the connector the workspace's `kortix.yaml` declares; no connector row
 * exists.
 */
const ROUTES: Array<{ name: string; path: (w: Workspace) => string; blank: Answer; noCredential: Answer }> = [
  {
    name: 'GET /connectors/:slug/config',
    path: (w) => `/v1/connectors/projects/${w.projectId}/connectors/gitside-api/config`,
    blank: { status: 404, body: NO_CONNECTOR },
    noCredential: { status: 404, body: NO_CONNECTOR },
  },
  {
    name: 'GET /connectors/:slug/policies',
    path: (w) => `/v1/connectors/projects/${w.projectId}/connectors/gitside-api/policies`,
    blank: { status: 404, body: NO_CONNECTOR },
    noCredential: { status: 200, body: { policies: [], effective: [], project_policies: [], default_mode: 'allow_all' } },
  },
  {
    name: 'GET /connectors/:slug/policies?policy_set=strict',
    path: (w) => `/v1/connectors/projects/${w.projectId}/connectors/gitside-api/policies?policy_set=strict`,
    blank: { status: 404, body: NO_CONNECTOR },
    noCredential: { status: 404, body: { error: 'connector "gitside-api" has no policy set "strict"', code: 'policy_set_not_found' } },
  },
  {
    name: 'GET /connectors/:slug/policy-sets',
    path: (w) => `/v1/connectors/projects/${w.projectId}/connectors/gitside-api/policy-sets`,
    blank: { status: 404, body: NO_CONNECTOR_CODED },
    noCredential: { status: 404, body: NO_CONNECTOR_CODED },
  },
  {
    name: 'GET /connectors/:slug/agents',
    path: (w) => `/v1/connectors/projects/${w.projectId}/connectors/gitside-api/agents`,
    blank: { status: 404, body: NO_CONNECTOR_CODED },
    noCredential: { status: 404, body: NO_CONNECTOR_CODED },
  },
  {
    name: 'GET /policies',
    path: (w) => `/v1/connectors/projects/${w.projectId}/policies`,
    blank: { status: 200, body: NO_RULES },
    noCredential: { status: 200, body: NO_RULES },
  },
  {
    name: 'GET /rules-matrix',
    path: (w) => `/v1/connectors/projects/${w.projectId}/rules-matrix`,
    blank: { status: 200, body: BLANK_MATRIX },
    noCredential: { status: 404, body: { error: 'project not found' } },
  },
];

/** Status and parsed body of `GET path` as `w`'s owner. */
async function read(w: Workspace, path: string): Promise<Answer> {
  const got = await fx.request(w, 'GET', path);
  let body: unknown;
  try {
    body = JSON.parse(got.text);
  } catch {
    body = got.text;
  }
  return { status: got.status, body };
}

/** A workspace in `mode` with its own repository, which git can no longer read. */
async function withRepositoryGone(mode: Mode): Promise<Workspace> {
  const w = await fx.workspace(mode, { ownRepo: true });
  rmSync(w.bare, { recursive: true, force: true });
  return w;
}

/** A flag-off workspace whose repository is empty: its default branch has no commit. */
async function withEmptyRepository(): Promise<Workspace> {
  const w = await withRepositoryGone('off');
  git(fx.root, 'init', '-q', '--bare', '--initial-branch=main', w.bare);
  return w;
}

/** `run()` with the git credential lookup failing. */
async function withoutGitCredential<T>(run: () => Promise<T>): Promise<T> {
  const lookup = spyOn(gitAuth, 'withProjectGitAuth').mockRejectedValue(new Error('synthetic: the git credential lookup failed'));
  try {
    return await run();
  } finally {
    lookup.mockRestore();
  }
}

describe('flag off: a repository git cannot read', () => {
  for (const route of ROUTES) {
    test(`flag off: ${route.name} answers as before the config volume`, async () => {
      const w = await withRepositoryGone('off');
      expect(await read(w, route.path(w))).toEqual(route.blank);
    });
  }
});

describe('flag off: an empty repository', () => {
  for (const route of ROUTES) {
    test(`flag off: ${route.name} answers as before the config volume, never 409 git_ref_not_found`, async () => {
      const w = await withEmptyRepository();
      expect(await read(w, route.path(w))).toEqual(route.blank);
    });
  }
});

describe('flag off: a git credential that cannot be resolved', () => {
  for (const route of ROUTES) {
    test(`flag off: ${route.name} answers as before the config volume`, async () => {
      const w = await fx.workspace('off');
      expect(await withoutGitCredential(() => read(w, route.path(w)))).toEqual(route.noCredential);
    });
  }
});

describe('flag on with no config volume head: git serves the read', () => {
  for (const route of ROUTES) {
    test(`no config volume head: ${route.name} over a repository git cannot read answers as before the config volume`, async () => {
      const w = await withRepositoryGone('nohead');
      expect(await read(w, route.path(w))).toEqual(route.blank);
    });
  }
});

describe('flag off: the agent vaults of Kortix Vault', () => {
  test('flag off: provisionAgentVaults over a repository git cannot read provisions the agents it did before the config volume', async () => {
    const w = await withRepositoryGone('off');
    const [row] = await db
      .insert(connectors)
      .values({ accountId: w.accountId, projectId: w.projectId, slug: 'kortix-vault', name: 'Kortix Vault', providerType: 'mcp', config: { url: kortixAgentMcpUrl('vault'), transport: 'http' } })
      .returning({ connectorId: connectors.connectorId });
    await provisionAgentVaults(w.projectId, w.accountId);
    const vaults = await db
      .select({ label: connectorConnections.label })
      .from(connectorConnections)
      .where(and(eq(connectorConnections.connectorId, row!.connectorId), sql`${connectorConnections.metadata} ? 'vault_agent_service_account'`));
    // Before the config volume, a git read that failed read as the blank manifest, whose one agent is `worker`.
    expect(vaults.map((vault) => vault.label)).toEqual(['worker']);
  });
});
