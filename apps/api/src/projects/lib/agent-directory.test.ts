import { describe, expect, test } from 'bun:test';
import type { AgentSpec, LoadedAgents } from '../agents/types';
import { agentPauseReason, agentDirectoryFromAgents, pausedAgents } from './agent-directory';

function spec(name: string, extra: Partial<AgentSpec> = {}): AgentSpec {
  return { name, path: `kortix.yaml#agents.${name}`, enabled: true, connectors: [], permissions: [], env: [], model: null, ...extra } as AgentSpec;
}

describe('agentDirectoryFromAgents', () => {
  test('lists primary agents and the default in manifest order', () => {
    const loaded: LoadedAgents = {
      specs: [spec('marketing', { model: 'anthropic/claude-opus-5-5', primary: true }), spec('writer'), spec('sales')],
      errors: [],
      defaultAgent: 'sales',
    };
    const entries = agentDirectoryFromAgents(loaded, new Map([['sales', 'space-1']]));
    expect(entries.map((b) => b.name)).toEqual(['marketing', 'sales']);
    expect(entries[0]).toEqual({
      name: 'marketing',
      display_name: 'marketing',
      model: 'anthropic/claude-opus-5-5',
      status: 'active',
      is_default: false,
      builtin: false,
      chat_space_id: null,
    });
    expect(entries[1]).toMatchObject({ is_default: true, chat_space_id: 'space-1' });
  });

  test('lists primary agents and the default; every other agent stays out', () => {
    const loaded: LoadedAgents = {
      specs: [spec('support', { primary: true }), spec('digest'), spec('loop'), spec('sales', { primary: true })],
      errors: [],
      defaultAgent: 'loop',
    };
    expect(agentDirectoryFromAgents(loaded, new Map()).map((b) => b.name)).toEqual(['support', 'loop', 'sales']);
  });

  test('a disabled agent is listed as off', () => {
    const entries = agentDirectoryFromAgents({ specs: [spec('legacy', { enabled: false, primary: true })], errors: [] }, new Map());
    expect(entries[0]?.status).toBe('off');
  });

  test('My Kortix comes first only when the project runs it', () => {
    const on = agentDirectoryFromAgents({ specs: [spec('marketing', { primary: true })], errors: [], builtinAgents: { my_kortix: true } as LoadedAgents['builtinAgents'] }, new Map());
    expect(on.map((b) => [b.name, b.display_name, b.builtin])).toEqual([
      ['mykortix', 'My Kortix', true],
      ['marketing', 'marketing', false],
    ]);
    const off = agentDirectoryFromAgents({ specs: [spec('marketing', { primary: true })], errors: [] }, new Map());
    expect(off.map((b) => b.name)).toEqual(['marketing']);
  });
});

describe('agent pause', () => {
  test('a paused agent lists as paused; a disabled one stays off', () => {
    const loaded: LoadedAgents = { specs: [spec('marketing', { primary: true }), spec('legacy', { enabled: false, primary: true })], errors: [] };
    const entries = agentDirectoryFromAgents(loaded, new Map(), new Set(['marketing', 'legacy']));
    expect(entries.map((b) => b.status)).toEqual(['paused', 'off']);
  });

  test('agentPauseReason holds a paused agent only while channels is on', () => {
    const on = { experimental: { channels: true }, paused_agents: ['marketing'] };
    expect(agentPauseReason(on, 'marketing')).toBe('agent marketing is paused');
    expect(agentPauseReason(on, 'sales')).toBeNull();
    expect(agentPauseReason(on, null)).toBeNull();
    expect(agentPauseReason({ paused_agents: ['marketing'] }, 'marketing')).toBeNull();
  });

  test('pausedAgents ignores a malformed value', () => {
    expect([...pausedAgents({ paused_agents: ['a', 3, null, 'b'] })]).toEqual(['a', 'b']);
    expect(pausedAgents({ paused_agents: 'a' }).size).toBe(0);
    expect(pausedAgents(null).size).toBe(0);
  });
});
