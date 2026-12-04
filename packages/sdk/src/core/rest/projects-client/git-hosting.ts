import { backendApi } from '../../http/api-client';
import type { LinkRepositoryResponse } from './github';
import { unwrap } from './shared';

export type GitHostingProvider = 'github' | 'gitlab' | 'bitbucket';

export interface GitHostingProviderStatus {
  provider: GitHostingProvider;
  configured: boolean;
  missing_secrets?: string[];
  connected: boolean;
  connection_id: string | null;
  account_label?: string | null;
}

export interface GitHostingRepository {
  id: string;
  name: string;
  full_name: string;
  clone_url: string;
  default_branch: string | null;
  private: boolean;
}

/** Optional own-host source for a new workspace. Omit to use Kortix managed Git. */
export type WorkspaceGitSource = {
  source_workspace_id: string;
  provider: GitHostingProvider;
  connection_id: string;
} & (
  | { repository: { clone_url: string }; create?: never }
  | { create: { name: string; namespace?: string }; repository?: never }
);

export async function listGitHostingProviders(workspaceId: string): Promise<{ providers: GitHostingProviderStatus[] }> {
  return unwrap(await backendApi.get<{ providers: GitHostingProviderStatus[] }>(`/workspaces/${encodeURIComponent(workspaceId)}/git/providers`, { showErrors: false }));
}

export async function connectGitHostingProvider(input: {
  workspace_id: string;
  provider: GitHostingProvider;
  return_to?: string;
}): Promise<{ authorization_url: string; connection_id: string }> {
  const { workspace_id, provider, ...body } = input;
  return unwrap(await backendApi.post<{ authorization_url: string; connection_id: string }>(`/workspaces/${encodeURIComponent(workspace_id)}/git/providers/${provider}/connect`, body, { showErrors: false, credentials: 'include' }));
}

export async function listGitHostingRepositories(input: {
  workspace_id: string;
  provider: GitHostingProvider;
  connection_id: string;
  query?: string;
}): Promise<{ repositories: GitHostingRepository[] }> {
  const query = new URLSearchParams({ connection_id: input.connection_id });
  if (input.query) query.set('query', input.query);
  return unwrap(await backendApi.get<{ repositories: GitHostingRepository[] }>(`/workspaces/${encodeURIComponent(input.workspace_id)}/git/providers/${input.provider}/repositories?${query}`, { showErrors: false }));
}

export async function createGitHostingRepository(input: {
  workspace_id: string;
  name: string;
  namespace?: string;
} & ({ provider: GitHostingProvider; connection_id: string; installation_id?: never; github_user_token?: never }
  | { provider: 'github'; installation_id: string; github_user_token: string; connection_id?: never })): Promise<{ repository: GitHostingRepository }> {
  const { workspace_id, provider, ...body } = input;
  return unwrap(await backendApi.post<{ repository: GitHostingRepository }>(`/workspaces/${encodeURIComponent(workspace_id)}/git/providers/${provider}/repositories`, body, { showErrors: false }));
}

export interface MigrateWorkspaceGitInput {
  workspace_id: string;
  provider: GitHostingProvider;
  repo_url: string;
  expected_repo_url: string;
  connection_id?: string;
  /** Existing GitHub App authorization is an alternative to an OAuth connection. */
  installation_id?: string;
  github_user_token?: string;
}

/** Copy history and switch the canonical remote. A stale expected source is refused. */
export async function migrateWorkspaceGit(input: MigrateWorkspaceGitInput): Promise<LinkRepositoryResponse> {
  const { workspace_id, ...body } = input;
  return unwrap(await backendApi.post<LinkRepositoryResponse>(`/workspaces/${encodeURIComponent(workspace_id)}/git/migrate`, body, { showErrors: false, timeout: 120_000 }));
}
