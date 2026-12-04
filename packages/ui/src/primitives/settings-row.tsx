/**
 * The settings row — a label on the left, its control on the right, stacked
 * with siblings inside one bordered group.
 *
 * **Why this exists.** Kortix settings panes stacked vertically: a section
 * header, then its control underneath, then a gap, then the next header. That
 * reads as a series of small announcements and makes even a three-field form
 * feel long. Linear's settings — the reference Jay asked for — put the label
 * and its control on ONE line, and group consecutive rows inside a single
 * bordered box separated by hairlines. The eye scans one left-hand column of
 * labels and one right-hand column of controls, so a form is read in two
 * glances instead of six.
 *
 * **Why it is a group, not a bordered row.** The codebase already had the row
 * itself — `Field orientation="horizontal"` — and it was being used with
 * `variant="outline"`, giving every row its own border. Ten settings then read
 * as ten separate cards. The missing piece was never the row; it was the
 * container that lets rows share one border and one rhythm. So `SettingsRow`
 * is a thin arrangement over `Field`'s existing horizontal orientation and its
 * border-less `default` variant, not a reimplementation of it.
 *
 * ```tsx
 * <SettingsRowGroup>
 *   <SettingsRow label="Full name">
 *     <Input className="h-8 w-56" value={name} onChange={…} />
 *   </SettingsRow>
 *   <SettingsRow label="Username" description="One word, like a nickname.">
 *     <Input className="h-8 w-56" value={handle} onChange={…} />
 *   </SettingsRow>
 * </SettingsRowGroup>
 * ```
 */

import * as React from 'react';

import { Field, FieldContent, FieldDescription, FieldTitle } from './field';
import { cn } from '../lib/utils';

/**
 * The grouped container. Consecutive rows share one muted surface and are
 * separated by hairlines rather than gaps, which is the whole visual
 * difference between "a grouped form" and "a stack of cards".
 *
 * Flat, no shadow: elevation belongs to overlays, and this sits in the page
 * flow.
 */
/*
 * One text edge for the whole page. The rows pad their text `px-4` in from
 * the card's edge, so the card hangs `-mx-4` out into the page gutter: the
 * page title, the section headings and every row's label start on the same
 * vertical line, and the card's border and fill sit outside that line instead
 * of pushing the text off it. The hairlines between rows are inset to the
 * same edge (`before:inset-x-4`), so they run text edge to text edge.
 *
 * From `sm` only: a phone pane is `px-4`, so the hang would reach the screen
 * edge. There the card stays inside the column.
 */
export const SETTINGS_ROW_GROUP_CLASS = cn(
  // The panel fill (white in light, surface-1 in dark) with a border at
  // 60% of the hairline token: it outlines the card without a dark rule.
  'bg-popover border-border/60 overflow-hidden rounded-lg border sm:-mx-4',
  // Row separators at 40% of the hairline: lighter than the card's own edge,
  // so the rows read as one group and the lines never compete with the text.
  '*:not-first:relative *:not-first:before:bg-border/40 *:not-first:before:absolute *:not-first:before:inset-x-4 *:not-first:before:top-0 *:not-first:before:h-px',
);

export function SettingsRowGroup({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="settings-row-group"
      className={cn(SETTINGS_ROW_GROUP_CLASS, className)}
      {...props}
    />
  );
}

/**
 * A settings list with nothing in it: one muted line in the card a filled
 * list would draw (same fill, border, radius and keyline hang), centered.
 * The line says what is missing; a way out (create, invite, clear filters)
 * goes in `action`, under it. No icon and no second paragraph: the section
 * heading above already says what the list is.
 */
export function SettingsEmpty({
  children,
  action,
  className,
  ...props
}: React.ComponentProps<'div'> & { action?: React.ReactNode }) {
  return (
    <div
      data-slot="settings-empty"
      className={cn(
        'bg-popover border-border/60 flex min-h-24 flex-col items-center justify-center gap-3 rounded-lg border px-4 py-8 text-center sm:-mx-4',
        className,
      )}
      {...props}
    >
      <p className="text-muted-foreground text-sm text-pretty">{children}</p>
      {action}
    </div>
  );
}

export interface SettingsRowProps extends Omit<React.ComponentProps<'div'>, 'title'> {
  /** The left-hand label. Sentence case, no trailing colon. */
  label: React.ReactNode;
  /** Optional second line under the label, for the rule that is not obvious. */
  description?: React.ReactNode;
  /**
   * The control. Kept `shrink-0` so a long label wraps rather than squeezing
   * an input — the control's width is deliberate, the label's is not.
   */
  children?: React.ReactNode;
}

export function SettingsRow({
  label,
  description,
  children,
  className,
  ...props
}: SettingsRowProps) {
  return (
    <Field
      orientation="horizontal"
      // The control is ALWAYS vertically centred against the label block —
      // with a description or without one. (Jay, 2026-08-12: "I want it to be
      // coming always in the centre.")
      //
      // This row used to top-align whenever a description was present, on the
      // theory that a control should meet the first line of a two-line label.
      // In practice it reads as a control that slipped upward: the right-hand
      // column stops being a column, because a `h-8` input sits at a different
      // height in every row depending on whether that row's description
      // happened to wrap. Centring restores the single scannable right-hand
      // edge that is the whole point of the grouped-row shape.
      //
      // `!items-center` is required, not stylistic. `Field`'s horizontal
      // variant carries `has-[>[data-slot=field-content]]:items-start`
      // (`field.tsx:64`), and this row ALWAYS renders a `FieldContent` — so
      // that rule always matches, and at specificity (0,2,0) it beats a plain
      // `items-center` (0,1,0). Without the important flag the variant wins and
      // every control top-aligns regardless of what is passed here.
      // Below `sm` the row cannot hold a readable label column AND its
      // control. The controls are fixed-width (`h-8 w-56` inputs) and the
      // email value is `truncate`, which needs `min-w-0` on a parent that is
      // `shrink-0` — so on a 390px phone the control took everything and the
      // help text rendered 1-2 characters per line in a 15px column
      // (KRTX-1313). Stack instead: label above, control below, which is the
      // design system's own narrow-width rule. `sm` and up is untouched.
      className={cn(
        '!items-center gap-4 px-4 py-3',
        'max-sm:!flex-col max-sm:gap-2 max-sm:!items-stretch',
        className,
      )}
      {...props}
    >
      <FieldContent className="min-w-0 flex-1 gap-0">
        <FieldTitle className="text-foreground text-sm font-medium">{label}</FieldTitle>
        {description ? (
          <FieldDescription className="text-muted-foreground text-xs leading-normal text-balance">
            {description}
          </FieldDescription>
        ) : null}
      </FieldContent>
      {children ? (
        <div className="flex shrink-0 items-center justify-end gap-2 max-sm:w-full max-sm:justify-start">
          {children}
        </div>
      ) : null}
    </Field>
  );
}
