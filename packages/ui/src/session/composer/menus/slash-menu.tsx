'use client';

import { useLayoutEffect, useRef, useState } from 'react';
import { Kbd } from '../../../primitives/kbd';
import { getFileIcon } from '../../../files/project/components/file-icon';
import {
  ArrowsClockwiseIcon,
  BrainIcon,
  PaperclipIcon,
  PlugsConnectedIcon,
  PuzzlePieceIcon,
  RobotIcon,
  SlidersHorizontalIcon,
  StackIcon,
  TerminalWindowIcon,
} from '@phosphor-icons/react';

import { ProgressRing } from '../../../primitives/progress-ring';
import { useTranslations } from '../../../i18n';

import { ContextRing } from '../context-ring';

import { MenuCard, MenuRow, MenuSectionHeading, MenuTipFrame } from './menu-shell';
import type { SlashRow, SlashSection } from './slash-items';

/**
 * Per-row glyph. Commands are grouped by `Command.source` upstream
 * (`slash-items.ts`'s `groupCommandsBySource`), but the row itself doesn't
 * carry the source, so the heading it was filed under is what selects the
 * icon — the same fact, read from the only place the view can see it.
 */
/**
 * Returns the rendered element, not the component type.
 *
 * The obvious shape — `const Glyph = LOOKUP[id]; return <Glyph/>` — trips the
 * React Compiler's `react-hooks/static-components` rule: it sees a capitalized
 * binding assigned during render and cannot prove the lookup table is a frozen
 * module constant, so it reports a component type that changes identity every
 * render (which would remount the subtree if it were true). Returning elements
 * from a switch keeps every element type statically resolvable, so the rule is
 * satisfied by construction rather than suppressed.
 */
function SlashRowIcon({
  row,
  heading,
  className,
}: {
  row: SlashRow;
  heading: string;
  className?: string;
}) {
  // Per-extension, not one generic file glyph: the palette's file rows are the
  // same files the Outputs and Context cards draw, and those cards use this
  // exact helper (`outputs-card.tsx`, `mention-menu.tsx`). A `.pdf` that looks
  // like a `.pdf` in one surface and a blank page in another reads as two
  // different files. `getFileIcon` returns an ELEMENT, which is also what
  // keeps this switch free of the `static-components` problem below.
  if (row.type === 'file' && row.file) return getFileIcon(row.file.path, { className });
  if (row.type === 'action' && row.action) {
    switch (row.action.id) {
      case 'switch-model':
        return <ArrowsClockwiseIcon className={className} />;
      case 'switch-agent':
        return <RobotIcon className={className} />;
      case 'set-reasoning-effort':
        return <BrainIcon className={className} />;
      case 'attach-file':
        return <PaperclipIcon className={className} />;
      // The stack glyph is the compaction mark everywhere else (the
      // transcript's CompactionDivider and card) — the row must read as the
      // same feature.
      case 'compact-session':
        return <StackIcon className={className} />;
      // The SAME component as the underbar's context meter (`context-ring.tsx`),
      // live reading and status tone included: the row opens the surface that
      // ring opens, so it must BE that control, not a lookalike. The host fills
      // `action.context` (composer.tsx); a host with no transcript omits it and
      // gets the static muted fallback.
      case 'show-context':
        return row.action.context ? (
          <ContextRing
            percent={row.action.context.percent}
            tone={row.action.context.tone}
            className={className}
          />
        ) : (
          <ProgressRing value={66} className={className} />
        );
      default:
        return <SlidersHorizontalIcon className={className} />;
    }
  }
  if (heading === 'Skills') return <PuzzlePieceIcon className={className} />;
  if (heading === 'MCP') return <PlugsConnectedIcon className={className} />;
  return <TerminalWindowIcon className={className} />;
}

/** Space kept between the menu's bottom edge and the viewport's bottom edge. */
const VIEWPORT_GAP_PX = 8;
/** The menu never shrinks below this: a few rows stay usable on a short window. */
const MIN_FIT_PX = 120;

/**
 * The height left between the card's top edge and the viewport bottom, so a
 * menu docked BELOW the composer (workspace home) never runs past the window.
 * At 1440×900 the home menu ended at y 906. A menu docked above the composer
 * always has the composer below it, so the cap never bites there.
 */
export function fitHeightBelow(top: number, viewportHeight: number): number {
  return Math.max(MIN_FIT_PX, Math.floor(viewportHeight - top - VIEWPORT_GAP_PX));
}

function useViewportFitHeight(mounted: boolean) {
  const cardRef = useRef<HTMLDivElement>(null);
  const [maxHeight, setMaxHeight] = useState<number | null>(null);
  useLayoutEffect(() => {
    const measure = () => {
      const el = cardRef.current;
      if (!el || !el.isConnected) return;
      const next = fitHeightBelow(el.getBoundingClientRect().top, window.innerHeight);
      setMaxHeight((prev) => (prev === next ? prev : next));
    };
    measure();
    // The suggestion plugin renders this card BEFORE it appends it to the dock
    // (`mountDockedMenu`), so the first measure sees a detached node at top 0.
    // The observer fires once the card has layout in the dock; the frame is
    // the fallback where ResizeObserver does not exist.
    const frame = window.requestAnimationFrame(measure);
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    if (cardRef.current) observer?.observe(cardRef.current);
    window.addEventListener('resize', measure);
    window.addEventListener('scroll', measure, { capture: true, passive: true });
    return () => {
      window.cancelAnimationFrame(frame);
      observer?.disconnect();
      window.removeEventListener('resize', measure);
      window.removeEventListener('scroll', measure, { capture: true });
    };
  }, [mounted]);
  return { cardRef, maxHeight };
}

/**
 * The `/` palette: one compact list.
 *
 * The highlighted row's description shows in a dark tooltip beside it
 * (`MenuTipFrame`), not in a second pane. Both follow `selectedIndex`, which
 * the controller owns (`MenuNavState`): arrowing through the list moves the
 * highlight and the tooltip together. `onHover` folds the mouse into the same
 * index, so what you point at is what Enter takes.
 *
 * The card renders into a dock beside the composer card (`mount.ts`'s
 * `mountDockedMenu`), left-aligned with it. `mb-2.5` lives on the frame so an
 * empty dock contributes no gap. `rounded-lg`, the same radius as the `@`
 * menu, so the two palettes read as one system.
 */
export function SlashMenu({
  sections,
  selectedIndex,
  onSelect,
  onHover,
}: {
  sections: SlashSection[];
  selectedIndex: number;
  onSelect: (row: SlashRow) => void;
  onHover?: (row: SlashRow) => void;
}) {
  const t = useTranslations('sessionUi.composerMenus');
  // The list card mounts only when a section exists: measure again when it does.
  const { cardRef, maxHeight } = useViewportFitHeight(sections.length > 0);
  // A query that matches nothing keeps the card, with one dead row saying so.
  // Returning `null` made the palette DISAPPEAR mid-word — the user could not
  // tell "no match" from "the menu closed", and one backspace brought it back
  // from nowhere.
  if (!sections.length) {
    return (
      <MenuCard className="mb-2.5 w-[min(22rem,100%)] rounded-lg">
        <p role="status" className="text-muted-foreground px-3 py-2.5 text-sm">
          {t('noCommandMatch')}
        </p>
      </MenuCard>
    );
  }

  const rows = sections.flatMap((section) => section.rows);
  const active = rows.find((row) => row.index === selectedIndex) ?? rows[0];
  // The tooltip says what the row cannot: an action's or skill's description,
  // a file's full path. A row with none shows no tooltip.
  const tip = active?.description && active.description !== active.name ? active.description : null;

  return (
    <MenuTipFrame
      anchorId={active ? `slash-row-${active.index}` : null}
      tip={tip}
      className="mb-2.5 w-[min(22rem,100%)]"
    >
      <MenuCard
        cardRef={cardRef}
        style={maxHeight === null ? undefined : { maxHeight: `min(calc(var(--spacing) * 96), ${maxHeight}px)` }}
        className="flex max-h-96 w-full flex-col rounded-lg"
      >
        <div
          role="listbox"
          data-suggestion-menu="slash"
          aria-label={t('commandsAndActions')}
          aria-activedescendant={`slash-row-${selectedIndex}`}
          // `-1`, matching `mention-menu.tsx`: focusable for AT, but never a tab
          // stop. Keyboard interaction stays in the composer editor, which
          // proxies arrow/Enter to this listbox.
          tabIndex={-1}
          className="min-h-0 flex-1 space-y-1.5 overflow-y-auto p-1.5"
        >
          {sections.map((section) => (
            <div key={section.heading} role="group" aria-label={section.heading}>
              {!section.hideHeading && <MenuSectionHeading>{section.heading}</MenuSectionHeading>}
              <div className="space-y-px">
                {section.rows.map((row) => (
                  <MenuRow
                    key={`${row.type}-${row.name}-${row.index}`}
                    id={`slash-row-${row.index}`}
                    selected={row.index === selectedIndex}
                    onSelect={() => onSelect(row)}
                    onHover={() => onHover?.(row)}
                  >
                    <SlashRowIcon
                      row={row}
                      heading={section.heading}
                      className="text-muted-foreground size-4 shrink-0"
                    />
                    <span className="min-w-0 flex-1 truncate text-sm">{row.name}</span>
                    {/* The control's current setting ("Switch agent · My Kortix") or a
                        file's folder. Muted text, not a `kbd`: it is a value, not a key.
                        Host data, so it truncates before it can push the name away. */}
                    {row.value && (
                      <span className="text-muted-foreground max-w-[8rem] shrink-0 truncate text-xs">
                        {row.value}
                      </span>
                    )}
                    {row.hint && <Kbd className="shrink-0">{row.hint}</Kbd>}
                  </MenuRow>
                ))}
              </div>
            </div>
          ))}
        </div>
      </MenuCard>
    </MenuTipFrame>
  );
}
