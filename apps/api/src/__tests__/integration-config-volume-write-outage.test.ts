/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`):
 * a config write route reads the manifest before it writes. On a workspace
 * served from its config volume, an outage of that read answers as the read
 * routes answer it: `503` with `code: "config_volume_unavailable"` and
 * `Retry-After: 10`. It is never the `400 manifest_read` of a `kortix.yaml`
 * that does not parse: that one keeps its 400. Config Volume Plan P3.7
 * follow-up 2.
 *
 * A Platinum `400` on a config read route answers 400 too: Platinum refused
 * the request (its path rule), and a retry gets the same answer. It is no
 * outage.
 *
 * The outage: every Platinum call answers `503 unavailable` (the volume client
 * retries a read twice; the waits are skipped). Each case runs on its own
 * workspace, so no compiled manifest outlives a case. The fixtures are
 * `helpers/config-volume-readers.ts`.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import type { Workspace } from './helpers/config-volume-readers';

const { readerFixtures } = await import('./helpers/config-volume-readers');
const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { projectSecrets } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { encryptProjectSecret } = await import('../projects/secrets');

const fake = fakePlatinum();
const fx = readerFixtures(fake, 'kortix-cv-write-outage-');
const sleep = spyOn(Bun, 'sleep').mockResolvedValue(undefined);

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-config-volume-write-outage');
  fx.install();
});
afterEach(() => fake.clearFaults());
afterAll(() => {
  sleep.mockRestore();
  fx.remove();
});

/** A `kortix.yaml` that is not YAML. */
const BROKEN = 'agents: [unclosed\n';

/** The config write routes that read the manifest first: name, method, path and a body the route accepts. */
const WRITES: Array<[string, 'PUT' | 'POST', (w: Workspace) => string, unknown]> = [
  ['PUT /default-agent', 'PUT', (w) => `/v1/projects/${w.projectId}/default-agent`, { agent: 'volside-agent' }],
  ['PUT /agents/:name/config', 'PUT', (w) => `/v1/projects/${w.projectId}/agents/volside-agent/config`, { enabled: true }],
  ['PUT /agents/:name/scope', 'PUT', (w) => `/v1/projects/${w.projectId}/agents/volside-agent/scope`, { env: [] }],
  ['POST /secrets/:identifier/grant', 'POST', (w) => `/v1/projects/${w.projectId}/secrets/VOLSIDE_KEY/grant`, { agent: 'volside-agent' }],
  ['PUT /model-defaults (an agent pin)', 'PUT', (w) => `/v1/projects/${w.projectId}/model-defaults`, { scope: 'agent', agentName: 'volside-agent', model: 'synthetic-model' }],
  ['PUT /connectors/:slug/policies', 'PUT', (w) => `/v1/connectors/projects/${w.projectId}/connectors/volside-api/policies`, { policies: [] }],
];

/** A workspace served from its config volume, with the shared secret the grant route names. */
async function served(): Promise<Workspace> {
  const w = await fx.workspace('on');
  await db.insert(projectSecrets).values({
    projectId: w.projectId,
    identifier: 'VOLSIDE_KEY',
    name: 'VOLSIDE_KEY',
    valueEnc: encryptProjectSecret(w.projectId, 'synthetic-value'),
    strategy: 'runtime',
    consumer: 'sandbox',
    createdBy: w.userId,
  });
  return w;
}

/** Status, `Retry-After` and `code` of an answer. */
async function send(w: Workspace, method: string, path: string, body?: unknown) {
  const got = await fx.request(w, method, path, body);
  const parsed = (() => {
    try {
      return JSON.parse(got.text) as { code?: string; error?: string };
    } catch {
      return {};
    }
  })();
  return { status: got.status, retryAfter: got.headers.get('Retry-After'), code: parsed.code ?? null, error: parsed.error ?? null };
}

describe('a config write route during a config volume outage', () => {
  for (const [name, method, path, body] of WRITES) {
    test(`${name}: 503 config_volume_unavailable, Retry-After 10`, async () => {
      const w = await served();
      fake.inject(/./, 503, 'unavailable', Number.MAX_SAFE_INTEGER);
      expect(await send(w, method, path(w), body)).toMatchObject({ status: 503, retryAfter: '10', code: 'config_volume_unavailable' });
    });
  }
});

describe('a config write route over a kortix.yaml that does not parse', () => {
  for (const [name, method, path, body] of WRITES) {
    test(`${name}: still 400`, async () => {
      const w = await served();
      (await fx.volumeFiles(w)).set('kortix.yaml', BROKEN);
      const got = await send(w, method, path(w), body);
      // The connector routes answer the read failure with no code, as before.
      expect(got).toMatchObject(name.startsWith('PUT /connectors') ? { status: 400, retryAfter: null } : { status: 400, retryAfter: null, code: 'manifest_read' });
      expect(got.error).toBeTruthy();
    });
  }
});

describe('a Platinum 400 on a config read route', () => {
  // Platinum refuses every call of the cold read (its path rule): the manifest is never compiled.
  for (const route of ['capabilities', 'environments']) {
    test(`GET /${route}: 400 manifest_read, not an outage`, async () => {
      const w = await served();
      fake.inject(/./, 400, 'bad_request', Number.MAX_SAFE_INTEGER);
      expect(await send(w, 'GET', `/v1/projects/${w.projectId}/${route}`)).toMatchObject({ status: 400, retryAfter: null, code: 'manifest_read' });
    });
  }
});
