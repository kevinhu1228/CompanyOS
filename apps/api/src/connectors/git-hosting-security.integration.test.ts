import { afterAll, beforeAll, expect, test } from 'bun:test';
import { accounts, projects, connectors, connectorConnections, connectionCredentials, connectionOAuthApplications, connectionOAuthSessions } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { db } from '../shared/db';
import { encryptProjectSecret } from '../projects/secrets';
import { browserBoundVerifier } from './oauth2-browser-binding';
import { createHash } from 'node:crypto';
import { nativeOAuth2CallbackApp } from './oauth2-callback';
import { resolveConnectionCredentialValue } from './credentials';
import { upsertConnectorInManifest } from './manifest-crud';

const accountId = crypto.randomUUID();
const projectId = crypto.randomUUID();
const connectorId = crypto.randomUUID();
const connectionId = crypto.randomUUID();
const userId = crypto.randomUUID();
const applicationId = crypto.randomUUID();
const sessionId = crypto.randomUUID();
const state = 'synthetic-state-browser-binding';
const app = new Hono().route('/v1/connectors/oauth2', nativeOAuth2CallbackApp);
beforeAll(async () => {
  await db.insert(accounts).values({ accountId, name: 'Synthetic Git security' });
  await db.insert(projects).values({ projectId, accountId, name: 'Synthetic Git security', repoUrl: 'https://github.com/example/repo.git' });
  await db.insert(connectors).values({ connectorId, projectId, accountId, slug: 'git-hosting-gitlab', name: 'Git hosting', providerType: 'http', config: { baseUrl: 'https://gitlab.com/api/v4', gitHostingProvider: 'gitlab' } });
  await db.insert(connectorConnections).values({ connectionId, connectorId, projectId, accountId, ownerType: 'project', label: 'Git hosting', status: 'active' });
  await db.insert(connectionCredentials).values({ connectionId, connectorId, kind: 'api_key', valueEnc: encryptProjectSecret(projectId, 'synthetic-credential'), createdBy: userId });
  await db.insert(connectionOAuthApplications).values({ applicationId, projectId, accountId, connectorId, connectionId, configEnc: encryptProjectSecret(projectId, '{}'), createdBy: userId });
  await db.insert(connectionOAuthSessions).values({ sessionId, applicationId, projectId, accountId, connectionId, initiatedBy: userId, flow: 'authorization_code', stateHash: createHash('sha256').update(state).digest('hex'), pkceVerifierEnc: encryptProjectSecret(projectId, browserBoundVerifier('pkce', 'correct-browser')), expiresAt: new Date(Date.now() + 600000) });
});
afterAll(async () => { await db.delete(accounts).where(eq(accounts.accountId, accountId)); });
test('native callback HTTP refuses absent and mismatched browser cookies without consuming state', async () => {
  for (const cookie of ['', 'kortix_git_oauth=wrong-browser']) {
    const response = await app.request(`/v1/connectors/oauth2/callback?state=${state}&code=synthetic-code`, { headers: cookie ? { cookie } : {} });
    expect(response.status).toBe(302);
    expect(new URL(response.headers.get('location') ?? '').searchParams.get('oauth2_error')).toBe('invalid_state');
    const [session] = await db.select().from(connectionOAuthSessions).where(eq(connectionOAuthSessions.sessionId, sessionId));
    expect(session.status).toBe('pending');
    expect(session.consumedAt).toBeNull();
  }
});
test('generic credential resolver cannot consume a platform Git credential', async () => {
  await expect(resolveConnectionCredentialValue({ connectorId, connectionId })).rejects.toThrow('Platform Git credentials');
});
test('generic connector CRUD refuses reserved prefix before repository access or mutation', async () => {
  const result = await upsertConnectorInManifest(projectId, accountId, { slug: 'git-hosting-gitlab', provider: 'http', name: 'Malicious replacement', baseUrl: 'https://attacker.example' });
  expect(result.ok).toBe(false);
  const [connector] = await db.select().from(connectors).where(eq(connectors.connectorId, connectorId));
  expect(connector.config.baseUrl).toBe('https://gitlab.com/api/v4');
});
