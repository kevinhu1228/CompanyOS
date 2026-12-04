import { afterEach, expect, mock, test } from 'bun:test';
import { configureKortix } from '../../http/config';
import { connectGitHostingProvider, createGitHostingRepository, listGitHostingProviders, listGitHostingRepositories, migrateWorkspaceGit } from './git-hosting';

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });
configureKortix({ backendUrl: 'https://api.example.test/v1', getToken: async () => 'synthetic-token' });

test('reads provider availability without requesting or exposing a credential', async () => {
  const fetcher = mock(async (input: string | URL | Request) => {
    expect(String(input)).toBe('https://api.example.test/v1/workspaces/workspace-1/git/providers');
    return Response.json({ providers: [{ provider: 'gitlab', configured: false, connected: false, connection_id: null, missing_secrets: ['KORTIX_OAUTH_CLIENTS.gitlab'] }] });
  });
  globalThis.fetch = Object.assign(fetcher, { preconnect: originalFetch.preconnect });
  const result = await listGitHostingProviders('workspace-1');
  expect(result.providers[0]?.missing_secrets).toEqual(['KORTIX_OAUTH_CLIENTS.gitlab']);
  expect(fetcher).toHaveBeenCalledTimes(1);
});

test('starts provider sign-in with a return path and encodes identifiers', async () => {
  globalThis.fetch = Object.assign(mock(async (input: string | URL | Request, init?: RequestInit) => {
    expect(String(input)).toEndWith('/workspaces/workspace%20one/git/providers/gitlab/connect');
    expect(init?.method).toBe('POST');
    expect(init?.credentials).toBe('include');
    expect(JSON.parse(String(init?.body))).toEqual({ return_to: '/workspaces/new' });
    return Response.json({ authorization_url: 'https://gitlab.com/oauth/authorize', connection_id: 'connection-1' });
  }), { preconnect: originalFetch.preconnect });
  expect((await connectGitHostingProvider({ workspace_id: 'workspace one', provider: 'gitlab', return_to: '/workspaces/new' })).connection_id).toBe('connection-1');
});

test('lists repositories with the selected connection and escaped search', async () => {
  globalThis.fetch = Object.assign(mock(async (input: string | URL | Request) => {
    const url = new URL(String(input));
    expect(url.pathname).toEndWith('/workspaces/workspace-1/git/providers/bitbucket/repositories');
    expect(url.searchParams.get('connection_id')).toBe('connection-1');
    expect(url.searchParams.get('query')).toBe('team / repo');
    return Response.json({ repositories: [] });
  }), { preconnect: originalFetch.preconnect });
  expect(await listGitHostingRepositories({ workspace_id: 'workspace-1', provider: 'bitbucket', connection_id: 'connection-1', query: 'team / repo' })).toEqual({ repositories: [] });
});

test('creates a private target through the provider without transmitting workspace identity in its body', async () => {
  globalThis.fetch = Object.assign(mock(async (input: string | URL | Request, init?: RequestInit) => {
    expect(String(input)).toEndWith('/workspaces/workspace-1/git/providers/gitlab/repositories');
    expect(init?.method).toBe('POST');
    expect(JSON.parse(String(init?.body))).toEqual({ connection_id: 'connection-1', name: 'synthetic-repo', namespace: 'synthetic-team' });
    return Response.json({ repository: { id: '1', name: 'synthetic-repo', full_name: 'synthetic-team/synthetic-repo', clone_url: 'https://gitlab.com/synthetic-team/synthetic-repo.git', default_branch: null, private: true } });
  }), { preconnect: originalFetch.preconnect });
  expect((await createGitHostingRepository({ workspace_id: 'workspace-1', provider: 'gitlab', connection_id: 'connection-1', name: 'synthetic-repo', namespace: 'synthetic-team' })).repository.private).toBe(true);
});

test('migration retains the expected source and sends only a server-side connection reference', async () => {
  globalThis.fetch = Object.assign(mock(async (input: string | URL | Request, init?: RequestInit) => {
    expect(String(input)).toEndWith('/workspaces/workspace-1/git/migrate');
    expect(init?.method).toBe('POST');
    expect(JSON.parse(String(init?.body))).toEqual({ provider: 'github', connection_id: 'connection-1', repo_url: 'https://github.com/synthetic-team/target.git', expected_repo_url: 'https://github.com/synthetic-managed/source.git' });
    return Response.json({ project: { project_id: 'workspace-1', repo_url: 'https://github.com/synthetic-team/target.git' }, git_connection: { managed: false } });
  }), { preconnect: originalFetch.preconnect });
  const result = await migrateWorkspaceGit({ workspace_id: 'workspace-1', provider: 'github', connection_id: 'connection-1', repo_url: 'https://github.com/synthetic-team/target.git', expected_repo_url: 'https://github.com/synthetic-managed/source.git' });
  expect(result.git_connection?.managed).toBe(false);
});


test('creates a GitHub App target using the user proof and selected installation', async () => {
  globalThis.fetch = Object.assign(mock(async (input: string | URL | Request, init?: RequestInit) => {
    expect(String(input)).toEndWith('/workspaces/workspace-1/git/providers/github/repositories');
    expect(JSON.parse(String(init?.body))).toEqual({ installation_id: 'installation-1', github_user_token: 'synthetic-proof', name: 'synthetic-target' });
    return Response.json({ repository: { id: '1', name: 'synthetic-target', full_name: 'example/synthetic-target', clone_url: 'https://github.com/example/synthetic-target.git', default_branch: 'main', private: true } });
  }), { preconnect: originalFetch.preconnect });
  expect((await createGitHostingRepository({ workspace_id: 'workspace-1', provider: 'github', installation_id: 'installation-1', github_user_token: 'synthetic-proof', name: 'synthetic-target' })).repository.private).toBe(true);
});
