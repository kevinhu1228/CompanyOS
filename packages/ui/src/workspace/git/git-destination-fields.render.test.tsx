import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';

import type { GitHostingProviderStatus } from '@kortix/sdk';

import { emptyDestination, type GitDestination } from './git-destination';
import { GitDestinationFields, gitHostingProvidersKey } from './git-destination-fields';

/** Renders one provider's fields with the provider list already answered. */
function render(value: GitDestination, providers: GitHostingProviderStatus[] | null, workspaceId: string | null = 'w1') {
  const client = new QueryClient();
  if (providers) client.setQueryData(gitHostingProvidersKey(workspaceId), { providers });
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <GitDestinationFields workspaceId={workspaceId} value={value} onChange={() => {}} />
    </QueryClientProvider>,
  );
}

const gitlab = (over: Partial<GitHostingProviderStatus> = {}): GitHostingProviderStatus => ({
  provider: 'gitlab',
  configured: true,
  connected: false,
  connection_id: null,
  ...over,
});

describe('GitDestinationFields', () => {
  test('a provider without its OAuth app says setup is unavailable and offers no Connect', () => {
    const html = render(emptyDestination('bitbucket'), [gitlab(), { ...gitlab(), provider: 'bitbucket', configured: false }]);
    expect(html).toContain('data-testid="git-provider-unavailable"');
    expect(html).toContain('Bitbucket is not set up on this Kortix instance.');
    expect(html).not.toContain('Connect Bitbucket');
  });

  test('configured but not connected: one Connect button named for the provider', () => {
    const html = render(emptyDestination('gitlab'), [gitlab()]);
    expect(html).toContain('Connect GitLab');
    expect(html).not.toContain('git-provider-unavailable');
  });

  test('a first create has no workspace for the connection: connect after the create', () => {
    const html = render(emptyDestination('gitlab'), null, null);
    expect(html).toContain('data-testid="git-provider-after-create"');
    expect(html).toContain('Create this workspace with Kortix managed first.');
  });

  test('connected: the account, then existing or new repository', () => {
    const html = render(
      { ...emptyDestination('gitlab'), connectionId: 'c1' },
      [gitlab({ connected: true, connection_id: 'c1', account_label: 'acme' })],
    );
    expect(html).toContain('Connected as acme');
    expect(html).toContain('Existing repository');
    expect(html).toContain('New repository');
  });
});
