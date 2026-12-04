'use client';

/**
 * Shared building blocks for the quiet, flat auth dialect: Kortix mark above a
 * left-aligned heading, slim notice strips, six-box code input, and the
 * two-part rise entrance. Used by /auth and every auth sub-surface.
 */

import {
  WarningIcon as DangerTriangleSolid,
  InfoIcon as InfoCircleSolid,
} from '@phosphor-icons/react';
import { m, useReducedMotion } from 'motion/react';
import { createContext, useContext, useEffect, useRef } from 'react';

import { inputFocusClasses, inputSurfaceClasses } from '../../primitives/input';
import { KortixLogo } from '../../primitives/kortix-logo';
import { Button } from '../../primitives/button';
import Loading from '../../primitives/loading';
import {
  applyBackspace,
  applyBoxInput,
  CODE_LENGTH,
  insertDigits,
} from './code-input-logic';
import { useTranslations } from '../../i18n';
import { cn } from '../lib/utils';
import { UiLink as Link } from '../../providers/ui-provider';

export const AUTH_EASE = [0.23, 1, 0.32, 1] as const;

/**
 * What the enclosing AuthFrame tells the steps inside it: whether the column
 * is centered, and the mark a header shows by default. Every step header and
 * quiet-link row in a centered frame lines up without per-step props.
 */
export const AuthFrameContext = createContext<{
  centered: boolean;
  mark?: React.ReactNode;
  /** No mark or logo above step titles: the page around the form already shows one. */
  noMark?: boolean;
}>({
  centered: false,
});

/** Gentle entrance: header first, body ~60ms behind. Opacity-only under reduced motion. */
export function Rise({
  delay = 0,
  className,
  children,
}: {
  delay?: number;
  className?: string;
  children: React.ReactNode;
}) {
  const prefersReducedMotion = useReducedMotion();
  return (
    <m.div
      className={className}
      initial={{ opacity: 0, y: prefersReducedMotion ? 0 : 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.3, delay, ease: AUTH_EASE }}
    >
      {children}
    </m.div>
  );
}

/**
 * The mark on mobile. Pinned to the top-left of the viewport instead of riding
 * above the heading, so the centered column stays purely about the task. Its
 * `left-6` matches the `px-6` gutter of the auth `<main>`, so it sits on the
 * same optical edge as the fields below it. The parent surface must be
 * `relative`. Desktop keeps the inline mark inside `StepHeader`.
 *
 * It is a LINK home: the desktop shell's Back control does not render here,
 * so on a phone this corner mark was the only exit — and it was a bare glyph
 * with no name (KRTX-1793). The hit-area extension lifts the 22px glyph to
 * the 44px touch floor.
 *
 * `kx-auth-mobile-logo` lets globals.css move the mark below the title-bar
 * band in a narrow desktop-shell window, where that corner holds the macOS
 * traffic lights and the frame's Back control.
 */
export function AuthMobileLogo() {
  // Same key the marketing navbar's brand link uses.
  const tHardcodedUi = useTranslations('hardcodedUi');
  return (
    <div className="kx-auth-mobile-logo absolute top-6 left-6 z-10 md:hidden">
      <Link
        href="/"
        aria-label={tHardcodedUi.raw('i18nComplete.text7ecec93ed268')}
        className="hit-area-3 inline-flex"
      >
        <KortixLogo variant="icon" size={22} className="text-foreground" />
      </Link>
    </div>
  );
}

export function StepHeader({
  title,
  description,
  mark: markProp,
  markOnMobile = false,
  align: alignProp,
}: {
  /** A string, or a string led by a status mark (a decided approval). */
  title: React.ReactNode;
  /**
   * Replaces the Kortix mark above the title, for a screen about two parties
   * (the Kortix ··· Slack handshake on a channel install). Desktop only, like
   * the mark it replaces: below `md` the frame's own corner logo stands.
   */
  mark?: React.ReactNode;
  /** Show the mark below `md` too. For a header outside `AuthFrame` (a modal),
   *  where no corner logo stands in for it on mobile. */
  markOnMobile?: boolean;
  description?: React.ReactNode;
  /** `center` centers the mark, title and description on one axis. */
  align?: 'start' | 'center';
}) {
  const frame = useContext(AuthFrameContext);
  const align = alignProp ?? (frame.centered ? 'center' : 'start');
  const mark = markProp ?? frame.mark;
  return (
    <div className={cn('mb-8', align === 'center' && 'text-center')}>
      {frame.noMark ? null : mark ? (
        <div
          className={cn(
            markOnMobile ? 'block' : 'hidden md:block',
            align === 'center' && (markOnMobile ? 'flex justify-center' : 'md:flex md:justify-center'),
          )}
        >
          {mark}
        </div>
      ) : (
        <KortixLogo
          variant="icon"
          size={22}
          className={cn('text-foreground hidden md:block', align === 'center' && 'md:mx-auto')}
        />
      )}
      <h1
        className={cn(
          // Focused only by a step change, for screen readers: no ring.
          'text-foreground text-2xl tracking-tight text-balance outline-none',
          !frame.noMark && 'md:mt-6',
          // The sign-in frame sets its headings in medium; other screens keep semibold.
          frame.centered ? 'font-medium' : 'font-semibold',
          mark && markOnMobile && 'mt-6',
        )}
      >
        {title}
      </h1>
      {description ? (
        <p className="text-muted-foreground mt-2 text-sm text-pretty">{description}</p>
      ) : null}
    </div>
  );
}

/**
 * A step-by-step flow's progress, one segment per step. A step already passed
 * is a button that returns to it, so the flow needs no separate Back control.
 * The current and later steps are plain segments.
 */
export function StepNav({
  current,
  total,
  label,
  stepLabel,
  onSelect,
  disabled = false,
  className,
}: {
  current: number;
  total: number;
  /** The whole bar's name, for example "Step 2 of 4". */
  label: string;
  /** The name of the button that returns to step `index`. */
  stepLabel: (index: number) => string;
  onSelect: (index: number) => void;
  disabled?: boolean;
  className?: string;
}) {
  return (
    <nav aria-label={label} className={cn('w-full', className)}>
      <ol className="flex items-center gap-1.5">
        {Array.from({ length: total }, (_, index) => {
          const bar = cn(
            'block h-1 w-full rounded-full transition-colors duration-fast',
            index <= current ? 'bg-foreground' : 'bg-muted',
          );
          return (
            <li key={index} className="flex-1" aria-current={index === current ? 'step' : undefined}>
              {index < current ? (
                <button
                  type="button"
                  aria-label={stepLabel(index)}
                  disabled={disabled}
                  onClick={() => onSelect(index)}
                  className="group hit-area-y-5 block w-full cursor-pointer disabled:cursor-default"
                >
                  <span className={cn(bar, 'group-hover:bg-muted-foreground group-disabled:bg-foreground')} />
                </button>
              ) : (
                <span className="block">
                  <span className={bar} />
                </span>
              )}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

/** "or" between a provider button and the email form. */
export function OrDivider({ label }: { label: string }) {
  return (
    <div className="text-muted-foreground my-6 flex items-center gap-3 text-xs">
      <span className="bg-border h-px flex-1" />
      {label}
      <span className="bg-border h-px flex-1" />
    </div>
  );
}

export type QuietLink = {
  key: string;
  label: React.ReactNode;
  /** Without it the entry is plain text in the row (a countdown). */
  onClick?: () => void;
  disabled?: boolean;
  /** Muted text after the button, outside its accessible name (a countdown). */
  hint?: React.ReactNode;
};

/**
 * The secondary choices under a step's main action, on one muted row joined by
 * middots ("Use a password · Use SSO"). Falsy entries drop out; an empty row
 * renders nothing.
 */
export function QuietLinks({
  links,
  disabled = false,
  className,
  align: alignProp,
}: {
  links: Array<QuietLink | null | false | undefined>;
  disabled?: boolean;
  className?: string;
  /** `center` centers the row and drops the lead middot instead of clipping it. */
  align?: 'start' | 'center';
}) {
  const frame = useContext(AuthFrameContext);
  const align = alignProp ?? (frame.centered ? 'center' : 'start');
  const shown = links.filter(Boolean) as QuietLink[];
  if (shown.length === 0) return null;
  // Every entry leads with its middot, and the row is pulled left by one
  // middot's width and clipped: an entry that wraps to a new line starts
  // clean, with no dot in front of it.
  return (
    <div className={cn('text-muted-foreground mt-5 overflow-x-clip text-sm', className)}>
      <p
        className={cn(
          'flex flex-wrap items-center gap-x-2',
          align === 'center'
            ? 'justify-center [&>span:first-child>span:first-child]:hidden'
            : '-ml-4',
        )}
      >
        {shown.map((link) => (
          <span key={link.key} className="flex items-center gap-x-2 whitespace-nowrap">
            <span aria-hidden className="w-2 text-center select-none">
              ·
            </span>
            {link.onClick ? (
              <button
                type="button"
                onClick={link.onClick}
                disabled={disabled || link.disabled}
                className="hover:text-foreground -my-2 py-2 transition-colors disabled:opacity-50"
              >
                {link.label}
              </button>
            ) : (
              <span className="tabular-nums">{link.label}</span>
            )}
            {link.hint ? (
              <>
                <span aria-hidden className="select-none">
                  ·
                </span>
                <span className="tabular-nums">{link.hint}</span>
              </>
            ) : null}
          </span>
        ))}
      </p>
    </div>
  );
}

export function FieldLabel({ htmlFor, children }: { htmlFor: string; children: React.ReactNode }) {
  return (
    <label htmlFor={htmlFor} className="text-foreground text-sm font-medium">
      {children}
    </label>
  );
}

/** Inline field error: small red text under the input it describes, left-aligned. */
export function FieldError({ id, message }: { id: string; message: string }) {
  return (
    <p id={id} role="alert" className="text-kortix-red text-xs">
      {message}
    </p>
  );
}

export function ErrorStrip({ message }: { message: string }) {
  return (
    <div className="bg-kortix-red/15 text-foreground mb-5 flex items-center gap-2 rounded-md px-3 py-2.5">
      <DangerTriangleSolid weight="fill" className="text-kortix-red size-4 shrink-0" />
      <span className="text-sm">{message}</span>
    </div>
  );
}

export function InfoStrip({ message }: { message: string }) {
  return (
    <div className="bg-muted text-foreground mb-5 flex items-center gap-2 rounded-md px-3 py-2.5">
      <InfoCircleSolid weight="fill" className="text-muted-foreground size-4 shrink-0" />
      <span className="text-sm">{message}</span>
    </div>
  );
}

export function SuccessStrip({ message }: { message: string }) {
  return (
    <div className="bg-muted text-foreground mb-5 flex items-center gap-2 rounded-md px-3 py-2.5">
      <InfoCircleSolid weight="fill" className="text-kortix-green size-4 shrink-0" />
      <span className="text-sm">{message}</span>
    </div>
  );
}

/**
 * The device-code row of an RFC 8628 approval page (Capture sign-in, computer
 * pairing): the code the person checks against their other screen, and the
 * time left to decide. `countdown` is the formatted `m:ss` remaining.
 */
export function DeviceCodeHeader({ code, countdown }: { code: string; countdown: string }) {
  return (
    <div className="flex items-center justify-between gap-3 rounded-md border px-3.5 py-3">
      <span className="text-foreground font-mono text-lg font-medium tracking-widest tabular-nums">
        {code}
      </span>
      <span className="text-muted-foreground font-mono text-xs tabular-nums">{countdown}</span>
    </div>
  );
}

/**
 * The approve/deny pair of an approval page. One shared busy state: either
 * mutation pending disables both buttons, its spinner on the button that is
 * running. Failures render as the strip above the pair — pass only the errors
 * the page shows. `approveDisabled` adds a page-side gate (no workspace
 * picked yet), on top of the busy state.
 */
export function ApproveDenyActions({
  approveLabel,
  denyLabel,
  onApprove,
  onDeny,
  approvePending,
  denyPending,
  approveError,
  denyError,
  approveDisabled = false,
}: {
  approveLabel: React.ReactNode;
  denyLabel: React.ReactNode;
  onApprove: () => void;
  onDeny: () => void;
  approvePending: boolean;
  denyPending: boolean;
  approveError?: string | null;
  denyError?: string | null;
  approveDisabled?: boolean;
}) {
  const busy = approvePending || denyPending;
  return (
    <div className="space-y-3">
      {approveError ? <ErrorStrip message={approveError} /> : null}
      {denyError ? <ErrorStrip message={denyError} /> : null}
      <Button size="lg" className="w-full" onClick={onApprove} disabled={busy || approveDisabled}>
        {approvePending ? <Loading className="size-4 shrink-0" /> : null}
        {approveLabel}
      </Button>
      <Button
        variant="outline"
        size="lg"
        className="text-destructive border-destructive/30 hover:bg-destructive/5 hover:text-destructive focus-visible:ring-destructive/35 w-full"
        onClick={onDeny}
        disabled={busy}
      >
        {denyPending ? <Loading className="text-destructive! size-4 shrink-0" /> : null}
        {denyLabel}
      </Button>
    </div>
  );
}

/* ─── Six-box code input ───────────────────────────────────────────────── */

export function CodeInput({
  value,
  onChange,
  disabled,
  autoFocus = true,
  invalid = false,
  onComplete,
}: {
  value: string;
  onChange: (next: string) => void;
  /** Called with the code the moment the last box fills: typed or pasted. */
  onComplete?: (code: string) => void;
  disabled?: boolean;
  autoFocus?: boolean;
  /** Marks the boxes destructive and replays the shake (row-level, once). */
  invalid?: boolean;
}) {
  const refs = useRef<Array<HTMLInputElement | null>>([]);

  // A rejected code comes back empty: put the caret in the first box again
  // once the boxes are enabled.
  useEffect(() => {
    if (invalid && !disabled && value === '') refs.current[0]?.focus();
  }, [invalid, disabled, value]);

  const focusBox = (i: number) => refs.current[Math.max(0, Math.min(CODE_LENGTH - 1, i))]?.focus();

  // `retry`: a paste of the full code verifies again even when it is the code
  // already in the boxes, the only retry after a failed check without a button.
  const applyEdit = (edit: { next: string; focus: number } | null, retry = false) => {
    if (!edit) return;
    onChange(edit.next);
    focusBox(edit.focus);
    if (onComplete && (retry || edit.next !== value) && /^\d+$/.test(edit.next) && edit.next.length === CODE_LENGTH) {
      onComplete(edit.next);
    }
  };

  return (
    <div className={cn('flex justify-between gap-2', invalid && 'motion-safe:animate-shake')}>
      {Array.from({ length: CODE_LENGTH }, (_, i) => (
        <input
          key={i}
          ref={(el) => {
            refs.current[i] = el;
          }}
          type="text"
          inputMode="numeric"
          autoComplete={i === 0 ? 'one-time-code' : 'off'}
          aria-label={`Digit ${i + 1}`}
          value={value[i] ?? ''}
          disabled={disabled}
          autoFocus={autoFocus && i === 0}
          onChange={(e) => {
            applyEdit(applyBoxInput(value, i, e.target.value));
          }}
          onKeyDown={(e) => {
            if (e.key === 'Backspace') {
              e.preventDefault();
              applyEdit(applyBackspace(value, i));
            } else if (e.key === 'ArrowLeft') {
              focusBox(i - 1);
            } else if (e.key === 'ArrowRight') {
              focusBox(i + 1);
            }
          }}
          onPaste={(e) => {
            e.preventDefault();
            const digits = e.clipboardData.getData('text').replace(/\D/g, '');
            if (digits) applyEdit(insertDigits(value, i, digits), true);
          }}
          onFocus={(e) => e.currentTarget.select()}
          aria-invalid={invalid || undefined}
          className={cn(
            inputSurfaceClasses,
            inputFocusClasses,
            'text-foreground aria-invalid:border-destructive size-12 text-center text-lg font-medium tabular-nums transition-[border-color,box-shadow] duration-(--duration-fast) disabled:opacity-50',
          )}
        />
      ))}
    </div>
  );
}
