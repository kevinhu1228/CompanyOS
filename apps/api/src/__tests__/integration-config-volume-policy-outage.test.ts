/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`,
 * git from local bare repositories): a read of the connector rules never
 * turns a failed read of `kortix.yaml` into "no rule". Config Volume Plan
 * P3.7 follow-up 2.
 *
 * - A request reads the rules for the editor and the CLI: a failed read answers
 *   an error (a config volume outage: `503 config_volume_unavailable`,
 *   `Retry-After: 10`), never an empty rule list and `allow_all`. An editor
 *   that saved what such an answer showed would remove every rule.
 * - A `kortix.yaml` that does not parse answers `409 manifest_invalid`, never
 *   "no rule".
 * - A workspace git serves reads as before the config volume:
 *   integration-config-volume-rules-flag-off.test.ts.
 * - A workspace with no `kortix.yaml` has no rule, as before.
 * - The background reader (`provisionAgentVaults`, the agent vaults of Kortix
 *   Vault) refuses on a failed read: no vault, and one warn line with the
 *   project id and the reason.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import type { Workspace } from './helpers/config-volume-readers';

const { readerFixtures } = await import('./helpers/config-volume-readers');
const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { git } = await import('./helpers/config-volume-write-refusal');
const { and, eq, sql } = await import('drizzle-orm');
const { connectorConnections, connectors } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { logger } = await import('../lib/logger');
const { kortixAgentMcpUrl } = await import('../connectors/kortix-agent/host');
const { provisionAgentVaults } = await import('../connectors/kortix-agent/provision');

const fake = fakePlatinum();
const fx = readerFixtures(fake, 'kortix-cv-policy-outage-');
const sleep = spyOn(Bun, 'sleep').mockResolvedValue(undefined);

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-config-volume-policy-outage');
  fx.install();
});
afterEach(() => fake.clearFaults());
afterAll(() => {
  sleep.mockRestore();
  fx.remove();
});

/** The routes that read the rules from `kortix.yaml`: the connector `volside-api` and the workspace's rules. */
const RULE_READS: Array<[string, (w: Workspace) => string]> = [
  ['GET /connectors/:slug/config', (w) => `/v1/connectors/projects/${w.projectId}/connectors/${w.side}-api/config`],
  ['GET /connectors/:slug/policies', (w) => `/v1/connectors/projects/${w.projectId}/connectors/${w.side}-api/policies`],
  ['GET /connectors/:slug/policy-sets', (w) => `/v1/connectors/projects/${w.projectId}/connectors/${w.side}-api/policy-sets`],
  ['GET /connectors/:slug/agents', (w) => `/v1/connectors/projects/${w.projectId}/connectors/${w.side}-api/agents`],
  ['GET /policies', (w) => `/v1/connectors/projects/${w.projectId}/policies`],
  ['GET /rules-matrix', (w) => `/v1/connectors/projects/${w.projectId}/rules-matrix`],
];

/** Status, `Retry-After` and the parsed body of an answer. */
async function read(w: Workspace, path: string) {
  const got = await fx.request(w, 'GET', path);
  const body = (() => {
    try {
      return JSON.parse(got.text) as Record<string, unknown>;
    } catch {
      return {};
    }
  })();
  return { status: got.status, retryAfter: got.headers.get('Retry-After'), body };
}

/** The workspace's rules when it has none: the answer of a `kortix.yaml` that declares none, or no `kortix.yaml`. */
const NO_RULES = { policies: [], defaultMode: 'allow_all', errors: [], connectorRules: [] };

describe('a rule read during a config volume outage', () => {
  for (const [name, path] of RULE_READS) {
    test(`${name}: 503 config_volume_unavailable, never "no rule"`, async () => {
      const w = await fx.workspace('on');
      fake.inject(/./, 503, 'unavailable', Number.MAX_SAFE_INTEGER);
      const got = await read(w, path(w));
      expect({ status: got.status, retryAfter: got.retryAfter, code: got.body.code }).toEqual({ status: 503, retryAfter: '10', code: 'config_volume_unavailable' });
    });
  }
});

describe('no kortix.yaml is still no rule', () => {
  test('on the config volume: GET /policies answers no rule', async () => {
    const w = await fx.workspace('on');
    (await fx.volumeFiles(w)).delete('kortix.yaml');
    expect(await read(w, `/v1/connectors/projects/${w.projectId}/policies`)).toMatchObject({ status: 200, body: NO_RULES });
  });

  test('on git: GET /policies answers no rule', async () => {
    const w = await fx.workspace('off', { ownRepo: true });
    const work = mkdtempSync(join(fx.root, 'drop-manifest-'));
    git(fx.root, 'clone', '-q', w.bare, work);
    git(work, 'rm', '-q', 'kortix.yaml');
    git(work, 'commit', '-q', '-m', 'drop kortix.yaml');
    git(work, 'push', '-q', 'origin', 'main');
    expect(await read(w, `/v1/connectors/projects/${w.projectId}/policies`)).toMatchObject({ status: 200, body: NO_RULES });
  });
});

describe('a kortix.yaml that does not parse is not "no rule"', () => {
  for (const [name, path] of RULE_READS) {
    test(`${name}: 409 manifest_invalid, never "no rule"`, async () => {
      const w = await fx.workspace('on');
      (await fx.volumeFiles(w)).set('kortix.yaml', 'agents: [unclosed\n');
      const got = await read(w, path(w));
      expect({ status: got.status, code: got.body.code, defaultMode: got.body.defaultMode }).toEqual({ status: 409, code: 'manifest_invalid', defaultMode: undefined });
    });
  }
});

describe('the background reader refuses on a failed read', () => {
  /** The workspace's Kortix Vault connector, as an install leaves it. */
  async function vaultOf(w: Workspace): Promise<string> {
    const [row] = await db
      .insert(connectors)
      .values({ accountId: w.accountId, projectId: w.projectId, slug: 'kortix-vault', name: 'Kortix Vault', providerType: 'mcp', config: { url: kortixAgentMcpUrl('vault'), transport: 'http' } })
      .returning({ connectorId: connectors.connectorId });
    return row!.connectorId;
  }
  /** The agent vaults of `connectorId`: accounts made for an agent's service account. */
  const agentVaults = async (connectorId: string) =>
    (
      await db
        .select({ id: connectorConnections.connectionId })
        .from(connectorConnections)
        .where(and(eq(connectorConnections.connectorId, connectorId), sql`${connectorConnections.metadata} ? 'vault_agent_service_account'`))
    ).length;

  test('provisionAgentVaults: no agent vault and one warn line during an outage; one vault per declared agent after it', async () => {
    const w = await fx.workspace('on');
    const vault = await vaultOf(w);
    const warn = spyOn(logger, 'warn');
    try {
      fake.inject(/./, 503, 'unavailable', Number.MAX_SAFE_INTEGER);
      await provisionAgentVaults(w.projectId, w.accountId);
      expect(await agentVaults(vault)).toBe(0);
      const lines = warn.mock.calls.filter(([message]) => String(message).startsWith('[kortix-vault]'));
      expect(lines.map(([message, context]) => [message, context])).toEqual([
        ['[kortix-vault] agent vaults not provisioned: kortix.yaml could not be read', { projectId: w.projectId, reason: 'ConfigVolumeUnavailableError' }],
      ]);
    } finally {
      warn.mockRestore();
    }
    fake.clearFaults();
    await provisionAgentVaults(w.projectId, w.accountId);
    expect(await agentVaults(vault)).toBe(1);
  });
});
