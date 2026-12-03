'use client';

/**
 * When: one field. A trigger is always `When <event> → Do`, so the composer
 * and the detail sheet ask one question, "which event?", in one searchable
 * field. Its first rows create the emitter (a schedule parsed from what is
 * typed, a new webhook URL, a connector's events); then the events this
 * workspace has seen, with their counts; then the typed type or glob. Each
 * row names its origin in a small muted label, never as a group or a kind.
 *
 * Once a row is picked the field folds into one line (what was picked, its
 * origin, Change) and the emitter's own settings follow: the schedule
 * builder, the webhook's signing key, the connector's events and account, or
 * an event's "Only" filters with the last matching events.
 */

import type { App, ProjectTriggerEventApps } from '@kortix/sdk';
import { useWorkspaceEventTypes } from '@kortix/sdk/react';
import {
  AppWindowIcon,
  BroadcastIcon,
  ClockIcon,
  MagnifyingGlassIcon,
  PlugIcon,
  WebhooksLogoIcon,
} from '@phosphor-icons/react';
import type { UseQueryResult } from '@tanstack/react-query';
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';

import { useTranslations } from '../../../i18n';
import { cn } from '../../../internal/lib/utils';
import { Button } from '../../../primitives/button';
import { Command, CommandEmpty, CommandInput, CommandItem, CommandList } from '../../../primitives/command';
import { CountBadge } from '../../../primitives/count-badge';
import { InlineError } from './composer-parts';
import { type EventApp, defaultEventName } from './event-trigger-copy';
import {
  type ComposerDraft,
  type DraftKind,
  describeDraftSchedule,
  eventSendingApps,
  findDraftApp,
  generateSigningKey,
  logTypeGlobs,
  withEventCleared,
} from './trigger-composer-logic';
import {
  type EventOrigin,
  type WhenRow,
  type WhenRowKind,
  eventOrigin,
  knownEventTypes,
  recordedWhenListened,
  legacyBranch,
  typesOrigin,
  whenPicked,
  whenRows,
  withWhenCleared,
  withWhenPicked,
} from './when-field-logic';

const ORIGIN_KEY = {
  app: 'originApp',
  connector: 'originConnector',
  kortix: 'originKortix',
  clock: 'originClock',
  webhook: 'originWebhook',
  custom: 'originCustom',
} as const satisfies Record<EventOrigin, string>;

const GLYPH_CLASS = 'text-muted-foreground size-4 shrink-0';

/** The glyph of a picked When, by the body it writes; an App event keeps the App glyph. */
function PickedGlyph({ kind, origin }: { kind: DraftKind; origin: EventOrigin }) {
  if (kind === 'cron') return <ClockIcon className={GLYPH_CLASS} />;
  if (kind === 'webhook') return <WebhooksLogoIcon className={GLYPH_CLASS} />;
  if (kind === 'event') return <PlugIcon className={GLYPH_CLASS} />;
  return origin === 'app' ? <AppWindowIcon className={GLYPH_CLASS} /> : <BroadcastIcon className={GLYPH_CLASS} />;
}

/** The glyph of a row: what the row does. */
function RowGlyph({ kind }: { kind: WhenRow['kind'] }) {
  if (kind === 'schedule') return <ClockIcon className={GLYPH_CLASS} />;
  if (kind === 'webhook') return <WebhooksLogoIcon className={GLYPH_CLASS} />;
  if (kind === 'connector') return <PlugIcon className={GLYPH_CLASS} />;
  return <BroadcastIcon className={GLYPH_CLASS} />;
}

/**
 * The origin's words. A connector is named by its app (`Gmail`), from the
 * catalog when it lists the app, else the slug as written.
 */
export function useOriginLabel(connectorApps: readonly EventApp[] | undefined) {
  const t = useTranslations('triggerComposer');
  return (origin: EventOrigin, slug: string | null): string => {
    if (origin === 'connector' && slug) return connectorApps?.find((app) => app.app === slug)?.name ?? slug;
    return t(ORIGIN_KEY[origin]);
  };
}

/** The origin label at the end of a row: small, muted, one fixed column so they line up. */
function OriginLabel({ children }: { children: ReactNode }) {
  return <span className="text-muted-foreground w-20 shrink-0 truncate text-right text-xs">{children}</span>;
}

export interface WhenFieldProps {
  projectId: string;
  draft: ComposerDraft;
  setDraft: (next: (current: ComposerDraft) => ComposerDraft) => void;
  /** Connector events (beta flag `event_triggers`) are on for the workspace. */
  eventsOn: boolean;
  /** The apps with connector events; idle while connector events are off. */
  connectorApps: UseQueryResult<ProjectTriggerEventApps>;
  /** The workspace's Apps: each one that sends events is offered as `app.<slug>.*`. */
  kortixApps: readonly App[] | undefined;
  /**
   * The kinds a pick may write. An edit keeps its body kind; a legacy App or
   * merge trigger may become an Event trigger. Undefined: every kind (Create).
   */
  kinds?: readonly WhenRowKind[];
  /** Change is offered (an edit of a schedule or a webhook edits in place instead). */
  changeable?: boolean;
  /** Editing a saved trigger: a webhook reads "Webhook", not "New webhook URL". */
  saved?: boolean;
  /** Opens with the field searching. Default: open until something is picked. */
  initialOpen?: boolean;
  /** The When block's problem: under the field, or under an event's picked row. */
  error?: string;
  /** The emitter's own settings, under the picked row. */
  children?: ReactNode;
}

export function WhenField({
  projectId,
  draft,
  setDraft,
  eventsOn,
  connectorApps,
  kortixApps,
  kinds,
  changeable = true,
  saved = false,
  initialOpen,
  error,
  children,
}: WhenFieldProps) {
  const t = useTranslations('triggerComposer');
  const picked = whenPicked(draft);
  const [open, setOpen] = useState(initialOpen ?? !picked);
  const [query, setQuery] = useState('');
  // What was picked before Change: Keep puts it back.
  const [previous, setPrevious] = useState<ComposerDraft | null>(null);
  const apps = connectorApps.data?.apps;
  const originLabel = useOriginLabel(apps);
  const seen = useWorkspaceEventTypes(projectId);
  const known = useMemo(
    () => knownEventTypes(eventSendingApps(kortixApps).map((app) => app.slug)),
    [kortixApps],
  );
  const rows = useMemo(
    () =>
      whenRows({
        query,
        seen: seen.data ?? [],
        known,
        connectorApps: eventsOn ? (apps ?? []) : null,
        kinds,
      }),
    [query, seen.data, known, eventsOn, apps, kinds],
  );
  // The highlighted row follows the list: Enter always picks a row on screen, the first by default.
  const [active, setActive] = useState('');
  const activeKey = rows.some((row) => row.key.toLowerCase() === active) ? active : (rows[0]?.key.toLowerCase() ?? '');

  // A pick unmounts the search input: focus moves to the picked row's Change, so the keyboard stays in the When block.
  const focusPicked = useRef(false);
  const changeRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!focusPicked.current || open) return;
    focusPicked.current = false;
    changeRef.current?.focus();
  }, [open]);

  const pick = (row: WhenRow) => {
    focusPicked.current = true;
    setDraft((current) => withWhenPicked(current, row, generateSigningKey));
    setPrevious(null);
    setOpen(false);
    setQuery('');
  };
  const change = () => {
    // A connector event steps back to its app's event list; anything else goes back to the field.
    if (draft.kind === 'event' && draft.eventType) {
      setDraft(withEventCleared);
      return;
    }
    const cleared = withWhenCleared(draft);
    setPrevious(draft);
    setDraft(() => cleared.draft);
    setQuery(cleared.query);
    setOpen(true);
  };
  const keep = () => {
    if (previous) setDraft(() => previous);
    setPrevious(null);
    setOpen(false);
    setQuery('');
  };

  if (!open && picked) {
    return (
      <div className="space-y-4">
        <PickedWhen
          draft={draft}
          apps={apps}
          originLabel={originLabel}
          saved={saved}
          changeRef={changeRef}
          onChange={changeable ? change : undefined}
        />
        {/* A schedule, a webhook and a connector event show their problem at their own field. */}
        <InlineError message={draft.kind === 'log' ? error : undefined} />
        {children}
      </div>
    );
  }

  return (
    <div className="space-y-1.5">
      <Command
        shouldFilter={false}
        loop
        value={activeKey}
        onValueChange={setActive}
        className="border-border h-auto rounded-md border"
      >
        <CommandInput
          compact
          autoFocus
          value={query}
          onValueChange={setQuery}
          placeholder={t('whenPlaceholder')}
          aria-label={t('whenLabel')}
          aria-invalid={error ? true : undefined}
          leftElement={<MagnifyingGlassIcon className="text-muted-foreground size-4 shrink-0" />}
          rightElement={
            previous ? (
              <Button type="button" variant="ghost" size="xs" onClick={keep}>
                {t('whenKeep')}
              </Button>
            ) : null
          }
        />
        <CommandList className="max-h-72 p-1">
          <CommandEmpty className="text-muted-foreground px-3 py-6 text-center text-xs">{t('whenEmpty')}</CommandEmpty>
          {rows.map((row) => (
            <WhenRowItem key={row.key} row={row} originLabel={originLabel} eventsOn={eventsOn} onPick={() => pick(row)} />
          ))}
        </CommandList>
      </Command>
      <InlineError message={error} />
    </div>
  );
}

function WhenRowItem({
  row,
  originLabel,
  eventsOn,
  onPick,
}: {
  row: WhenRow;
  originLabel: (origin: EventOrigin, slug: string | null) => string;
  eventsOn: boolean;
  onPick: () => void;
}) {
  const t = useTranslations('triggerComposer');
  let title: ReactNode;
  let hint: string | null = null;
  let origin: string;
  let count: number | null = null;
  if (row.kind === 'schedule') {
    title = row.guess
      ? describeDraftSchedule({ cron: row.guess.cron ?? '', every: row.guess.every, runAt: null })
      : t('rowSchedule');
    hint = row.guess ? null : t('rowScheduleHint');
    origin = originLabel('clock', null);
  } else if (row.kind === 'webhook') {
    title = t('rowWebhook');
    origin = originLabel('webhook', null);
  } else if (row.kind === 'connector') {
    title = row.app ? t('rowConnect', { app: row.app.name }) : t('rowConnectAny');
    // Composio apps, said plainly: examples on the general row, the beta flag's name while it is off.
    hint = !eventsOn ? t('rowConnectOff') : row.app ? t('rowConnectHint') : t('rowConnectAnyHint');
    origin = originLabel('connector', null);
  } else {
    const of = row.typed ? typesOrigin(row.type.split(',').map((part) => part.trim())) : eventOrigin(row.type);
    title = <span className="font-mono text-xs">{row.type}</span>;
    // A typed glob names every event it matches; a typed or known type not in the log is not seen yet.
    // A session's own lifecycle is recorded only while a trigger listens: say so, not "not seen".
    hint = row.typed && row.type.includes('*')
      ? t('rowTyped')
      : row.count === null
        ? recordedWhenListened(row.type) ? t('rowWhenListened') : t('rowNotSeen')
        : null;
    origin = originLabel(of.origin, of.slug);
    count = row.count;
  }
  return (
    <CommandItem value={row.key.toLowerCase()} onSelect={onPick} className="min-h-9 gap-3 px-2">
      <RowGlyph kind={row.kind} />
      <span className="flex min-w-0 flex-1 items-baseline gap-2">
        <span className="text-foreground min-w-0 shrink-0 truncate">{title}</span>
        {hint ? <span className="text-muted-foreground min-w-0 truncate text-xs">{hint}</span> : null}
      </span>
      {count !== null ? <CountBadge count={count} /> : null}
      <OriginLabel>{origin}</OriginLabel>
    </CommandItem>
  );
}

/** The picked When as one line: what fires the trigger, its origin, and Change. */
function PickedWhen({
  draft,
  apps,
  originLabel,
  saved,
  changeRef,
  onChange,
}: {
  draft: ComposerDraft;
  apps: EventApp[] | undefined;
  originLabel: (origin: EventOrigin, slug: string | null) => string;
  saved: boolean;
  changeRef: React.Ref<HTMLButtonElement>;
  onChange?: () => void;
}) {
  const t = useTranslations('triggerComposer');
  const app = draft.kind === 'event' ? findDraftApp(apps ?? [], draft) : null;
  const of = draft.kind === 'log' ? typesOrigin(logTypeGlobs(draft)) : null;
  const origin: EventOrigin =
    draft.kind === 'cron' ? 'clock' : draft.kind === 'webhook' ? 'webhook' : draft.kind === 'event' ? 'connector' : of!.origin;
  const branch = legacyBranch(draft.legacy);
  const title: ReactNode =
    draft.kind === 'cron' ? (
      describeDraftSchedule(draft)
    ) : draft.kind === 'webhook' ? (
      saved ? t('originWebhook') : t('rowWebhook')
    ) : draft.kind === 'event' ? (
      draft.eventType ? (
        `${app?.name ?? draft.appSlug ?? ''} → ${defaultEventName(draft.eventType)}`
      ) : app ? (
        app.name
      ) : (
        t('rowConnectAny')
      )
    ) : (
      <span className="font-mono text-xs">{logTypeGlobs(draft).join(', ')}</span>
    );
  const label =
    draft.kind === 'event'
      ? (app?.name ?? (draft.appSlug ? originLabel('connector', draft.appSlug) : originLabel('connector', null)))
      : originLabel(origin, of?.slug ?? null);
  return (
    <div className="space-y-1.5">
      <div
        className={cn(
          'bg-popover border-border flex min-h-10 items-center gap-3 rounded-md border py-1 pl-3',
          onChange ? 'pr-1' : 'pr-3',
        )}
      >
        <PickedGlyph kind={draft.kind} origin={origin} />
        <span className="text-foreground min-w-0 flex-1 truncate text-sm">{title}</span>
        <OriginLabel>{label}</OriginLabel>
        {onChange ? (
          <Button ref={changeRef} type="button" variant="ghost" size="sm" onClick={onChange}>
            {t('change')}
          </Button>
        ) : null}
      </div>
      {branch ? <p className="text-muted-foreground text-xs">{t('legacyBranch', { branch })}</p> : null}
    </div>
  );
}
