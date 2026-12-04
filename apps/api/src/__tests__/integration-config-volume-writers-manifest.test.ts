/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`,
 * git from local bare repositories): the manifest writers, which write
 * kortix.yaml through `commitManifest` (Config Volume Plan P4.2), save to the
 * config volume on a workspace served from it (flag `config_volume` on and a
 * volume head). Git is never written.
 *
 * - each writer through its route: the agent scope, a secret grant, the
 *   connector writers (create, delete, name, sensitive, credential mode,
 *   secret binding, policies, policy sets, project policies), the App
 *   writers (update, delete) and the project name;
 * - the retrying funnel (`mutateManifestWithRetry`) reads again on today's
 *   revision conflict and saves; a single-shot writer answers it as 409
 *   `{ error }`; a save whose outcome is not known is never sent again;
 * - a message longer than one config change takes is shortened, never
 *   refused;
 * - a write with no request (a channel connector sync) saves as Kortix,
 *   and is skipped on a closing workspace and when no owner is found.
 *
 * The writers that write their own files have their own file:
 * `integration-config-volume-writers-direct.test.ts`. With the flag off, the
 * flows cover each writer (tests/spec/end-to-end.md).
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { MANIFEST, call, writeRefusalFixtures } = await import('./helpers/config-volume-write-refusal');
const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { createLocalGitUpstream } = await import('./helpers/local-git-upstream');
const { and, eq, sql } = await import('drizzle-orm');
const { apps, configVersionPaths, connectors, projectSecrets } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { encryptProjectSecret } = await import('../projects/secrets');
const { clearAuthorizeCaches } = await import('../iam/authorize');
const { ensureChannelConnectorDeclared } = await import('../connectors/channel-manifest');
const { installKortixPayments, installKortixVault } = await import('../connectors/kortix-agent/provision');
const { kortixAgentMcpUrl } = await import('../connectors/kortix-agent/host');
const { CONFIG_CHANGE_MAX_MESSAGE_BYTES } = await import('@kortix/api-contract');
const { SHORTENED_MARKER } = await import('../projects/lib/config-commit-message');
const gitAuth = await import('../projects/lib/git');

const fake = fakePlatinum();
const cache = createLocalGitUpstream('config-volume-writers-manifest');
const { tipOf, workspace, remove } = writeRefusalFixtures(fake, { prefix: 'kortix-cv-writers-manifest-' });
const previousLocalDev = process.env.KORTIX_LOCAL_DEV;
// The save retries wait 0.5 s and 1 s: a fake clock, no real sleep.
const sleep = spyOn(Bun, 'sleep').mockImplementation(async () => undefined);

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-config-volume-writers-manifest');
  fake.install();
  process.env.KORTIX_LOCAL_DEV = '1';
});
afterEach(() => {
  fake.beforeCommit = null;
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
const plansSince = (mark: number) => fake.writes.slice(mark).filter((x) => x.op === 'plan');
const commitsSince = (mark: number) => fake.writes.slice(mark).filter((x) => x.op === 'commit');
async function authorOf(w: Workspace, versionId: string) {
  const [row] = await db
    .select({ kind: configVersionPaths.authorKind, label: configVersionPaths.authorLabel, message: configVersionPaths.message })
    .from(configVersionPaths)
    .where(and(eq(configVersionPaths.projectId, w.projectId), eq(configVersionPaths.versionId, versionId)));
  return row ?? null;
}
const connector = (w: Workspace, rest = '') => `/v1/connectors/projects/${w.projectId}/connectors/side-conn${rest}`;

/** One manifest writer through its route, and what kortix.yaml at the new head shows. */
const WRITERS: Array<{ name: string; flow: string; run: (w: Workspace) => ReturnType<typeof call>; shows: (yaml: string) => boolean }> = [
  { name: 'agent scope', flow: 'AGP-9', run: (w) => call(w, 'PUT', `/v1/projects/${w.projectId}/agents/worker/scope`, { env: [] }), shows: (y) => !y.includes('SIDE_KEY') },
  { name: 'secret grant', flow: 'AGP-13', run: (w) => call(w, 'POST', `/v1/projects/${w.projectId}/secrets/SIDE_TWO/grant`, { agent: 'worker' }), shows: (y) => y.includes('SIDE_TWO') },
  {
    name: 'connector create',
    flow: 'CONN-8',
    run: (w) => call(w, 'POST', `/v1/connectors/projects/${w.projectId}/connectors`, { slug: 'side-two', provider: 'mcp', url: 'http://127.0.0.1:9/two', auth: { type: 'none' } }),
    shows: (y) => y.includes('slug: side-two'),
  },
  { name: 'connector delete', flow: 'CONN-24', run: (w) => call(w, 'DELETE', connector(w)), shows: (y) => !y.includes('slug: side-conn') },
  { name: 'connector name', flow: 'CONN-40', run: (w) => call(w, 'PUT', connector(w, '/name'), { name: 'Side Renamed' }), shows: (y) => y.includes('Side Renamed') },
  { name: 'connector sensitive', flow: 'CONN-40', run: (w) => call(w, 'PUT', connector(w, '/sensitive'), { sensitive: true }), shows: (y) => y.includes('sensitive: true') },
  { name: 'connector credential mode', flow: 'CONN-40', run: (w) => call(w, 'PUT', connector(w, '/credential-mode'), { mode: 'shared' }), shows: () => true },
  { name: 'connector secret binding', flow: 'CONN-19', run: (w) => call(w, 'PUT', connector(w, '/secret-binding'), { secret_identifier: 'SIDE_BROKER' }), shows: (y) => y.includes('SIDE_BROKER') },
  {
    name: 'connector policies',
    flow: 'CONN-40',
    run: (w) => call(w, 'PUT', connector(w, '/policies'), { policies: [{ match: 'synthetic_*', action: 'block' }] }),
    shows: (y) => y.includes('synthetic_*'),
  },
  { name: 'connector policy set', flow: 'CONN-40', run: (w) => call(w, 'PUT', connector(w, '/policy-sets/synthetic'), { description: 'Synthetic policy' }), shows: (y) => y.includes('Synthetic policy') },
  {
    name: 'project policies',
    flow: 'CONN-40',
    run: (w) => call(w, 'PUT', `/v1/connectors/projects/${w.projectId}/policies`, { policies: [{ match: 'synthetic.*', action: 'block' }] }),
    shows: (y) => y.includes('synthetic.*'),
  },
  { name: 'project name', flow: 'PROJ-30', run: (w) => call(w, 'PATCH', `/v1/projects/${w.projectId}`, { name: 'Synthetic Renamed' }), shows: (y) => y.includes('Synthetic Renamed') },
];

/** The fixture's manifest, its connector with a bearer credential (the secret binding needs one). */
const SERVED_MANIFEST = MANIFEST.replace('    url: http://127.0.0.1:9/mcp\n', '    url: http://127.0.0.1:9/mcp\n    auth:\n      type: bearer\n');

/**
 * A served workspace: `SERVED_MANIFEST` on the volume (or `opts.volume`), the
 * secret `SIDE_TWO` the grant names, the connector row and the connector
 * secret `SIDE_BROKER` the binding names.
 */
async function served(opts: Parameters<typeof workspace>[1] = {}): Promise<Workspace> {
  const w = await workspace('on', { ...opts, volume: { 'kortix.yaml': SERVED_MANIFEST, ...opts.volume } });
  await db.insert(projectSecrets).values({
    projectId: w.projectId,
    identifier: 'SIDE_TWO',
    name: 'SIDE_TWO',
    valueEnc: encryptProjectSecret(w.projectId, 'synthetic-value'),
    strategy: 'runtime',
    consumer: 'sandbox',
    createdBy: w.owner,
  });
  // The connector row a manifest sync keeps: the secret binding reads it.
  await db.insert(connectors).values({
    accountId: w.accountId,
    projectId: w.projectId,
    slug: 'side-conn',
    name: 'side-conn',
    providerType: 'mcp',
    config: { url: 'http://127.0.0.1:9/mcp', auth: { type: 'bearer' } },
  });
  // A connector credential the secret binding accepts.
  await db.insert(projectSecrets).values({
    projectId: w.projectId,
    identifier: 'SIDE_BROKER',
    name: 'SIDE_BROKER',
    valueEnc: encryptProjectSecret(w.projectId, 'synthetic-value'),
    strategy: 'broker',
    consumer: 'connector',
    createdBy: w.owner,
  });
  return w;
}

describe('each manifest writer, flag on: saved on the volume with the person as author, git unchanged', () => {
  for (const writer of WRITERS) {
    test(writer.name, async () => {
      const w = await served();
      const gitBefore = tipOf(w.bare);
      const base = headOf(w);
      const r = await writer.run(w);
      if (r.status !== 200 && r.status !== 201) throw new Error(`${writer.name}: ${r.status} ${JSON.stringify(r.body)}`);
      expect(headOf(w)).not.toBe(base);
      expect(writer.shows(yamlAtHead(w))).toBe(true);
      expect((await authorOf(w, headOf(w)))?.kind).toBe('person');
      expect(tipOf(w.bare)).toBe(gitBefore);
    });
  }

  test('policy set rename and delete', async () => {
    const w = await served();
    expect((await call(w, 'PUT', connector(w, '/policy-sets/synthetic'), { description: 'Synthetic policy' })).status).toBe(200);
    expect((await call(w, 'PUT', connector(w, '/policy-sets/synthetic/name'), { name: 'renamed' })).status).toBe(200);
    expect(yamlAtHead(w)).toContain('renamed');
    expect((await call(w, 'DELETE', connector(w, '/policy-sets/renamed'))).status).toBe(200);
    expect(yamlAtHead(w)).not.toContain('Synthetic policy');
  });

  test('the project name needs no git credential on a served workspace; with the flag off the rename reads git first, as today', async () => {
    const failing = spyOn(gitAuth, 'withProjectGitAuth').mockImplementation(async () => {
      throw new Error('synthetic: no git credential');
    });
    try {
      const on = await served();
      const renamed = await call(on, 'PATCH', `/v1/projects/${on.projectId}`, { name: 'Synthetic Renamed' });
      expect(renamed.status).toBe(200);
      expect(yamlAtHead(on)).toContain('name: Synthetic Renamed');

      const off = await workspace('off');
      const refused = await call(off, 'PATCH', `/v1/projects/${off.projectId}`, { name: 'Synthetic Renamed' });
      expect(refused.status).toBe(409);
      expect(failing).toHaveBeenCalled();
    } finally {
      failing.mockRestore();
    }
  });
});

describe('the App writers', () => {
  const APPS = `${MANIFEST}apps:\n  web:\n    path: apps/web\n`;
  async function withApp(volume: Record<string, string>) {
    const w = await served({ volume });
    const [row] = await db
      .insert(apps)
      .values({ accountId: w.accountId, projectId: w.projectId, slug: 'web', name: 'web', routeKey: crypto.randomUUID().replace(/-/g, '').slice(0, 16), createdBy: w.owner })
      .returning({ appId: apps.appId });
    return { w, appId: row!.appId };
  }

  test('update: 200, the App block saved on the volume, git unchanged', async () => {
    const { w, appId } = await withApp({ 'kortix.yaml': APPS });
    const gitBefore = tipOf(w.bare);
    const r = await call(w, 'PATCH', `/v1/projects/${w.projectId}/apps/${appId}`, { always_on: true });
    expect(r.status).toBe(200);
    expect(yamlAtHead(w)).toContain('always_on: true');
    expect(tipOf(w.bare)).toBe(gitBefore);
  });

  test(`delete with triggers whose names exceed ${CONFIG_CHANGE_MAX_MESSAGE_BYTES} bytes: 200, the App and its triggers gone from the volume, the message shortened, never refused`, async () => {
    const names = Array.from({ length: 80 }, (_, i) => `synthetic-app-trigger-${String(i).padStart(2, '0')}-${'x'.repeat(40)}`);
    const triggers = names.map((slug) => `  - slug: ${slug}\n    type: app\n    app: web\n    prompt: synthetic\n`).join('');
    const { w, appId } = await withApp({ 'kortix.yaml': APPS.replace('triggers:\n', `triggers:\n${triggers}`) });
    expect(Buffer.byteLength(names.join(', '))).toBeGreaterThan(CONFIG_CHANGE_MAX_MESSAGE_BYTES);
    const r = await call(w, 'DELETE', `/v1/projects/${w.projectId}/apps/${appId}`);
    expect(r.status).toBe(200);
    const yaml = yamlAtHead(w);
    expect(yaml).not.toContain('synthetic-app-trigger-');
    expect(yaml).not.toContain('path: apps/web');
    const message = fake.messages.get(headOf(w))!;
    // Cut to the smaller of the change's 4096 bytes and the attribution's 2000 code points (ATTRIBUTION_LIMITS.message):
    // the version message keeps the marker.
    expect(message.startsWith('chore: remove App web and its triggers synthetic-app-trigger-00-')).toBe(true);
    expect([...message].length).toBeLessThanOrEqual(2000);
    expect(message.endsWith(SHORTENED_MARKER)).toBe(true);
  });
});

describe('conflicts and unknown outcomes', () => {
  const OTHER = `${MANIFEST}# another writer\n`;

  test('the retrying funnel: kortix.yaml changes between read and save: it reads again and saves on top, 200', async () => {
    const w = await served();
    let other: string | null = null;
    fake.beforeCommit = (volumeId) => {
      if (other) return;
      other = fake.land(volumeId, { 'kortix.yaml': OTHER });
    };
    const r = await call(w, 'PUT', connector(w, '/name'), { name: 'Side Renamed' });
    expect(r.status).toBe(200);
    expect(other).not.toBeNull();
    expect(headOf(w)).not.toBe(other!);
    expect(yamlAtHead(w)).toContain('# another writer');
    expect(yamlAtHead(w)).toContain('Side Renamed');
  });

  test('a single-shot writer (the agent scope): the same conflict answers today\'s 409 { error }, nothing of it saved', async () => {
    const w = await served();
    let other: string | null = null;
    fake.beforeCommit = (volumeId) => {
      if (other) return;
      other = fake.land(volumeId, { 'kortix.yaml': OTHER });
    };
    const r = await call(w, 'PUT', `/v1/projects/${w.projectId}/agents/worker/scope`, { env: [] });
    expect(r).toEqual({ status: 409, body: { error: 'File "kortix.yaml" changed since it was read' } });
    expect(headOf(w)).toBe(other!);
    expect(yamlAtHead(w)).toBe(OTHER);
  });

  test('the retrying funnel: every commit call answers 503: 503 config_save_unknown, the save is never sent again', async () => {
    const w = await served();
    for (let i = 0; i < 3; i++) fake.failCommit(503, 'storage_unavailable');
    const mark = fake.writes.length;
    const r = await call(w, 'PUT', connector(w, '/sensitive'), { sensitive: true });
    expect(r).toMatchObject({ status: 503, body: { code: 'config_save_unknown' } });
    // One save: one plan and its three commit calls (P4.1's own repeats); the funnel reads and saves nothing more.
    expect(plansSince(mark).length).toBe(1);
    expect(commitsSince(mark).length).toBe(3);
  });
});

describe('a write with no request (a channel connector sync, an install on a flag)', () => {
  test('saves on the volume as Kortix, never as the owner', async () => {
    const w = await served();
    const gitBefore = tipOf(w.bare);
    expect(await ensureChannelConnectorDeclared(w.projectId, 'slack')).toBe(true);
    expect(await authorOf(w, headOf(w))).toMatchObject({ kind: 'system', label: 'Kortix' });
    expect(yamlAtHead(w)).toContain('provider: channel');
    expect(tipOf(w.bare)).toBe(gitBefore);
  });

  test('the Kortix Vault install on its flag: saved on the volume as Kortix', async () => {
    const w = await served();
    const base = headOf(w);
    await installKortixVault(w.projectId, w.accountId);
    expect(headOf(w)).not.toBe(base);
    expect(await authorOf(w, headOf(w))).toMatchObject({ kind: 'system', label: 'Kortix' });
    expect(yamlAtHead(w)).toContain('Kortix Vault');
  });

  test('the Kortix Payments install on its flag: saved on the volume as Kortix', async () => {
    const w = await served();
    const gitBefore = tipOf(w.bare);
    const base = headOf(w);
    await installKortixPayments(w.projectId, w.accountId);
    expect(headOf(w)).not.toBe(base);
    expect(await authorOf(w, headOf(w))).toMatchObject({ kind: 'system', label: 'Kortix' });
    expect(yamlAtHead(w)).toContain(`url: ${kortixAgentMcpUrl('payments')}`);
    expect(tipOf(w.bare)).toBe(gitBefore);
  });

  test('a closing workspace: skipped, nothing saved', async () => {
    const w = await served();
    await db.execute(sql`
      insert into kortix.account_deletion_requests (account_id, user_id, scheduled_for, status)
      values (${w.accountId}::uuid, ${w.owner}::uuid, now() + interval '30 days', 'pending')`);
    clearAuthorizeCaches();
    const base = headOf(w);
    const mark = fake.writes.length;
    expect(await ensureChannelConnectorDeclared(w.projectId, 'slack')).toBe(false);
    expect(headOf(w)).toBe(base);
    expect(commitsSince(mark)).toEqual([]);
  });

  test('no owner found: fails closed, logged and skipped, nothing planned', async () => {
    const w = await served();
    await db.execute(sql`
      delete from kortix.role_assignments ra using kortix.roles r
       where ra.role_id = r.role_id and r.account_id is null and r.key = 'owner' and ra.account_id = ${w.accountId}::uuid`);
    clearAuthorizeCaches();
    const base = headOf(w);
    const mark = fake.writes.length;
    expect(await ensureChannelConnectorDeclared(w.projectId, 'slack')).toBe(false);
    expect(headOf(w)).toBe(base);
    expect(fake.writes.slice(mark)).toEqual([]);
  });
});
