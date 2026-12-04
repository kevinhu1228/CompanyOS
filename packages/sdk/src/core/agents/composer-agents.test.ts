import { afterEach, describe, expect, test } from 'bun:test';
import type { Agent } from '../runtime/runtime-types';

import { configureKortix } from '../http/config';
import type { ProjectConfigSummary } from '../rest/projects-client';
import {
  composerSelectableAgents,
  projectConfigAgentsToRuntimeAgents,
  resolveComposerAgent,
} from './composer-agents';

/**
 * The composer's agent list, framework-free. Web and mobile both build the
 * picker from these functions, so the rules live here once: hidden agents
 * never show, subagents are dispatched (never picked), `project-manager` is
 * gated on the projects paradigm, and the project default sorts first.
 */

function agent(name: string, extra: Partial<Agent> = {}): Agent {
  return { name, mode: 'primary', ...extra } as unknown as Agent;
}

function config(input: {
  default_agent?: string | null;
  open_code_default_agent?: string | null;
  agents: Array<{ name: string; enabled?: boolean; mode?: string; run?: string | null; title?: string | null }>;
}): ProjectConfigSummary {
  return {
    open_code_default_agent: input.open_code_default_agent ?? null,
    default_agent: input.default_agent,
    agents: input.agents.map((a) => ({
      path: `${a.name}.md`,
      description: null,
      source: 'kortix_yaml',
      ...a,
    })),
  } as unknown as ProjectConfigSummary;
}

describe('projectConfigAgentsToRuntimeAgents', () => {
  test('carries the kortix.yaml title, so a picker names the agent as typed', () => {
    const [reviewer, plain] = projectConfigAgentsToRuntimeAgents(
      config({ agents: [{ name: 'github-pr-reviewer', title: 'GitHub PR Reviewer' }, { name: 'writer', title: null }] }),
    );
    expect(reviewer!.title).toBe('GitHub PR Reviewer');
    expect(plain!.title).toBeUndefined();
  });

  test('a program agent (`run`) names provider `program`: it has no model to pick', () => {
    const [janitor, writer] = projectConfigAgentsToRuntimeAgents(config({ agents: [{ name: 'janitor', run: 'node janitor.js' }, { name: 'writer' }] }));
    expect(janitor!.model).toEqual({ providerID: 'program', modelID: 'janitor' });
    expect(writer!.model).toBeUndefined();
  });


  test('default_agent sorts first and wins over the deprecated open_code_default_agent', () => {
    const agents = projectConfigAgentsToRuntimeAgents(
      config({
        default_agent: 'support',
        open_code_default_agent: 'kortix',
        agents: [{ name: 'kortix' }, { name: 'support' }],
      }),
    );
    expect(agents.map((a) => a.name)).toEqual(['support', 'kortix']);
  });

  test('reads only default_agent: the deprecated open_code_default_agent keeps manifest order', () => {
    expect(
      projectConfigAgentsToRuntimeAgents(
        config({ open_code_default_agent: 'b', agents: [{ name: 'a' }, { name: 'b' }] }),
      ).map((a) => a.name),
    ).toEqual(['a', 'b']);
    expect(
      projectConfigAgentsToRuntimeAgents(config({ agents: [{ name: 'a' }, { name: 'b' }] })).map(
        (a) => a.name,
      ),
    ).toEqual(['a', 'b']);
  });

  test('a disabled manifest agent stays disabled, so no picker offers it', () => {
    const agents = projectConfigAgentsToRuntimeAgents(config({ agents: [{ name: 'off', enabled: false }, { name: 'on' }] }));
    expect(composerSelectableAgents(agents).map((a) => a.name)).toEqual(['on']);
  });
});

describe('composerSelectableAgents', () => {
  const roster = [
    agent('kortix'),
    agent('ghost', { hidden: true }),
    agent('helper', { mode: 'subagent' }),
    agent('project-manager'),
  ];

  const base = { backendUrl: '', getToken: async () => null };
  afterEach(() => configureKortix(base));

  test('isSelectableAgent (#8007): mode and hidden restrict nothing; project-manager only with enableProjects', () => {
    configureKortix({ ...base, featureFlags: { enableProjects: false } });
    expect(composerSelectableAgents(roster).map((a) => a.name)).toEqual(['kortix', 'ghost', 'helper']);
    configureKortix({ ...base, featureFlags: { enableProjects: true } });
    expect(composerSelectableAgents(roster).map((a) => a.name)).toEqual(['kortix', 'ghost', 'helper', 'project-manager']);
  });

  test('includeSubagents changes nothing', () => {
    configureKortix({ ...base, featureFlags: { enableProjects: false } });
    expect(composerSelectableAgents(roster, { includeSubagents: true })).toEqual(composerSelectableAgents(roster));
  });

  test('the starter reflector agents run on a schedule only: no chat picker or Tab cycle offers them', () => {
    configureKortix({ ...base, featureFlags: { enableProjects: false } });
    const withReflectors = [agent('kortix'), agent('memory-reflector'), agent('harness-reflector')];
    expect(composerSelectableAgents(withReflectors).map((a) => a.name)).toEqual(['kortix']);
    expect(composerSelectableAgents(withReflectors, { includeSubagents: true }).map((a) => a.name)).toEqual(['kortix']);
  });

  test('a session bound to a reflector still resolves to it: the trigger runs its named agent', () => {
    configureKortix({ ...base, featureFlags: { enableProjects: false } });
    expect(
      resolveComposerAgent({ agents: [agent('kortix'), agent('memory-reflector')], boundAgent: 'memory-reflector' }),
    ).toEqual({ selected: 'memory-reflector', disabled: false, reason: 'bound' });
  });

  test('nothing to offer from no roster', () => {
    expect(composerSelectableAgents(undefined)).toEqual([]);
  });

  test('drops the OpenCode built-ins the runtime list carries (KRTX-642)', () => {
    configureKortix({ ...base, featureFlags: { enableProjects: false } });
    const runtime = [
      agent('kortix'),
      agent('build', { native: true }),
      agent('plan', { native: true }),
      agent('explore', { mode: 'subagent', native: true }),
      agent('helper', { mode: 'subagent' }),
    ];
    expect(composerSelectableAgents(runtime).map((a) => a.name)).toEqual(['kortix', 'helper']);
  });
});

describe('resolveComposerAgent', () => {
  test('an empty roster refuses an unbound composer', () => {
    expect(resolveComposerAgent({ agents: [], defaultAgent: 'kortix' })).toEqual({
      selected: null,
      disabled: true,
      reason: 'no_access',
    });
  });

  test('a pending roster refuses nothing and shows the pick', () => {
    expect(resolveComposerAgent({ agents: undefined, selectedAgent: 'support' })).toEqual({
      selected: 'support',
      disabled: false,
      reason: 'loading',
    });
  });

  test('pick > bound > accessible default > first accessible', () => {
    const agents = [agent('meta'), agent('kortix')];
    expect(resolveComposerAgent({ agents, selectedAgent: 'kortix', boundAgent: 'meta' }).reason).toBe(
      'selected',
    );
    expect(resolveComposerAgent({ agents, boundAgent: 'meta', defaultAgent: 'kortix' })).toEqual({
      selected: 'meta',
      disabled: false,
      reason: 'bound',
    });
    expect(resolveComposerAgent({ agents, defaultAgent: 'kortix' }).selected).toBe('kortix');
    expect(resolveComposerAgent({ agents, defaultAgent: 'nope' })).toEqual({
      selected: 'meta',
      disabled: false,
      reason: 'first_accessible',
    });
  });
});
