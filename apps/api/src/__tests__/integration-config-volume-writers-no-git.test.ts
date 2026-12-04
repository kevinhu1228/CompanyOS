/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`,
 * git from local bare repositories): a workspace served from its config
 * volume whose repository is disconnected (the GitHub App uninstalled, as the
 * stored git health records it, so every git credential resolve throws
 * `RepositoryDisconnectedError` without a call to GitHub) saves each change
 * on the volume and resolves no git credential (Config Volume Plan P4.2):
 *
 * - connector create with no `auth` (the web's app connect sends none) and
 *   the auth-discovery read;
 * - the connector sync that follows a save: no `(git-auth)` entry in
 *   `sync.errors`;
 * - an agent `environment` that names a sandbox template made in the
 *   dashboard (the template check still refuses an unknown name);
 * - the connector secret binding.
 *
 * With the flag off, these writers resolve the git credential first, as
 * before; the flows cover them (tests/spec/end-to-end.md).
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { MANIFEST, call, writeRefusalFixtures } = await import('./helpers/config-volume-write-refusal');
const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { createLocalGitUpstream } = await import('./helpers/local-git-upstream');
const { eq } = await import('drizzle-orm');
const { connectors, projectGitConnections, projectSecrets, sandboxTemplates } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { projectsView } = await import('../workspaces/rows');
const { encryptProjectSecret } = await import('../projects/secrets');
const { withProjectGitAuth } = await import('../projects/lib/git');
const { RepositoryDisconnectedError } = await import('../shared/repository-health');

const fake = fakePlatinum();
const cache = createLocalGitUpstream('config-volume-writers-no-git');
const { tipOf, workspace, remove } = writeRefusalFixtures(fake, { prefix: 'kortix-cv-writers-no-git-' });
const previousLocalDev = process.env.KORTIX_LOCAL_DEV;
// The save retries wait 0.5 s and 1 s: a fake clock, no real sleep.
const sleep = spyOn(Bun, 'sleep').mockImplementation(async () => undefined);

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-config-volume-writers-no-git');
  fake.install();
  process.env.KORTIX_LOCAL_DEV = '1';
});
afterEach(() => {
  fake.clearFaults();
});
afterAll(() => {
  if (previousLocalDev === undefined) delete process.env.KORTIX_LOCAL_DEV;
  else process.env.KORTIX_LOCAL_DEV = previousLocalDev;
  sleep.mockRestore();
  fake.uninstall();
  cache.remove();
  remove();
});

const volumeOf = (w: Workspace) => fake.volumes.get(`vol_${w.label.replace(/[^a-z0-9]/g, '')}`)!;
const headOf = (w: Workspace) => [...volumeOf(w).keys()].at(-1)!;
const yamlAtHead = (w: Workspace) => {
  const content = volumeOf(w).get(headOf(w))!.get('kortix.yaml')!;
  return typeof content === 'string' ? content : new TextDecoder().decode(content);
};

/** The fixture's manifest, its connector with a bearer credential (the secret binding needs one). */
const SERVED_MANIFEST = MANIFEST.replace('    url: http://127.0.0.1:9/mcp\n', '    url: http://127.0.0.1:9/mcp\n    auth:\n      type: bearer\n');
const REPOSITORY = 'https://github.com/synthetic-owner/synthetic-repo.git';

/**
 * A workspace served from its config volume (`SERVED_MANIFEST`), its
 * repository a BYO GitHub App repository whose App was uninstalled a moment
 * ago: inside the probe interval, every git credential resolve answers from
 * the stored state and throws `RepositoryDisconnectedError`. Also the
 * connector row and the connector secret `SIDE_BROKER` the secret binding
 * names.
 */
async function servedDisconnected(): Promise<Workspace> {
  const w = await workspace('on', { volume: { 'kortix.yaml': SERVED_MANIFEST } });
  await db.insert(projectGitConnections).values({
    accountId: w.accountId,
    projectId: w.projectId,
    provider: 'github',
    repoUrl: REPOSITORY,
    upstreamUrl: REPOSITORY,
    managed: false,
    repoOwner: 'synthetic-owner',
    repoName: 'synthetic-repo',
    authMethod: 'github_app',
    installationId: '7001',
    status: 'error',
    lastErrorCode: 'app_uninstalled',
    lastErrorMessage: 'synthetic: the GitHub App was uninstalled',
    lastValidatedAt: new Date(),
  });
  await db.insert(connectors).values({
    accountId: w.accountId,
    projectId: w.projectId,
    slug: 'side-conn',
    name: 'side-conn',
    providerType: 'mcp',
    config: { url: 'http://127.0.0.1:9/mcp', auth: { type: 'bearer' } },
  });
  await db.insert(projectSecrets).values({
    projectId: w.projectId,
    identifier: 'SIDE_BROKER',
    name: 'SIDE_BROKER',
    valueEnc: encryptProjectSecret(w.projectId, 'synthetic-value'),
    strategy: 'broker',
    consumer: 'connector',
    createdBy: w.owner,
  });
  // The precondition every test here stands on: a git credential resolve fails.
  const [row] = await db.select().from(projectsView).where(eq(projectsView.projectId, w.projectId));
  await expect(withProjectGitAuth(row!)).rejects.toBeInstanceOf(RepositoryDisconnectedError);
  return w;
}

describe('a served workspace whose repository is disconnected: saved on the volume, no git credential resolved', () => {
  test('connector create with no auth (the web\'s app connect): 200, the connector saved on the volume, git unchanged', async () => {
    const w = await servedDisconnected();
    const gitBefore = tipOf(w.bare);
    const base = headOf(w);
    const r = await call(w, 'POST', `/v1/connectors/projects/${w.projectId}/connectors`, {
      slug: 'side-mail',
      name: 'Side Mail',
      provider: 'composio',
      app: 'gmail',
      account: 'default',
      create_only: true,
    });
    if (r.status !== 200) throw new Error(`connector create: ${r.status} ${JSON.stringify(r.body)}`);
    expect(headOf(w)).not.toBe(base);
    expect(yamlAtHead(w)).toMatch(/- slug: side-mail\n(.*\n)*? {4}provider: composio/);
    expect(tipOf(w.bare)).toBe(gitBefore);
  });

  test('the auth-discovery read: 200 with the discovery', async () => {
    const w = await servedDisconnected();
    const r = await call(w, 'POST', `/v1/connectors/projects/${w.projectId}/connectors/auth-discovery`, { slug: 'side-mail', provider: 'composio', app: 'gmail' });
    expect(r).toMatchObject({ status: 200, body: { status: 'none', recommended: null, candidates: [] } });
  });

  test('the connector sync after a save: no (git-auth) entry in sync.errors', async () => {
    const w = await servedDisconnected();
    const r = await call(w, 'POST', `/v1/connectors/projects/${w.projectId}/connectors`, { slug: 'side-two', provider: 'mcp', url: 'http://127.0.0.1:9/two', auth: { type: 'none' } });
    expect(r.status).toBe(200);
    const errors = ((r.body.sync as { errors?: Array<{ slug: string }> } | undefined)?.errors ?? []).map((e) => e.slug);
    expect(errors).not.toContain('(git-auth)');
    expect(yamlAtHead(w)).toContain('slug: side-two');
  });

  test('an agent environment that names a dashboard sandbox template: 200, saved on the volume; an unknown name: 400 invalid_config', async () => {
    const w = await servedDisconnected();
    await db.insert(sandboxTemplates).values({ projectId: w.projectId, slug: 'side-template', name: 'Side template', isShared: false, source: 'ui', image: 'python:3.12-slim' });
    const read = await call(w, 'GET', `/v1/projects/${w.projectId}/agents/worker/config`);
    expect(read.status).toBe(200);
    const block = read.body.block as Record<string, unknown>;
    const base = headOf(w);
    const unknown = await call(w, 'PUT', `/v1/projects/${w.projectId}/agents/worker/config`, { ...block, environment: 'no-such-template' });
    expect(unknown).toMatchObject({ status: 400, body: { code: 'invalid_config' } });
    expect(headOf(w)).toBe(base);
    const r = await call(w, 'PUT', `/v1/projects/${w.projectId}/agents/worker/config`, { ...block, environment: 'side-template' });
    if (r.status !== 200) throw new Error(`agent config: ${r.status} ${JSON.stringify(r.body)}`);
    expect(headOf(w)).not.toBe(base);
    expect(yamlAtHead(w)).toContain('environment: side-template');
  });

  test('the connector secret binding: 200, auth.secret saved on the volume, git unchanged', async () => {
    const w = await servedDisconnected();
    const gitBefore = tipOf(w.bare);
    const r = await call(w, 'PUT', `/v1/connectors/projects/${w.projectId}/connectors/side-conn/secret-binding`, { secret_identifier: 'SIDE_BROKER' });
    if (r.status !== 200) throw new Error(`secret binding: ${r.status} ${JSON.stringify(r.body)}`);
    expect(yamlAtHead(w)).toContain('secret: SIDE_BROKER');
    expect(tipOf(w.bare)).toBe(gitBefore);
  });
});
