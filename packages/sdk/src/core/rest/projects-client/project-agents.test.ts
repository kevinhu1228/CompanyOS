import { afterEach, describe, expect, test } from 'bun:test';
import { configureKortix } from '../../http/config';
import { isPrimaryAgent, isSelectableAgent, primaryAgents, selectableWorkspaceAgents } from './project-agents';
import type { ProjectConfigSummary } from './projects';

type ConfigAgent = ProjectConfigSummary['agents'][number];

function agent(name: string, extra: Partial<ConfigAgent> = {}): ConfigAgent {
  return { name, path: `.kortix/agents/${name}.md`, description: null, mode: null, ...extra };
}

function config(agents: ConfigAgent[], defaultAgent: string | null = null): ProjectConfigSummary {
  return {
    is_kortix_repo: true,
    signals: {},
    manifest_raw: null,
    default_agent: defaultAgent,
    agent_discovery: 'declarative',
    agents,
  } as ProjectConfigSummary;
}

const base = { backendUrl: '', getToken: async () => null };

afterEach(() => configureKortix(base));

describe('isSelectableAgent', () => {
  test('accepts every enabled agent, whatever its mode or hidden flag', () => {
    expect(isSelectableAgent({ name: 'a', mode: 'primary' })).toBe(true);
    expect(isSelectableAgent({ name: 'b', mode: 'all' })).toBe(true);
    expect(isSelectableAgent({ name: 'c', mode: null })).toBe(true);
    expect(isSelectableAgent({ name: 'd' })).toBe(true);
    expect(isSelectableAgent({ name: 'e', mode: 'subagent' })).toBe(true);
    expect(isSelectableAgent({ name: 'f', hidden: true })).toBe(true);
  });

  test('rejects disabled agents', () => {
    expect(isSelectableAgent({ name: 'c', enabled: false })).toBe(false);
  });

  test('rejects the OpenCode built-ins, which the runtime marks native', () => {
    // The runtime's own agent list carries `native: true` for build/plan/general/
    // explore; they are not project agents and must never reach a picker.
    expect(isSelectableAgent({ name: 'build', mode: 'primary', native: true })).toBe(false);
    expect(isSelectableAgent({ name: 'plan', mode: 'primary', native: true })).toBe(false);
    expect(isSelectableAgent({ name: 'general', mode: 'subagent', native: true })).toBe(false);
    expect(isSelectableAgent({ name: 'explore', mode: 'subagent', native: true })).toBe(false);
  });

  test('gates project-manager behind the projects flag', () => {
    configureKortix({ ...base, featureFlags: { enableProjects: false } });
    expect(isSelectableAgent({ name: 'project-manager' })).toBe(false);
    configureKortix({ ...base, featureFlags: { enableProjects: true } });
    expect(isSelectableAgent({ name: 'project-manager' })).toBe(true);
  });

  test('does not filter by name: a project agent called build (native: false) stays selectable', () => {
    expect(isSelectableAgent({ name: 'build', mode: 'primary' })).toBe(true);
    expect(isSelectableAgent({ name: 'build', mode: 'primary', native: false })).toBe(true);
  });
});

describe('selectableProjectAgents', () => {
  test('returns only the selectable project agents, default first', () => {
    const roster = selectableWorkspaceAgents(
      config(
        [
          agent('engineering', { mode: 'primary' }),
          agent('explore', { mode: 'subagent' }),
          agent('archived', { enabled: false }),
          agent('kortix', { mode: 'primary' }),
        ],
        'kortix',
      ),
    );
    expect(roster.map((a) => a.name)).toEqual(['kortix', 'engineering', 'explore']);
  });

  test('reads only default_agent: the deprecated open_code_default_agent does not reorder', () => {
    const summary = config([agent('a'), agent('b')]);
    summary.open_code_default_agent = 'b';
    expect(selectableWorkspaceAgents(summary).map((a) => a.name)).toEqual(['a', 'b']);
  });

  test('does not mutate the config it reads', () => {
    const summary = config([agent('a'), agent('b')], 'b');
    selectableWorkspaceAgents(summary);
    expect(summary.agents.map((a) => a.name)).toEqual(['a', 'b']);
  });

  test('returns an empty roster for a config without agents', () => {
    expect(selectableWorkspaceAgents(config([]))).toEqual([]);
  });
});

describe('isPrimaryAgent', () => {
  test('true for primary: true', () => {
    expect(isPrimaryAgent({ primary: true })).toBe(true);
    expect(isPrimaryAgent({ primary: false })).toBe(false);
    expect(isPrimaryAgent({ primary: null })).toBe(false);
  });

  test('true for the older mode: primary, in any case or spacing', () => {
    expect(isPrimaryAgent({ mode: 'primary' })).toBe(true);
    expect(isPrimaryAgent({ mode: 'Primary ' })).toBe(true);
  });

  test('false for all, subagent, no mode and an unknown mode', () => {
    expect(isPrimaryAgent({ mode: 'all' })).toBe(false);
    expect(isPrimaryAgent({ mode: 'subagent' })).toBe(false);
    expect(isPrimaryAgent({ mode: null })).toBe(false);
    expect(isPrimaryAgent({})).toBe(false);
    expect(isPrimaryAgent({ mode: 'sidebar' })).toBe(false);
  });
});

describe('primaryAgents', () => {
  const roster = [
    agent('support', { mode: 'primary' }),
    agent('sales', { primary: true }),
    agent('digest', { mode: 'all' }),
    agent('loop'),
    agent('helper', { mode: 'subagent' }),
    agent('off', { mode: 'primary', enabled: false }),
  ];

  test('keeps only selectable agents that declare mode: primary, in order', () => {
    expect(primaryAgents(roster).map((a) => a.name)).toEqual(['support', 'sales']);
  });

  test('keeps a named agent: the default, or the one a session runs, whatever its mode', () => {
    expect(primaryAgents(roster, { include: ['loop', null, undefined, 'helper'] }).map((a) => a.name)).toEqual([
      'support',
      'sales',
      'loop',
      'helper',
    ]);
  });

  test('never brings back a disabled agent by name', () => {
    expect(primaryAgents(roster, { include: ['off'] }).map((a) => a.name)).toEqual(['support', 'sales']);
  });
});
