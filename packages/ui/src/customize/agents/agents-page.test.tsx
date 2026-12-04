import { qk } from '@kortix/sdk/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, mock, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';

mock.module('../../internal/lib/use-project-can', () => ({
  useProjectCan: () => ({ allowed: false }),
  useProjectPageCans: () => ({}),
}));
mock.module('../use-configure-thread', () => ({
  useConfigureThread: () => ({ pending: false }),
  newConfigPrompt: () => '',
}));

const { AgentsPage } = await import('./agents-page');

// KRTX-3025: the card shows what the configuration grants, not the agent's prose.
describe('AgentsPage access line', () => {
  test('each grant reads All, None or its count', () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(qk.project.detail('synthetic-project'), {
      account_id: 'synthetic-account',
      config: {
        default_agent: 'kortix',
        agents: [
          {
            name: 'kortix',
            path: 'agents/kortix.md',
            mode: 'primary',
            description: 'General knowledge worker.',
            scope: { env: 'all', connectors: 'all', kortix_permissions: 'all', kortix_cli: 'all' },
          },
          {
            name: 'store-builder',
            path: 'agents/store-builder.md',
            mode: 'primary',
            scope: { env: [], connectors: ['notion', 'gmail'], kortix_permissions: 'all', kortix_cli: 'all' },
          },
          {
            name: 'reflector',
            path: 'agents/reflector.md',
            mode: 'primary',
            scope: { env: [], connectors: [], kortix_permissions: 'all', kortix_cli: 'all' },
          },
        ],
      },
    });
    const markup = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <AgentsPage projectId="synthetic-project" />
      </QueryClientProvider>,
    );
    // One grant vocabulary on every surface: All, None, or a count.
    expect(markup).toContain('title="Connectors: All"');
    expect(markup).toContain('title="Connectors: 2"');
    expect(markup).toContain('title="Secrets: None"');
    expect(markup).toContain('title="Permissions: All"');
    for (const absent of ['Full access', 'all permissions', 'No connectors', 'All Kortix actions', 'Default model']) {
      expect(markup).not.toContain(absent);
    }
  });
});

// KRTX-4810: the list shows each agent's role, so a helper My Kortix created
// reads as a subagent at a glance and a promoted one shows as primary.
describe('AgentsPage sections', () => {
  const agentWith = (name: string, extra: Record<string, unknown> = {}) => ({
    name,
    path: `agents/${name}.md`,
    ...extra,
    description: `${name} does its job.`,
    scope: { env: [], connectors: [], kortix_permissions: [], kortix_cli: [] },
  });

  const render = (agents: ReturnType<typeof agentWith>[]) => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(qk.project.detail('synthetic-project'), {
      account_id: 'synthetic-account',
      config: { default_agent: 'lead', agents },
    });
    return renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <AgentsPage projectId="synthetic-project" />
      </QueryClientProvider>,
    );
  };

  /** The card slugs inside one section, in order. */
  const slugsIn = (markup: string, headingId: string) => {
    const start = markup.indexOf(`aria-labelledby="${headingId}"`);
    if (start < 0) return [];
    const end = markup.indexOf('</section>', start);
    return [...markup.slice(start, end).matchAll(/admin\/agents\/([\w-]+)"/g)].map((m) => m[1]);
  };

  // 2026-12-02: `primary: true` (or the older `mode: primary`) is the only difference between agents.
  test('primary agents sit in "In the sidebar"; every other agent, whatever its mode, in "Other agents"', () => {
    const markup = render([
      agentWith('lead', { primary: true }),
      agentWith('sales', { mode: 'primary' }),
      agentWith('helper', { mode: 'subagent' }),
      agentWith('both-ways', { mode: 'all' }),
      agentWith('undeclared'),
    ]);
    expect(slugsIn(markup, 'primary-agents-heading')).toEqual(['lead', 'sales']);
    expect(slugsIn(markup, 'other-agents-heading')).toEqual(['both-ways', 'helper', 'undeclared']);
    expect(markup).not.toContain('>Subagent</span>');
    expect(markup).not.toContain('>Background</span>');
  });
});

// Settings audit 2026-11-14, finding 08: the name a person typed survives.
describe('AgentsPage agent names', () => {
  test('a titled agent shows its title; an untitled one keeps the derived name', () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(qk.project.detail('synthetic-project'), {
      account_id: 'synthetic-account',
      config: {
        default_agent: 'github-pr-reviewer',
        agents: [
          { name: 'github-pr-reviewer', title: 'GitHub PR Reviewer', path: '', mode: 'primary', description: null },
          { name: 'memory-reflector', path: '', mode: 'primary', description: null },
        ],
      },
    });
    const markup = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <AgentsPage projectId="synthetic-project" />
      </QueryClientProvider>,
    );
    expect(markup).toContain('GitHub PR Reviewer');
    expect(markup).not.toContain('Github pr reviewer');
    expect(markup).toContain('Memory reflector');
  });
});
