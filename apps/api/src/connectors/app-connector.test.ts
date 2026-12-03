import { describe, expect, test } from 'bun:test';
import { appConnectorEventType, parseAppConnectorManifest } from './app-connector';
import { type GatewayDeps, handleCall } from './gateway';

const manifest = {
  actions: [
    { name: 'deals.get', title: 'Get a deal', description: 'Read one deal.', input_schema: { type: 'object', properties: { id: { type: 'string' } } }, risk: 'read' },
    { name: 'deals.update', description: 'Change a deal.' },
  ],
  events: [
    { type: 'deal.won', title: 'Deal won', description: 'A deal closed as won.', subject: 'deal:<id>', data: { amount: { type: 'number', description: 'Its value.' } } },
  ],
};

describe('parseAppConnectorManifest: an App says what it does and what it emits', () => {
  test('actions become gateway actions bound to the App; events get the full connector type', () => {
    const parsed = parseAppConnectorManifest(manifest, 'pipedrive');
    if ('error' in parsed) throw new Error(parsed.error);
    expect(parsed.actions.map((a) => [a.path, a.name, a.risk, a.binding])).toEqual([
      ['deals.get', 'Get a deal', 'read', { kind: 'app', action: 'deals.get' }],
      // No risk named: write, the safe default for an unknown action.
      ['deals.update', 'deals.update', 'write', { kind: 'app', action: 'deals.update' }],
    ]);
    expect(parsed.events).toEqual([{
      type: 'connector.pipedrive.deal.won', title: 'Deal won', description: 'A deal closed as won.', subject: 'deal:<id>',
      data: { amount: { type: 'number', description: 'Its value.' } },
    }]);
  });

  test('an empty manifest is a connector with nothing yet', () => {
    expect(parseAppConnectorManifest({}, 'x')).toEqual({ actions: [], events: [] });
  });

  test('a wrong shape names the entry that is wrong', () => {
    expect(parseAppConnectorManifest('nope', 'x')).toMatchObject({ error: expect.stringContaining('JSON object') });
    expect(parseAppConnectorManifest({ events: [{ type: 'Deal Won' }] }, 'x')).toMatchObject({ error: expect.stringContaining('events[0].type') });
    expect(parseAppConnectorManifest({ events: [{ type: 'a.b' }, { type: 'a.b' }] }, 'x')).toMatchObject({ error: expect.stringContaining('listed twice') });
    expect(parseAppConnectorManifest({ actions: [{ name: 'go', risk: 'sometimes' }] }, 'x')).toMatchObject({ error: expect.stringContaining('risk') });
    expect(parseAppConnectorManifest({ events: [{ type: 'a.b', data: { amount: { type: 'money' } } }] }, 'x')).toMatchObject({ error: expect.stringContaining('data.amount') });
    expect(parseAppConnectorManifest({ events: Array.from({ length: 101 }, (_, i) => ({ type: `e.t${i}` })) }, 'x')).toMatchObject({ error: expect.stringContaining('at most 100') });
  });

  test("the full type uses the connector's slug as one segment", () => {
    expect(appConnectorEventType('my-crm', 'deal.won')).toBe('connector.my-crm.deal.won');
  });
});

describe('an App connector action runs on the App, with the account credential for that one call', () => {
  const action = parseAppConnectorManifest({ actions: [{ name: 'deals.get', risk: 'read', input_schema: { type: 'object', properties: { id: { type: 'string' } } } }] }, 'crm');
  if ('error' in action) throw new Error(action.error);
  const deps = (calls: unknown[], withApp = true): GatewayDeps => ({
    loadConnectorBySlug: async () => ({
      connectorId: 'connector-synthetic', slug: 'crm', provider: 'app', app: 'crm-connector', baseUrl: null,
      auth: { type: 'bearer', in: 'header', name: null, prefix: null }, hasAuth: true, credentialMode: 'shared', enabled: true,
      connectionLabel: 'sales',
    }),
    loadAction: async () => ({ ...action.actions[0]!, relPath: 'deals.get' }) as never,
    resolveCredential: async () => 'synthetic-crm-token',
    loadPolicies: async () => [],
    recordExecution: async () => 'execution-synthetic',
    // An App connector never sends a raw request: a fetch here would be a bug.
    fetchImpl: async () => { throw new Error('no raw request for an App connector'); },
    ...(withApp ? { callAppAction: async (input) => { calls.push(input); return { status: 200, ok: true, data: { deal: { id: 'd-1', stage: 'won' } } }; } } : {}),
  });
  const call = (d: GatewayDeps) => handleCall(d, {
    projectId: 'project-synthetic', accountId: 'account-synthetic', subject: { userId: 'user-synthetic', groupIds: [] },
    connectorSlug: 'crm', actionPath: 'deals.get', args: { id: 'd-1' },
  });

  test('the App gets the arguments and the resolved credential; its JSON answer is the result', async () => {
    const calls: unknown[] = [];
    const result = await call(deps(calls));
    expect(result.status).toBe('ok');
    expect(result).toHaveProperty('data.deal.stage', 'won');
    expect(calls).toEqual([{ projectId: 'project-synthetic', app: 'crm-connector', action: 'deals.get', args: { id: 'd-1' }, account: { label: 'sales', credential: 'synthetic-crm-token' } }]);
  });

  test('without an App caller the call is refused, never sent elsewhere', async () => {
    const result = await call(deps([], false));
    expect(result.status).not.toBe('ok');
    expect(JSON.stringify(result)).toContain('connector_app_unavailable');
  });
});
