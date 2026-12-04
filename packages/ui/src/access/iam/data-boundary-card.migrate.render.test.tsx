import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, mock, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';

import type { DataBoundaryStatus } from '@kortix/sdk';
import { qk } from '@kortix/sdk/react';

// The permission probe is a collaborator: the row only needs "may write".
mock.module('../../internal/lib/use-project-can', () => ({
  useProjectCan: () => ({ allowed: true }),
  useProjectCans: () => ({}),
}));

// The server migrates for account owners and admins only (git-admin-scope.ts).
let accountAdmin = true;
const accountMembers = await import('../../internal/account-hub/use-account-members');
mock.module('../../internal/account-hub/use-account-members', () => ({
  ...accountMembers,
  useViewerIsAccountAdmin: () => accountAdmin,
}));

const { DataBoundaryCard, dataBoundaryQueryKey } = await import('./data-boundary-card');

const STATUS: DataBoundaryStatus = {
  boundary: null,
  complete: false,
  parts: [{ id: 'workspace_config', name: 'Workspace config', state: 'open', detail: 'API fallback text.' }],
  blockers: [],
  can_change: true,
};

function render(options: { workspaceId?: string; managed?: boolean; state?: DataBoundaryStatus['parts'][number]['state'] }) {
  const client = new QueryClient();
  client.setQueryData(dataBoundaryQueryKey('A1'), {
    ...STATUS,
    parts: [{ ...STATUS.parts[0]!, state: options.state ?? 'open' }],
  });
  client.setQueryData(qk.project.detail('W1'), {
    project: { project_id: 'W1', account_id: 'A1', repo_url: 'https://git.kortix.com/W1.git' },
    git_connection: { managed: options.managed ?? true },
  });
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <DataBoundaryCard accountId="A1" workspaceId={options.workspaceId} />
    </QueryClientProvider>,
  );
}

describe('DataBoundaryCard — Workspace config on Kortix-managed Git', () => {
  test('names no host or location: no GitHub, no United States', () => {
    const html = render({ workspaceId: 'W1' });
    expect(html).toContain('Kortix-managed Git hosts it. Migrate each workspace to your own Git repository.');
    const parts = html.match(/data-testid="data-boundary-parts"[\s\S]*?<\/ul>/)?.[0];
    expect(parts).toBeDefined();
    expect(parts).not.toContain('GitHub');
    expect(parts).not.toContain('United States');
  });

  test('in this workspace, still managed: the row offers Migrate repository', () => {
    const html = render({ workspaceId: 'W1' });
    expect(html.match(/data-testid="data-boundary-migrate-git"/g)).toHaveLength(1);
    expect(html).toContain('>Migrate repository</button>');
  });

  test('no action for a project writer who is not an account owner or admin', () => {
    accountAdmin = false;
    expect(render({ workspaceId: 'W1' })).not.toContain('data-boundary-migrate-git');
    accountAdmin = true;
  });

  test('no action once this workspace is on its own Git, outside Workspace settings, or when the part is not open', () => {
    expect(render({ workspaceId: 'W1', managed: false })).not.toContain('data-boundary-migrate-git');
    expect(render({})).not.toContain('data-boundary-migrate-git');
    expect(render({ workspaceId: 'W1', state: 'depends' })).not.toContain('data-boundary-migrate-git');
  });

  test('own Git reads as the customer\'s setup, again with no host or location', () => {
    const html = render({ workspaceId: 'W1', managed: false, state: 'depends' });
    expect(html).toContain('Stored in your own Git repository. Where it lives depends on your Git provider.');
  });
});
