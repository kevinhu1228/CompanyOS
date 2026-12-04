import { beforeEach, expect, mock, test } from 'bun:test';
import { configureKortix } from '../../http/config';
import type { DataBoundaryStatus } from './data-boundary';
import { getAccountDataBoundary, isDataBoundaryRefusal, setAccountDataBoundary, deleteDataBoundarySessions } from './data-boundary';

let calls: { url: string; method: string; body: unknown }[] = [];
let nextResponse: { status: number; body: unknown } = { status: 200, body: {} };

beforeEach(() => {
  calls = [];
  nextResponse = { status: 200, body: {} };
  globalThis.fetch = mock(async (url: unknown, opts: { method?: string; body?: string } = {}) => {
    calls.push({ url: String(url), method: opts.method ?? 'GET', body: opts.body ? JSON.parse(opts.body) : undefined });
    return new Response(JSON.stringify(nextResponse.body), {
      status: nextResponse.status,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;
  configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' });
});

const last = () => calls[calls.length - 1]!;

const OFF: DataBoundaryStatus = {
  boundary: null,
  complete: false,
  parts: [{ id: 'models', name: 'AI models', state: 'open', detail: 'US providers.' }],
  blockers: [{ id: 'channel', message: 'Slack is connected.' }],
  can_change: true,
};

test('getAccountDataBoundary reads the switch, its parts and its blockers', async () => {
  nextResponse = { status: 200, body: OFF };
  const status = await getAccountDataBoundary('A1');
  expect([last().url, last().method]).toEqual(['http://test.local/accounts/A1/data-boundary', 'GET']);
  expect([status.boundary, status.parts[0]!.state, status.blockers[0]!.id]).toEqual([null, 'open', 'channel']);
});

test('getAccountDataBoundary with showErrors false rejects without calling the error sink', async () => {
  const shown: unknown[] = [];
  configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok', onError: (error) => shown.push(error) });
  nextResponse = { status: 500, body: { error: 'down' } };
  const quiet = await getAccountDataBoundary('A1', { showErrors: false }).catch((e: unknown) => e);
  expect(quiet).toBeInstanceOf(Error);
  expect(shown).toHaveLength(0);
  await getAccountDataBoundary('A1').catch(() => undefined);
  expect(shown).toHaveLength(1);
});

test('setAccountDataBoundary sends the boundary, and null turns it off', async () => {
  nextResponse = { status: 200, body: { ...OFF, boundary: 'eu', blockers: [] } };
  const on = await setAccountDataBoundary('A1', 'eu');
  expect([last().url, last().method, last().body]).toEqual(['http://test.local/accounts/A1/data-boundary', 'PATCH', { boundary: 'eu' }]);
  expect(on.boundary).toBe('eu');

  nextResponse = { status: 200, body: OFF };
  await setAccountDataBoundary('A1', null);
  expect(last().body).toEqual({ boundary: null });
});

test('deleteDataBoundarySessions posts once and returns the counts and the status after', async () => {
  const after: DataBoundaryStatus = { ...OFF, blockers: [] };
  nextResponse = { status: 200, body: { deleted: 2, not_allowed: 1, failed: 0, status: after } };
  const result = await deleteDataBoundarySessions('A1');
  expect([last().url, last().method]).toEqual(['http://test.local/accounts/A1/data-boundary/delete-sessions', 'POST']);
  expect([result.deleted, result.not_allowed, result.failed, result.status.blockers]).toEqual([2, 1, 0, []]);
});

test('a sandbox blocker carries how many sessions it covers', async () => {
  nextResponse = { status: 200, body: { ...OFF, blockers: [{ id: 'sandbox', message: '3 sessions…', count: 3 }] } };
  const status = await getAccountDataBoundary('A1');
  expect(status.blockers[0]!.count).toBe(3);
});

test('setAccountDataBoundary rejects with the blockers when the account cannot turn it on', async () => {
  nextResponse = {
    status: 409,
    body: { error: 'cannot turn on', code: 'data_boundary_blocked', blockers: [{ id: 'files_region', message: 'Files in us-east.' }] },
  };
  const error = await setAccountDataBoundary('A1', 'eu').catch((e: unknown) => e);
  expect(error).toBeInstanceOf(Error);
  expect((error as { status?: number }).status).toBe(409);
});

test('isDataBoundaryRefusal recognises the 403 body every refused feature answers', () => {
  expect(isDataBoundaryRefusal({ error: 'x', code: 'data_boundary', boundary: 'eu', feature: 'web_search' })).toBe(true);
  expect(isDataBoundaryRefusal({ error: 'x', code: 'feature_disabled' })).toBe(false);
  expect(isDataBoundaryRefusal(null)).toBe(false);
});
