import { expect, mock, test } from 'bun:test';
import { configureKortix } from '@kortix/sdk';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { UiProvider, defaultUiNavigation } from '@kortix/ui/providers/ui-provider';
import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });

/**
 * KRTX-5336, at the creation boundary: where managed git exists, Create on
 * `/workspaces/new` makes the workspace in the Kortix-managed organization,
 * even when the caller's account has a GitHub organization connected.
 * KRTX-5409: Advanced offers that organization again, so a page that comes
 * back from `/github/setup` naming it (`?source=github-create`) resumes the
 * pick instead of silently creating a managed workspace.
 *
 * The real page, the real Advanced field, the real create hook and the real
 * SDK transport run; only `fetch` answers, with synthetic values. The request
 * the submit sends is what this test reads.
 */

const requests: { method: string; path: string; body: string }[] = [];
configureKortix({
  backendUrl: 'https://managed-only.example.test/v1',
  getToken: async () => 'synthetic-token',
  fetch: async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    requests.push({ method, path: url.pathname, body: String(init?.body ?? '') });
    if (url.pathname === '/v1/workspaces/git/backend') {
      return Response.json({ configured: true, operator: false });
    }
    if (url.pathname === '/v1/workspaces/github/installations') {
      return Response.json({
        installations: [{ installation_id: '84', owner_login: 'synthetic-org', owner_type: 'Organization' }],
        install_url: null,
      });
    }
    if (url.pathname === '/v1/workspaces' && method === 'POST') {
      return new Response(
        'data: {"type":"done","project":{"project_id":"created-project","account_id":"user-1"}}\n\n',
        { headers: { 'Content-Type': 'text/event-stream' } },
      );
    }
    return Response.json({ error: `unexpected ${method} ${url.pathname}` }, { status: 500 });
  },
});

let search = '';
const router = { push: () => {}, replace: () => {}, back: () => {}, prefetch: () => {} };
mock.module('next/navigation', () => ({
  useRouter: () => router,
  useSearchParams: () => new URLSearchParams(search),
  useParams: () => ({}),
  usePathname: () => '/workspaces/new',
}));
mock.module('@/features/providers/auth-provider', () => ({
  useAuth: () => ({ user: { id: 'user-1', email: 'pr-demo@example.test', user_metadata: {} }, isLoading: false }),
}));
mock.module('@/lib/auth/use-signed-out-redirect', () => ({ useSignedOutRedirect: () => {} }));
// The caller owns one workspace, whose account has the GitHub organization
// connected: the account a GitHub-source create would name.
mock.module('@kortix/ui/workspace/sidebar/use-workspace-directory', () => ({
  useWorkspaceDirectory: () => ({
    accounts: [{ account_id: 'user-1', name: 'Personal', account_role: 'owner' }],
    workspaces: [],
    loading: false,
    failedAccountIds: [],
    reusableAccount: null,
    githubSourceAccount: { account_id: 'user-1', name: 'Personal', account_role: 'owner' },
    retryFailed: () => {},
  }),
}));
mock.module('@kortix/ui/internal/hooks/admin/use-admin-role', () => ({ useAdminRole: () => ({ data: null }) }));
mock.module('@/features/billing/global-upgrade-modal', () => ({
  GlobalUpgradeModal: () => createElement('div'),
}));
mock.module('@/features/workspace/account-top-bar', () => ({
  AccountTopBar: () => createElement('header'),
}));

const { NewWorkspacePage } = await import('./new-workspace-page');

async function settle(): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function createWorkspace(): Promise<{ method: string; path: string; body: string }[]> {
  requests.length = 0;
  let renderer: ReactTestRenderer | undefined;
  await act(async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    renderer = create(
      <QueryClientProvider client={client}>
        <UiProvider useViewerId={() => 'user-1'} navigation={{ ...defaultUiNavigation, useRouter: () => router }}>
          <NewWorkspacePage />
        </UiProvider>
      </QueryClientProvider>,
    );
  });
  if (!renderer) throw new Error('page did not render');
  const page = renderer;
  await settle();
  await act(async () => {
    page.root.findByProps({ id: 'workspace-name' }).props.onChange({ target: { value: 'Harbor Lantern' } });
  });
  const form = page.root.findAll((node) => node.type === 'form')[0];
  if (!form) throw new Error('create form not rendered');
  await act(async () => {
    form.props.onSubmit({ preventDefault: () => {} });
  });
  await settle();
  await act(async () => {
    page.unmount();
  });
  return [...requests];
}

test('Create makes a managed workspace and never names the connected organization', async () => {
  search = '';
  const sent = await createWorkspace();
  const writes = sent.filter((request) => request.method !== 'GET');
  expect(writes.map((request) => `${request.method} ${request.path}`)).toEqual(['POST /v1/workspaces']);
  const body = JSON.parse(writes[0]?.body ?? '{}');
  expect(body.name).toBe('Harbor Lantern');
  expect(body).not.toHaveProperty('installation_id');
  expect(body).not.toHaveProperty('account_id');
  expect(JSON.stringify(body)).not.toContain('synthetic-org');
  // Advanced stays collapsed: the account's GitHub connections are never read.
  expect(sent.some((request) => request.path === '/v1/workspaces/github/installations')).toBe(false);
});

test('back from /github/setup naming a GitHub source, Create resumes that pick', async () => {
  search = 'source=github-create';
  const sent = await createWorkspace();
  const writes = sent.filter((request) => request.method !== 'GET');
  expect(writes.map((request) => `${request.method} ${request.path}`)).toEqual(['POST /v1/workspaces/create-repo']);
  expect(JSON.parse(writes[0]?.body ?? '{}')).toMatchObject({ installation_id: '84' });
});
