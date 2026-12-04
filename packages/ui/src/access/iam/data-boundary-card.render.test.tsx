import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';

import type { DataBoundaryStatus } from '@kortix/sdk';

import { DataBoundaryCard, dataBoundaryQueryKey } from './data-boundary-card';

const OFF: DataBoundaryStatus = {
  boundary: null,
  complete: false,
  parts: [{ id: 'models', name: 'AI models', state: 'open', detail: 'US providers.' }],
  blockers: [],
  can_change: true,
};

/** Renders the card with the status read already answered. */
const render = (status: DataBoundaryStatus) => {
  const client = new QueryClient();
  client.setQueryData(dataBoundaryQueryKey('A1'), status);
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <DataBoundaryCard accountId="A1" />
    </QueryClientProvider>,
  );
};

/** The switch's opening tag. */
const switchTag = (html: string) => html.match(/<button[^>]*role="switch"[^>]*>/)?.[0] ?? '';

describe('DataBoundaryCard — the turn-on is a hard block while anything is listed', () => {
  test('blocked: the switch is disabled, the row says to remove the items first, and the sessions row offers Delete sessions', () => {
    const html = render({
      ...OFF,
      blockers: [
        { id: 'sandbox', message: '86 sessions keep their sandbox outside the EU (Daytona: 86).', count: 86 },
        { id: 'connector', message: 'The connector "Google Drive" is connected through Pipedream.' },
      ],
    });
    expect(switchTag(html)).toContain('disabled=""');
    expect(html).toContain('data-testid="data-boundary-blocked-hint"');
    expect(html).toContain('Remove the 2 items below first. Then you can turn it on.');
    expect(html).toContain('Remove these first');
    expect(html.match(/Delete sessions/g)).toHaveLength(1);
    // One box: the switch, then the blockers, then the data locations, in that order inside it.
    expect(html.match(/data-testid="data-boundary-box"/g)).toHaveLength(1);
    const box = html.indexOf('data-testid="data-boundary-box"');
    const order = [html.indexOf('role="switch"'), html.indexOf('data-testid="data-boundary-blockers"'), html.indexOf('data-testid="data-boundary-parts"')];
    expect(order.every((at) => at > box)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  test('Files outside the EU: people cannot move them, so the row offers Contact us, an email to support naming the account', () => {
    const html = render({
      ...OFF,
      blockers: [
        { id: 'files_region', message: 'The drive "Files" is stored in us-east, outside the EU.' },
        { id: 'connector', message: 'The connector "Google Drive" is connected through Pipedream.' },
      ],
    });
    const links = html.match(/<a [^>]*href="mailto:[^"]*"[^>]*>[^<]*<\/a>/g) ?? [];
    expect(links).toHaveLength(1);
    expect(links[0]).toContain('mailto:support@kortix.com?subject=');
    expect(decodeURIComponent(links[0]!.replaceAll('&amp;', '&'))).toContain('Account ID: A1');
    expect(links[0]).toContain('>Contact us</a>');
  });

  test('nothing listed: the switch is enabled, with no hint and no list', () => {
    const html = render(OFF);
    expect(switchTag(html)).not.toContain('disabled=""');
    expect(html).not.toContain('data-boundary-blocked-hint');
    expect(html).not.toContain('Delete sessions');
  });
});
