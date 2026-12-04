import { collectGitHostingPages } from './git-hosting-pages';
import { connectorConnections, connectors } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { HTTPException } from 'hono/http-exception';
import { db } from '../shared/db';
import { connectionCredentialExists, ensureDefaultConnection, resolveConnectionCredentialValue } from '../connectors/credentials';
import { kortixOAuthClients } from '../connectors/kortix-oauth-clients';
import { createAuthorizationCodeSession, saveOAuth2Application } from '../connectors/oauth2-store';
import { nativeOAuth2ClientUrls } from '../connectors/oauth2-callback-url';
import { config } from '../config';
import { safeEgressFetch } from '../shared/ssrf-guard';

export const gitHostingProviders = ['github', 'gitlab', 'bitbucket'] as const;
export type GitHostingProvider = typeof gitHostingProviders[number];
const hosts = { github: 'https://github.com', gitlab: 'https://gitlab.com', bitbucket: 'https://bitbucket.org' };
const apis = { github: 'https://api.github.com', gitlab: 'https://gitlab.com/api/v4', bitbucket: 'https://api.bitbucket.org/2.0' };
export function gitHostingConfiguration(provider: GitHostingProvider) {
  const configured = provider !== 'github' && kortixOAuthClients().has(provider);
  return { provider, configured, missing_secrets: configured ? [] : [`KORTIX_OAUTH_CLIENTS.${provider}.client_id`, `KORTIX_OAUTH_CLIENTS.${provider}.client_secret`] };
}
const slug = (provider: GitHostingProvider) => `git-hosting-${provider}`;
export async function gitHostingConnection(projectId: string, accountId: string, provider: GitHostingProvider) {
  const [row] = await db.select({ connectorId: connectors.connectorId, connectionId: connectorConnections.connectionId, status: connectorConnections.status })
    .from(connectorConnections).innerJoin(connectors, eq(connectors.connectorId, connectorConnections.connectorId))
    .where(and(eq(connectors.projectId, projectId), eq(connectors.accountId, accountId), eq(connectors.slug, slug(provider)),
      eq(connectorConnections.projectId, projectId), eq(connectorConnections.accountId, accountId), eq(connectorConnections.ownerType, 'project'))).limit(1);
  if (!row) return undefined;
  const connected = row.status === 'active' && await connectionCredentialExists({ connectorId: row.connectorId, connectionId: row.connectionId });
  return { ...row, connected };
}
/** Server-only. The caller must authorize the acting principal on the source project first. */
export async function resolveGitHostingCredential(input: { projectId: string; accountId: string; provider: GitHostingProvider; connectionId: string }): Promise<string> {
  const [row] = await db.select({ connectorId: connectors.connectorId }).from(connectorConnections)
    .innerJoin(connectors, eq(connectors.connectorId, connectorConnections.connectorId))
    .where(and(eq(connectors.projectId, input.projectId), eq(connectors.accountId, input.accountId), eq(connectors.slug, slug(input.provider)),
      eq(connectorConnections.projectId, input.projectId), eq(connectorConnections.accountId, input.accountId),
      eq(connectorConnections.connectionId, input.connectionId), eq(connectorConnections.ownerType, 'project'), eq(connectorConnections.status, 'active'))).limit(1);
  if (!row) throw new HTTPException(404, { message: 'Git hosting connection not found' });
  const token = await resolveConnectionCredentialValue({ connectorId: row.connectorId, connectionId: input.connectionId, purpose: 'git-hosting' });
  if (!token) throw new HTTPException(409, { message: 'Reconnect the Git hosting account' });
  return token;
}
/** The public OAuth callback. The browser-binding cookie is scoped to its path and protocol. */
export function gitHostingCallbackUrl(requestUrl: string): string {
  return nativeOAuth2ClientUrls(requestUrl, config.KORTIX_OAUTH_CALLBACK_ORIGIN || config.KORTIX_URL).callbackUrl;
}
export async function startGitHostingConnection(input: { projectId: string; accountId: string; provider: GitHostingProvider; userId: string; requestUrl: string; returnTo?: string; browserBinding?: string }) {
  if (input.provider === 'github') throw new HTTPException(409, { message: 'Use the existing GitHub App connection' });
  const client = kortixOAuthClients().get(input.provider);
  if (!client) throw new HTTPException(409, { message: 'Git hosting OAuth client is not configured' });
  let returnTo: string | undefined;
  if (input.returnTo) {
    const uri = new URL(input.returnTo, config.FRONTEND_URL);
    if (uri.origin !== new URL(config.FRONTEND_URL).origin) throw new HTTPException(400, { message: 'Invalid return_to origin' });
    returnTo = uri.href;
  }
  await db.insert(connectors).values({ projectId: input.projectId, accountId: input.accountId, slug: slug(input.provider), name: `${input.provider} Git hosting`, providerType: 'http', config: { baseUrl: apis[input.provider], gitHostingProvider: input.provider } }).onConflictDoNothing();
  const [connector] = await db.select({ connectorId: connectors.connectorId, providerType: connectors.providerType, config: connectors.config }).from(connectors).where(and(eq(connectors.projectId, input.projectId), eq(connectors.accountId, input.accountId), eq(connectors.slug, slug(input.provider)))).limit(1);
  if (!connector || connector.providerType !== 'http' || connector.config.gitHostingProvider !== input.provider || connector.config.baseUrl !== apis[input.provider]) throw new HTTPException(409, { message: 'Git hosting connector unavailable' });
  const connectionId = await ensureDefaultConnection({ projectId: input.projectId, connectorId: connector.connectorId, createdBy: input.userId });
  const host = hosts[input.provider];
  const application = { ...client, issuer: host, authorization_url: `${host}${input.provider === 'bitbucket' ? '/site/oauth2/authorize' : '/oauth/authorize'}`, token_url: `${host}${input.provider === 'bitbucket' ? '/site/oauth2/access_token' : '/oauth/token'}`, token_endpoint_auth_method: input.provider === 'bitbucket' ? 'client_secret_basic' as const : 'client_secret_post' as const, scopes: input.provider === 'gitlab' ? ['api', 'read_repository', 'write_repository'] : [] };

  await saveOAuth2Application({ projectId: input.projectId, accountId: input.accountId, connectorId: connector.connectorId, connectionId }, application, input.userId);
  const callbackUrl = gitHostingCallbackUrl(input.requestUrl);
  const started = await createAuthorizationCodeSession({ connectionId, initiatedBy: input.userId, callbackUrl, successRedirectUri: returnTo, errorRedirectUri: returnTo, browserBinding: input.browserBinding });
  return { authorization_url: started.authorizationUrl, connection_id: connectionId };
}
export interface GitHostingRepository { id: string; name: string; full_name: string; clone_url: string; default_branch: string; private: boolean }
function object(value: unknown): Record<string, unknown> { return value && typeof value === 'object' ? value as Record<string, unknown> : {}; }
export function normalizeGitHostingRepository(provider: GitHostingProvider, value: unknown): GitHostingRepository {
  const row = object(value);
  const links = object(row.links);
  const clones = Array.isArray(links.clone) ? links.clone.map(object) : [];
  const clone = clones.find(item => item.name === 'https');
  const url = provider === 'gitlab' ? row.http_url_to_repo : provider === 'github' ? row.clone_url : clone?.href;
  const parsed = new URL(String(url));
  if (provider === 'bitbucket' && !parsed.password) parsed.username = '';
  if (parsed.origin !== hosts[provider] || parsed.username || parsed.password) throw new HTTPException(502, { message: 'Invalid Git hosting repository URL' });
  return { id: String(row.id ?? row.uuid), name: String(row.name ?? row.slug), full_name: String(row.full_name ?? row.path_with_namespace), clone_url: parsed.href, default_branch: String(row.default_branch ?? object(row.mainbranch).name ?? 'main'), private: provider === 'gitlab' ? row.visibility !== 'public' : Boolean(row.private ?? row.is_private) };
}
export async function gitHostingRepositories(provider: GitHostingProvider, token: string, input: { query?: string; create?: { name: string; namespace?: string } } = {}) {
  const create = input.create;
  const namespace = create?.namespace;
  if (create && !/^[a-zA-Z0-9._-]{1,100}$/.test(create.name)) throw new HTTPException(400, { message: 'Invalid repository name' });
  if (namespace && !/^[a-zA-Z0-9._-]{1,100}$/.test(namespace)) throw new HTTPException(400, { message: 'Invalid namespace' });
  if (provider === 'bitbucket' && !namespace && create) throw new HTTPException(400, { message: 'Bitbucket requires a workspace namespace' });
  // GitLab's POST /projects takes the group's numeric ID, not its path.
  if (provider === 'gitlab' && namespace && !/^\d+$/.test(namespace)) throw new HTTPException(400, { message: 'Use the numeric GitLab group ID' });
  const path = provider === 'github' ? create && namespace ? `/orgs/${encodeURIComponent(namespace)}/repos` : '/user/repos' : provider === 'gitlab' ? '/projects' : create ? `/repositories/${encodeURIComponent(namespace ?? '')}/${encodeURIComponent(create.name)}` : '/user/workspaces?pagelen=100';
  const url = new URL(`${apis[provider]}${path}`);
  if (!create && provider === 'gitlab') { url.searchParams.set('membership', 'true'); url.searchParams.set('per_page', '100'); }
  if (!create && provider === 'github') url.searchParams.set('per_page', '100');
  const payload = create ? provider === 'gitlab' ? { name: create.name, visibility: 'private', ...(namespace ? { namespace_id: Number(namespace) } : {}) } : provider === 'bitbucket' ? { scm: 'git', is_private: true } : { name: create.name, private: true, auto_init: false } : undefined;
  if (!create) {
    const fetchPage = (pageUrl: string) => safeEgressFetch(pageUrl, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }, signal: AbortSignal.timeout(15000), redirect: 'error' });
    let rows = await collectGitHostingPages(url.href, fetchPage);
    if (provider === 'bitbucket') {
      const repositories: unknown[] = [];
      for (const access of rows) {
        const workspace = object(object(access).workspace).slug;
        if (typeof workspace !== 'string' || !/^[a-zA-Z0-9._-]{1,100}$/.test(workspace)) throw new HTTPException(502, { message: 'Invalid Bitbucket workspace' });
        repositories.push(...await collectGitHostingPages(`${apis.bitbucket}/repositories/${encodeURIComponent(workspace)}?pagelen=100`, fetchPage));
      }
      rows = repositories;
    }
    return { repositories: rows.map(row => normalizeGitHostingRepository(provider, row)).filter(row => !input.query || row.full_name.toLowerCase().includes(input.query.toLowerCase())) };
  }
  const response = await safeEgressFetch(url.href, { method: create ? 'POST' : 'GET', headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', 'Content-Type': 'application/json' }, ...(payload ? { body: JSON.stringify(payload) } : {}), signal: AbortSignal.timeout(15000), redirect: 'error' });
  if (!response.ok) throw new HTTPException(502, { message: `Git hosting request failed (${response.status})` });
  const text = await response.text();
  if (Buffer.byteLength(text) > 2 * 1024 * 1024) throw new HTTPException(502, { message: 'Git hosting response too large' });
  let data: unknown;
  try { data = JSON.parse(text); } catch { throw new HTTPException(502, { message: 'Invalid Git hosting response' }); }
  if (create) return { repository: normalizeGitHostingRepository(provider, data) };
  throw new HTTPException(502, { message: 'Repository creation failed' });
}

/** Resolve an exact repository, not a paginated search result. Fail closed on missing write permission. */
export async function gitHostingRepository(provider: GitHostingProvider, token: string, cloneUrl: string): Promise<GitHostingRepository & { writable: boolean }> {
  const uri = new URL(cloneUrl);
  if (uri.origin !== hosts[provider] || uri.username || uri.password || uri.search || uri.hash) throw new HTTPException(400, { message: 'Invalid repository URL' });
  const fullName = uri.pathname.replace(/^\//, '').replace(/\.git$/, '');
  if (!fullName.includes('/') || fullName.split('/').some(part => !/^[\w.-]+$/.test(part))) throw new HTTPException(400, { message: 'Invalid repository path' });
  const path = provider === 'gitlab' ? `/projects/${encodeURIComponent(fullName)}` : provider === 'github' ? `/repos/${fullName}` : `/repositories/${fullName}`;
  const response = await safeEgressFetch(`${apis[provider]}${path}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw new HTTPException(502, { message: `Git hosting lookup failed (${response.status})` });
  const row = object(await response.json());
  let writable = false;
  if (provider === 'github') writable = object(row.permissions).push === true;
  if (provider === 'gitlab') {
    const permissions = object(row.permissions);
    writable = Math.max(Number(object(permissions.project_access).access_level ?? 0), Number(object(permissions.group_access).access_level ?? 0)) >= 30;
  }
  if (provider === 'bitbucket') {
    const permissionResponse = await safeEgressFetch(`${apis.bitbucket}/user/workspaces/${encodeURIComponent(fullName.split('/')[0] ?? '')}/permissions/repositories?q=${encodeURIComponent(`repository.full_name="${fullName}"`)}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(15000) });
    if (!permissionResponse.ok) throw new HTTPException(502, { message: 'Git hosting permission lookup failed' });
    const permissions = object(await permissionResponse.json());
    writable = Array.isArray(permissions.values) && permissions.values.map(object).some(permission => ['write', 'admin'].includes(String(permission.permission)) && object(permission.repository).full_name === fullName);
  }
  return { ...normalizeGitHostingRepository(provider, row), writable };
}
