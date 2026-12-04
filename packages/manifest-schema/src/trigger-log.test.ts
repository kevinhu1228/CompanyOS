import { describe, expect, test } from 'bun:test';
import Ajv from 'ajv/dist/2020';
import { validateManifest } from './index';
import { KORTIX_JSON_SCHEMA } from './json-schema';
import { normalizeTriggerEntry } from './trigger-shape';

const schema = new Ajv({ strict: false, allErrors: true }).compile(KORTIX_JSON_SCHEMA);
const base = { agents: { sales: { prompt: 'Sell.' } } };
const withTrigger = (on: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  ...base,
  triggers: [{ slug: 'inbound', on, run: { agent: 'sales', prompt: 'New: {{ event.data.text }}' }, ...extra }],
});

describe('on: { event } without a connector or App is a handler on the workspace event log', () => {
  test('one type, a list of globs, and the source and subject narrowing map to type log', () => {
    expect(normalizeTriggerEntry({ slug: 'l', on: { event: 'email.message.received' }, run: { prompt: 'x' } }))
      .toEqual({ slug: 'l', type: 'log', events: ['email.message.received'], prompt: 'x' });
    expect(normalizeTriggerEntry({
      slug: 'l', on: { event: ['slack.*', '*.message.received'], source: 'slack:*', subject: 'T1*' }, run: { prompt: 'x', session: 'keyed', session_key: '{{ event.subject }}' },
    })).toEqual({
      slug: 'l', type: 'log', events: ['slack.*', '*.message.received'], event_source: 'slack:*', event_subject: 'T1*',
      prompt: 'x', session_mode: 'keyed', session_key: '{{ event.subject }}',
    });
  });

  test('a connector event and an App event keep their meaning', () => {
    expect(normalizeTriggerEntry({ slug: 'e', on: { event: 'PR', connector: 'github' }, run: { prompt: 'x' } }))
      .toMatchObject({ type: 'event', event: 'PR', connector: 'github' });
    expect(normalizeTriggerEntry({ slug: 'a', on: { event: 'r', app: 'b' }, run: { prompt: 'x' } }))
      .toMatchObject({ type: 'app', app: 'b' });
  });

  test('the imperative validator and the JSON schema accept a valid log handler', () => {
    for (const on of [
      { event: 'email.message.received' },
      { event: ['slack.message.received', 'teams.message.received'] },
      { event: '*.message.received', source: 'email:*' },
      { event: 'sales.lead.qualified', subject: 'lead-42' },
      { event: '*' },
    ]) {
      const manifest = withTrigger(on);
      expect(validateManifest(manifest).issues.filter((i) => i.severity === 'error')).toEqual([]);
      expect(schema(manifest)).toBe(true);
    }
  });

  test('both validators refuse a malformed type and an empty list', () => {
    for (const on of [{ event: 'Has Spaces' }, { event: [] }, { event: Array.from({ length: 21 }, (_, i) => `t.e${i}`) }]) {
      const manifest = withTrigger(on);
      expect(validateManifest(manifest).valid).toBe(false);
      expect(schema(manifest)).toBe(false);
    }
  });

  test('the imperative validator refuses a schedule key on a log handler', () => {
    expect(validateManifest(withTrigger({ event: 'x.y' }, { max_lateness: '5m' })).valid).toBe(false);
    const flat = { ...base, triggers: [{ slug: 'f', type: 'log', events: ['x.y'], cron: '0 0 9 * * *', agent: 'sales', prompt: 'x' }] };
    expect(validateManifest(flat).valid).toBe(false);
    expect(schema(flat)).toBe(false);
  });

  test('a flat log trigger carries its fields; another type may not', () => {
    const flat = { ...base, triggers: [{ slug: 'f', type: 'log', events: ['app.shop.*'], agent: 'sales', prompt: 'x' }] };
    expect(validateManifest(flat).valid).toBe(true);
    expect(schema(flat)).toBe(true);
    const wrong = { ...base, triggers: [{ slug: 'f', type: 'cron', cron: '0 0 9 * * *', events: ['x.y'], agent: 'sales', prompt: 'x' }] };
    expect(validateManifest(wrong).valid).toBe(false);
    expect(schema(wrong)).toBe(false);
  });
});
