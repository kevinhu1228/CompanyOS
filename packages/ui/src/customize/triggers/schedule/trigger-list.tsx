'use client';

/**
 * The Triggers list (Paper C03 rows, C09 trailing slot). One 52 px row per
 * trigger: the clock, which carries its health; the name over its schedule;
 * and at the end the next run over the last run. The row opens the trigger;
 * the selected row is `bg-muted`. Actions live in the sheet.
 */

import { Checkbox } from '../../../primitives/checkbox';
import { SessionDotMatrix } from '../../../primitives/dot-matrix/session-dot-matrix';
import type { UiTranslator } from '../../../i18n';
import { useLocale, useTranslations } from '../../../i18n';
import { lastRunLabel, nextRunIn } from '../../../internal/lib/trigger-clock';
import { cn } from '../../../internal/lib/utils';
import type { ProjectTrigger } from '@kortix/sdk';
import { useNow } from '@kortix/sdk/react';
import { Fragment, type ReactNode } from 'react';

import { describeNextRun, describeWhen, triggerName, triggerSubtitle } from './schedule-copy';
import { TriggerTile } from './trigger-tile';

/** "next in 5 minutes", "next in 3 hours", "next in 2 days"; "On call" for a webhook; "On event" for every event trigger; "Paused" while paused. */
export function nextRunLabel(
  trigger: Pick<ProjectTrigger, 'type' | 'enabled' | 'next_fire_at' | 'next_cron_at' | 'auto_paused_at' | 'auto_paused_code'>,
  t: UiTranslator,
  locale: string,
  now: number,
  /** The `triggerAutoPause` catalog: names a pause the account state caused. */
  tAutoPause?: (key: 'listBilling' | 'listModel') => string,
): string {
  // A pause that ends by itself names its cause: "No credits", "No model".
  if (trigger.enabled && trigger.auto_paused_at && tAutoPause) {
    if (trigger.auto_paused_code === 'billing') return tAutoPause('listBilling');
    if (trigger.auto_paused_code === 'no_usable_model') return tAutoPause('listModel');
  }
  // An auto-pause (KRTX-1721) is runtime state: the manifest still says enabled.
  if (!trigger.enabled || trigger.auto_paused_at) return t.raw('texte159b06187d3');
  // Say what fires it: a webhook runs when it is called, any other trigger but a schedule on an event.
  if (trigger.type === 'webhook') return t.raw('triggerOnCall');
  if (trigger.type !== 'cron') return t.raw('text84b05fbb7f76');
  const iso = trigger.next_cron_at ?? trigger.next_fire_at;
  if (!iso || Number.isNaN(Date.parse(iso))) return '—';
  // A slot that came due and has not run yet (the scheduler picks it up within a minute): not "next in 0 minutes".
  if (Date.parse(iso) - now < 60_000) return t.raw('triggerDueNow');
  // `always`: "in 1 day", never "tomorrow", so the label always reads "next in <n> <unit>".
  return t('text27a2c8b3a0d2', { value0: nextRunIn(iso, new Intl.RelativeTimeFormat(locale, { numeric: 'always' }), now) });
}

export function TriggerList({
  triggers,
  groups,
  selectedSlug,
  runningSlug = null,
  onOpen,
  selection = null,
  projectPaused = false,
}: {
  triggers: ProjectTrigger[];
  /** The trigger whose Run now is in flight: its row shows the session busy mark. */
  runningSlug?: string | null;
  /** Rows under a heading each (the App events view, by app). Replaces `triggers`' order. */
  groups?: { key: string; heading: ReactNode; triggers: ProjectTrigger[] }[];
  selectedSlug: string | null;
  onOpen: (trigger: ProjectTrigger) => void;
  /** The project-wide pause switch is on: every clock shows paused. */
  projectPaused?: boolean;
  /** Select mode: a row toggles its checkbox instead of opening (shift: a range). */
  selection?: {
    selected: ReadonlySet<string>;
    onToggle: (trigger: ProjectTrigger, range: boolean) => void;
  } | null;
}) {
  // A 30 s tick: the list's poll keeps unchanged data, so nothing else re-renders the countdown.
  const now = useNow(30_000);
  const row = (trigger: ProjectTrigger) => (
    <TriggerRow
      key={trigger.slug}
      trigger={trigger}
      now={now}
      selected={!selection && trigger.slug === selectedSlug}
      running={trigger.slug === runningSlug}
      onOpen={() => onOpen(trigger)}
      checked={selection ? selection.selected.has(trigger.slug) : null}
      projectPaused={projectPaused}
      onToggle={(range) => selection?.onToggle(trigger, range)}
    />
  );
  return (
    // A resting panel (`bg-card`, border, `rounded-lg`), so the rows sit on a
    // surface in both themes; hover is one step up, the open row one more.
    <ul
      role={selection ? 'listbox' : undefined}
      aria-multiselectable={selection ? true : undefined}
      className="bg-card border-border flex flex-col rounded-lg border p-1"
    >
      {groups
        ? groups.map((group) => (
            <Fragment key={group.key}>
              <li role={selection ? 'presentation' : undefined} className="px-3 pt-3.5 pb-1.5">
                {group.heading}
              </li>
              {group.triggers.map(row)}
            </Fragment>
          ))
        : triggers.map(row)}
    </ul>
  );
}

/**
 * A list row's box: one height, one inset. One variable paints the row and the
 * clock's dot disc, so the cutout always matches: rest = card, hover = muted
 * at 60% over card, open = muted. A row that opens nothing has no hover.
 */
export function triggerRowClass(selected: boolean, interactive: boolean): string {
  return cn(
    'flex h-14 w-full items-center gap-3 rounded-md px-3 outline-none',
    'transition-[background-color] duration-(--duration-fast)',
    'bg-(--row-surface) [--row-surface:var(--card)]',
    selected
      ? '[--row-surface:var(--muted)]'
      : interactive
        ? 'hover:[--row-surface:color-mix(in_oklab,var(--muted)_60%,var(--card))] focus-visible:[--row-surface:color-mix(in_oklab,var(--muted)_60%,var(--card))]'
        : '',
  );
}

/**
 * A row's cells (Paper C03): the tile in a fixed 20 px slot, the name over
 * `<event or schedule> → <do>`, and the trailing next run over the last run.
 * The kortix.yaml rows and the runtime rows draw the same cells.
 */
export function TriggerRowCells({
  trigger,
  now,
  running,
  projectPaused,
  name,
  subtitle,
  lead,
  nextLabel,
  lastTitle,
}: {
  trigger: ProjectTrigger;
  now: number;
  running: boolean;
  projectPaused: boolean;
  name: string;
  subtitle: string | null;
  /** Replaces the tile in its slot (select mode's checkbox). */
  lead?: ReactNode;
  /** Replaces the next-run label (a fired one-shot reads Done). */
  nextLabel?: string;
  /** The last run's hover text (its error). */
  lastTitle?: string;
}) {
  const t = useTranslations('hardcodedUi.i18nComplete');
  const tAutoPause = useTranslations('triggerAutoPause');
  const locale = useLocale();
  // Paused by the account state (no credits, no model): the cause shows in the row, the reason on hover.
  const setupPaused = Boolean(trigger.enabled && trigger.auto_paused_at && trigger.auto_paused_code);
  return (
    <>
      {/* One fixed 20 px slot: the tile, or the checkbox in select mode. Nothing shifts. */}
      <span className="flex size-5 shrink-0 items-center justify-center">
        {lead ?? <TriggerTile trigger={trigger} projectPaused={projectPaused} running={running} surface="row" />}
      </span>
      {/* No gap and tight leading: the two lines read as one block, centred on the tile. */}
      <span className="flex min-w-0 flex-1 flex-col">
        <span title={name} className="text-foreground truncate text-sm leading-tight font-medium">
          {name}
        </span>
        {subtitle ? <span className="text-muted-foreground truncate text-xs leading-tight">{subtitle}</span> : null}
      </span>
      {/* min-w, not w: a fixed width let a wider label spill over the name (KRTX-4380). */}
      <span className="flex min-w-24 shrink-0 flex-col items-end text-xs tabular-nums">
        <span
          title={
            projectPaused
              ? undefined
              : setupPaused
                ? (trigger.auto_paused_reason ?? undefined)
                : (describeNextRun(trigger) ?? undefined)
          }
          className={cn(
            'whitespace-nowrap',
            // A cause the person must act on reads like a live trigger, not muted like a plain pause.
            (setupPaused || (trigger.enabled && !trigger.auto_paused_at)) && !projectPaused && !nextLabel
              ? 'text-foreground'
              : 'text-muted-foreground',
          )}
        >
          {/* The project switch stops every schedule: never show a next run it will not make. */}
          {nextLabel ??
            nextRunLabel(projectPaused ? { ...trigger, enabled: false } : trigger, t, locale, now, tAutoPause)}
        </span>
        {running ? (
          <span className="flex h-4 items-center">
            <SessionDotMatrix sessionId={trigger.slug} size={14} className="shrink-0" />
          </span>
        ) : (
          <span title={lastTitle} className="text-muted-foreground whitespace-nowrap">
            {lastRunLabel(trigger, t, locale, now)}
          </span>
        )}
      </span>
    </>
  );
}

function TriggerRow({
  trigger,
  now,
  selected,
  running,
  onOpen,
  checked,
  onToggle,
  projectPaused,
}: {
  trigger: ProjectTrigger;
  now: number;
  selected: boolean;
  running: boolean;
  onOpen: () => void;
  /** Select mode: whether this row is checked; null outside select mode. */
  checked: boolean | null;
  onToggle: (range: boolean) => void;
  projectPaused: boolean;
}) {
  const name = triggerName(trigger);
  const selecting = checked !== null;
  const rowClass = cn(triggerRowClass(selected || Boolean(checked), true), 'text-left');
  const cells = (
    <TriggerRowCells
      trigger={trigger}
      now={now}
      running={running}
      projectPaused={projectPaused}
      name={name}
      subtitle={triggerSubtitle(name, describeWhen(trigger), trigger.prompt_template)}
      lead={
        selecting ? <Checkbox checked={checked} tabIndex={-1} aria-hidden className="pointer-events-none" /> : undefined
      }
    />
  );

  if (selecting) {
    return (
      <li
        role="option"
        aria-selected={checked}
        tabIndex={0}
        onClick={(e) => onToggle(e.shiftKey)}
        onKeyDown={(e) => {
          if (e.key === ' ' || e.key === 'Enter') {
            e.preventDefault();
            onToggle(e.shiftKey);
          }
        }}
        className={cn(rowClass, 'cursor-pointer select-none')}
      >
        {cells}
      </li>
    );
  }
  return (
    <li>
      <button
        type="button"
        onClick={onOpen}
        aria-current={selected ? 'true' : undefined}
        className={rowClass}
      >
        {cells}
      </button>
    </li>
  );
}
