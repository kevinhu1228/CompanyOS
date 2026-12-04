import { afterAll, afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { configureKortix } from '@kortix/sdk';
import { qk } from '@kortix/sdk/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Window } from 'happy-dom';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

/**
 * `useConfigVolumeServedAt` on a workspace with the `config_volume` flag on:
 * the root listing (`GET files?depth=1`) names the store that answers. Until
 * it answers, the hook says nothing (`undefined`): "git" there would let the
 * Files page apply a branch the config volume does not serve.
 *
 * `enabled: false` (a caller that does not use the answer now): false, also
 * when another caller's listing answered and the cache holds it.
 */

const browser = new Window({ url: 'http://localhost/workspaces/p1/files' });
const originals = new Map<string, PropertyDescriptor | undefined>();
for (const [key, value] of Object.entries({
  window: browser, document: browser.document, navigator: browser.navigator,
  HTMLElement: browser.HTMLElement, Element: browser.Element, Node: browser.Node,
  MutationObserver: browser.MutationObserver, IS_REACT_ACT_ENVIRONMENT: true,
})) {
  originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  Object.defineProperty(globalThis, key, { configurable: true, value });
}

/** The root listing's answers wait here until the test sends them. */
const held: Array<() => void> = [];
const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async (input: RequestInfo | URL) => {
  const path = new URL(String(input instanceof Request ? input.url : input)).pathname;
  if (!path.endsWith('/workspaces/p1/files')) return new Response('{}', { status: 500 });
  await new Promise<void>((resolve) => held.push(resolve));
  return Response.json({ entries: [], truncated: false, next_cursor: null, source: 'config_volume' });
}) as typeof fetch);
configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' });

const { useConfigVolumeServedAt } = await import('./config-version');

let root: Root | null = null;
let container: HTMLElement;

beforeEach(() => {
  fetchSpy.mockClear();
  held.length = 0;
  container = document.createElement('div');
  document.body.appendChild(container);
});

afterEach(async () => {
  for (const send of held.splice(0)) send();
  await act(async () => root?.unmount());
  root = null;
  document.body.innerHTML = '';
});

afterAll(() => {
  fetchSpy.mockRestore();
  for (const [key, descriptor] of originals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

const settle = async () => {
  for (let i = 0; i < 5; i++) await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
};
const listings = () => fetchSpy.mock.calls.filter(([input]) => String(input).includes('/workspaces/p1/files?')).length;

test('flag on: undefined while the root listing is pending, then the store the listing names', async () => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClient.setQueryData(qk.project.summary('p1'), { project_id: 'p1', default_branch: 'main', experimental: { config_volume: true } });
  const seen: Array<boolean | undefined> = [];
  function Probe() {
    seen.push(useConfigVolumeServedAt('p1', 'main'));
    return null;
  }
  await act(async () => {
    root = createRoot(container);
    root.render(
      <QueryClientProvider client={queryClient}>
        <Probe />
      </QueryClientProvider>,
    );
  });
  await settle();
  expect({ listings: listings(), served: seen.at(-1) }).toEqual({ listings: 1, served: undefined });
  expect(seen).not.toContain(false);

  await act(async () => {
    for (const send of held.splice(0)) send();
  });
  await settle();
  expect(seen.at(-1)).toBe(true);
});

test('enabled false: false, also once the listing another caller sent answered config_volume', async () => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClient.setQueryData(qk.project.summary('p1'), { project_id: 'p1', default_branch: 'main', experimental: { config_volume: true } });
  const on: Array<boolean | undefined> = [];
  const off: Array<boolean | undefined> = [];
  function On() {
    on.push(useConfigVolumeServedAt('p1', 'main'));
    return null;
  }
  function Off() {
    off.push(useConfigVolumeServedAt('p1', 'main', { enabled: false }));
    return null;
  }
  await act(async () => {
    root = createRoot(container);
    root.render(
      <QueryClientProvider client={queryClient}>
        <On />
        <Off />
      </QueryClientProvider>,
    );
  });
  await settle();
  await act(async () => {
    for (const send of held.splice(0)) send();
  });
  await settle();
  expect({ listings: listings(), on: on.at(-1), off: [...new Set(off)] }).toEqual({ listings: 1, on: true, off: [false] });
});
