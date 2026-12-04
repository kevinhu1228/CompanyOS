import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';

import type { DataBoundaryStatus } from '@kortix/sdk';

import { DataBoundaryModelsNotice, workspaceDataBoundaryQueryKey } from './data-boundary-notice';

const status = (boundary: 'eu' | null): DataBoundaryStatus => ({
  boundary,
  complete: false,
  parts: [{ id: 'models', name: 'AI models', state: boundary ? 'depends' : 'open', detail: 'API text.' }],
  blockers: [],
  can_change: true,
});

/** Renders with the boundary read already answered (`undefined`: still loading). */
const render = (answer: DataBoundaryStatus | undefined) => {
  const client = new QueryClient();
  if (answer) client.setQueryData(workspaceDataBoundaryQueryKey('p'), answer);
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <DataBoundaryModelsNotice projectId="p" />
    </QueryClientProvider>,
  );
};

describe('DataBoundaryModelsNotice — provider setup under the EU data boundary', () => {
  test('on: a warning that every provider still works and where the data goes depends on the setup', () => {
    const html = render(status('eu'));
    expect(html).toContain('data-testid="data-boundary-models-notice"');
    expect(html).toContain('The EU data boundary is on');
    expect(html).toContain('Where their data goes depends on the provider and how you set it up.');
  });

  test('off, or not read yet: nothing', () => {
    expect(render(status(null))).toBe('');
    expect(render(undefined)).toBe('');
  });
});
