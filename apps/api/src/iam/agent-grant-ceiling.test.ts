/**
 * Non-escalation: a governed agent writes into an agent grant only what it
 * holds itself. Pure half — the writer's permission check is injected.
 */
import { describe, expect, test } from 'bun:test';
import type { AgentGrant } from '@kortix/db';
import { findGrantEscalation, grantAdditions } from './agent-grant-ceiling';
import { AgentGrantMap } from './agent-grant-map';

const grant = (agent: string, over: Partial<AgentGrant> = {}): AgentGrant => ({
  agent,
  permissions: [],
  connectors: [],
  env: [],
  ...over,
});

const writer = grant('merger', {
  permissions: ['project.read', 'project.agent.write', 'project.gitops.merge'],
  connectors: ['github'],
  env: ['GH_TOKEN'],
  apps: ['dash'],
});
const holds = new Set(writer.permissions as string[]);
const ALL = ['project.read', 'project.agent.write', 'project.gitops.merge', 'project.delete'];

async function escalation(before: AgentGrant[], after: AgentGrant[]) {
  return findGrantEscalation({
    writer,
    writerMayPerform: async (action) => holds.has(action),
    allPermissions: ALL,
    before: new Map(before.map((g) => [g.agent, g])),
    after: new Map(after.map((g) => [g.agent, g])),
  });
}

describe('grantAdditions', () => {
  test('lists only what the new grant adds, per dimension', () => {
    const before = grant('a', { permissions: ['project.read'], env: ['A'], apps: ['x'] });
    const after = grant('a', { permissions: ['project.read', 'project.delete'], env: ['a', 'B'], apps: ['X', 'y'] });
    expect(grantAdditions(before, after)).toEqual({
      permissions: ['project.delete'],
      connectors: [],
      secrets: ['B'],
      apps: ['y'],
    });
  });

  test('widening to all adds all; narrowing from all adds nothing', () => {
    expect(grantAdditions(grant('a'), grant('a', { permissions: 'all' })).permissions).toBe('all');
    expect(grantAdditions(grant('a', { connectors: 'all' }), grant('a', { connectors: ['x'] })).connectors).toEqual([]);
    expect(grantAdditions(grant('a', { permissions: 'all' }), grant('a', { permissions: 'all' })).permissions).toEqual([]);
  });

  test('a new agent adds its whole grant; an omitted secrets list means all', () => {
    const added = grantAdditions(undefined, { agent: 'n', permissions: ['project.read'], connectors: [] });
    expect(added.permissions).toEqual(['project.read']);
    expect(added.secrets).toBe('all');
    expect(added.apps).toEqual([]);
  });

  test('"*" inside a list counts as all', () => {
    expect(grantAdditions(grant('a'), grant('a', { apps: ['*'] })).apps).toBe('all');
  });
});

describe('findGrantEscalation', () => {
  test('raising itself to all is refused, naming a permission it lacks', async () => {
    expect(await escalation([writer], [{ ...writer, permissions: 'all' }])).toEqual({
      target: 'merger',
      dimension: 'permissions',
      item: 'project.delete',
    });
  });

  test('granting another agent a subset of its own permissions passes', async () => {
    const helper = grant('helper', { permissions: ['project.read', 'project.agent.write'], connectors: ['github'] });
    expect(await escalation([writer], [writer, helper])).toBeNull();
  });

  test('a secret, connector or App it does not hold is refused', async () => {
    expect(await escalation([writer], [{ ...writer, env: ['GH_TOKEN', 'STRIPE_KEY'] }])).toEqual({
      target: 'merger',
      dimension: 'secrets',
      item: 'STRIPE_KEY',
    });
    expect(await escalation([], [grant('n', { connectors: ['slack'] })])).toMatchObject({ dimension: 'connectors', item: 'slack' });
    expect(await escalation([], [grant('n', { apps: 'all' })])).toMatchObject({ dimension: 'apps', item: 'all' });
  });

  test('secrets compare case-insensitively; an omitted secrets list needs a writer holding all', async () => {
    expect(await escalation([], [grant('n', { env: ['gh_token'] })])).toBeNull();
    expect(await escalation([], [{ agent: 'n', permissions: [], connectors: [] }])).toMatchObject({
      dimension: 'secrets',
      item: 'all',
    });
  });

  test('narrowing or removing an agent while others stay never escalates', async () => {
    const wide = grant('w', { permissions: 'all', connectors: 'all', env: 'all', apps: 'all' });
    expect(await escalation([writer, wide], [writer, grant('w', { permissions: ['project.read'] })])).toBeNull();
    expect(await escalation([writer, wide], [writer])).toBeNull();
  });

  test('naming a subagent it cannot start unattended itself is refused (KRTX-5366)', async () => {
    expect(await escalation([grant('merger')], [grant('merger', { subagents: ['vault'] })])).toEqual({
      target: 'merger',
      dimension: 'subagents',
      item: 'vault',
    });
    expect(await escalation([], [grant('helper', { subagents: ['vault'] })])).toEqual({
      target: 'helper',
      dimension: 'subagents',
      item: 'vault',
    });
  });

  test('naming itself, an agent it may start, the target itself, or keeping a name passes', async () => {
    const lister = { ...writer, subagents: ['reviewer'] };
    const verdict = (before: AgentGrant[], after: AgentGrant[]) =>
      findGrantEscalation({
        writer: lister,
        writerMayPerform: async (action) => holds.has(action),
        allPermissions: ALL,
        before: new Map(before.map((g) => [g.agent, g])),
        after: new Map(after.map((g) => [g.agent, g])),
      });
    expect(await verdict([], [grant('helper', { subagents: ['merger', 'reviewer', 'helper'] })])).toBeNull();
    expect(await verdict([grant('a', { subagents: ['vault'] })], [grant('a', { subagents: ['vault'] })])).toBeNull();
  });

  test('a writer holding all may grant all', async () => {
    const full = grant('root', { permissions: 'all', connectors: 'all', env: 'all', apps: 'all' });
    const result = await findGrantEscalation({
      writer: full,
      writerMayPerform: async () => true,
      allPermissions: ALL,
      before: new Map(),
      after: new Map([['n', grant('n', { permissions: 'all', connectors: 'all', env: 'all', apps: 'all' })]]),
    });
    expect(result).toBeNull();
  });
});

describe('findGrantEscalation: governance and the default agent (grant maps from the shared builder)', () => {
  const wide = grant('w', { permissions: 'all', connectors: 'all', env: 'all', apps: 'all' });
  const narrow = grant('n', { permissions: ['project.read'] });
  const governed = (grants: AgentGrant[], defaultGrant: AgentGrant | null) => new AgentGrantMap(grants.map((g) => [g.agent, g]), { governed: true, defaultGrant });
  const ungoverned = () => new AgentGrantMap([], { governed: false, defaultGrant: null });
  const full = grant('root', { permissions: 'all', connectors: 'all', env: 'all', apps: 'all' });
  const verdict = (before: AgentGrantMap, after: AgentGrantMap, by: AgentGrant = writer, may: (action: string) => boolean = (a) => holds.has(a)) =>
    findGrantEscalation({ writer: by, writerMayPerform: async (action) => may(action), allPermissions: ALL, before, after });

  test('governed before, ungoverned after (the agents map gone): refused, naming the governance rule', async () => {
    expect(await verdict(governed([writer, wide], writer), ungoverned())).toEqual({ target: 'merger', dimension: 'governance', item: 'agents' });
  });

  test('a writer that holds every grant may leave the workspace ungoverned', async () => {
    expect(await verdict(governed([full, wide], full), ungoverned(), full, () => true)).toBeNull();
  });

  test('every agent disabled (still governed, the default agent unchanged): not a widening', async () => {
    expect(await verdict(governed([writer, wide], null), governed([], null))).toBeNull();
  });

  test('ungoverned before and after: nothing was governed, nothing widens', async () => {
    expect(await verdict(ungoverned(), ungoverned())).toBeNull();
  });

  test('default_agent removed while agents remain: the default session widens to no restriction, refused', async () => {
    expect(await verdict(governed([writer, wide], writer), governed([writer, wide], null))).toEqual({
      target: 'default',
      dimension: 'permissions',
      item: 'project.delete',
    });
  });

  test('default_agent pointed at an agent with a grant the writer does not hold: refused', async () => {
    expect(await verdict(governed([writer, wide], writer), governed([writer, wide], wide))).toMatchObject({ target: 'default', dimension: 'permissions' });
  });

  test('default_agent pointed at an agent whose grant the writer holds: passes', async () => {
    expect(await verdict(governed([writer, narrow], writer), governed([writer, narrow], narrow))).toBeNull();
  });

  test('a writer that holds every grant may remove default_agent or point it anywhere', async () => {
    expect(await verdict(governed([full, wide], full), governed([full, wide], null), full, () => true)).toBeNull();
    expect(await verdict(governed([full, narrow], narrow), governed([full, narrow], full), full, () => true)).toBeNull();
  });

  test('maps that do not come from the builder carry no governance: removing every agent there is a removal', async () => {
    expect(await escalation([writer, wide], [])).toBeNull();
  });

  test('My Kortix turned on (builtin_agents.my_kortix): a governed writer without every grant is refused; a writer that holds every grant may', async () => {
    const { grantsOfManifestText } = await import('../projects/agents/grants');
    const manifest = 'default_agent: merger\nagents:\n  merger:\n    kortix_permissions: [project.read]\n';
    const before = grantsOfManifestText(manifest);
    const after = grantsOfManifestText(`builtin_agents:\n  my_kortix: true\n${manifest}`);
    expect(await verdict(before, after)).toMatchObject({ target: 'mykortix', dimension: 'permissions' });
    expect(await verdict(before, after, full, () => true)).toBeNull();
    expect(await verdict(after, before)).toBeNull();
  });
});
