'use client';

/**
 * The workspace event log in React: the list (newest first, older pages by
 * cursor, and a live tail that puts each new event on top), one event with
 * its runs and its graph, the types seen, and emit. Thin React Query bindings
 * over `projects-client/events.ts`.
 */

import {
  type InfiniteData,
  useInfiniteQuery,
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { useEffect } from 'react';

import {
  emitWorkspaceEvents,
  getWorkspaceEvent,
  listWorkspaceEvents,
  listWorkspaceEventCatalog,
  listWorkspaceEventTypes,
  tailWorkspaceEvents,
  type WorkspaceEvent,
  type WorkspaceEventDetail,
  type WorkspaceEventHandledState,
  type WorkspaceEventInput,
  type WorkspaceEventPage,
  type WorkspaceEventTypeCount,
} from '../core/rest/projects-client';
import { contract } from './query-contracts';
import { qk } from './query-keys';

/** Which events a list reads. Globs: `*` matches any characters. */
export interface WorkspaceEventsFilter {
  types?: string[];
  sources?: string[];
  /** One subject: a thread, a session, a lead. */
  subject?: string | null;
  sessionId?: string | null;
  /** Every event of the chain that starts at this event id. */
  root?: string | null;
  /** Only events in this handled state; the server decides it from the runs. */
  handled?: WorkspaceEventHandledState | null;
}

export interface WorkspaceEventsOptions {
  /** Events per page (1–500). Default 50. */
  limit?: number;
  /** Follow the log: each new event goes on top of the first page. */
  live?: boolean;
  /** How often the live tail asks while the log is quiet. Default 2 s. */
  intervalMs?: number;
  enabled?: boolean;
}

/** How often an event whose runs still wait or run is read again. */
const PENDING_POLL_MS = 3_000;
/** How long a live tail waits after a failed read before it reads again. */
const TAIL_RETRY_MS = 5_000;

/** The filter as one stable string: the same filter in any key order is one cache entry. */
function filterKey(filter: WorkspaceEventsFilter): string {
  return JSON.stringify([
    filter.types?.length ? filter.types : null,
    filter.sources?.length ? filter.sources : null,
    filter.subject || null,
    filter.sessionId || null,
    filter.root || null,
    filter.handled || null,
  ]);
}

/** Every events read of a workspace: invalidate it to refresh them all. */
export const workspaceEventsKey = (projectId: string | null | undefined) => qk.project.workspaceEvents(projectId ?? '');

/** The list for one filter. A set `limit` keys its own entry. */
export const workspaceEventListKey = (
  projectId: string | null | undefined,
  filter: WorkspaceEventsFilter,
  limit?: number,
) => {
  const key = qk.project.workspaceEventList(projectId ?? '', filterKey(filter));
  return limit === undefined ? key : ([...key, { limit }] as const);
};

/** One event's detail. */
export const workspaceEventKey = (projectId: string | null | undefined, eventId: string | null | undefined) =>
  qk.project.workspaceEvent(projectId ?? '', eventId ?? '');

/** The types seen, for one prefix (empty: every type). */
export const workspaceEventTypesKey = (projectId: string | null | undefined, prefix?: string | null) =>
  qk.project.workspaceEventTypes(projectId ?? '', prefix ?? '');

/**
 * The cached list with tail events on top. Tail events arrive oldest first,
 * the list is newest first; an event already listed is not added again.
 * Returns the same object when nothing is new.
 */
export function prependWorkspaceEvents(
  data: InfiniteData<WorkspaceEventPage, unknown> | undefined,
  events: readonly WorkspaceEvent[],
): InfiniteData<WorkspaceEventPage, unknown> | undefined {
  if (!data || data.pages.length === 0) return data;
  const seen = new Set(data.pages.flatMap((page) => page.events.map((e) => e.id)));
  const fresh: WorkspaceEvent[] = [];
  for (const event of events) {
    if (seen.has(event.id)) continue;
    seen.add(event.id);
    fresh.unshift(event);
  }
  if (fresh.length === 0) return data;
  const [first, ...rest] = data.pages;
  return { ...data, pages: [{ ...first!, events: [...fresh, ...first!.events] }, ...rest] };
}

/**
 * Follow the log from `after` until `signal` aborts, calling `onEvent` for
 * each new event in order. A failed read waits and resumes from the last
 * event it delivered, so a network blip loses nothing.
 */
async function followWorkspaceEvents(
  projectId: string,
  filter: WorkspaceEventsFilter,
  after: string,
  signal: AbortSignal,
  intervalMs: number,
  onEvent: (event: WorkspaceEvent) => void,
): Promise<void> {
  let cursor = after;
  while (!signal.aborted) {
    try {
      for await (const event of tailWorkspaceEvents(projectId, {
        types: filter.types,
        sources: filter.sources,
        subject: filter.subject,
        sessionId: filter.sessionId,
        root: filter.root,
        handled: filter.handled,
        after: cursor,
        intervalMs,
        signal,
      })) {
        cursor = event.cursor;
        onEvent(event);
      }
    } catch {
      await new Promise((resolve) => setTimeout(resolve, TAIL_RETRY_MS));
    }
  }
}

/**
 * A page of the log, newest first; `fetchNextPage` reads older events. A page
 * can hold fewer than `limit` events (the API leaves out what the reader may
 * not read); an empty page ends the history. With `live`, a tail follows the
 * log from the first page's `head_cursor` and puts each new event on top.
 */
export function useWorkspaceEvents(
  projectId: string | null | undefined,
  filter: WorkspaceEventsFilter = {},
  options: WorkspaceEventsOptions = {},
) {
  const queryClient = useQueryClient();
  const limit = options.limit;
  const queryKey = workspaceEventListKey(projectId, filter, limit);
  const enabled = !!projectId && options.enabled !== false;
  const query = useInfiniteQuery({
    queryKey,
    queryFn: ({ pageParam }: { pageParam: string | undefined }) =>
      listWorkspaceEvents(projectId as string, {
        types: filter.types,
        sources: filter.sources,
        subject: filter.subject,
        sessionId: filter.sessionId,
        root: filter.root,
        handled: filter.handled,
        before: pageParam ?? null,
        limit: limit ?? 50,
      }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page: WorkspaceEventPage) => page.events[page.events.length - 1]?.cursor,
    enabled,
    // Another member, an agent or an App can append at any time; the live tail covers the gap.
    ...contract('inventory'),
    // A row's state is a snapshot: a live list reads again while one of its events still waits or runs.
    refetchInterval: (q: { state: { data?: InfiniteData<WorkspaceEventPage, unknown> } }) =>
      options.live === true && q.state.data?.pages.some((page) => page.events.some((event) => event.handled === 'pending'))
        ? PENDING_POLL_MS
        : false,
  });

  const head = query.data?.pages[0]?.head_cursor ?? null;
  const live = options.live === true && enabled && !!head;
  const intervalMs = options.intervalMs ?? 2_000;
  const keyString = JSON.stringify(queryKey);
  useEffect(() => {
    if (!live || !head || !projectId) return;
    const controller = new AbortController();
    void followWorkspaceEvents(projectId, filter, head, controller.signal, intervalMs, (event) => {
      queryClient.setQueryData<InfiniteData<WorkspaceEventPage, unknown>>(queryKey, (old) =>
        prependWorkspaceEvents(old, [event]),
      );
    });
    return () => controller.abort();
    // `keyString` stands for the filter and the key: a new filter is a new tail.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live, head, projectId, keyString, intervalMs, queryClient]);

  return query;
}

/** Read again while a run still waits or runs; stop once the event settles. */
const pollWhilePending = (q: { state: { data?: Pick<WorkspaceEventDetail, 'handled'> } }) =>
  q.state.data?.handled === 'pending' ? PENDING_POLL_MS : false;

/** One event: its causes, its effects, the sessions it started and every handler run. Polls while pending. */
export function useWorkspaceEvent(
  projectId: string | null | undefined,
  eventId: string | null | undefined,
  options: { enabled?: boolean } = {},
) {
  return useQuery({
    queryKey: workspaceEventKey(projectId, eventId),
    queryFn: () => getWorkspaceEvent(projectId as string, eventId as string),
    enabled: !!projectId && !!eventId && options.enabled !== false,
    ...contract('inventory'),
    refetchInterval: pollWhilePending,
  });
}

/** The detail queries of {@link useWorkspaceEventDetails}: the same key and poll as {@link useWorkspaceEvent}. */
export function buildWorkspaceEventDetailQueries(projectId: string | null | undefined, eventIds: readonly string[]) {
  if (!projectId) return [];
  return eventIds.map((eventId) => ({
    queryKey: workspaceEventKey(projectId, eventId),
    queryFn: () => getWorkspaceEvent(projectId, eventId),
    ...contract('inventory'),
    refetchInterval: pollWhilePending,
  }));
}

/**
 * The detail of every event on screen, by id: what a list row needs to show
 * its handled state and run count. Shares the cache with
 * {@link useWorkspaceEvent}, so opening a row reads nothing new. An id still
 * loading is absent from the map.
 */
export function useWorkspaceEventDetails(
  projectId: string | null | undefined,
  eventIds: readonly string[],
): Map<string, WorkspaceEventDetail> {
  return useQueries({
    queries: buildWorkspaceEventDetailQueries(projectId, eventIds),
    combine: (results) => {
      const out = new Map<string, WorkspaceEventDetail>();
      for (const result of results) if (result.data) out.set(result.data.event.id, result.data);
      return out;
    },
  });
}

/** Every event type the workspace can listen to, by source: Kortix, each connected channel, each App connector. */
export function useWorkspaceEventCatalog(projectId: string | null | undefined, options: { enabled?: boolean } = {}) {
  return useQuery({
    queryKey: qk.project.workspaceEventCatalog(projectId ?? ''),
    queryFn: () => listWorkspaceEventCatalog(projectId as string),
    enabled: !!projectId && options.enabled !== false,
    ...contract('inventory'),
  });
}

/** The types recorded in the last 30 days, most frequent first, with counts. */
export function useWorkspaceEventTypes(
  projectId: string | null | undefined,
  options: { prefix?: string | null; enabled?: boolean } = {},
) {
  const prefix = options.prefix?.trim() || null;
  return useQuery<WorkspaceEventTypeCount[]>({
    queryKey: workspaceEventTypesKey(projectId, prefix),
    queryFn: () => listWorkspaceEventTypes(projectId as string, prefix ? { prefix } : {}),
    enabled: !!projectId && options.enabled !== false,
    ...contract('inventory'),
  });
}

/** Record one custom event or several (`work.claimed` claims a subject). Refreshes every events read. */
export function useEmitWorkspaceEvents(projectId: string | null | undefined) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (events: WorkspaceEventInput | WorkspaceEventInput[]) => emitWorkspaceEvents(projectId as string, events),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: workspaceEventsKey(projectId) }),
  });
}
