import { describe, expect, test } from 'bun:test';
import { NextIntlClientProvider } from 'next-intl';
import type { ReactNode } from 'react';
import { renderToStaticMarkup as renderRaw } from 'react-dom/server';

import enMessages from '../../../translations/en.json';

import type { SessionCostDetail } from '@kortix/sdk';

import { SessionCostDetailContent } from './session-cost-detail';

const renderCostDetail = (node: ReactNode) =>
  renderRaw(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      {node}
    </NextIntlClientProvider>,
  );

const detail = {
  session_id: 'session-detail',
  project_id: 'project-detail',
  project_name: 'Research workflows',
  owner_id: 'owner-1',
  owner_type: 'user',
  owner_name: 'Session owner',
  owner_email: 'owner@example.test',
  status: 'running',
  created_at: '2026-07-01T10:00:00.000Z',
  updated_at: '2026-07-01T11:00:00.000Z',
  last_activity_at: '2026-07-01T11:00:00.000Z',
  llm_cost: 1.25,
  llm_kortix_cost: 0,
  llm_provider_cost: 1.25,
  compute_cost: 0.5,
  total_cost: 1.75,
  request_count: 2,
  error_count: 0,
  input_tokens: 100,
  output_tokens: 50,
  cached_tokens: 10,
  cache_write_tokens: 5,
  model_count: 1,
  compute_seconds: 120,
  model_usage: [
    {
      provider: 'anthropic',
      model: 'claude-sonnet',
      request_count: 2,
      error_count: 0,
      input_tokens: 100,
      output_tokens: 50,
      cached_tokens: 10,
      cache_write_tokens: 5,
      cost: 1.25,
      last_at: '2026-07-01T11:00:00.000Z',
    },
  ],
  ledger_entries: [
    {
      kind: 'llm',
      id: 'llm-entry',
      occurred_at: '2026-07-01T11:00:00.000Z',
      cost: 1.25,
      provider: 'anthropic',
      model: 'claude-sonnet',
      request_id: 'request-1',
      status: 200,
      ok: true,
      input_tokens: 100,
      output_tokens: 50,
      cached_tokens: 10,
      cache_write_tokens: 5,
    },
    {
      kind: 'compute',
      id: 'compute-entry',
      started_at: '2026-07-01T10:00:00.000Z',
      ended_at: '2026-07-01T10:02:00.000Z',
      billed_through_at: '2026-07-01T10:02:00.000Z',
      cost: 0.5,
      provider: 'daytona',
      state: 'stopped',
      compute_seconds: 120,
      cpu_cores: 2,
      memory_gb: 4,
      disk_gb: 20,
      gpu_count: 0,
    },
  ],
} satisfies SessionCostDetail;

describe('SessionCostDetailContent', () => {
  test('a session from before its project moved here says which part another workspace paid', () => {
    const html = renderCostDetail(
      <SessionCostDetailContent detail={{ ...detail, billed_elsewhere_cost: 1.75 }} isLoading={false} error={null} />,
    );
    expect(html).toContain('175 credits of this cost were billed to the workspace it moved from.');
    const plain = renderCostDetail(<SessionCostDetailContent detail={detail} isLoading={false} error={null} />);
    expect(plain).not.toContain('billed-elsewhere');
  });

  // The totals, the split by kind and the models are the spend card and the
  // Breakdown above this list, so the list holds the entries only: no tile
  // grid, no model table, no session id or owner header.
  test('renders both ledger kinds as borderless rows, without repeating the totals', () => {
    const html = renderCostDetail(
      <SessionCostDetailContent detail={detail} isLoading={false} error={null} />,
    );

    expect(html).toContain('role="table"');
    expect(html).toContain('claude-sonnet');
    expect(html).toContain('2m');
    expect(html).toContain('2 vCPU');
    expect(html).not.toContain('$');
    expect(html).not.toContain('Session cost details');
    expect(html).not.toContain('Model usage');
    expect(html).not.toContain('<table');
    expect(html).not.toContain('border');
  });

  test('renders loading and error states without stale detail', () => {
    const loading = renderCostDetail(
      <SessionCostDetailContent detail={undefined} isLoading error={null} />,
    );
    const failed = renderCostDetail(
      <SessionCostDetailContent
        detail={undefined}
        isLoading={false}
        error={new Error('detail failed')}
      />,
    );

    expect(loading).toContain('Loading session cost details');
    expect(failed).toContain('Failed to load session cost details');
    expect(failed).toContain('detail failed');
  });

  // Level 3 of the cost explorer, checked against the same defect that made
  // Levels 1 and 2 present a failed fetch as an empty one (see
  // sessions-level.test.tsx). This component was already correct — its
  // skeleton is gated on `isLoading || !detail`, not `isLoading && !detail`
  // — so a detail that was never read renders as loading, never as "no cost
  // entries". Pinned here so the safe form cannot be "tidied" into the
  // broken one: React Query reports `isLoading: false` with a null error and
  // no data in every pending-but-not-fetching state (query disabled, fetch
  // cancelled, retry loop paused while the document is hidden or offline).
  test('a ledger that was never read renders as loading, never as an empty ledger', () => {
    const html = renderCostDetail(
      <SessionCostDetailContent detail={undefined} isLoading={false} error={null} />,
    );

    expect(html).toContain('Loading session cost details');
    expect(html).not.toContain('No cost entries');
  });

  test('renders an explicit empty ledger', () => {
    const html = renderCostDetail(
      <SessionCostDetailContent
        detail={{ ...detail, model_usage: [], ledger_entries: [] }}
        isLoading={false}
        error={null}
      />,
    );

    expect(html).toContain('No cost entries');
    expect(html).toContain('This session has no finalized LLM or compute entries.');
  });
});
