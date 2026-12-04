import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';

import { buildBreakdownGroups } from './cost-breakdown';
import { CostLevelShell } from './cost-level-shell';
import { buildMemberChart, buildModelChart, formatSpendWindow } from './cost-spend-card';

const baseRange = {
  preset: '30d' as const,
  from: '2026-07-01T00:00:00.000Z',
  to: '2026-07-30T23:59:59.999Z',
};

// A real two-point series so the chart has enough data to render
// (the spend card draws no chart below two points).
const summaryWithChartableSeries = {
  totals: {
    llm_cost: 12.4,
    llm_kortix_cost: 0,
    llm_provider_cost: 12.4,
    compute_cost: 34.02,
    total_cost: 46.42,
    request_count: 100,
    compute_seconds: 3600,
    session_count: 41,
    project_count: 3,
  },
  previous: { total_cost: 37.74 },
  series: [
    { day: '2026-07-01', llm_cost: 1.5, compute_cost: 0.5, total_cost: 2 },
    { day: '2026-07-02', llm_cost: 2, compute_cost: 1, total_cost: 3 },
  ],
  models: [],
};

function render(props: Partial<Parameters<typeof CostLevelShell>[0]> = {}) {
  return renderToStaticMarkup(
    <CostLevelShell
      range={baseRange}
      onRangeChange={() => {}}
      summary={undefined}
      isSummaryLoading={false}
      summaryError={null}
      {...props}
    >
      {props.children ?? <div>child-marker</div>}
    </CostLevelShell>,
  );
}

describe('CostLevelShell', () => {
  test('renders the period tabs, the spend card skeleton and the children', () => {
    const html = render();
    expect(html).toContain('role="tablist"');
    expect(html).toContain('>30d<');
    expect(html).toContain('>Custom<');
    expect(html).toContain('aria-label="Loading cost summary"');
    expect(html).toContain('child-marker');
  });

  test('renders the error banner and the loading skeleton together (stale error during a refetch)', () => {
    const html = render({ isSummaryLoading: true, summaryError: new Error('stale-error') });
    expect(html).toContain('stale-error');
    expect(html).toContain('aria-label="Loading cost summary"');
  });

  test('renders no error banner when summaryError is null', () => {
    expect(render()).not.toContain('data-slot="alert"');
  });

  test('draws the total, its window and the chart for a chartable series', () => {
    const html = render({ summary: summaryWithChartableSeries });
    expect(html).toContain('data-slot="chart"');
    expect(html).toContain('>4,642<');
    expect(html).toContain('Jul 1 – Jul 30');
    expect(html).not.toContain('aria-label="Loading cost summary"');
  });

  test('omits the chart when showChart is false', () => {
    const html = render({ summary: summaryWithChartableSeries, showChart: false });
    expect(html).not.toContain('data-slot="chart"');
  });

  test('stacks tabs, error, spend card, breakdown, list heading with its controls, then the list', () => {
    const html = render({
      summary: {
        ...summaryWithChartableSeries,
        models: [{ provider: 'openai', model: 'order-marker-model', cost: 10, request_count: 3 }],
      },
      summaryError: new Error('order-marker-error'),
      listTitle: 'list-title-marker',
      controls: <button type="button">export-marker</button>,
      children: <div>order-marker-children</div>,
    });
    const order = [
      'role="tablist"',
      'order-marker-error',
      'data-slot="chart"',
      'order-marker-model',
      'list-title-marker',
      'export-marker',
      'order-marker-children',
    ].map((marker) => html.indexOf(marker));
    expect(order.every((index) => index > -1)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });
});

describe('buildBreakdownGroups', () => {
  test('drops kinds with no spend and orders the rest by spend', () => {
    const groups = buildBreakdownGroups({
      ...summaryWithChartableSeries,
      totals: { ...summaryWithChartableSeries.totals, storage_cost: 0 },
      models: [
        { provider: 'a', model: 'm1', cost: 8, request_count: 3 },
        { provider: 'b', model: 'm2', cost: 4.4, request_count: 2 },
      ],
    });
    expect(groups.map((group) => group.key)).toEqual(['compute_cost', 'llm_cost']);
    expect(groups[1]?.requests).toBe(5);
    expect(groups[0]?.requests).toBeNull();
  });
});

describe('formatSpendWindow', () => {
  test('prints the window days, with the year only outside the current year', () => {
    const now = new Date('2026-12-04T00:00:00Z');
    expect(formatSpendWindow(baseRange, 'en-US', now)).toBe('Jul 1 – Jul 30');
    expect(
      formatSpendWindow(
        { preset: 'custom', from: '2025-01-02T00:00:00Z', to: '2025-01-09T00:00:00Z' },
        'en-US',
        now,
      ),
    ).toBe('Jan 2 – Jan 9, 2025');
  });
});

describe('buildModelChart', () => {
  test('gives the top five models a bar each, folds the rest into Other, and fills every day', () => {
    const models = Array.from({ length: 7 }, (_, i) => ({ provider: 'p', model: `m${i}`, cost: 7 - i, request_count: 1 }));
    const { rows, bars } = buildModelChart(
      {
        series: summaryWithChartableSeries.series,
        models,
        model_series: [
          { day: '2026-07-01', provider: 'p', model: 'm0', cost: 2 },
          { day: '2026-07-02', provider: 'p', model: 'm5', cost: 0.5 },
          { day: '2026-07-02', provider: 'p', model: 'm6', cost: 0.25 },
        ],
      },
      'Other',
    );
    expect(bars.map((bar) => bar.label)).toEqual(['m0', 'm1', 'm2', 'm3', 'm4', 'Other']);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ day: '2026-07-01', s0: 2, other: 0 });
    expect(rows[1]).toMatchObject({ day: '2026-07-02', s0: 0, other: 0.75 });
  });

  test('names members, labels unattributed spend, and sums each person per day', () => {
    const { rows, bars } = buildMemberChart(
      {
        series: summaryWithChartableSeries.series,
        members: [
          { user_id: 'user-a', name: 'Ada', cost: 3 },
          { user_id: 'user-b', name: null, cost: 1 },
          { user_id: null, name: null, cost: 0.5 },
        ],
        member_series: [
          { day: '2026-07-01', user_id: 'user-a', cost: 3 },
          { day: '2026-07-02', user_id: null, cost: 0.5 },
        ],
      },
      { other: 'Other', unattributed: 'Unattributed' },
    );
    expect(bars.map((bar) => bar.label)).toEqual(['Ada', 'user-b', 'Unattributed']);
    expect(rows[0]).toMatchObject({ s0: 3, s1: 0, s2: 0 });
    expect(rows[1]).toMatchObject({ s0: 0, s2: 0.5 });
  });

  test('draws the Total/Models switch only when the summary has a model series', () => {
    expect(render({ summary: summaryWithChartableSeries })).not.toContain('>Models<');
    const html = render({
      summary: {
        ...summaryWithChartableSeries,
        models: [{ provider: 'p', model: 'm0', cost: 1, request_count: 1 }],
        model_series: [{ day: '2026-07-01', provider: 'p', model: 'm0', cost: 1 }],
      },
    });
    expect(html).toContain('>Total<');
    expect(html).toContain('>Models<');
    expect(html).not.toContain('>Members<');
  });

  test('adds Members to the switch when the summary has a member series', () => {
    const html = render({
      summary: {
        ...summaryWithChartableSeries,
        members: [{ user_id: 'user-a', name: 'Ada', cost: 1 }],
        member_series: [{ day: '2026-07-01', user_id: 'user-a', cost: 1 }],
      },
    });
    expect(html).toContain('>Members<');
    expect(html).not.toContain('>Models<');
  });
});
