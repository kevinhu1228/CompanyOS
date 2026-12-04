import { describe, expect, test } from 'bun:test';

import {
  AGENT_SETTINGS_MORE,
  AGENT_SETTINGS_ROWS,
  MY_KORTIX_PLACE,
  PROJECT_PLACE,
  agentSettingsHref,
  currentAgentSettingsKey,
  resolvePlace,
  routePlace,
} from './place';

const P = 'p1';

describe('routePlace', () => {
  test("an agent's page and its direct messages are that agent", () => {
    expect(routePlace(`/workspaces/${P}/admin/agents/support`, P)).toEqual({ kind: 'agent', name: 'support' });
    expect(routePlace(`/workspaces/${P}/admin/agents/support?tab=triggers`, P)).toEqual({ kind: 'agent', name: 'support' });
    expect(routePlace(`/workspaces/${P}/admin/agents/inbox%20triage`, P)).toEqual({ kind: 'agent', name: 'inbox triage' });
    expect(routePlace(`/workspaces/${P}/dm/sales`, P)).toEqual({ kind: 'agent', name: 'sales' });
  });

  test("a session is its agent's, which the caller reads", () => {
    expect(routePlace(`/workspaces/${P}/sessions/s1`, P)).toBe('session');
  });

  test('workspace settings are the project', () => {
    for (const page of ['admin', 'admin/agents', 'admin/skills', 'customize', 'members'])
      expect(routePlace(`/workspaces/${P}/${page}`, P)).toEqual(PROJECT_PLACE);
  });

  test('shared pages, the home and another project decide nothing', () => {
    for (const page of ['sessions', 'review', 'drive', 'files', 'apps', 'artifacts', 'goals', 'calendar'])
      expect(routePlace(`/workspaces/${P}/${page}`, P)).toBeNull();
    expect(routePlace(`/workspaces/${P}`, P)).toBeNull();
    expect(routePlace(`/workspaces/other/admin/agents/support`, P)).toBeNull();
    expect(routePlace(null, P)).toBeNull();
  });
});

describe('resolvePlace', () => {
  const support = { kind: 'agent', name: 'support' } as const;
  test('a rail pick on this page wins over the route', () => {
    expect(resolvePlace({ routed: PROJECT_PLACE, sessionAgent: null, chosen: support, lastAgent: null })).toEqual(support);
  });
  test('a session follows its agent, else the last agent', () => {
    expect(resolvePlace({ routed: 'session', sessionAgent: 'sales', chosen: null, lastAgent: 'support' })).toEqual({ kind: 'agent', name: 'sales' });
    expect(resolvePlace({ routed: 'session', sessionAgent: null, chosen: null, lastAgent: 'support' })).toEqual(support);
  });
  test('a shared page and the home keep the last agent, and start on My Kortix', () => {
    expect(resolvePlace({ routed: null, sessionAgent: null, chosen: null, lastAgent: 'support' })).toEqual(support);
    expect(resolvePlace({ routed: null, sessionAgent: null, chosen: null, lastAgent: null })).toEqual(MY_KORTIX_PLACE);
  });
  test('workspace settings show the settings', () => {
    expect(resolvePlace({ routed: PROJECT_PLACE, sessionAgent: null, chosen: null, lastAgent: 'support' })).toEqual(PROJECT_PLACE);
  });
});

describe("an agent's settings rows", () => {
  const path = `/workspaces/${P}/admin/agents/support`;
  test('each row opens one row of the agent page', () => {
    expect(Object.fromEntries([...AGENT_SETTINGS_ROWS, ...AGENT_SETTINGS_MORE].map((key) => [key, agentSettingsHref(path, key)]))).toEqual({
      overview: path,
      triggers: `${path}?tab=triggers`,
      connectors: `${path}?tab=access&view=connectors`,
      skills: `${path}?tab=access&view=skills`,
      drives: `${path}?tab=access&view=drives`,
      apps: `${path}?tab=access&view=apps`,
      basics: `${path}?tab=basics`,
      people: `${path}?tab=people`,
      subagents: `${path}?tab=access&view=subagents`,
      commands: `${path}?tab=access&view=commands`,
      extensions: `${path}?tab=access&view=extensions`,
      secrets: `${path}?tab=access&view=secrets`,
      actions: `${path}?tab=access&view=permissions`,
      model: `${path}?tab=runtime&view=model`,
      tools: `${path}?tab=access&view=tools`,
      workspace: `${path}?tab=runtime&view=workspace`,
    });
  });

  test("every row's own link makes that row current", () => {
    expect(currentAgentSettingsKey('')).toBe('overview');
    for (const key of [...AGENT_SETTINGS_ROWS, ...AGENT_SETTINGS_MORE])
      expect(currentAgentSettingsKey(agentSettingsHref('', key).replace(/^[^?]*/, ''))).toBe(key);
  });
});
