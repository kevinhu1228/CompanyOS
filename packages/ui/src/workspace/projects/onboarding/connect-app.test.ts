import { describe, expect, test } from 'bun:test';

import type { ConnectorDraftInput, OAuth2ConnectionStatus } from '@kortix/sdk';

import {
  connectApp,
  connectMcpApp,
  connectReturnUrl,
  connectionSlugFor,
  McpSignInFailedError,
  McpSignInUnavailableError,
  onboardingConnectRoute,
  type ConnectAppDeps,
  type ConnectMcpAppDeps,
} from './connect-app';

const gmail = { slug: 'gmail', name: 'Gmail', provider: 'composio' as const };

function deps(overrides: Partial<ConnectAppDeps> = {}) {
  const calls: string[] = [];
  const drafts: ConnectorDraftInput[] = [];
  const base: ConnectAppDeps = {
    create: async (_projectId, draft) => {
      calls.push('create');
      drafts.push(draft);
      return { ok: true };
    },
    start: async () => {
      calls.push('start');
      return { connected: false, connectUrl: 'https://auth.test' };
    },
    finalize: async () => {
      calls.push('finalize');
      return { connected: true };
    },
    // Runs start then finalize, the way the popup flow does.
    runFlow: async (start, finalize) => {
      calls.push('popup');
      await start();
      await finalize();
      return { connected: true };
    },
    ...overrides,
  };
  return { base, calls, drafts };
}

describe('connectApp', () => {
  // The popup must open inside the click, before any request, or the
  // browser blocks it. So the connector is created INSIDE the flow's start.
  test('opens the popup first, then adds the connector, then signs in', async () => {
    const { base, calls, drafts } = deps();

    await connectApp(
      { projectId: 'p1', app: gmail, connectorSlug: 'gmail-r1', created: false },
      base,
    );

    expect(calls).toEqual(['popup', 'create', 'start', 'finalize']);
    expect(drafts.map((d) => [d.slug, d.app, d.provider])).toEqual([
      ['gmail-r1', 'gmail', 'composio'],
    ]);
  });

  // A retry after a closed popup must not leave a second connector behind.
  test('a retry reuses the connector it already added', async () => {
    const { base, calls } = deps();

    await connectApp(
      { projectId: 'p1', app: gmail, connectorSlug: 'gmail-r1', created: true },
      base,
    );

    expect(calls).toEqual(['popup', 'start', 'finalize']);
  });

  test('reports the add as soon as it lands, even if sign-in then fails', async () => {
    let added = false;
    const { base } = deps({
      start: async () => {
        throw new Error('The connection popup closed before authorization completed.');
      },
    });

    await expect(
      connectApp(
        { projectId: 'p1', app: gmail, connectorSlug: 'gmail-r1', created: false },
        base,
        () => {
          added = true;
        },
      ),
    ).rejects.toThrow('popup closed');
    expect(added).toBe(true);
  });

  test('a manifest sync error stops before sign-in', async () => {
    const { base, calls } = deps({
      create: async () => ({
        ok: true,
        sync: { errors: [{ slug: 'gmail-r1', error: 'bad yaml' }] },
      }),
    });

    await expect(
      connectApp({ projectId: 'p1', app: gmail, connectorSlug: 'gmail-r1', created: false }, base),
    ).rejects.toThrow('bad yaml');
    expect(calls).toEqual(['popup']);
  });
});

describe('connectionSlugFor', () => {
  test('keeps the slug a first attempt chose', () => {
    expect(connectionSlugFor(gmail, 'gmail-keep', [], () => 'x')).toBe('gmail-keep');
  });

  test('proposes a fresh slug that the project does not already use', () => {
    let n = 0;
    expect(connectionSlugFor(gmail, undefined, ['gmail-r1'], () => `r${++n}`)).toBe('gmail-r2');
  });
});

describe('onboardingConnectRoute', () => {
  test('a managed app signs in through Composio', () => {
    expect(
      onboardingConnectRoute({
        kind: 'composio',
        slug: 'clickup',
        name: 'ClickUp',
        composio: { slug: 'clickup', name: 'ClickUp' },
      }),
    ).toEqual({ kind: 'composio', slug: 'clickup', name: 'ClickUp' });
  });

  // The bug: a Kortix catalogue app (Linear, Atlassian, GitHub) is an MCP
  // entry, and its Connect sent the person to the Settings detail page.
  test('a one-click Kortix catalogue app signs in to its own MCP server', () => {
    expect(
      onboardingConnectRoute({
        kind: 'mcp',
        slug: 'atlassian',
        name: 'Atlassian',
        mcpUrl: 'https://mcp.atlassian.test/v1/mcp',
        oneClick: true,
      }),
    ).toEqual({ kind: 'mcp', url: 'https://mcp.atlassian.test/v1/mcp', name: 'Atlassian' });
  });

  test('an app that needs setup has no in-place route', () => {
    expect(onboardingConnectRoute({ kind: 'mcp', slug: 'x', name: 'X', mcpUrl: 'https://x.test/mcp' })).toBeNull();
    expect(onboardingConnectRoute({ kind: 'openapi', slug: 'y', name: 'Y', oneClick: true })).toBeNull();
    expect(onboardingConnectRoute({ kind: 'kortix', slug: 'slack', name: 'Slack', oneClick: true })).toBeNull();
  });
});

describe('connectMcpApp', () => {
  const atlassian = { name: 'Atlassian', url: 'https://mcp.atlassian.test/v1/mcp' };
  const input = {
    projectId: 'p1',
    app: atlassian,
    connectorSlug: 'atlassian',
    takenSlugs: [] as string[],
    returnUrl: connectReturnUrl('https://app.test'),
  };

  function mcpDeps(options: {
    syncError?: string | null;
    signInPending?: boolean;
    signInUrl?: string | null;
    statuses?: OAuth2ConnectionStatus['status'][];
  } = {}) {
    const calls: string[] = [];
    const drafts: ConnectorDraftInput[] = [];
    const statuses = [...(options.statuses ?? ['pending', 'active'])];
    let redirect: string | undefined;
    const deps: ConnectMcpAppDeps = {
      mcp: {
        createConnector: async (_projectId, draft) => {
          calls.push('create');
          drafts.push(draft);
          return { syncError: options.syncError ?? null, signInPending: options.signInPending ?? true };
        },
        createMemberAccount: async () => {
          throw new Error('onboarding never makes a personal account');
        },
        projectAccount: async () => {
          calls.push('account');
          return { connection_id: 'c1' };
        },
        grantAccess: async () => undefined,
        startSignIn: async (_projectId, connectionId, returnUrl) => {
          calls.push(`sign-in:${connectionId}:${returnUrl}`);
          return options.signInUrl === undefined ? 'https://consent.test' : options.signInUrl;
        },
      },
      oauthStatus: async () => ({ status: statuses.length > 1 ? statuses.shift()! : statuses[0]! }),
      runFlow: async (start, finalize) => {
        calls.push('popup');
        const started = await start();
        redirect = started.connectUrl;
        for (let poll = 0; poll < 5; poll++) {
          if ((await finalize()).connected) return { connected: true };
        }
        throw new Error('not connected');
      },
    };
    return { deps, calls, drafts, redirect: () => redirect };
  }

  test('opens the popup, adds the MCP connector as the project, signs it in, returns to /connect/done', async () => {
    const { deps, calls, drafts, redirect } = mcpDeps();
    const created: string[] = [];

    await connectMcpApp(input, deps, (slug) => created.push(slug));

    expect(calls).toEqual([
      'popup',
      'create',
      'account',
      'sign-in:c1:https://app.test/connect/done',
    ]);
    expect(drafts.map((d) => [d.slug, d.provider, d.url, d.authorization_strategy])).toEqual([
      ['atlassian', 'mcp', atlassian.url, 'project'],
    ]);
    expect(redirect()).toBe('https://consent.test');
    expect(created).toEqual(['atlassian']);
  });

  test('a retry signs in the connector it already added', async () => {
    const { deps, calls } = mcpDeps({ statuses: ['error', 'pending', 'active'] });

    await connectMcpApp({ ...input, existingSlug: 'atlassian' }, deps);

    expect(calls).not.toContain('create');
    expect(calls).toContain('sign-in:c1:https://app.test/connect/done');
  });

  // A pending sign-in returns syncError null, so "no sign-in URL" must never
  // read as connected: the row would go quiet and never say Connected.
  test('a server with no one-click sign-in fails instead of reporting success', async () => {
    const { deps } = mcpDeps({ signInUrl: null });

    await expect(connectMcpApp(input, deps)).rejects.toBeInstanceOf(McpSignInUnavailableError);
    await expect(connectMcpApp({ ...input, existingSlug: 'atlassian' }, deps)).rejects.toBeInstanceOf(
      McpSignInUnavailableError,
    );
  });

  test('a denied consent stops the wait', async () => {
    const { deps } = mcpDeps({ statuses: ['pending', 'error'] });

    await expect(connectMcpApp(input, deps)).rejects.toBeInstanceOf(McpSignInFailedError);
  });

  test('a token the account already held is not a new sign-in', async () => {
    const { deps } = mcpDeps({ statuses: ['active'] });

    await expect(connectMcpApp({ ...input, existingSlug: 'atlassian' }, deps)).rejects.toThrow('not connected');
  });
});
