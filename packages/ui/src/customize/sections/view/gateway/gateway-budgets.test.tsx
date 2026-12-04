import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

// `act` needs the flag React 18+ expects (the same line apps/web act tests set).
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });

import type { GatewayBudgetRow, GatewayBudgetsResponse } from '@kortix/sdk';

/**
 * The budgets panel reads every meter, percentage and alert from that budget's
 * own `spent_usd` (KRTX-1725). It used to divide month-to-date spend by the
 * limit, so a $20/day budget with $15 today and $280 this month read
 * "1400% used" under "Budget exceeded" while the gateway admitted requests.
 *
 * Spend and limits read in credits (1 credit = $0.01); the API keeps USD.
 */

let data: GatewayBudgetsResponse;
// The project's agents, from its config (`useVisibleAgents`).
let agents: Array<{ name: string; title?: string }> = [];
// Every budget write the panel sent.
const writes: unknown[] = [];
mock.module('@kortix/sdk/react', () => ({
  useGatewayBudgets: () => ({ data }),
  useVisibleAgents: () => agents,
  useSetGatewayBudget: () => ({ mutate: (input: unknown) => writes.push(input), isPending: false }),
  useDeleteGatewayBudget: () => ({ mutate: () => {}, isPending: false }),
}));
// The dialog's shell renders through a portal, which the test renderer cannot
// traverse; the shell is not the subject, so render it inline and keep the
// segmented controls (the Tabs primitive) real.
const host = (tag: string) =>
  function Collaborator({ children, ...props }: React.PropsWithChildren<Record<string, unknown>>) {
    return React.createElement(tag, props, children);
  };
mock.module(
  '../../../../primitives/modal',
  () =>
    Object.fromEntries(
      ['Modal', 'ModalBody', 'ModalContent', 'ModalDescription', 'ModalFooter', 'ModalHeader', 'ModalTitle'].map(
        (name) => [name, host('div')],
      ),
    ),
);

const { GatewayBudgetSection, budgetLimitInput, budgetLimitUsd } = await import('./gateway-budgets');

const RESET = '2026-10-14T00:00:00.000Z';
const budget = (row: Partial<GatewayBudgetRow>): GatewayBudgetRow => ({
  budget_id: crypto.randomUUID(),
  scope: 'project',
  subject_user_id: null,
  limit_usd: 20,
  period: 'day',
  action: 'block',
  period_start: '2026-10-13T00:00:00.000Z',
  resets_at: RESET,
  ...row,
});

function text(): string {
  return renderToStaticMarkup(<GatewayBudgetSection projectId="p1" canWrite />)
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

// The reset time is formatted in the viewer's zone: pin it. ICU versions join
// the date and the time with ", " or " at ".
const resets = (day: string) => new RegExp(`Resets ${day}(,| at) 12:00 AM UTC`);
let zone: string | undefined;
beforeAll(() => {
  zone = process.env.TZ;
  process.env.TZ = 'UTC';
});
afterAll(() => {
  // Bun keeps its Intl default zone after `delete process.env.TZ`: reassign.
  process.env.TZ = zone ?? 'UTC';
});

describe('GatewayBudgetSection', () => {
  test('a $20/day budget with $15 today and $280 this month reads 75% of the day, with no exceeded banner', () => {
    data = {
      project_spend: { requests: 900, cost: 280 },
      budgets: [budget({ spent_usd: 15 })],
      members: [],
    };
    const out = text();
    expect(out).toContain('1,500 of 2,000 credits today · Blocks requests at the limit');
    expect(renderToStaticMarkup(<GatewayBudgetSection projectId="p1" canWrite />)).toContain(
      'aria-valuenow="75"',
    );
    expect(out).toMatch(resets('Oct 14'));
    expect(out).not.toContain('Budget exceeded');
    expect(out).not.toContain('Approaching budget');
    expect(out).not.toContain('28,000');
    expect(out).not.toContain('$');
  });

  test("a member cap reads the spend of its own period, not the member's month", () => {
    data = {
      project_spend: { requests: 900, cost: 280 },
      budgets: [budget({ scope: 'member', subject_user_id: 'u1', limit_usd: 5, spent_usd: 1 })],
      members: [{ user_id: 'u1', email: 'alice@example.test', requests: 300, cost: 50, tokens: 1 }],
    };
    const out = text();
    expect(out).toContain('alice@example.test 100 20% of 500 credits');
    expect(out).not.toContain('Budget exceeded');
    expect(out).not.toContain('Approaching budget');
  });

  test('an exhausted member cap and an approaching weekly cap alert with their reset time', () => {
    data = {
      project_spend: { requests: 900, cost: 280 },
      budgets: [
        budget({ scope: 'member', subject_user_id: 'u1', limit_usd: 5, spent_usd: 6 }),
        budget({
          scope: 'project',
          limit_usd: 100,
          period: 'week',
          action: 'warn',
          spent_usd: 85,
          resets_at: '2026-10-19T00:00:00.000Z',
        }),
      ],
      members: [{ user_id: 'u1', email: 'alice@example.test', requests: 300, cost: 6, tokens: 1 }],
    };
    const out = text();
    expect(out).toContain('Budget exceeded');
    expect(out).toMatch(
      new RegExp(`alice@example\\.test — over limit · ${resets('Oct 14').source}`),
    );
    expect(out).toMatch(new RegExp(`Workspace — 85% used · ${resets('Oct 19').source}`));
    expect(out).toContain('8,500 of 10,000 credits this week · Warns at the limit, never blocks');
    expect(out).toContain('alice@example.test 600 120% of 500 credits');
  });

  test("a member cap with no spend this month alerts with its member's email and keeps a row to edit it", () => {
    data = {
      project_spend: { requests: 0, cost: 0 },
      budgets: [
        budget({
          scope: 'member',
          subject_user_id: 'u2',
          subject_email: 'quiet@example.test',
          period: 'week',
          limit_usd: 10,
          spent_usd: 9,
        }),
      ],
      members: [],
    };
    const out = text();
    expect(out).toContain('Approaching budget');
    expect(out).toContain('quiet@example.test — 90% used');
    expect(out).not.toContain('A member');
    // The row carries the cap and its Remove control.
    expect(out).toContain('quiet@example.test 900 90% of 1,000 credits Edit cap Remove');
  });

  describe('a server older than KRTX-1725 sends no spent_usd', () => {
    test('a monthly project cap reads month-to-date spend, so an exceeded cap still says so', () => {
      data = {
        project_spend: { requests: 900, cost: 60 },
        budgets: [budget({ period: 'month', limit_usd: 50, spent_usd: undefined })],
        members: [],
      };
      const out = text();
      expect(out).toContain('6,000 of 5,000 credits this month · Blocks requests at the limit');
      expect(out).toContain('Budget exceeded');
      expect(out).toContain('Workspace — over limit');
    });

    test("a monthly member cap reads the member's month-to-date spend", () => {
      data = {
        project_spend: { requests: 900, cost: 60 },
        budgets: [
          budget({
            scope: 'member',
            subject_user_id: 'u1',
            period: 'month',
            limit_usd: 5,
            spent_usd: undefined,
          }),
        ],
        members: [
          { user_id: 'u1', email: 'alice@example.test', requests: 3, cost: 4.5, tokens: 1 },
        ],
      };
      const out = text();
      expect(out).toContain('alice@example.test 450 90% of 500 credits');
      expect(out).toContain('alice@example.test — 90% used');
    });

    test('a daily cap shows its limit with no spend, percentage, meter or alert: its spend is unknown', () => {
      data = {
        project_spend: { requests: 900, cost: 280 },
        budgets: [budget({ limit_usd: 20, spent_usd: undefined })],
        members: [],
      };
      const markup = renderToStaticMarkup(<GatewayBudgetSection projectId="p1" canWrite />);
      const out = text();
      expect(out).toContain('2,000 credits per day · Blocks requests at the limit');
      expect(out).not.toContain('% used');
      expect(out).not.toContain('$');
      expect(out).not.toContain('Budget exceeded');
      expect(out).not.toContain('Approaching budget');
      expect(markup).not.toContain('role="meter"');
    });
  });
});

describe('the budget dialog takes credits and sends USD', () => {
  test('a limit typed in credits is sent as limit_usd = credits / 100', () => {
    expect(budgetLimitUsd('5000')).toBe(50);
    expect(budgetLimitUsd('150')).toBe(1.5);
    expect(budgetLimitUsd('1')).toBe(0.01);
  });

  test('an empty or zero limit is not a limit', () => {
    expect(budgetLimitUsd('')).toBeNull();
    expect(budgetLimitUsd('0')).toBeNull();
  });

  test('an existing budget prefills its USD limit as whole credits', () => {
    expect(budgetLimitInput({ limit_usd: 20 })).toBe('2000');
    expect(budgetLimitInput({ limit_usd: 12.345 })).toBe('1235');
    expect(budgetLimitInput(null)).toBe('');
  });
});

describe('the budget dialog’s segmented controls', () => {
  test('Period and At limit are the design system’s tabs, named by their labels', async () => {
    data = { project_spend: { requests: 0, cost: 0 }, budgets: [], members: [] };
    let renderer: ReactTestRenderer | undefined;
    await act(async () => {
      renderer = create(<GatewayBudgetSection projectId="p1" canWrite />);
    });
    if (!renderer) throw new Error('Renderer was not created');
    const setBudget = renderer.root
      .findAllByType('button')
      .find((node) => node.children.includes('Set budget'));
    expect(setBudget).toBeDefined();
    if (!setBudget) throw new Error('Missing button: Set budget');
    await act(async () => setBudget.props.onClick());
    // The two segmented controls render as real tabs: a named tablist whose
    // triggers are the choices the dialog takes (KRTX-4630 keeps the old
    // "comes from the design system" pin as a render assertion). `asChild`
    // composition reports each element twice (composite + host); host nodes
    // only.
    const isHost = (node: { type: unknown }) => typeof node.type === 'string';
    const lists = renderer.root
      .findAll((node) => node.props.role === 'tablist')
      .filter(isHost);
    expect(lists.map((node) => node.props['aria-label'])).toEqual(['Period', 'At limit']);
    const triggers = renderer.root
      .findAll((node) => node.props.role === 'tab')
      .filter(isHost);
    expect(triggers.map((node) => node.props.children)).toEqual([
      'Daily',
      'Weekly',
      'Monthly',
      'Block',
      'Warn only',
    ]);
  });
});

describe('agent and group caps (KRTX-1843)', () => {
  const agentBudget = budget({
    scope: 'agent',
    subject_agent_name: 'researcher',
    limit_usd: 5,
    period: 'day',
    spent_usd: 2,
  });
  const groupBudget = budget({
    scope: 'group',
    subject_group_id: 'g1',
    subject_group_name: 'Design',
    limit_usd: 50,
    period: 'month',
    spent_usd: 49,
  });

  test("every project agent and every account group gets a row: a capped one with its period's meter, the rest with no cap and no spend figure", () => {
    agents = [{ name: 'researcher', title: 'Researcher' }, { name: 'writer' }];
    data = {
      project_spend: { requests: 0, cost: 0 },
      budgets: [agentBudget, groupBudget],
      members: [],
      groups: [
        { group_id: 'g1', name: 'Design' },
        { group_id: 'g2', name: 'Sales' },
      ],
    };
    const markup = renderToStaticMarkup(<GatewayBudgetSection projectId="p1" canWrite />);
    const out = text();
    expect(out).toContain('Agent caps Every session of the agent, in credits');
    expect(out).toContain('Researcher 200 40% of 500 credits Edit cap Remove');
    expect(out).toContain('writer — No cap Set cap');
    expect(out).toContain('Group caps All members of the group together, in credits');
    expect(out).toContain('Design 4,900 98% of 5,000 credits Edit cap Remove');
    expect(out).toContain('Sales — No cap Set cap');
    expect(markup).toContain('data-subject-row="researcher"');
    expect(markup).toContain('data-subject-row="g2"');
  });

  test('an approaching group cap alerts with the group name, and the panel states how caps compose', () => {
    agents = [];
    data = { project_spend: { requests: 0, cost: 0 }, budgets: [groupBudget], members: [] };
    const out = text();
    expect(out).toContain('Approaching budget');
    expect(out).toMatch(/Design — 98% used/);
    expect(out).toContain(
      'Every cap that applies to a request binds. The narrowest is checked first: agent, member, group, then the workspace.',
    );
  });

  test('a project cap alone shows no agent, group or composition panel', () => {
    agents = [];
    data = { project_spend: { requests: 0, cost: 0 }, budgets: [budget({ spent_usd: 1 })], members: [] };
    const markup = renderToStaticMarkup(<GatewayBudgetSection projectId="p1" canWrite />);
    expect(markup).not.toContain('data-gateway-subject-caps');
    expect(markup).not.toContain('data-gateway-cap-order');
  });

  test("Set cap on an agent opens the agent's dialog and saves an agent budget", async () => {
    agents = [{ name: 'writer' }];
    data = { project_spend: { requests: 0, cost: 0 }, budgets: [], members: [] };
    writes.length = 0;
    let renderer: ReactTestRenderer | undefined;
    await act(async () => {
      renderer = create(<GatewayBudgetSection projectId="p1" canWrite />);
    });
    if (!renderer) throw new Error('Renderer was not created');
    const setCap = renderer.root.findAllByType('button').find((node) => node.children.includes('Set cap'));
    if (!setCap) throw new Error('Missing button: Set cap');
    await act(async () => setCap.props.onClick());
    const dialog = renderer.root.findAll((node) => node.children.includes('Cap gateway spend for every session of the writer agent.'));
    expect(dialog.length).toBeGreaterThan(0);
    const input = renderer.root.findByType('input');
    await act(async () => input.props.onChange({ target: { value: '300' } }));
    const save = renderer.root.findAllByType('button').find((node) => node.children.includes('Save budget'));
    if (!save) throw new Error('Missing button: Save budget');
    await act(async () => save.props.onClick());
    expect(writes).toEqual([
      { scope: 'agent', subject_agent_name: 'writer', limit_usd: 3, period: 'month', action: 'block' },
    ]);
  });
});
