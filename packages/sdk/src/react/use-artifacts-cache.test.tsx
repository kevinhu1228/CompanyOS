import { afterEach, expect, test } from 'bun:test';
import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { configureKortix } from '../core/http/config';
import { useArtifact, useArtifacts, useArtifactText, useArtifactMutations } from './use-artifacts';
import { qk } from './query-keys';
import type { ArtifactDetail } from '../core/rest/projects-client';

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true, writable: true });
const originalFetch = globalThis.fetch;
const detail: ArtifactDetail = {
  artifact_id: 'a', project_id: 'p', folder_id: null,
  title: 'Synthetic doc', description: null, type: 'doc', path: 'docs/a',
  entry: 'index.md', entry_version: 'v1', visibility: 'private',
  shared_with_user_ids: [], pinned: false,
  created_by: { user_id: 'synthetic-user', name: 'Test User', email: null, avatar_url: null },
  created_by_session_id: null, can_manage: true, can_edit: true,
  view_url: 'https://artifact.test/view', web_url: 'https://artifact.test/artifacts/a',
  public_url: null, public_content_url: null, space: null, agent: null,
  created_at: '2026-11-26T00:00:00Z', updated_at: '2026-11-26T00:00:00Z',
  version: { id: null, files: [], view_url: 'signed' },
};
function installFetch(implementation: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>): void {
  globalThis.fetch = Object.assign(implementation, { preconnect: originalFetch.preconnect });
}
let root: ReactTestRenderer;
let qc: QueryClient;
let rerender: () => void;
afterEach(async () => { if (root) await act(async () => root.unmount()); qc?.clear(); globalThis.fetch = originalFetch; });
async function mount(render: () => void) {
  configureKortix({ backendUrl: 'http://artifact.test/v1', getToken: async () => 'token' });
  qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  function Probe() { render(); return null; }
  rerender = () => root.update(<QueryClientProvider client={qc}><Probe /></QueryClientProvider>);
  await act(async () => { root = create(<QueryClientProvider client={qc}><Probe /></QueryClientProvider>); });
}
async function flush() { await act(async () => { for (let i = 0; i < 5; i++) await new Promise(resolve => setTimeout(resolve, 0)); rerender(); }); }

test('workspace switches never reuse list placeholders', async () => {
  let project = 'p1'; let result!: ReturnType<typeof useArtifacts>;
  installFetch(async (url) => String(url).includes('p1') ? Response.json({ artifacts: [detail] }) : new Promise(() => {}));
  await mount(() => { result = useArtifacts(project); }); await flush();
  expect(result.data).toEqual([detail]);
  project = 'p2'; await act(async () => rerender());
  expect(result.data).toBeUndefined();
});

for (const status of [403, 404]) test(`detail hides retained data after HTTP ${status} without removing query`, async () => {
  let result!: ReturnType<typeof useArtifact>;
  installFetch(async () => Response.json(detail));
  await mount(() => { result = useArtifact('p', 'a'); }); await flush();
  expect(result.data).toEqual(detail);
  installFetch(async () => Response.json({ error: 'denied' }, { status }));
  await act(async () => { await result.refetch(); }); await flush();
  expect(result.data).toBeUndefined();
  expect(qc.getQueryCache().find({ queryKey: qk.project.artifact('p', 'a') })).toBeDefined();
});

test('current text refetches on reopen but pinned history remains immutable', async () => {
  let text!: ReturnType<typeof useArtifactText>; let body = 'old'; let calls = 0;
  installFetch(async () => { calls++; return new Response(body); });
  await mount(() => { text = useArtifactText('p', detail); }); await flush();
  expect(text.data).toBe('old'); body = 'new';
  await act(async () => root.unmount());
  function Text() { text = useArtifactText('p', detail); return null; }
  rerender = () => root.update(<QueryClientProvider client={qc}><Text /></QueryClientProvider>);
  await act(async () => { root = create(<QueryClientProvider client={qc}><Text /></QueryClientProvider>); }); await flush();
  expect(text.data).toBe('new'); expect(calls).toBe(2);
});

test('save seeds full detail and text, refreshes only list/history', async () => {
  let mutations!: ReturnType<typeof useArtifactMutations>; const saved = { ...detail, entry_version: 'v2', can_edit: false };
  installFetch(async () => Response.json(saved));
  await mount(() => { mutations = useArtifactMutations('p'); });
  const list = qk.project.artifactList('p', '{}'); const history = qk.project.artifactVersions('p', 'a');
  qc.setQueryData(list, []); qc.setQueryData(history, []); qc.setQueryData(qk.project.artifact('p', 'other'), detail);
  await act(async () => { await mutations.save.mutateAsync({ artifactId: 'a', files: { 'index.md': { content: 'saved' } } }); });
  expect(qc.getQueryData<unknown>(qk.project.artifact('p', 'a'))).toEqual(saved);
  expect(qc.getQueryData<unknown>(qk.project.artifactText('p', 'a', 'v2'))).toBe('saved');
  expect(qc.getQueryState(list)?.isInvalidated).toBe(true); expect(qc.getQueryState(history)?.isInvalidated).toBe(true);
  expect(qc.getQueryState(qk.project.artifact('p', 'a'))?.isInvalidated).toBe(false);
  expect(qc.getQueryState(qk.project.artifact('p', 'other'))?.isInvalidated).toBe(false);
});

test('delete evicts every detail version and text, leaving other artifacts alone', async () => {
  let mutations!: ReturnType<typeof useArtifactMutations>;
  installFetch(async () => Response.json({ deleted: true }));
  await mount(() => { mutations = useArtifactMutations('p'); });
  for (const version of ['current', 'old']) { qc.setQueryData(qk.project.artifact('p', 'a', version), detail); qc.setQueryData(qk.project.artifactText('p', 'a', version), 'secret'); }
  qc.setQueryData(qk.project.artifact('p', 'other'), detail);
  await act(async () => { await mutations.remove.mutateAsync('a'); });
  for (const version of ['current', 'old']) { expect(qc.getQueryData<unknown>(qk.project.artifact('p', 'a', version))).toBeUndefined(); expect(qc.getQueryData<unknown>(qk.project.artifactText('p', 'a', version))).toBeUndefined(); }
  expect(qc.getQueryData<unknown>(qk.project.artifact('p', 'other'))).toEqual(detail);
});

test('same workspace root filters retain cards while a new filter loads', async () => {
  let filter = {}; let result!: ReturnType<typeof useArtifacts>;
  installFetch(async () => Response.json({ artifacts: [detail] }));
  await mount(() => { result = useArtifacts('p', filter); }); await flush();
  installFetch(() => new Promise(() => {}));
  filter = { folder_id: 'root' }; await act(async () => rerender());
  expect(result.data).toEqual([detail]); expect(result.isPlaceholderData).toBe(true);
});

test('pinned history stays immutable across reopen', async () => {
  let calls = 0; let result!: ReturnType<typeof useArtifactText>;
  const pinned = { ...detail, version: { ...detail.version, id: 'commit' } };
  installFetch(async (url) => { calls++; expect(String(url)).toContain('version=commit'); return new Response('history'); });
  await mount(() => { result = useArtifactText('p', pinned); }); await flush();
  expect(result.data).toBe('history');
  await act(async () => root.unmount());
  function History() { result = useArtifactText('p', pinned); return null; }
  rerender = () => root.update(<QueryClientProvider client={qc}><History /></QueryClientProvider>);
  await act(async () => { root = create(<QueryClientProvider client={qc}><History /></QueryClientProvider>); }); await flush();
  expect(result.data).toBe('history'); expect(calls).toBe(1);
});

test('prefetch stops after detail was evicted while its read was pending', async () => {
  const { prefetchArtifact } = await import('./use-artifacts');
  let finish: ((response: Response) => void) | undefined;
  let reads = 0;
  installFetch(async () => { reads++; return new Promise<Response>(resolve => { finish = resolve; }); });
  await mount(() => {});
  const pending = prefetchArtifact(qc, 'p', 'a');
  await flush();
  qc.removeQueries({ queryKey: qk.project.artifact('p', 'a') });
  finish?.(Response.json(detail));
  await pending.catch(() => {});
  expect(reads).toBe(1);
  expect(qc.getQueryData(qk.project.artifactText('p', 'a', 'v1'))).toBeUndefined();
});

test('concurrent prefetches dedupe detail and text reads', async () => {
  const { prefetchArtifact } = await import('./use-artifacts');
  let detailReads = 0; let textReads = 0;
  installFetch(async input => {
    if (String(input).includes('/content')) { textReads++; return new Response('current'); }
    detailReads++; return Response.json(detail);
  });
  await mount(() => {});
  await Promise.all([prefetchArtifact(qc, 'p', 'a'), prefetchArtifact(qc, 'p', 'a')]);
  expect(detailReads).toBe(1);
  expect(textReads).toBe(1);
});

test('a detail read started before a save cannot replace the saved revision', async () => {
  let mutations!: ReturnType<typeof useArtifactMutations>;
  let finishRead: ((response: Response) => void) | undefined;
  const saved = { ...detail, entry_version: 'saved-v2' };
  installFetch(async (_input, init) => init?.method === 'PUT'
    ? Response.json(saved)
    : new Promise<Response>((resolve) => { finishRead = resolve; }));
  await mount(() => { mutations = useArtifactMutations('p'); });
  const { prefetchArtifact } = await import('./use-artifacts');
  const pending = prefetchArtifact(qc, 'p', 'a').catch(() => {});
  await flush();
  await act(async () => { await mutations.save.mutateAsync({ artifactId: 'a', files: { 'index.md': { content: 'new' } } }); });
  finishRead?.(Response.json(detail));
  await pending;
  expect(qc.getQueryData<ArtifactDetail>(qk.project.artifact('p', 'a'))?.entry_version).toBe('saved-v2');
});
