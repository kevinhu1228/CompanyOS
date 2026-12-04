import { afterAll, afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { configureKortix } from '@kortix/sdk';
import { qk } from '@kortix/sdk/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Window } from 'happy-dom';
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';

/**
 * The Files page on a workspace with the `config_volume` flag on: which store
 * serves it (and so whether a selected branch applies) is what the default
 * branch's root listing names. Until that listing answers, the page shows its
 * skeleton: no explorer, so no branch picker and no tree at a ref the store
 * may not serve.
 */

const browser = new Window({ url: 'http://localhost/workspaces/p1/files' });
const originals = new Map<string, PropertyDescriptor | undefined>();
for (const [key, value] of Object.entries({
  window: browser, document: browser.document, navigator: browser.navigator, localStorage: browser.localStorage,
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

// The explorer (header with its branch picker, and the tree) and the manifest
// annotations are stubs: this test asserts only whether the page mounts them.
const files = await import('../../files/project');
mock.module('../../files/project', () => ({
  ...files,
  FileExplorerPage: () => createElement('div', { 'data-testid': 'file-explorer-page' }),
}));
const annotations = await import('../../files/project/manifest-annotations');
mock.module('../../files/project/manifest-annotations', () => ({
  ...annotations,
  ManifestAnnotationsProvider: ({ children }: { children: ReactNode }) => children,
}));

const { ProjectFilesView } = await import('./project-files-view');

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
const shown = () => ({
  skeleton: !!container.querySelector('[data-slot="project-files-skeleton"]'),
  explorer: !!container.querySelector('[data-testid="file-explorer-page"]'),
});

test('flag on: the skeleton and no explorer until the root listing answers, then the explorer', async () => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClient.setQueryData(qk.project.summary('p1'), { project_id: 'p1', default_branch: 'main', experimental: { config_volume: true } });
  await act(async () => {
    root = createRoot(container);
    root.render(
      <QueryClientProvider client={queryClient}>
        <ProjectFilesView projectId="p1" />
      </QueryClientProvider>,
    );
  });
  await settle();
  expect(held.length).toBe(1);
  expect(shown()).toEqual({ skeleton: true, explorer: false });

  await act(async () => {
    for (const send of held.splice(0)) send();
  });
  await settle();
  expect(shown()).toEqual({ skeleton: false, explorer: true });
});
