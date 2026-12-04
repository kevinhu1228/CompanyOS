'use client';

import { useTranslations } from '@/i18n/use-translations';
import {
  BuildingsIcon,
  CalendarBlankIcon,
  ChatCircleIcon,
  CheckCircleIcon,
  ClockIcon,
  CubeIcon,
  DesktopIcon,
  FolderSimpleIcon,
  FunnelIcon,
  GearIcon,
  type Icon,
  KeyIcon,
  LightningIcon,
  MagnifyingGlassIcon,
  PlugIcon,
  ProhibitIcon,
  SquaresFourIcon,
  UsersThreeIcon,
  XCircleIcon,
  XIcon,
} from '@phosphor-icons/react';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import Link from 'next/link';
import { type ReactNode, useMemo, useState } from 'react';
import type { DateRange } from 'react-day-picker';

import { getSupabaseAccessTokenWithRetry } from '@/lib/auth-token';
import { getEnv } from '@/lib/env-config';
import { type IamAuditEvent, type ListAuditFilter, listAuditEvents } from '@/lib/iam-client';
import { downloadAccountAudit, listProjectsForAccount } from '@kortix/sdk';
import { contract, qk } from '@kortix/sdk/react';
import { cn, uiRoutes } from '@kortix/ui';
import { formatRelative } from '@kortix/ui/access/access/index';
import { Badge } from '@kortix/ui/badge';
import { Button } from '@kortix/ui/button';
import { Calendar } from '@kortix/ui/calendar';
import { nextRangeDraft } from '@kortix/ui/date-range-picker';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@kortix/ui/dropdown-menu';
import { SettingsEmpty } from '@kortix/ui/settings-row';
import { EntityAvatar } from '@kortix/ui/entity-avatar';
import { ErrorState } from '@kortix/ui/error-state';
import { localizeUiCatalog } from '@kortix/ui/i18n';
import { PRODUCT_CATALOG_TRANSLATION_KEYS } from '@kortix/ui/i18n/ui-catalog/product-catalog-translation-keys.generated';
import { Input } from '@kortix/ui/input';
import { useAccountMembers } from '@kortix/ui/internal/account-hub/use-account-members';
import { AgentMark } from '@kortix/ui/internal/components/agent-mark';
import { Download } from '@kortix/ui/internal/icons/download';
import Loading from '@kortix/ui/loading';
import { CopyButton, CopyOverlay, HighlightedCode } from '@kortix/ui/markdown';
import { Modal, ModalBody, ModalContent, ModalHeader, ModalTitle } from '@kortix/ui/modal';
import { SettingsPageHeader } from '@kortix/ui/settings-section-header';
import { Skeleton } from '@kortix/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@kortix/ui/table';
import { errorToast, successToast } from '@kortix/ui/toast';
import { UserAvatar } from '@kortix/ui/user-avatar';
import { describeAuditAction, formatResourcePill } from './audit-display-helpers';

type ActorType = NonNullable<IamAuditEvent['actor_type']>;
type Outcome = NonNullable<IamAuditEvent['outcome']>;

interface AuditFilterState {
  action: string;
  actor: string;
  actorType: ActorType | '';
  projectId: string;
  sessionId: string;
  credentialKind: string;
  phase: string;
  outcome: Outcome | '';
  resourceType: string;
  q: string;
  since: string;
  until: string;
}

const EMPTY_FILTER: AuditFilterState = {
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

/** The filter state as the audit wire type: a blank UI field drops out, a set
 *  one maps to its wire key. The one projection for both callers — the list
 *  query adds its `cursor`/`limit` and the paginated export its `format`/
 *  `cursor` on top. */
export function auditFilterWire(filter: AuditFilterState): ListAuditFilter {
  return {
    action: filter.action || undefined,
    actor: filter.actor || undefined,
    actor_type: filter.actorType || undefined,
    project_id: filter.projectId || undefined,
    session_id: filter.sessionId || undefined,
    credential_kind: filter.credentialKind || undefined,
    phase: filter.phase || undefined,
    outcome: filter.outcome || undefined,
    resource_type: filter.resourceType || undefined,
    q: filter.q || undefined,
    since: filter.since || undefined,
    until: filter.until || undefined,
  };
}

/** The Action filter: one row per resource the log records. The label is
 *  translated, so the radio value is the wire `resource_type`, never the label. */
const RESOURCE_TYPES = [
  { label: 'Workspace', value: 'project' },
  { label: 'Session', value: 'project_session' },
  { label: 'Connector action', value: 'connector_action' },
  { label: 'Connector approval', value: 'connector_approval' },
  { label: 'Computer connection', value: 'computer_tunnel' },
  { label: 'Secret', value: 'project_secret' },
  { label: 'Group', value: 'group' },
  { label: 'Account', value: 'account' },
  { label: 'Service account', value: 'service_account' },
  { label: 'Trigger', value: 'trigger' },
];

const RESOURCE_ICON: Record<string, Icon> = {
  project: FolderSimpleIcon,
  project_session: ChatCircleIcon,
  connector_action: PlugIcon,
  connector_approval: PlugIcon,
  computer_tunnel: DesktopIcon,
  project_secret: KeyIcon,
  group: UsersThreeIcon,
  account: BuildingsIcon,
  service_account: KeyIcon,
  trigger: LightningIcon,
};

function resourceIcon(resourceType: string | null): Icon {
  if (!resourceType) return CubeIcon;
  const exact = RESOURCE_ICON[resourceType];
  if (exact) return exact;
  const prefix = Object.keys(RESOURCE_ICON).find((key) => resourceType.startsWith(key));
  return prefix ? RESOURCE_ICON[prefix] : CubeIcon;
}

type DatePreset = 'all' | 'today' | 'week' | 'month' | 'older' | 'custom';
const DAY_MS = 24 * 60 * 60 * 1000;

/** A picked calendar range as wire bounds: from the start of the first local
 *  day to the start of the day after the last, so the last day is included. */
export function customRange(from: Date, to: Date): { since: string; until: string } {
  const since = new Date(from.getFullYear(), from.getMonth(), from.getDate());
  const until = new Date(to.getFullYear(), to.getMonth(), to.getDate() + 1);
  return { since: since.toISOString(), until: until.toISOString() };
}

function dateRange(preset: DatePreset): { since: string; until: string } {
  const now = Date.now();
  switch (preset) {
    case 'today': {
      const start = new Date();
      start.setHours(0, 0, 0, 0);
      return { since: start.toISOString(), until: '' };
    }
    case 'week':
      return { since: new Date(now - 7 * DAY_MS).toISOString(), until: '' };
    case 'month':
      return { since: new Date(now - 30 * DAY_MS).toISOString(), until: '' };
    case 'older':
      return { since: '', until: new Date(now - 30 * DAY_MS).toISOString() };
    // A custom range carries its own bounds: see `customRange`.
    default:
      return { since: '', until: '' };
  }
}

export function AuditTab({
  accountId,
  title,
  description,
}: {
  accountId: string;
  title: ReactNode;
  description?: ReactNode;
}) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const tEvents = useTranslations('workspaceEvents');
  const [filter, setFilter] = useState<AuditFilterState>(EMPTY_FILTER);
  const [datePreset, setDatePreset] = useState<DatePreset>('all');
  const [qInput, setQInput] = useState('');
  const [exporting, setExporting] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  // Same key + fetcher the workspace pickers use, so the Subject column's
  // name lookup shares their round-trip.
  const projectsQuery = useQuery({
    queryKey: qk.projects.list(accountId),
    queryFn: () => listProjectsForAccount(accountId),
    ...contract('inventory'),
  });
  const membersQuery = useAccountMembers(accountId);
  const { emailByUserId, avatarByUserId } = membersQuery;
  const projectNameById = useMemo(
    () => new Map((projectsQuery.data ?? []).map((project) => [project.project_id, project.name])),
    [projectsQuery.data],
  );

  const hasFilter =
    datePreset !== 'all' ||
    Object.entries(filter).some(([key, value]) => key !== 'since' && key !== 'until' && !!value);

  const query = useInfiniteQuery({
    queryKey: ['audit', accountId, filter],
    queryFn: ({ pageParam }) =>
      listAuditEvents(accountId, { ...auditFilterWire(filter), cursor: pageParam, limit: 50 }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (lastPage) => lastPage.next_cursor ?? undefined,
  });

  const events = useMemo(
    () => (query.data?.pages ?? []).flatMap((page) => page.events),
    [query.data],
  );
  const selected = selectedId
    ? (events.find((event) => event.event_id === selectedId) ?? null)
    : null;

  async function exportEvents(format: 'csv' | 'jsonl') {
    setExporting(true);
    try {
      const token = await getSupabaseAccessTokenWithRetry();
      if (!token) {
        errorToast(tI18nComplete.raw('textfd518bfaee70'));
        return;
      }
      const chunks: string[] = [];
      let cursor: string | undefined;
      let rowCount = 0;
      let firstPage = true;
      let filename: string | null = null;
      for (;;) {
        const result = await downloadAccountAudit(
          accountId,
          { format, ...auditFilterWire(filter), cursor },
          { backendUrl: getEnv().BACKEND_URL ?? '', accessToken: token },
        );
        filename ??= result.filename;
        rowCount += Number(result.rowCount ?? 0);
        let chunk = await result.blob.text();
        if (format === 'csv' && !firstPage) chunk = chunk.replace(/^[^\r\n]*(?:\r?\n|$)/, '');
        if (chunk) chunks.push(chunk.replace(/\s+$/, ''));
        firstPage = false;
        if (result.complete) break;
        if (!result.nextCursor || result.nextCursor === cursor) {
          throw new Error('Export returned an invalid continuation cursor');
        }
        cursor = result.nextCursor;
      }

      const blob = new Blob([chunks.join('\n')], {
        type: format === 'csv' ? 'text/csv' : 'application/x-ndjson',
      });
      const downloadUrl = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = downloadUrl;
      link.download = filename ?? `audit-${new Date().toISOString().slice(0, 10)}.${format}`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(downloadUrl);
      successToast(tI18nComplete('text7c994b5261dc', { value0: rowCount }));
    } catch (error) {
      errorToast((error as Error).message || tI18nComplete.raw('texte94d3ee06ecf'));
    } finally {
      setExporting(false);
    }
  }

  function clearFilters() {
    setFilter(EMPTY_FILTER);
    setDatePreset('all');
    setQInput('');
  }

  function actorFor(event: IamAuditEvent): ActorView {
    switch (event.actor_type) {
      case 'agent':
        return { kind: 'agent', label: tI18nComplete.raw('text11b39c93777e') };
      case 'service_account':
        return { kind: 'service', label: tI18nComplete.raw('textce5e9df4a78f') };
      case 'system':
        return { kind: 'system', label: tI18nComplete.raw('text6725e7bbcd28') };
      case 'anonymous':
        return { kind: 'system', label: tI18nComplete.raw('texte7a8aa2df7e5') };
      default: {
        const userId = event.actor_user_id ?? undefined;
        const email = userId ? emailByUserId.get(userId) : undefined;
        const avatarUrl = userId ? (avatarByUserId.get(userId) ?? null) : null;
        if (email) return { kind: 'person', label: email, email, userId, avatarUrl };
        if (userId) return { kind: 'person', label: userId.slice(0, 8), email: '', userId, avatarUrl };
        return { kind: 'system', label: tI18nComplete.raw('text6725e7bbcd28') };
      }
    }
  }

  function subjectFor(event: IamAuditEvent): string {
    const projectName = event.project_id ? projectNameById.get(event.project_id) : undefined;
    if (event.resource_type === 'project' && projectName) return projectName;
    return (
      formatResourcePill(event.resource_type, event.resource_id) ??
      projectName ??
      tI18nComplete.raw('text7e1b0d5641f2')
    );
  }

  const exportMenu = (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="secondary" disabled={exporting}>
          {exporting ? <Loading /> : <Download />}
          {tI18nComplete.raw('text3664895579f0')}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-40">
        <DropdownMenuItem onSelect={() => exportEvents('csv')}>
          {tI18nComplete.raw('texta4023b89022f')}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => exportEvents('jsonl')}>
          {tI18nComplete.raw('text3e01503c5c75')}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );

  return (
    <div className="space-y-6">
      <SettingsPageHeader title={title} description={description} action={exportMenu} />

      <div className="flex items-center gap-2">
        <div className="relative min-w-0 flex-1">
          <MagnifyingGlassIcon className="text-muted-foreground pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2" />
          <Input
            value={qInput}
            onChange={(event) => setQInput(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === 'Enter') {
                setFilter((current) => ({ ...current, q: qInput.trim() }));
              }
            }}
            onBlur={() => setFilter((current) => ({ ...current, q: qInput.trim() }))}
            placeholder={tI18nComplete.raw('textfc856a631771')}
            aria-label={tI18nComplete.raw('textfc856a631771')}
            className="pl-8"
          />
        </div>
        <FilterMenu
          filter={filter}
          datePreset={datePreset}
          members={membersQuery.data ?? []}
          projects={projectsQuery.data ?? []}
          onFilter={setFilter}
          onDate={(preset, bounds) => {
            setDatePreset(preset);
            setFilter((current) => ({ ...current, ...(bounds ?? dateRange(preset)) }));
          }}
          active={hasFilter}
        />
        {hasFilter ? (
          <Button variant="ghost" onClick={clearFilters}>
            {tI18nComplete.raw('text83b12c2216ef')}
          </Button>
        ) : null}
      </div>

      {query.isError ? (
        <ErrorState
          size="sm"
          title={tI18nComplete.raw('text73a3f2fca157')}
          description={(query.error as Error)?.message}
          action={
            <Button variant="outline" size="sm" onClick={() => query.refetch()}>
              {tI18nComplete.raw('text942087cc2d41')}
            </Button>
          }
        />
      ) : null}

      {query.isLoading ? (
        <div className="space-y-2">
          {Array.from({ length: 8 }).map((_, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: fixed-length placeholder
            <Skeleton key={index} className="h-8 w-full rounded-md" />
          ))}
        </div>
      ) : null}

      {!query.isLoading && !query.isError && events.length === 0 ? (
        <SettingsEmpty>{tI18nComplete.raw('text046aea06df37')}</SettingsEmpty>
      ) : null}

      {!query.isLoading && !query.isError && events.length > 0 ? (
        <div className="flex flex-col-reverse gap-4 lg:flex-row lg:items-start">
          <div className="min-w-0 flex-1 space-y-4">
            {/* No outer border and no header fill: the rows sit on the page
                between hairlines. The table stays inside the column, so every
                hairline starts and ends on the search field's edges. */}
            <Table
              className="table-fixed [&_td:first-child]:pl-3 [&_td:last-child]:pr-3 [&_th:first-child]:pl-3 [&_th:last-child]:pr-3"
              containerClassName="rounded-none border-0 bg-transparent"
            >
              <TableHeader className="bg-transparent">
                <TableRow className="border-border/60 hover:bg-transparent">
                  <TableHead className="w-24">{tI18nComplete.raw('textcf9c7aa24a26')}</TableHead>
                  <TableHead className="w-[28%]">{tEvents('factActor')}</TableHead>
                  <TableHead>{tI18nComplete.raw('text64cff1319d2f')}</TableHead>
                  <TableHead className={cn('w-[28%]', selected && 'hidden xl:table-cell')}>
                    {tI18nComplete.raw('text68971283841a')}
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {events.map((event) => {
                  const action = describeAuditAction(event.action, tI18nComplete);
                  const SubjectIcon = resourceIcon(event.resource_type);
                  const isSelected = event.event_id === selectedId;
                  const occurred = new Date(event.occurred_at);
                  const toggle = () => setSelectedId(isSelected ? null : event.event_id);
                  return (
                    <TableRow
                      key={event.event_id}
                      tabIndex={0}
                      aria-selected={isSelected}
                      data-state={isSelected ? 'selected' : undefined}
                      className={cn(
                        'border-border/40 cursor-pointer',
                        isSelected && 'bg-muted hover:bg-muted',
                      )}
                      onClick={toggle}
                      onKeyDown={(keyboardEvent) => {
                        if (keyboardEvent.key === 'Enter' || keyboardEvent.key === ' ') {
                          keyboardEvent.preventDefault();
                          toggle();
                        }
                      }}
                    >
                      <TableCell
                        className="text-muted-foreground text-sm tabular-nums"
                        title={occurred.toLocaleString()}
                      >
                        {formatRelative(occurred)}
                      </TableCell>
                      <TableCell>
                        <ActorChip actor={actorFor(event)} />
                      </TableCell>
                      <TableCell>
                        <p
                          className={cn(
                            'text-foreground truncate text-sm font-medium',
                            event.outcome === 'failure' || event.outcome === 'denied'
                              ? 'text-destructive'
                              : null,
                          )}
                          title={action.title}
                        >
                          {action.title}
                        </p>
                      </TableCell>
                      <TableCell className={cn(selected && 'hidden xl:table-cell')}>
                        <span className="text-muted-foreground flex min-w-0 items-center gap-1.5 text-sm">
                          <SubjectIcon className="size-4 shrink-0" />
                          <span className="truncate">{subjectFor(event)}</span>
                        </span>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>

            {query.hasNextPage ? (
              <div className="flex justify-center">
                <Button
                  variant="outline"
                  onClick={() => query.fetchNextPage()}
                  disabled={query.isFetchingNextPage}
                >
                  {query.isFetchingNextPage ? <Loading /> : null}
                  {tI18nComplete.raw('textac8991ef0101')}
                </Button>
              </div>
            ) : null}
          </div>

          {selected ? (
            <EventCard
              event={selected}
              actor={actorFor(selected)}
              subject={subjectFor(selected)}
              onClose={() => setSelectedId(null)}
            />
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

type ActorView =
  | { kind: 'person'; label: string; email: string; userId?: string; avatarUrl?: string | null }
  | { kind: 'agent' | 'service' | 'system'; label: string };

function ActorAvatar({ actor }: { actor: ActorView }) {
  if (actor.kind === 'person')
    return (
      <UserAvatar
        email={actor.email || actor.label}
        avatarUrl={actor.avatarUrl}
        colorKey={actor.userId}
        size="xs"
      />
    );
  if (actor.kind === 'agent') return <AgentMark slug="agent" hint={false} />;
  return (
    <EntityAvatar
      label={actor.label}
      icon={actor.kind === 'service' ? KeyIcon : GearIcon}
      size="xs"
    />
  );
}

function ActorChip({ actor }: { actor: ActorView }) {
  return (
    <span className="flex min-w-0 items-center gap-2">
      <ActorAvatar actor={actor} />
      <span className="text-foreground truncate text-sm" title={actor.label}>
        {actor.label}
      </span>
    </span>
  );
}

function FilterMenu({
  filter,
  datePreset,
  members,
  projects,
  onFilter,
  onDate,
  active,
}: {
  filter: AuditFilterState;
  datePreset: DatePreset;
  members: Array<{ user_id: string; email: string | null; avatar_url?: string | null }>;
  projects: Array<{ project_id: string; name: string }>;
  onFilter: (update: (current: AuditFilterState) => AuditFilterState) => void;
  onDate: (preset: DatePreset, bounds?: { since: string; until: string }) => void;
  active: boolean;
}) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const tEvents = useTranslations('workspaceEvents');
  const all = tI18nComplete.raw('texta52ace420f21');
  const resourceTypes = useMemo(
    () => localizeUiCatalog(RESOURCE_TYPES, tI18nComplete, PRODUCT_CATALOG_TRANSLATION_KEYS),
    [tI18nComplete],
  );

  const actorValue = filter.actor
    ? `user:${filter.actor}`
    : filter.actorType
      ? `type:${filter.actorType}`
      : 'all';
  const actorTypes: Array<{
    value: ActorType;
    label: string;
    kind: 'agent' | 'service' | 'system';
  }> = [
    { value: 'agent', label: tI18nComplete.raw('text279b44d2ab4b'), kind: 'agent' },
    { value: 'service_account', label: tI18nComplete.raw('text98aae8972102'), kind: 'service' },
    { value: 'system', label: tI18nComplete.raw('text6725e7bbcd28'), kind: 'system' },
  ];
  const actorSummary = filter.actor
    ? (members.find((member) => member.user_id === filter.actor)?.email ?? filter.actor.slice(0, 8))
    : (actorTypes.find((type) => type.value === filter.actorType)?.label ?? all);

  // Each status keeps its own colour, the same family as the event's
  // outcome badge: green done, yellow waiting, orange refused, red failed.
  const outcomes: Array<{ value: Outcome; label: string; icon: Icon; tone: string }> = [
    {
      value: 'success',
      label: tI18nComplete.raw('textc88a0b907419'),
      icon: CheckCircleIcon,
      tone: 'text-kortix-green',
    },
    {
      value: 'pending',
      label: tI18nComplete.raw('text331551b0de41'),
      icon: ClockIcon,
      tone: 'text-kortix-yellow',
    },
    {
      value: 'denied',
      label: tI18nComplete.raw('textda404deb110f'),
      icon: ProhibitIcon,
      tone: 'text-kortix-orange',
    },
    {
      value: 'failure',
      label: tI18nComplete.raw('text7031edbcf9c4'),
      icon: XCircleIcon,
      tone: 'text-destructive',
    },
  ];

  const dates: Array<{ value: DatePreset; label: string }> = [
    { value: 'today', label: tI18nComplete.raw('text2b065c7c9ce4') },
    { value: 'week', label: tI18nComplete.raw('text0603deca4fcb') },
    { value: 'month', label: tI18nComplete.raw('textf8f03fb441b8') },
    { value: 'older', label: tI18nComplete.raw('text03281c889c28') },
  ];

  // The calendar's half-picked range: the first click opens it, the second
  // closes the modal and applies the filter.
  const [open, setOpen] = useState(false);
  const [rangeOpen, setRangeOpen] = useState(false);
  // Two months side by side, ending on this one: the last day is today.
  const [lastMonth] = useState(() => new Date(Date.now() - 30 * DAY_MS));
  const [draft, setDraft] = useState<DateRange | undefined>(undefined);
  const customSelection: DateRange | undefined =
    datePreset === 'custom' && filter.since && filter.until
      ? {
          from: new Date(filter.since),
          to: new Date(new Date(filter.until).getTime() - DAY_MS),
        }
      : undefined;
  const dateSummary =
    datePreset === 'custom' && customSelection?.from && customSelection.to
      ? formatDayRange(customSelection.from, customSelection.to)
      : (dates.find((date) => date.value === datePreset)?.label ?? all);

  return (
    <>
      <DropdownMenu open={open} onOpenChange={setOpen}>
        <DropdownMenuTrigger asChild>
          <Button
            variant={active ? 'secondary' : 'outline'}
            size="icon-md"
            aria-label={tI18nComplete.raw('text638e249f4a15')}
          >
            <FunnelIcon />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-60">
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              <UsersThreeIcon />
              <MenuRow label={tEvents('factActor')} value={actorSummary} />
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="max-h-80 w-60 overflow-y-auto">
              <DropdownMenuRadioGroup
                value={actorValue}
                onValueChange={(value) =>
                  onFilter((current) => ({
                    ...current,
                    actor: value.startsWith('user:') ? value.slice(5) : '',
                    actorType: value.startsWith('type:') ? (value.slice(5) as ActorType) : '',
                  }))
                }
              >
                <DropdownMenuRadioItem value="all">
                  <SquaresFourIcon />
                  {all}
                </DropdownMenuRadioItem>
                {actorTypes.map((type) => (
                  <DropdownMenuRadioItem key={type.value} value={`type:${type.value}`}>
                    <ActorAvatar actor={{ kind: type.kind, label: type.label }} />
                    {type.label}
                  </DropdownMenuRadioItem>
                ))}
                {members.length > 0 ? <DropdownMenuSeparator /> : null}
                {members.map((member) => {
                  const label = member.email ?? member.user_id.slice(0, 8);
                  return (
                    <DropdownMenuRadioItem key={member.user_id} value={`user:${member.user_id}`}>
                      <ActorAvatar
                      actor={{
                        kind: 'person',
                        label,
                        email: member.email ?? '',
                        userId: member.user_id,
                        avatarUrl: member.avatar_url,
                      }}
                    />
                      <span className="truncate">{label}</span>
                    </DropdownMenuRadioItem>
                  );
                })}
              </DropdownMenuRadioGroup>
            </DropdownMenuSubContent>
          </DropdownMenuSub>

          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              <LightningIcon />
              <MenuRow
                label={tI18nComplete.raw('text64cff1319d2f')}
                value={
                  resourceTypes.find((type) => type.value === filter.resourceType)?.label ?? all
                }
              />
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="max-h-80 w-56 overflow-y-auto">
              <DropdownMenuRadioGroup
                value={filter.resourceType || 'all'}
                onValueChange={(value) =>
                  onFilter((current) => ({
                    ...current,
                    resourceType: value === 'all' ? '' : value,
                  }))
                }
              >
                <DropdownMenuRadioItem value="all">
                  <SquaresFourIcon />
                  {all}
                </DropdownMenuRadioItem>
                {resourceTypes.map((type) => {
                  const TypeIcon = resourceIcon(type.value);
                  return (
                    <DropdownMenuRadioItem key={type.value} value={type.value}>
                      <TypeIcon />
                      {type.label}
                    </DropdownMenuRadioItem>
                  );
                })}
              </DropdownMenuRadioGroup>
            </DropdownMenuSubContent>
          </DropdownMenuSub>

          {projects.length > 1 ? (
            <DropdownMenuSub>
              <DropdownMenuSubTrigger>
                <FolderSimpleIcon />
                <MenuRow
                  label={tI18nComplete.raw('text985959785319')}
                  value={
                    projects.find((project) => project.project_id === filter.projectId)?.name ?? all
                  }
                />
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="max-h-80 w-56 overflow-y-auto">
                <DropdownMenuRadioGroup
                  value={filter.projectId || 'all'}
                  onValueChange={(value) =>
                    onFilter((current) => ({
                      ...current,
                      projectId: value === 'all' ? '' : value,
                      sessionId: '',
                    }))
                  }
                >
                  <DropdownMenuRadioItem value="all">
                    <SquaresFourIcon />
                    {all}
                  </DropdownMenuRadioItem>
                  {projects.map((project) => (
                    <DropdownMenuRadioItem key={project.project_id} value={project.project_id}>
                      <FolderSimpleIcon />
                      <span className="truncate">{project.name}</span>
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          ) : null}

          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              <CheckCircleIcon />
              <MenuRow
                label={tI18nComplete.raw('text6e7d50e84f47')}
                value={outcomes.find((outcome) => outcome.value === filter.outcome)?.label ?? all}
              />
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="w-48">
              <DropdownMenuRadioGroup
                value={filter.outcome || 'all'}
                onValueChange={(value) =>
                  onFilter((current) => ({
                    ...current,
                    outcome: value === 'all' ? '' : (value as Outcome),
                  }))
                }
              >
                <DropdownMenuRadioItem value="all">
                  <SquaresFourIcon />
                  {all}
                </DropdownMenuRadioItem>
                {outcomes.map((outcome) => (
                  <DropdownMenuRadioItem key={outcome.value} value={outcome.value}>
                    <outcome.icon weight="fill" className={outcome.tone} />
                    {outcome.label}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuSubContent>
          </DropdownMenuSub>

          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              <CalendarBlankIcon />
              <MenuRow label={tI18nComplete.raw('text99c40ab40592')} value={dateSummary} />
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="w-auto">
              <DropdownMenuRadioGroup
                value={datePreset}
                onValueChange={(value) => onDate(value as DatePreset)}
              >
                <DropdownMenuRadioItem value="all">
                  <SquaresFourIcon />
                  {all}
                </DropdownMenuRadioItem>
                {dates.map((date) => (
                  <DropdownMenuRadioItem key={date.value} value={date.value}>
                    <ClockIcon />
                    {date.label}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                onSelect={() => {
                  setOpen(false);
                  setRangeOpen(true);
                }}
              >
                <CalendarBlankIcon />
                <MenuRow
                  label={tEvents('customRange')}
                  value={datePreset === 'custom' ? dateSummary : ''}
                />
              </DropdownMenuItem>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        </DropdownMenuContent>
      </DropdownMenu>

      {/* A custom range: pick the first day, then the last. The calendar is the
        whole body, edge to edge. */}
      <Modal
        open={rangeOpen}
        onOpenChange={(next) => {
          setRangeOpen(next);
          if (!next) setDraft(undefined);
        }}
      >
        <ModalContent className="gap-0 sm:max-w-fit lg:max-w-fit">
          <ModalHeader className="pb-3">
            <ModalTitle>{tEvents('customRange')}</ModalTitle>
          </ModalHeader>
          <ModalBody className="p-0 pt-0">
            <Calendar
              mode="range"
              numberOfMonths={2}
              selected={draft ?? customSelection}
              defaultMonth={customSelection?.from ?? lastMonth}
              disabled={{ after: new Date() }}
              onSelect={(_range, day) => {
                const step = nextRangeDraft(draft, day);
                if (step.kind === 'pending') {
                  setDraft(step.draft);
                  return;
                }
                setDraft(undefined);
                onDate('custom', customRange(step.from, step.to));
                setRangeOpen(false);
              }}
            />
          </ModalBody>
        </ModalContent>
      </Modal>
    </>
  );
}

/** `Mar 3 – Mar 9`, in the viewer's locale and timezone. */
function formatDayRange(from: Date, to: Date): string {
  const day = (value: Date) =>
    value.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  return `${day(from)} – ${day(to)}`;
}

function MenuRow({ label, value }: { label: string; value: string }) {
  return (
    <span className="flex min-w-0 flex-1 items-center justify-between gap-3">
      <span>{label}</span>
      <span className="text-muted-foreground max-w-32 truncate">{value}</span>
    </span>
  );
}

const CHANGE_LIMIT = 12;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Field-level differences between `before` and `after`: the keys whose value
 *  changed, added or removed. Both sides absent → no rows. */
export function auditChanges(
  before: unknown,
  after: unknown,
): Array<{ key: string; from: unknown; to: unknown }> {
  const from = isRecord(before) ? before : {};
  const to = isRecord(after) ? after : {};
  const keys = [...new Set([...Object.keys(from), ...Object.keys(to)])];
  return keys
    .filter((key) => JSON.stringify(from[key]) !== JSON.stringify(to[key]))
    .map((key) => ({ key, from: from[key], to: to[key] }));
}

function changeValue(value: unknown, none: string): string {
  if (value === undefined || value === null || value === '') return none;
  if (typeof value === 'string') return value;
  const text = JSON.stringify(value);
  return text.length > 80 ? `${text.slice(0, 77)}…` : text;
}

function humanKey(key: string): string {
  const spaced = key.replace(/[_.]+/g, ' ').trim();
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

function EventCard({
  event,
  actor,
  subject,
  onClose,
}: {
  event: IamAuditEvent;
  actor: ActorView;
  subject: string;
  onClose: () => void;
}) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const tEvents = useTranslations('workspaceEvents');
  const action = describeAuditAction(event.action, tI18nComplete);
  const occurred = new Date(event.occurred_at);
  const none = tI18nComplete.raw('textdc937b598926');
  const changes = auditChanges(event.before, event.after);
  const [showRaw, setShowRaw] = useState(false);

  return (
    <aside className="bg-popover border-border w-full shrink-0 space-y-5 rounded-md border p-4 lg:sticky lg:top-4 lg:w-80">
      <header className="flex items-start gap-3">
        <span className="mt-0.5">
          <ActorAvatar actor={actor} />
        </span>
        <div className="min-w-0 flex-1 space-y-0.5">
          <p className="text-foreground text-sm font-medium text-pretty">{action.title}</p>
          <p className="text-muted-foreground truncate text-sm" title={subject}>
            {subject}
          </p>
        </div>
        <Button
          variant="ghost"
          size="icon-sm"
          onClick={onClose}
          aria-label={tI18nComplete.raw('text7d9eb7acb13e')}
          className="-mt-1 -mr-1"
        >
          <XIcon />
        </Button>
      </header>

      {changes.length > 0 ? (
        <section className="space-y-2">
          <p className="text-muted-foreground text-xs font-medium">
            {tI18nComplete.raw('textbbd4b6a86bc6')}
          </p>
          <ul className="bg-muted/40 space-y-1.5 rounded-md p-3">
            {changes.slice(0, CHANGE_LIMIT).map((change) => (
              <li key={change.key} className="text-sm [overflow-wrap:anywhere]">
                <span className="text-muted-foreground">{humanKey(change.key)}: </span>
                <span className="text-muted-foreground line-through decoration-1">
                  {changeValue(change.from, none)}
                </span>
                <span className="text-muted-foreground"> → </span>
                <span className="text-foreground">{changeValue(change.to, none)}</span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <dl className="space-y-2.5">
        <Fact label={tEvents('factActor')}>
          <ActorChip actor={actor} />
        </Fact>
        {event.session_id && event.project_id ? (
          <Fact label={tI18nComplete.raw('text6959b4159575')}>
            <Link
              href={uiRoutes().session(event.project_id, event.session_id)}
              className="text-foreground truncate font-mono text-sm hover:underline"
            >
              {event.session_id.slice(0, 8)}
            </Link>
          </Fact>
        ) : null}
        {event.outcome ? (
          <Fact label={tI18nComplete.raw('text6e7d50e84f47')}>
            <OutcomeBadge outcome={event.outcome} status={event.http_status} />
          </Fact>
        ) : null}
        <Fact label={tI18nComplete.raw('text33b93476cf59')}>
          <time dateTime={event.occurred_at}>{occurred.toLocaleString()}</time>
        </Fact>
        <Fact label={tI18nComplete.raw('text3045abafb173')}>
          <span className="flex min-w-0 items-center gap-1">
            <span className="truncate font-mono" title={event.event_id}>
              {event.event_id}
            </span>
            <CopyButton code={event.event_id} className="size-6 shrink-0" />
          </span>
        </Fact>
      </dl>

      <div className="space-y-2">
        <Button
          variant="ghost"
          size="sm"
          className="text-muted-foreground -ml-2"
          aria-expanded={showRaw}
          onClick={() => setShowRaw((value) => !value)}
        >
          {tI18nComplete.raw('text45989de49fb7')}
        </Button>
        {showRaw ? <JsonPane data={event} /> : null}
      </div>
    </aside>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-center gap-3 text-sm">
      <dt className="text-muted-foreground w-20 shrink-0">{label}</dt>
      <dd className="text-foreground min-w-0 flex-1">{children}</dd>
    </div>
  );
}

function OutcomeBadge({
  outcome,
  status,
}: {
  outcome: IamAuditEvent['outcome'];
  status: number | null;
}) {
  if (!outcome) return null;
  const variant: 'success' | 'warning' | 'destructive' | 'muted' =
    outcome === 'success'
      ? 'success'
      : outcome === 'pending'
        ? 'warning'
        : outcome === 'denied' || outcome === 'failure'
          ? 'destructive'
          : 'muted';
  return (
    <Badge variant={variant} size="xs" className="capitalize">
      {outcome}
      {status != null ? ` · ${status}` : ''}
    </Badge>
  );
}

function JsonPane({ data }: { data: unknown }) {
  const code = JSON.stringify(data, null, 2);
  return (
    <div className="border-border bg-background overflow-hidden rounded-md border">
      <CopyOverlay code={code}>
        {/* `HighlightedCode` hardcodes its own text size on its `<code>`; the
            `[&_code]:` selector is one specificity step above it. */}
        <div className="max-h-80 overflow-auto p-3 [&_code]:text-xs [&_code]:leading-relaxed">
          <HighlightedCode code={code} language="json" />
        </div>
      </CopyOverlay>
    </div>
  );
}
