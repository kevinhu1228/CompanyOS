import { describe, expect, mock, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';

import type { UnifiedTrigger } from '@kortix/sdk';

// The runtime half of the Triggers page draws the kortix.yaml list's row: the
// tile, the name over `<event or schedule> → <do>`, the next run over the last
// run, and one ⋯ menu for pause/resume, run and delete. A one-shot that
// already fired (`state: 'done'`) reads Done. Hooks are mocked by module.

const AT = '2026-10-31T20:10:00.000Z';

function row(id: string, state: UnifiedTrigger['state'], source: UnifiedTrigger['source']): UnifiedTrigger {
  return {
    id,
    origin: 'runtime',
    name: id,
    prompt: `prompt ${id}`,
    agent: 'default',
    state,
    source,
    target: { kind: 'agent', agent: 'default' },
    next_fire_at: null,
    last_fired_at: null,
    last_status: null,
    last_error: null,
  };
}

let rows: UnifiedTrigger[] = [];
const idle = { isPending: false, variables: undefined, mutate: () => {} };

const sdkReact = await import('@kortix/sdk/react');
mock.module('@kortix/sdk/react', () => ({
  ...sdkReact,
  useUnifiedTriggers: () => ({ data: { triggers: rows }, update: idle, run: idle, remove: idle }),
}));

const { RuntimeTriggers, oneShotText, runtimeWhenText, sortRuntimeRows } = await import('./runtime-triggers');
const { TooltipProvider } = await import('../../primitives/tooltip');

function render(list: UnifiedTrigger[]) {
  rows = list;
  return renderToStaticMarkup(
    <TooltipProvider>
      <RuntimeTriggers projectId="p1" />
    </TooltipProvider>,
  );
}

/** The markup of the `<li>` for one trigger id. */
function rowHtml(html: string, id: string): string {
  const start = html.indexOf(`data-trigger-id="${id}"`);
  expect(start).toBeGreaterThan(-1);
  const end = html.indexOf('</li>', start);
  return html.slice(start, end);
}

describe('RuntimeTriggers — the kortix.yaml row, actions in one menu', () => {
  const done = row('trigger.done', 'done', { type: 'schedule', at: AT });
  const paused = row('trigger.paused', 'paused', { type: 'schedule', every: '4h' });
  const active = row('trigger.active', 'active', { type: 'schedule', cron: '0 9 * * *' });

  test('a done row reads Done; no row carries an inline switch or play button', () => {
    const html = render([done, paused, active]);
    expect(rowHtml(html, 'trigger.done')).toContain('>Done</span>');
    expect(rowHtml(html, 'trigger.paused')).toContain('>Paused</span>');
    expect(html).not.toContain('role="switch"');
    expect(html).not.toContain('aria-label="Run now"');
  });

  test('every row has one ⋯ menu named after it', () => {
    const html = rowHtml(render([active]), 'trigger.active');
    expect(html).toContain('aria-haspopup="menu"');
    expect(html).toContain(': trigger.active"');
  });

  test('done rows list after active and paused rows', () => {
    const html = render([done, paused, active]);
    const order = ['trigger.paused', 'trigger.active', 'trigger.done'].map((id) =>
      html.indexOf(`data-trigger-id="${id}"`),
    );
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });
});

describe('runtimeWhenText: `<event or schedule> → <do>`', () => {
  test('each source and target reads as the kortix.yaml rows do', () => {
    const at = (source: UnifiedTrigger['source'], target: UnifiedTrigger['target']) =>
      runtimeWhenText({ ...row('x', 'active', source), target });
    expect(at({ type: 'log', events: ['lead.created'] }, { kind: 'agent', agent: 'sales' })).toBe('lead.created → Run sales');
    expect(at({ type: 'schedule', cron: '0 9 * * 1' }, { kind: 'session', session_id: 'abcdef0123', session_name: 'Weekly review' })).toBe(
      'Every Monday at 09:00 → Wake Weekly review',
    );
    expect(at({ type: 'schedule', every: '4h' }, { kind: 'session', session_id: 'abcdef0123' })).toBe('Every 4 hours → Wake abcdef01');
    expect(at({ type: 'webhook' }, { kind: 'app', app: 'orders' })).toBe('Webhook → Call orders');
    expect(at({ type: 'change_request', base: 'main' }, { kind: 'agent', agent: 'qa' })).toBe('change_request.merged into main → Run qa');
  });
});

describe('oneShotText', () => {
  test('formats `at` in the locale, with date and time', () => {
    expect(oneShotText({ type: 'schedule', at: AT }, 'en')).toBe(
      new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(AT)),
    );
  });

  test('is null for a recurring schedule, a non-schedule source and a bad date', () => {
    expect(oneShotText({ type: 'schedule', cron: '0 9 * * *', at: AT }, 'en')).toBeNull();
    expect(oneShotText({ type: 'webhook', at: AT }, 'en')).toBeNull();
    expect(oneShotText({ type: 'schedule', at: 'not a date' }, 'en')).toBeNull();
  });
});

describe('sortRuntimeRows', () => {
  test('keeps the order within each group', () => {
    const a = row('a', 'done', { type: 'schedule', at: AT });
    const b = row('b', 'active', { type: 'schedule', every: '1h' });
    const c = row('c', 'done', { type: 'schedule', at: AT });
    const d = row('d', 'paused', { type: 'schedule', every: '1h' });
    expect(sortRuntimeRows([a, b, c, d]).map((r) => r.id)).toEqual(['b', 'd', 'a', 'c']);
  });
});
