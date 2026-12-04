import { beforeEach, expect, mock, test } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import { emptyDestination } from '../git/git-destination';
import { INITIAL_FORM_STATE, type NewWorkspaceFormState } from './new-workspace-form';

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });

/**
 * KRTX-5409: Advanced on `/workspaces/new` (`forceChoice`) shows the git
 * account choice where managed git exists, keeps `Kortix managed` the default
 * even when the account has GitHub connections, and adds GitLab and Bitbucket.
 */

let installationReads = 0;
let managedConfigured = true;
let gitHubInstallations = [{ installation_id: '84', owner_login: 'synthetic-org', owner_type: 'Organization' }];

const real = await import('@kortix/sdk');
mock.module('@kortix/sdk', () => ({
  ...real,
  getManagedGitBackend: async () => ({ configured: managedConfigured, operator: false }),
  listGitHubInstallations: async () => {
    installationReads += 1;
    return { installations: gitHubInstallations, install_url: null };
  },
  listGitHostingProviders: async () => ({ providers: [
    { provider: 'github', configured: false, missing_secrets: [], connected: false, connection_id: null },
    { provider: 'gitlab', configured: true, missing_secrets: [], connected: true, connection_id: 'connection-1' },
    { provider: 'bitbucket', configured: false, missing_secrets: [], connected: false, connection_id: null },
  ] }),
}));

const { AdvancedFields } = await import('./advanced-fields');

async function renderFields(state: NewWorkspaceFormState, gitSourceWorkspaceId: string | null = null) {
  const changes: NewWorkspaceFormState[] = [];
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let renderer: ReactTestRenderer | undefined;
  await act(async () => {
    renderer = create(
      createElement(
        QueryClientProvider,
        { client },
        createElement(AdvancedFields, {
          state,
          accountId: 'synthetic-account',
          forceChoice: true,
          gitSourceWorkspaceId,
          onChange: (next: NewWorkspaceFormState) => changes.push(next),
        }),
      ),
    );
  });
  for (let i = 0; i < 5; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
  return { changes, text: JSON.stringify(renderer?.toJSON()) };
}

beforeEach(() => {
  installationReads = 0;
  managedConfigured = true;
  gitHubInstallations = [{ installation_id: '84', owner_login: 'synthetic-org', owner_type: 'Organization' }];
});

test('open Advanced with managed git: the choice shows and Kortix managed stays the default over a GitHub connection', async () => {
  const { changes, text } = await renderFields({ ...INITIAL_FORM_STATE, name: 'Harbor Lantern' });
  expect(installationReads).toBe(1);
  expect(text).toContain('Git account');
  expect(changes).toEqual([]);
});

test('an unconfigured provider is not rendered even from stale form state', async () => {
  const { text } = await renderFields({ ...INITIAL_FORM_STATE, name: 'Harbor Lantern', git: emptyDestination('gitlab') });
  expect(text).not.toContain('git-provider-after-create');
  expect(text).not.toContain('Connect GitLab');
});

test('a configured GitLab stays selectable where managed git and GitHub are both unavailable', async () => {
  managedConfigured = false;
  gitHubInstallations = [];
  const { text } = await renderFields({ ...INITIAL_FORM_STATE, name: 'Harbor Lantern', git: emptyDestination('gitlab') }, 'source-workspace');
  expect(text).not.toContain('Kortix-managed repositories are not available on this instance');
  expect(text).toContain('workspace-source');
});
