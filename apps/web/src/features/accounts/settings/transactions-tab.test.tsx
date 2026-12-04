import { legacySectionRedirect } from '@kortix/ui/customize/settings/settings-tabs';
import { hubParamsFromUrl } from '@kortix/ui/internal/stores/account-panel-store';
import { expect, mock, test } from 'bun:test';
import { NextIntlClientProvider } from 'next-intl';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import en from '../../../../translations/en.json';

let destination = legacySectionRedirect('', 'credits', 'synthetic') ?? '';

mock.module('@kortix/ui/internal/account-hub/account-hub-location', () => ({
  useHubSearchParams: () => hubParamsFromUrl(new URLSearchParams(destination.split('?')[1])),
  HubLink: () => null,
}));
mock.module('@/features/billing/cost-explorer/cost-explorer', () => ({
  CostExplorer: () => createElement('p', null, 'Session cost results'),
}));
mock.module('@/features/billing/credit-transactions', () => ({
  default: () => createElement('p', null, 'Credit ledger results'),
}));
const { TransactionsTab } = await import('./transactions-tab');

function render() {
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
      <TransactionsTab />
    </NextIntlClientProvider>,
  );
}

test('the usage page shows session costs, then the credit ledger, on one page', () => {
  destination = legacySectionRedirect('', 'transactions', 'synthetic') ?? '';
  const html = render();
  const costs = html.indexOf('Session cost results');
  const ledger = html.indexOf('Credit ledger results');
  expect(costs).toBeGreaterThan(-1);
  expect(ledger).toBeGreaterThan(costs);
  expect(html).toContain('Credit ledger');
});

test('the credit ledger destination still renders the ledger', () => {
  destination = legacySectionRedirect('', 'credits', 'synthetic') ?? '';
  expect(render()).toContain('Credit ledger results');
});
