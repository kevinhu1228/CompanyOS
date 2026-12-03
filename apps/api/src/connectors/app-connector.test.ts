import { describe, expect, test } from 'bun:test';
import { appConnectorEventType, parseAppConnectorManifest } from './app-connector';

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
