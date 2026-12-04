import { beforeEach, expect, mock, test } from 'bun:test';
import { configureKortix } from '../../http/config';
import {
  listChangeRequests,
  openChangeRequest,
  revertChangeRequest,
  updateChangeRequest,
  type ChangeRequest,
} from './change-requests';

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

// Config Volume P1.5: an agent session that opens again while its request is
// open updates that request (200, `updated: true`); a new one answers 201.
test('openChangeRequest says when it updated the open request instead of writing one: updated', async () => {
  nextResponse = { status: 200, body: { cr_id: 'cr-4', number: 4, status: 'open', title: 'Second title', updated: true } };
  const again = await openChangeRequest('P1', { title: 'Second title', head_ref: 'session-4' });
  const updated: boolean | undefined = again.updated;
  expect(updated).toBe(true);
  expect(again.cr_id).toBe('cr-4');

  nextResponse = { status: 201, body: { cr_id: 'cr-5', number: 5, status: 'open', title: 'New' } };
  const created = await openChangeRequest('P1', { title: 'New', head_ref: 'session-5' });
  expect(created.updated).toBeUndefined();
});

// Config Volume P1.6: one call undoes a merged request on its base branch.
test('revertChangeRequest POSTs the revert route and returns the revert record', async () => {
  const record = { commit_sha: 'c3', reverted_by: 'user-1', reverted_at: '2026-12-04T00:00:00.000Z' };
  nextResponse = {
    status: 200,
    body: {
      change_request: { cr_id: 'cr-1', status: 'merged', revert: record },
      revert: { commit_sha: 'c3', merge_commit_sha: 'c2', base_sha_before: 'c2', base_sha_after: 'c3' },
      also_reverted: [{ cr_id: 'cr-0', number: 4 }],
    },
  };
  const result = await revertChangeRequest('P1', 'cr-1');
  expect(calls[0]).toEqual({
    url: 'http://test.local/workspaces/P1/change-requests/cr-1/revert',
    method: 'POST',
    body: {},
  });
  const reverted: { commit_sha: string; reverted_by: string; reverted_at: string } | undefined =
    result.change_request.revert;
  expect(reverted).toEqual(record);
  expect(result.revert.merge_commit_sha).toBe('c2');
  expect(result.revert.base_sha_after).toBe('c3');
  expect(result.also_reverted).toEqual([{ cr_id: 'cr-0', number: 4 }]);

  await revertChangeRequest('P1', 'cr-1', { allow_secrets: true });
  expect(calls[1].body).toEqual({ allow_secrets: true });
});

test('revertChangeRequest throws the server error when the request was already reverted', async () => {
  nextResponse = {
    status: 409,
    body: { error: 'Change request #4 is already reverted.', code: 'CR_ALREADY_REVERTED' },
  };
  await expect(revertChangeRequest('P1', 'cr-1')).rejects.toThrow('Change request #4 is already reverted.');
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
