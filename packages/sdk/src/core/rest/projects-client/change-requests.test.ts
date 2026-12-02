import { beforeEach, expect, mock, test } from 'bun:test';
import { configureKortix } from '../../http/config';
import { listChangeRequests, openChangeRequest, updateChangeRequest, type ChangeRequest } from './change-requests';

let calls: { url: string; method: string; body: unknown }[] = [];
let nextResponse: { status: number; body: unknown } = { status: 200, body: {} };

beforeEach(() => {
  calls = [];
  globalThis.fetch = mock(async (url: unknown, opts: { method?: string; body?: string } = {}) => {
    calls.push({ url: String(url), method: opts.method ?? 'GET', body: opts.body ? JSON.parse(opts.body) : undefined });
    return new Response(JSON.stringify(nextResponse.body), {
      status: nextResponse.status,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;
});

configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' });

test('updateChangeRequest PATCHes the title and description and returns the change request', async () => {
  nextResponse = { status: 200, body: { cr_id: 'cr-1', title: 'New title', description: 'Body' } };
  const cr = await updateChangeRequest('P1', 'cr-1', { title: 'New title', description: 'Body' });
  expect(calls[0]).toEqual({
    url: 'http://test.local/workspaces/P1/change-requests/cr-1',
    method: 'PATCH',
    body: { title: 'New title', description: 'Body' },
  });
  expect(cr.title).toBe('New title');
});

test('updateChangeRequest throws when the change request is not open', async () => {
  nextResponse = { status: 409, body: { error: 'Cannot edit a merged change request' } };
  await expect(updateChangeRequest('P1', 'cr-1', { title: 'x' })).rejects.toThrow('Cannot edit a merged change request');
});

// KRTX-2316: the list is one page; `cursor` continues it.
test('listChangeRequests sends limit and cursor and returns next_cursor', async () => {
  nextResponse = { status: 200, body: { change_requests: [], next_cursor: '51' } };
  const page = await listChangeRequests('P1', 'all', { limit: 100, cursor: '101' });
  expect(calls[0].url).toBe('http://test.local/workspaces/P1/change-requests?status=all&limit=100&cursor=101');
  expect(page.next_cursor).toBe('51');
});

// Config Volume P1.3: a change request an agent opens may merge by itself.
// The response says how it merged, or why it stays open.
test('openChangeRequest returns the auto-merge outcome typed: merge_mode and auto_merge', async () => {
  const autoMerge: NonNullable<ChangeRequest['auto_merge']> = {
    status: 'held',
    code: 'MANIFEST_INVALID',
    reason: 'kortix.yaml is invalid. It stays open for a person to review and merge.',
    agent: 'builder',
    head_commit_sha: 'abc123',
    checked_at: '2026-12-02T00:00:00.000Z',
  };
  nextResponse = { status: 201, body: { cr_id: 'cr-2', status: 'open', auto_merge: autoMerge } };
  const held = await openChangeRequest('P1', { title: 'Change', head_ref: 'session-1' });
  const heldStatus: 'merged' | 'held' | 'checking' | undefined = held.auto_merge?.status;
  expect(heldStatus).toBe('held');
  expect(held.auto_merge?.code).toBe('MANIFEST_INVALID');
  expect(held.merge_mode).toBeUndefined();

  nextResponse = {
    status: 201,
    body: { cr_id: 'cr-3', status: 'merged', merge_mode: 'auto', auto_merge: { ...autoMerge, status: 'merged', code: null, reason: null, head_commit_sha: null } },
  };
  const merged = await openChangeRequest('P1', { title: 'Change', head_ref: 'session-2' });
  const mode: 'manual' | 'auto' | undefined = merged.merge_mode;
  expect(mode).toBe('auto');
  expect(merged.auto_merge?.reason).toBeNull();
});

// Type fixtures: `pnpm --filter @kortix/sdk typecheck` rejects this file when
// `ChangeRequest.auto_merge` lacks the `checking` state or `retryable`.
const checkingFixture: NonNullable<ChangeRequest['auto_merge']> = {
  status: 'checking',
  code: null,
  reason: null,
  agent: 'builder',
  head_commit_sha: null,
  checked_at: '2026-12-02T00:00:00.000Z',
};
const transientFixture: NonNullable<ChangeRequest['auto_merge']> = {
  status: 'held',
  code: 'CR_HEAD_NOT_PUSHED',
  reason: 'The pushed commit 0123456789ab is not on branch "session-3".',
  agent: 'builder',
  head_commit_sha: null,
  checked_at: '2026-12-02T00:00:00.000Z',
  retryable: true,
};
void checkingFixture;
void transientFixture;
