import { beforeEach, expect, test } from 'bun:test';
import React from 'react';
import { type ReactTestRenderer, act, create } from 'react-test-renderer';
import { type ResolvedConfig, useLocalConfigStore, useResolvedConfig } from './local-config';
import type { Agent } from './runtime-data';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const agents: Agent[] = ['writer', 'reviewer'].map((name) => ({
  name,
  mode: 'primary',
  permission: [],
  options: {},
}));
let current: ResolvedConfig | undefined;
function Composer({
  sessionKey,
  latestAgent = 'writer',
}: { sessionKey: string; latestAgent?: string }) {
  current = useResolvedConfig({ agents, models: [], sessionKey, latestAgent });
  return null;
}
function config() {
  if (!current) throw new Error('Composer did not render');
  return current;
}
beforeEach(() => {
  current = undefined;
  useLocalConfigStore.setState({ selectedAgent: null, sessionAgents: {} });
});

test('agent choice belongs to its session and survives reopening the composer', async () => {
  const rendered: { tree?: ReactTestRenderer } = {};
  await act(async () => {
    rendered.tree = create(<Composer sessionKey="session-a" />);
  });
  const { tree } = rendered;
  if (!tree) throw new Error('Composer did not mount');
  await act(async () => config().setAgent('reviewer'));
  expect(config().agent?.name).toBe('reviewer');
  await act(async () => tree.update(<Composer sessionKey="session-b" />));
  expect(config().agent?.name).toBe('writer');
  await act(async () => tree.update(<Composer sessionKey="session-a" />));
  expect(config().agent?.name).toBe('reviewer');
  await act(async () => tree.unmount());
  await act(async () => {
    rendered.tree = create(<Composer sessionKey="session-a" />);
  });
  expect(config().agent?.name).toBe('reviewer');
  await act(async () => rendered.tree?.unmount());
});

test('model choices remain distinct when two sessions use the same agent', async () => {
  const models = ['first', 'second'].map((modelID) => ({
    providerID: 'kortix',
    providerName: 'Kortix',
    modelID,
    modelName: modelID,
  }));
  function ModelComposer({ sessionKey }: { sessionKey: string }) {
    current = useResolvedConfig({ agents, models, sessionKey, latestAgent: 'writer' });
    return null;
  }
  const rendered: { tree?: ReactTestRenderer } = {};
  await act(async () => {
    rendered.tree = create(<ModelComposer sessionKey="model-session-a" />);
  });
  const { tree } = rendered;
  if (!tree) throw new Error('Composer did not mount');
  await act(async () => config().setModel('kortix', 'first'));
  await act(async () => tree.update(<ModelComposer sessionKey="model-session-b" />));
  await act(async () => config().setModel('kortix', 'second'));
  await act(async () => tree.update(<ModelComposer sessionKey="model-session-a" />));
  expect(config().modelKey?.modelID).toBe('first');
  await act(async () => tree.unmount());
});
