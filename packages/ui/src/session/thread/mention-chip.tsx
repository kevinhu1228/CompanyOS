'use client';

/**
 * The one mention/command chip — shared so the composer's draft and the sent
 * message can never drift apart.
 *
 * Same reasoning as `attachment-tile.tsx`, and the same failure it was
 * extracted to end: `composer/editor/mention-node.ts` drew `@README.md` as a
 * bordered chip while `turn/user-message.tsx` and `optimistic-turn.tsx` each
 * drew the identical mention as underlined text, and a `/command` chip in the
 * composer became a bordered card with a terminal icon the moment it was sent.
 * Typing a message and sending it visibly changed what the message WAS.
 *
 * Consumed by `composer/editor/mention-node.ts` (the TipTap atom's `toDOM`,
 * which needs the raw class + text strings, not the component),
 * `turn/user-message.tsx` and `optimistic-turn.tsx` (the sent + optimistic
 * bubbles, which use the component).
 */

import { chalkInk } from '@kortix/shared';

import { cn } from '../../lib/utils';
import { AgentMarkGlyph, agentMarkVars } from '../../internal/components/agent-mark';

/**
 * The text before a chip's name. A chip with a glyph (skill, artifact, App,
 * file, Drive file, session, an agent's pixel mark) shows no `@` or `/`:
 * the glyph already says what it is. A person keeps `@`, its only cue. The text the agent
 * receives is built elsewhere (`serialize.ts`) and keeps its prefix.
 */
export function chipPrefix(kind: string): string {
  return kind === 'person' ? '@' : '';
}

/**
 * The one place a chip's visible text is built. A file shows its name, never
 * its path: the path is in the hover card (`chipTip`) and the message.
 */
export function chipText(kind: string, label: string, value?: string): string {
  // A change request reads `#12 Title`.
  if (kind === 'review') return value ? `#${value} ${label}` : label;
  const name = kind === 'file' || kind === 'drive' ? baseName(label) : label;
  return `${chipPrefix(kind)}${name}`;
}

function baseName(path: string): string {
  const clean = path.endsWith('/') ? path.slice(0, -1) : path;
  return clean.split('/').pop() || clean;
}

const CHIP_KIND_LABEL: Record<string, string> = {
  file: 'File',
  drive: 'Drive file',
  artifact: 'Artifact',
  command: 'Skill',
  app: 'App',
  session: 'Session',
  agent: 'Agent',
  person: 'Member',
  review: 'Change request',
};

/**
 * The hover card a chip opens: what kind of thing it is, and where it lives
 * (a file's path, an artifact's Files path, an App's URL, a session's id, a
 * member's email). Painted by `.kortix-chip-tip` in `styles/components.css`
 * from two data attributes, so the composer's plain-DOM chip and the sent
 * message's React chip show the same card.
 */
export function chipTip(kind: string, label: string, value?: string): { kind: string; info?: string } {
  const name = CHIP_KIND_LABEL[kind] ?? 'Mention';
  switch (kind) {
    case 'file':
    case 'drive':
      return { kind: name, info: value || label };
    case 'artifact':
      return { kind: name, info: value || undefined };
    case 'app': {
      const url = /\((https?:[^)]+)\)$/.exec(value ?? '')?.[1];
      return { kind: name, info: url };
    }
    case 'session':
      return { kind: name, info: value || undefined };
    case 'agent':
      return { kind: name, info: value && value !== label ? value : undefined };
    case 'person':
      return { kind: name, info: value || undefined };
    case 'review':
      return { kind: name, info: value ? `#${value} ${label}` : label };
    default:
      return { kind: name };
  }
}

/** The data attributes `chipTip` becomes on the chip element. */
export function chipTipAttrs(kind: string, label: string, value?: string): Record<string, string> {
  const tip = chipTip(kind, label, value);
  return tip.info ? { 'data-chip-kind': tip.kind, 'data-chip-info': tip.info } : { 'data-chip-kind': tip.kind };
}

/** The one place a chip's accessible name is built. */
export function chipAriaLabel(kind: string, label: string): string {
  return kind === 'command' ? `command: /${label}` : `${kind} mention: ${label}`;
}

/**
 * One visual register for every chip. Mentions and commands share the faint
 * primary tint — the surface says "this token is structured", and the prefix
 * (`@` vs `/` from `chipPrefix`) says whether it is a reference or an
 * instruction. `--primary` is a themed token, so ONE `bg-primary/[0.08]` is
 * correct in both modes; the class carried a `dark:bg-primary/[0.08]` twin
 * that resolved to the identical declaration and changed nothing.
 * `align-baseline` keeps the chip riding the surrounding line instead of
 * stretching it.
 *
 * `text-[0.95em]`, not a fixed size. The size has to be relative because this
 * chip sits in two type contexts: the composer's editor (`text-sm`)
 * and the message bubble's `text-[0.9rem]`. A fixed `text-base` is very
 * slightly smaller than the composer's own body on desktop, which is what the
 * chip already looked like — but dropped into the 14.4px bubble it would render
 * LARGER than the sentence around it. An `em` keeps the chip a fixed fraction
 * of whatever line it lands on, so "the chip looks the same in both places"
 * holds by construction rather than by two files agreeing on a pixel value.
 *
 * The `kind` parameter is kept even though every kind currently resolves to
 * the same class: callers pass it, and a future kind-specific surface changes
 * this one function rather than every call site.
 */
export function chipClass(kind: string): string {
  // A change request's title can be long: the chip caps its width and the
  // title truncates inside it (the hover card shows it whole).
  return (kind === 'review' ? 'max-w-60 ' : '') + 'kortix-chip-tip relative inline-flex items-center gap-1 rounded-sm px-1.5 py-[0.08rem] [overflow-wrap:anywhere] font-medium whitespace-nowrap align-middle text-[0.95em] bg-primary/[0.08] text-foreground';
}

/** Phosphor (regular) glyphs, as path data: the editor's chip is plain DOM, not React. */
const CHIP_ICON_PATHS = {
  globe: "M128,24h0A104,104,0,1,0,232,128,104.12,104.12,0,0,0,128,24Zm87.62,96H175.79C174,83.49,159.94,57.67,148.41,42.4A88.19,88.19,0,0,1,215.63,120ZM96.23,136h63.54c-2.31,41.61-22.23,67.11-31.77,77C118.45,203.1,98.54,177.6,96.23,136Zm0-16C98.54,78.39,118.46,52.89,128,43c9.55,9.93,29.46,35.43,31.77,77Zm11.36-77.6C96.06,57.67,82,83.49,80.21,120H40.37A88.19,88.19,0,0,1,107.59,42.4ZM40.37,136H80.21c1.82,36.51,15.85,62.33,27.38,77.6A88.19,88.19,0,0,1,40.37,136Zm108,77.6c11.53-15.27,25.56-41.09,27.38-77.6h39.84A88.19,88.19,0,0,1,148.41,213.6Z",
  cards: "M208,88H48a16,16,0,0,0-16,16v96a16,16,0,0,0,16,16H208a16,16,0,0,0,16-16V104A16,16,0,0,0,208,88Zm0,112H48V104H208v96ZM48,64a8,8,0,0,1,8-8H200a8,8,0,0,1,0,16H56A8,8,0,0,1,48,64ZM64,32a8,8,0,0,1,8-8H184a8,8,0,0,1,0,16H72A8,8,0,0,1,64,32Z",
  lightning: "M215.79,118.17a8,8,0,0,0-5-5.66L153.18,90.9l14.66-73.33a8,8,0,0,0-13.69-7l-112,120a8,8,0,0,0,3,13l57.63,21.61L88.16,238.43a8,8,0,0,0,13.69,7l112-120A8,8,0,0,0,215.79,118.17ZM109.37,214l10.47-52.38a8,8,0,0,0-5-9.06L62,132.71l84.62-90.66L136.16,94.43a8,8,0,0,0,5,9.06l52.8,19.8Z",
  file: "M213.66,82.34l-56-56A8,8,0,0,0,152,24H56A16,16,0,0,0,40,40V216a16,16,0,0,0,16,16H200a16,16,0,0,0,16-16V88A8,8,0,0,0,213.66,82.34ZM160,51.31,188.69,80H160ZM200,216H56V40h88V88a8,8,0,0,0,8,8h48V216Zm-32-80a8,8,0,0,1-8,8H96a8,8,0,0,1,0-16h64A8,8,0,0,1,168,136Zm0,32a8,8,0,0,1-8,8H96a8,8,0,0,1,0-16h64A8,8,0,0,1,168,168Z",
  chat: "M132,24A100.11,100.11,0,0,0,32,124v84a16,16,0,0,0,16,16h84a100,100,0,0,0,0-200Zm0,184H48V124a84,84,0,1,1,84,84Zm12-80a12,12,0,1,1-12-12A12,12,0,0,1,144,128Zm-44,0a12,12,0,1,1-12-12A12,12,0,0,1,100,128Zm88,0a12,12,0,1,1-12-12A12,12,0,0,1,188,128Z",
  drive: "M208,136H48a16,16,0,0,0-16,16v48a16,16,0,0,0,16,16H208a16,16,0,0,0,16-16V152A16,16,0,0,0,208,136Zm0,64H48V152H208v48Zm0-160H48A16,16,0,0,0,32,56v48a16,16,0,0,0,16,16H208a16,16,0,0,0,16-16V56A16,16,0,0,0,208,40Zm0,64H48V56H208v48ZM192,80a12,12,0,1,1-12-12A12,12,0,0,1,192,80Zm0,96a12,12,0,1,1-12-12A12,12,0,0,1,192,176Z",
} as const;

export interface ChipVisual {
  /** The glyph's path data (viewBox 0 0 256 256), or null for no glyph. */
  iconPath: string | null;
  /** A chalk fill for the whole chip: a person only. */
  style?: { backgroundColor: string; color: string };
  /** The glyph's own ink: a chalk colour from the item's path or name. */
  iconColor?: string;
  /** Extra classes on the glyph: the App globe is blue. */
  iconClass?: string;
  /** An agent: its pixel mark (`pixel-mark.ts`) stands in for the glyph. */
  agentSlug?: string;
}

/**
 * Each chip's glyph and colour, one rule for the composer and the sent
 * message. The chip stays the plain tint; only its glyph takes a chalk colour
 * from the item's path or name, so the same item always looks the same. A
 * skill wears the lightning glyph, an App the blue globe. A person is the one
 * whole-chip colour: chalk ink on a light tint of that chalk, no glyph.
 */
export function chipVisual(kind: string, label: string, value?: string): ChipVisual {
  const ink = () => chalkInk(value || label);
  switch (kind) {
    case 'app':
      return { iconPath: CHIP_ICON_PATHS.globe, iconClass: 'text-kortix-blue' };
    case 'agent':
      return { iconPath: null, agentSlug: value || label };
    case 'artifact':
      return { iconPath: CHIP_ICON_PATHS.cards, iconColor: ink() };
    case 'command':
      return { iconPath: CHIP_ICON_PATHS.lightning, iconColor: chalkInk(label) };
    case 'person': {
      const color = chalkInk(value || label);
      return {
        iconPath: null,
        style: { backgroundColor: `color-mix(in oklab, ${color} 14%, transparent)`, color },
      };
    }
    case 'file':
      return { iconPath: CHIP_ICON_PATHS.file, iconColor: ink() };
    case 'drive':
      return { iconPath: CHIP_ICON_PATHS.drive, iconColor: ink() };
    case 'session':
      return { iconPath: CHIP_ICON_PATHS.chat, iconColor: ink() };
    default:
      return { iconPath: null };
  }
}

/** The glyph's classes: one size, the chip's own ink unless the visual says otherwise. */
export const CHIP_ICON_CLASS = 'size-3.5 shrink-0';

/**
 * The press/hover feel a NAVIGABLE chip adds on top of the shared surface —
 * a file chip that opens the file, a session chip that opens the session.
 *
 * Only in the sent message: inside the composer a chip is document content,
 * not a control, so it must not invite a click it cannot answer. `scale(0.97)`
 * on press is the same feedback `TILE_INTERACTIVE` gives an attachment tile,
 * for the same reason — a chip that opens something has to feel like it heard
 * the click.
 */
const CHIP_INTERACTIVE = cn(
  'cursor-pointer transition-colors duration-150',
  'hover:bg-foreground/10 dark:hover:bg-foreground/10',
  'active:scale-[0.97] active:transition-transform',
  'focus-visible:ring-ring focus-visible:ring-2 focus-visible:outline-none',
);

export interface MentionChipProps {
  /** `file` | `agent` | `session` | `drive` | `command`. */
  kind: string;
  /** The chip's text WITHOUT its prefix — `chipText` adds `@` or `/`. */
  label: string;
  /**
   * Makes the chip a button. Omitted — an agent or command chip, or a file
   * chip in a session with no runtime yet — renders a static `span` instead of
   * a dead control.
   */
  onClick?: () => void;
  className?: string;
}

/**
 * A mention or command, drawn exactly as the composer draws it.
 *
 * `stopPropagation` is not optional here: the user bubble is itself a click
 * target (it expands a clamped message), so a chip that let its click bubble
 * would open a file AND toggle the bubble in one press.
 */
function ChipIcon({ visual }: { visual: ChipVisual }) {
  if (visual.agentSlug) {
    return (
      <span aria-hidden className="inline-flex shrink-0" style={agentMarkVars(visual.agentSlug)}>
        <AgentMarkGlyph slug={visual.agentSlug} size={14} trim />
      </span>
    );
  }
  if (!visual.iconPath) return null;
  return (
    <svg
      aria-hidden
      viewBox="0 0 256 256"
      fill="currentColor"
      className={cn(CHIP_ICON_CLASS, visual.iconClass)}
      style={visual.iconColor ? { color: visual.iconColor } : undefined}
    >
      <path d={visual.iconPath} />
    </svg>
  );
}

export function MentionChip({ kind, label, onClick, className }: MentionChipProps) {
  const text = chipText(kind, label);
  const ariaLabel = chipAriaLabel(kind, label);
  const visual = chipVisual(kind, label);
  const tipAttrs = chipTipAttrs(kind, label);

  if (!onClick) {
    return (
      <span aria-label={ariaLabel} className={cn(chipClass(kind), className)} style={visual.style} {...tipAttrs}>
        <ChipIcon visual={visual} />
        {text}
      </span>
    );
  }

  return (
    <button
      type="button"
      aria-label={ariaLabel}
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
      className={cn(chipClass(kind), CHIP_INTERACTIVE, className)}
      style={visual.style}
      {...tipAttrs}
    >
      <ChipIcon visual={visual} />
      {text}
    </button>
  );
}
