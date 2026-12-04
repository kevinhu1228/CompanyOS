import { describe, expect, test } from 'bun:test';

import type { ListAuditFilter } from '@/lib/iam-client';
import { auditChanges, auditFilterWire, customRange } from './audit-tab';

type FilterState = Parameters<typeof auditFilterWire>[0];

const EMPTY: FilterState = {
  action: '',
  actor: '',
  actorType: '',
  projectId: '',
  sessionId: '',
  credentialKind: '',
  phase: '',
  outcome: '',
  resourceType: '',
  q: '',
  since: '',
  until: '',
};

const FULL: FilterState = {
  action: 'iam.policy',
  actor: 'user-1',
  actorType: 'human',
  projectId: 'p1',
  sessionId: 's1',
  credentialKind: 'oauth_app',
  phase: 'completed',
  outcome: 'success',
  resourceType: 'project_session',
  q: 'needle',
  since: '2026-01-01T00:00:00Z',
  until: '2026-01-02T00:00:00Z',
};

// The one filter→wire projection behind both audit calls: the list query and
// the paginated export used to carry two hand-kept copies of these twelve
// mappings (see the issue's `filter_mapping_copies` finding).
describe('auditFilterWire', () => {
  test('an empty filter sends no fields', () => {
    expect(auditFilterWire(EMPTY)).toEqual({});
  });

  test('all twelve populated fields map to their wire keys', () => {
    expect(auditFilterWire(FULL)).toEqual({
      action: 'iam.policy',
      actor: 'user-1',
      actor_type: 'human',
      project_id: 'p1',
      session_id: 's1',
      credential_kind: 'oauth_app',
      phase: 'completed',
      outcome: 'success',
      resource_type: 'project_session',
      q: 'needle',
      since: '2026-01-01T00:00:00Z',
      until: '2026-01-02T00:00:00Z',
    });
  });

  test('blank fields drop out while set ones survive on a mixed filter', () => {
    expect(auditFilterWire({ ...EMPTY, action: 'connector.', outcome: 'failure' })).toEqual({
      action: 'connector.',
      outcome: 'failure',
    });
  });

  test('the list and export compositions type as the SDK wire types, no cast', () => {
    // What the two call sites in audit-tab.tsx build: the list query adds
    // cursor + limit 50, the paginated export adds format + its own cursor.
    const list: ListAuditFilter = { ...auditFilterWire(FULL), cursor: 'c1', limit: 50 };
    const download: ListAuditFilter & { format: 'csv' | 'jsonl' } = {
      format: 'jsonl',
      ...auditFilterWire(FULL),
      cursor: 'c2',
    };
    expect(list.cursor).toBe('c1');
    expect(list.limit).toBe(50);
    expect(download.format).toBe('jsonl');
    expect(download.cursor).toBe('c2');
  });
});

describe('auditChanges', () => {
  test('lists only the keys whose value changed, added or removed', () => {
    expect(auditChanges({ project: null, name: 'a', same: 1 }, { project: 'Home', name: 'a', same: 1 })).toEqual([
      { key: 'project', from: null, to: 'Home' },
    ]);
    expect(auditChanges(null, { role: 'admin' })).toEqual([{ key: 'role', from: undefined, to: 'admin' }]);
    expect(auditChanges({ role: 'admin' }, null)).toEqual([{ key: 'role', from: 'admin', to: undefined }]);
  });

  test('no before and no after gives no rows', () => {
    expect(auditChanges(null, null)).toEqual([]);
  });
});

describe('customRange', () => {
  test('covers the first day from local midnight through the whole last day', () => {
    const { since, until } = customRange(new Date(2026, 2, 3, 15, 30), new Date(2026, 2, 9, 8));
    expect(since).toBe(new Date(2026, 2, 3).toISOString());
    expect(until).toBe(new Date(2026, 2, 10).toISOString());
  });

  test('a single day spans exactly that day', () => {
    const { since, until } = customRange(new Date(2026, 11, 31), new Date(2026, 11, 31));
    expect(since).toBe(new Date(2026, 11, 31).toISOString());
    expect(until).toBe(new Date(2027, 0, 1).toISOString());
  });
});
