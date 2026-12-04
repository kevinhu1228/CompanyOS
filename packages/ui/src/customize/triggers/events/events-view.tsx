'use client';

/**
 * The Events tab of the Triggers page: the workspace event log, newest first
 * and live. A row is one event: its type, its subject, who produced it, what
 * happened to it (handled, pending, failed, skipped, ignored) with its run
 * count, and when. A row opens the event beside the list
 * (`EventDetailSplitContent`). The state tabs and the type and subject fields
 * live in the URL of the Events page (`/admin/events?state=…&types=…&subject=…`), so a filtered
 * view is a link.
 *
 * Every read goes through `@kortix/sdk/react`: `useWorkspaceEvents` for the
 * list, its live tail and each row's state and run count (the list carries
 * them; a state tab is the server's `handled` filter).
 */

import type { WorkspaceEvent, WorkspaceEventHandledState } from '@kortix/sdk';
import { useWorkspaceEvents } from '@kortix/sdk/react';
import {
  AppWindowIcon,
  BroadcastIcon,
  ChatCircleIcon,
  ChatsIcon,
  ClockIcon,
  CpuIcon,
  type Icon,
  WebhooksLogoIcon,
} from '@phosphor-icons/react';
import { useMemo } from 'react';

import { useLocale, useTranslations } from '../../../i18n';
import { relativeTime } from '../../../internal/lib/relative-time';
import { cn } from '../../../internal/lib/utils';
import { Button } from '../../../primitives/button';
import { EmptyState } from '../../../primitives/empty-state';
import { ErrorState } from '../../../primitives/error-state';
import { Input } from '../../../primitives/input';
import Loading from '../../../primitives/loading';
import { Skeleton } from '../../../primitives/skeleton';
import { Tabs, TabsList, TabsTrigger } from '../../../primitives/tabs';
import { useUiViewerId } from '../../../providers/ui-provider';
import {
  EVENT_STATE_FILTERS,
  type EventProducerKind,
  type EventStateFilter,
  type EventsSearch,
  eventProducer,
  eventsFilter,
} from './events-logic';

/** Events per page. */
const PAGE_SIZE = 50;

/** The glyph before a producer's name (law 4: automations carry a glyph, a person none). */
const PRODUCER_GLYPH: Record<EventProducerKind, Icon | null> = {
  you: null,
  person: null,
  session: ChatCircleIcon,
  app: AppWindowIcon,
  kortix: CpuIcon,
  webhook: WebhooksLogoIcon,
  schedule: ClockIcon,
  channel: ChatsIcon,
  other: BroadcastIcon,
};

/** The status dot of a state that needs attention; a resting state has none (law 4). */
const STATE_DOT: Partial<Record<WorkspaceEventHandledState, string>> = {
  pending: 'bg-kortix-yellow',
  failed: 'bg-kortix-red',
};

/** Column widths, named once (the runs panel `LANE`). */
const LANE = {
  mark: 'flex w-5 shrink-0 justify-center',
  actor: 'hidden w-36 shrink-0 items-center gap-1.5 @3xl/events:flex',
  // Beside an open event the list is a narrow column: the state keeps its word, the run count waits for room.
  state: 'flex shrink-0 items-baseline justify-end gap-1.5 whitespace-nowrap @md/events:w-28',
  time: 'w-16 shrink-0 text-right whitespace-nowrap tabular-nums',
} as const;

export function useStateLabel() {
  const t = useTranslations('workspaceEvents');
  return (state: WorkspaceEventHandledState) =>
    ({
      handled: t('stateHandled'),
      pending: t('statePending'),
      failed: t('stateFailed'),
      skipped: t('stateSkipped'),
      ignored: t('stateIgnored'),
    })[state];
}

/** The controls row of the Events tab: the state tabs, then the type and subject fields. */
export function EventsFilters({
  search,
  onChange,
}: {
  search: EventsSearch;
  onChange: (next: Partial<EventsSearch>) => void;
}) {
  const t = useTranslations('workspaceEvents');
  const label: Record<EventStateFilter, string> = {
    all: t('stateAll'),
    failed: t('stateFailed'),
    pending: t('statePending'),
    ignored: t('stateIgnored'),
  };
  return (
    // Wraps instead of a breakpoint: beside an open event the column is narrow at any window width.
    <div className="flex w-full flex-wrap items-center justify-between gap-2">
      <Tabs value={search.state} onValueChange={(state) => onChange({ state: state as EventStateFilter })}>
        <TabsList type="secondary" size="sm" aria-label={t('stateFilterLabel')}>
          {EVENT_STATE_FILTERS.map((state) => (
            <TabsTrigger key={state} value={state} className="text-xs">
              {label[state]}
            </TabsTrigger>
          ))}
        </TabsList>
      </Tabs>
      <div className="flex min-w-0 items-center gap-2">
        <Input
          value={search.type}
          onChange={(e) => onChange({ type: e.target.value })}
          placeholder={t('typeFilterPlaceholder')}
          aria-label={t('typeFilterLabel')}
          autoComplete="off"
          spellCheck={false}
          size="sm"
          className="w-44 min-w-0 font-mono text-xs"
        />
        <Input
          value={search.subject}
          onChange={(e) => onChange({ subject: e.target.value })}
          placeholder={t('subjectFilterPlaceholder')}
          aria-label={t('subjectFilterLabel')}
          autoComplete="off"
          spellCheck={false}
          size="sm"
          className="w-36 min-w-0 font-mono text-xs"
        />
      </div>
    </div>
  );
}

export function EventsList({
  projectId,
  search,
  openEventId,
  onOpen,
}: {
  projectId: string;
  /** The filter the list reads; the type and subject are already debounced by the host. */
  search: EventsSearch;
  openEventId: string | null;
  onOpen: (eventId: string) => void;
}) {
  const t = useTranslations('workspaceEvents');
  const filter = useMemo(() => eventsFilter(search), [search]);
  const filtered = Boolean(filter.types || filter.subject || filter.handled);
  const query = useWorkspaceEvents(projectId, filter, { limit: PAGE_SIZE, live: true });
  const shown = useMemo(() => query.data?.pages.flatMap((page) => page.events) ?? [], [query.data]);

  if (query.isLoading) {
    return (
      <div className="space-y-1" aria-busy>
        {Array.from({ length: 6 }).map((_, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: fixed-length placeholder
          <Skeleton key={i} className="h-11 rounded-md" />
        ))}
      </div>
    );
  }
  if (query.isError) {
    return (
      <ErrorState
        size="sm"
        title={t('loadError')}
        description={(query.error as Error | null)?.message}
        action={
          <Button variant="outline" size="sm" onClick={() => query.refetch()}>
            {t('tryAgain')}
          </Button>
        }
      />
    );
  }
  if (shown.length === 0 && !filtered) {
    return <EmptyState icon={BroadcastIcon} title={t('emptyTitle')} description={t('emptyBody')} className="py-12" />;
  }

  return (
    <div className="space-y-3">
      {shown.length === 0 ? (
        <EmptyState size="sm" title={t('noMatchTitle')} description={t('noMatchBody')} />
      ) : (
        <ul className="@container/events bg-card border-border flex flex-col rounded-lg border p-1">
          {shown.map((event) => (
            <EventRow
              key={event.id}
              event={event}
              open={event.id === openEventId}
              onOpen={() => onOpen(event.id)}
            />
          ))}
        </ul>
      )}
      {/* A page can be short while older events remain: the button follows the cursor, not the count. */}
      {query.hasNextPage ? (
        <div className="flex justify-center">
          <Button
            variant="outline"
            size="sm"
            className="gap-1.5"
            disabled={query.isFetchingNextPage}
            aria-busy={query.isFetchingNextPage || undefined}
            onClick={() => query.fetchNextPage()}
          >
            {query.isFetchingNextPage ? <Loading className="size-3.5 shrink-0" /> : null}
            {t('loadOlder')}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function EventRow({
  event,
  open,
  onOpen,
}: {
  event: WorkspaceEvent;
  open: boolean;
  onOpen: () => void;
}) {
  const t = useTranslations('workspaceEvents');
  const locale = useLocale();
  const viewerId = useUiViewerId();
  const stateLabel = useStateLabel();
  const producer = eventProducer(event, viewerId);
  const Glyph = PRODUCER_GLYPH[producer.kind];
  const producerLabel = producer.kind === 'you' ? t('you') : producer.kind === 'person' ? t('member') : producer.label;
  // An older server sends no state: the cell keeps its width and shows a dash.
  const handled = event.handled;
  const runs = event.handlers ?? 0;
  // Law 2: a row that needs attention writes its name in name ink; a routine event in meta ink.
  const attention = handled === 'failed' || handled === 'pending' || open;
  return (
    <li>
      <button
        type="button"
        onClick={onOpen}
        aria-current={open ? 'true' : undefined}
        className={cn(
          'flex h-11 w-full items-center gap-3 rounded-md px-3 text-left text-xs outline-none',
          'duration-fast transition-colors',
          open ? 'bg-active' : 'hover:bg-hover focus-visible:bg-hover',
        )}
      >
        <span className={LANE.mark}>
          {handled && STATE_DOT[handled] ? (
            <span aria-hidden className={cn('size-2 rounded-full', STATE_DOT[handled])} />
          ) : null}
        </span>
        <span className="flex min-w-0 flex-1 items-baseline gap-2.5 overflow-hidden">
          <span
            className={cn(
              'max-w-full shrink-0 truncate font-mono text-sm',
              attention ? 'text-foreground' : 'text-muted-foreground',
            )}
          >
            {event.type}
          </span>
          {event.subject ? (
            <span className="text-muted-foreground hidden min-w-0 truncate font-mono @xl/events:inline">
              {event.subject}
            </span>
          ) : null}
        </span>
        <span className={cn(LANE.actor, 'text-muted-foreground')}>
          <span className="flex size-3.5 shrink-0 items-center justify-center">
            {Glyph ? <Glyph className="size-3.5" /> : null}
          </span>
          <span className="min-w-0 truncate">{producerLabel}</span>
        </span>
        <span className={LANE.state}>
          {handled ? (
            <>
              <span className={attention ? 'text-foreground' : 'text-muted-foreground'}>{stateLabel(handled)}</span>
              {runs ? (
                <span className="text-muted-foreground hidden tabular-nums @md/events:inline">{t('runs', { count: runs })}</span>
              ) : null}
            </>
          ) : (
            <span className="text-muted-foreground">–</span>
          )}
        </span>
        <time dateTime={event.time} className={cn(LANE.time, 'text-muted-foreground')}>
          {relativeTime(event.time, locale)}
        </time>
      </button>
    </li>
  );
}
