import { beforeEach, describe, expect, mock, test } from 'bun:test';

// Same harness as `./use-project-triggers.test.ts`: React Query mocked to
// identity so each hook can be called as a plain function and its
// `queryKey` / `enabled` / `queryFn` wiring asserted without a render tree.
// `react` is mocked too: the live tail is a `useEffect`, captured here and
// run by hand.

let invalidated: unknown[][] = [];
let written: { key: unknown; next: unknown }[] = [];
let effects: Array<() => void | (() => void)> = [];
let infiniteData: unknown = undefined;
let cached: unknown = undefined;

mock.module('react', () => ({
  useEffect: (fn: () => void | (() => void)) => {
    effects.push(fn);
  },
  useMemo: (fn: () => unknown) => fn(),
}));

mock.module('@tanstack/react-query', () => ({
  useQuery: (config: Record<string, unknown>) => config,
  useInfiniteQuery: (config: Record<string, unknown>) => ({ ...config, data: infiniteData }),
  useQueries: (config: { queries: Record<string, unknown>[]; combine?: (results: unknown[]) => unknown }) => {
    const results = config.queries.map((q) => ({ data: (q as { __data?: unknown }).__data, queryKey: q.queryKey }));
    return config.combine ? config.combine(results) : results;
  },
  useMutation: (config: Record<string, unknown>) => config,
  useQueryClient: () => ({
    invalidateQueries: (opts: { queryKey: unknown[] }) => {
      invalidated.push(opts.queryKey);
    },
    setQueryData: (key: unknown, updater: (old: unknown) => unknown) => {
      written.push({ key, next: updater(cached) });
    },
  }),
}));

const {
  prependWorkspaceEvents,
  useEmitWorkspaceEvents,
  useWorkspaceEvent,
  useWorkspaceEventDetails,
  useWorkspaceEvents,
  useWorkspaceEventTypes,
  workspaceEventKey,
  workspaceEventListKey,
  workspaceEventsKey,
  workspaceEventTypesKey,
} = await import('./use-workspace-events');
const { qk } = await import('./query-keys');
const { configureKortix } = await import('../core/http/config');

function event(id: string, cursor = `c-${id}`, extra: Record<string, unknown> = {}) {
  return {
    id,
    position: 1,
    cursor,
    type: 'lead.created',
    source: 'person:u1',
    subject: 'lead-1',
    time: '2026-12-02T10:00:00.000Z',
    recorded_at: '2026-12-02T10:00:00.000Z',
    data: {},
    actor: { type: 'person', id: 'u1' },
    session_id: null,
    caused_by: null,
    root_id: id,
    depth: 0,
    ...extra,
  };
}

function mockFetch(respond: (url: string, init: { method?: string; body?: string }) => unknown) {
  const sent: { url: string; method: string; body: unknown }[] = [];
  globalThis.fetch = mock(async (url: unknown, init: { method?: string; body?: string } = {}) => {
    sent.push({ url: String(url), method: init.method ?? 'GET', body: init.body ? JSON.parse(init.body) : undefined });
    return new Response(JSON.stringify(respond(String(url), init)), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;
  configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' });
  return sent;
}

beforeEach(() => {
  invalidated = [];
  written = [];
  effects = [];
  infiniteData = undefined;
  cached = undefined;
});

describe('query keys', () => {
  test('every events key sits under one workspace scope, which sits under the project scope', () => {
    const scope = workspaceEventsKey('ws-1');
    expect(scope).toEqual(qk.project.workspaceEvents('ws-1'));
    expect(scope.slice(0, qk.project.scope('ws-1').length)).toEqual([...qk.project.scope('ws-1')]);
    for (const key of [
      workspaceEventListKey('ws-1', {}),
      workspaceEventKey('ws-1', 'e1'),
      workspaceEventTypesKey('ws-1'),
    ]) {
      expect(key.slice(0, scope.length)).toEqual([...scope]);
    }
  });

  test('a list key names its filter in a stable order: the same filter in any key order is one entry', () => {
    expect(workspaceEventListKey('ws-1', { types: ['lead.*'], subject: 's1' })).toEqual(
      workspaceEventListKey('ws-1', { subject: 's1', types: ['lead.*'] }),
    );
    expect(workspaceEventListKey('ws-1', { types: ['lead.*'] })).not.toEqual(workspaceEventListKey('ws-1', { types: ['order.*'] }));
    expect(workspaceEventListKey('ws-1', {}, 5)).not.toEqual(workspaceEventListKey('ws-1', {}));
  });

  test('a detail key never equals a list or types key', () => {
    expect(workspaceEventKey('ws-1', 'types')).not.toEqual(workspaceEventTypesKey('ws-1'));
    expect(workspaceEventKey('ws-1', 'list')).not.toEqual(workspaceEventListKey('ws-1', {}));
  });
});

describe('useWorkspaceEvents (a page of the log, newest first, older pages by cursor)', () => {
  test('keys on the filter, idles without a workspace, and pages with `before` on the last cursor', () => {
    const q = useWorkspaceEvents('ws-1', { types: ['lead.*'] }) as any;
    expect(q.queryKey).toEqual(workspaceEventListKey('ws-1', { types: ['lead.*'] }));
    expect(q.enabled).toBe(true);
    expect(q.initialPageParam).toBeUndefined();
    expect(q.getNextPageParam({ events: [event('a', 'c1'), event('b', 'c2')], head_cursor: 'h' })).toBe('c2');
    // An empty page ends the history: the API has no next cursor of its own.
    expect(q.getNextPageParam({ events: [], head_cursor: 'h' })).toBeUndefined();
    expect((useWorkspaceEvents(null) as any).enabled).toBe(false);
    expect((useWorkspaceEvents('ws-1', {}, { enabled: false }) as any).enabled).toBe(false);
  });

  test('sends the filter, the page size and the cursor', async () => {
    const sent = mockFetch(() => ({ events: [], head_cursor: 'h' }));
    const q = useWorkspaceEvents('ws-1', { types: ['lead.*', 'order.*'], subject: 'lead-1' }, { limit: 25 }) as any;
    await q.queryFn({ pageParam: undefined });
    await q.queryFn({ pageParam: '9.2' });
    expect(sent.map((s) => s.url)).toEqual([
      'http://test.local/workspaces/ws-1/events?limit=25&type=lead.*%2Corder.*&subject=lead-1',
      'http://test.local/workspaces/ws-1/events?before=9.2&limit=25&type=lead.*%2Corder.*&subject=lead-1',
    ]);
  });

  test('a handled state is a server filter: it keys its own entry and is sent as `handled`', async () => {
    const sent = mockFetch(() => ({ events: [], head_cursor: 'h' }));
    expect(workspaceEventListKey('ws-1', { handled: 'failed' })).not.toEqual(workspaceEventListKey('ws-1', {}));
    const q = useWorkspaceEvents('ws-1', { handled: 'failed' }, { limit: 30 }) as any;
    await q.queryFn({ pageParam: undefined });
    expect(sent[0]!.url).toBe('http://test.local/workspaces/ws-1/events?limit=30&handled=failed');
  });

  test('a live list reads again every 3 s while a loaded event is still pending, and stops once none is', () => {
    const q = useWorkspaceEvents('ws-1', {}, { live: true }) as any;
    const pages = (handled: string) => ({ state: { data: { pages: [{ events: [event('a', 'c1', { handled })], head_cursor: 'h' }] } } });
    expect(q.refetchInterval(pages('pending'))).toBe(3_000);
    expect(q.refetchInterval(pages('handled'))).toBe(false);
    expect((useWorkspaceEvents('ws-1') as any).refetchInterval(pages('pending'))).toBe(false);
  });

  test('without `live` it starts no tail', () => {
    infiniteData = { pages: [{ events: [], head_cursor: 'h1' }], pageParams: [undefined] };
    useWorkspaceEvents('ws-1');
    const cleanups = effects.map((run) => run());
    expect(cleanups.every((c) => c === undefined)).toBe(true);
  });

  test('`live` tails from the first page head_cursor and puts each new event on top of the cached list', async () => {
    let calls = 0;
    const sent = mockFetch((url) => {
      calls += 1;
      return url.includes('after=h1') && calls === 1
        ? { events: [event('new', 'c9')], head_cursor: 'c9' }
        : { events: [], head_cursor: 'c9' };
    });
    infiniteData = { pages: [{ events: [event('old')], head_cursor: 'h1' }], pageParams: [undefined] };
    cached = infiniteData;
    useWorkspaceEvents('ws-1', { types: ['lead.*'] }, { live: true, intervalMs: 5 });
    const cleanups = effects.map((run) => run());
    const deadline = Date.now() + 2_000;
    while (written.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
    for (const cleanup of cleanups) if (typeof cleanup === 'function') cleanup();

    expect(sent[0]!.url).toBe('http://test.local/workspaces/ws-1/events?after=h1&limit=200&type=lead.*');
    expect(written[0]!.key).toEqual(workspaceEventListKey('ws-1', { types: ['lead.*'] }));
    const next = written[0]!.next as { pages: { events: { id: string }[] }[] };
    expect(next.pages[0]!.events.map((e) => e.id)).toEqual(['new', 'old']);
  });
});

describe('prependWorkspaceEvents', () => {
  test('puts tail events (oldest first) on top of page one, newest first, once each', () => {
    const data = {
      pages: [
        { events: [event('b'), event('a')], head_cursor: 'h' },
        { events: [event('z')], head_cursor: 'h' },
      ],
      pageParams: [undefined, 'c-a'],
    };
    const next = prependWorkspaceEvents(data, [event('c'), event('d'), event('b')]);
    expect(next!.pages[0]!.events.map((e) => e.id)).toEqual(['d', 'c', 'b', 'a']);
    expect(next!.pages[1]).toBe(data.pages[1]);
    expect(next!.pageParams).toBe(data.pageParams);
  });

  test('leaves an unloaded list alone and returns the same object when nothing is new', () => {
    expect(prependWorkspaceEvents(undefined, [event('a')])).toBeUndefined();
    const data = { pages: [{ events: [event('a')], head_cursor: 'h' }], pageParams: [undefined] };
    expect(prependWorkspaceEvents(data, [event('a')])).toBe(data);
  });
});

describe('useWorkspaceEvent (one event, its runs and its graph)', () => {
  test('keys per event, idles without both ids, polls only while the event is pending', () => {
    const q = useWorkspaceEvent('ws-1', 'e1') as any;
    expect(q.queryKey).toEqual(workspaceEventKey('ws-1', 'e1'));
    expect(q.enabled).toBe(true);
    expect((useWorkspaceEvent('ws-1', null) as any).enabled).toBe(false);
    expect((useWorkspaceEvent(null, 'e1') as any).enabled).toBe(false);
    expect(q.refetchInterval({ state: { data: { handled: 'pending' } } })).toBe(3_000);
    expect(q.refetchInterval({ state: { data: { handled: 'failed' } } })).toBe(false);
    expect(q.refetchInterval({ state: { data: undefined } })).toBe(false);
  });

  test('reads GET /workspaces/:id/events/:eventId', async () => {
    const sent = mockFetch(() => ({ event: event('e1'), causes: [], effects: [], sessions: [], handled: 'ignored', handlers: [] }));
    await (useWorkspaceEvent('ws-1', 'e1') as any).queryFn();
    expect(sent[0]!.url).toBe('http://test.local/workspaces/ws-1/events/e1');
  });
});

describe('useWorkspaceEventDetails (the handled state of every row on screen)', () => {
  test('one detail query per id, on the same key as useWorkspaceEvent, combined into a map by id', () => {
    const result = useWorkspaceEventDetails('ws-1', ['e1', 'e2']) as Map<string, unknown>;
    expect(result).toBeInstanceOf(Map);
    expect(result.size).toBe(0);
  });

  test('the queries share the detail key and its pending poll', async () => {
    const { buildWorkspaceEventDetailQueries } = await import('./use-workspace-events');
    const queries = buildWorkspaceEventDetailQueries('ws-1', ['e1', 'e2']) as any[];
    expect(queries.map((q) => q.queryKey)).toEqual([workspaceEventKey('ws-1', 'e1'), workspaceEventKey('ws-1', 'e2')]);
    expect(queries[0].refetchInterval({ state: { data: { handled: 'pending' } } })).toBe(3_000);
    expect(buildWorkspaceEventDetailQueries(null, ['e1'])).toEqual([]);
  });
});

describe('useWorkspaceEventTypes', () => {
  test('keys per prefix and reads /events/types', async () => {
    const sent = mockFetch(() => ({ types: [{ type: 'lead.created', count: 2, last_at: 'x' }] }));
    const q = useWorkspaceEventTypes('ws-1') as any;
    expect(q.queryKey).toEqual(workspaceEventTypesKey('ws-1'));
    expect((useWorkspaceEventTypes('ws-1', { prefix: 'lead' }) as any).queryKey).toEqual(workspaceEventTypesKey('ws-1', 'lead'));
    expect((useWorkspaceEventTypes(undefined) as any).enabled).toBe(false);
    expect(await q.queryFn()).toEqual([{ type: 'lead.created', count: 2, last_at: 'x' }]);
    expect(sent[0]!.url).toBe('http://test.local/workspaces/ws-1/events/types');
  });
});

describe('useEmitWorkspaceEvents', () => {
  test('posts the event and refreshes every events read of the workspace', async () => {
    const sent = mockFetch(() => ({ events: [{ id: 'e9', position: 1, type: 'work.claimed', depth: 0, deduped: false, handlers: 0 }] }));
    const m = useEmitWorkspaceEvents('ws-1') as any;
    const out = await m.mutationFn({ type: 'work.claimed', subject: 'lead-1' });
    expect(out[0].id).toBe('e9');
    expect(sent[0]).toEqual({ url: 'http://test.local/workspaces/ws-1/events', method: 'POST', body: { type: 'work.claimed', subject: 'lead-1' } });
    m.onSuccess();
    expect(invalidated).toEqual([[...workspaceEventsKey('ws-1')]]);
  });
});
