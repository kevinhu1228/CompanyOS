'use client';

/**
 * The presenter window: an `about:blank` popup of this origin that the editor renders into with a
 * React portal. It shows the current slide, the next slide (or "End of deck"), the speaker notes
 * (A− / A+, 14–32 px) and an elapsed timer with pause and reset. Its keys drive the same
 * present state as the audience view (`deck-present.tsx`).
 */

import { cn } from '@kortix/ui';
import { Button } from '@kortix/ui/button';
import {
  ArrowCounterClockwiseIcon,
  CaretLeftIcon,
  CaretRightIcon,
  PauseIcon,
  PlayIcon,
} from '@phosphor-icons/react';
import { useEffect, useState } from 'react';

import { useTranslations } from '@/i18n/use-translations';

import { useDeck } from './deck-context';
import { PresentFrame, type PresentControls } from './deck-present';
import { formatElapsed } from './present-channel';

export const NOTES_FONT_MIN = 14;
export const NOTES_FONT_MAX = 32;
const NOTES_FONT_STEP = 2;
const NOTES_FONT_DEFAULT = 20;
const NOTES_FONT_GLYPHS = { smaller: 'A−', larger: 'A+' } as const;

/**
 * Open (or reuse) the presenter popup and give it the app's style sheets, theme class and a
 * title, so `@kortix/ui` renders there as here. Null when the browser blocked the popup.
 */
export function openPresenterWindow(sid: string, title: string): Window | null {
  const popup = window.open(
    '',
    `kortix-presenter-${sid}`,
    'popup,width=1280,height=800',
  );
  if (!popup) return null;
  try {
    const doc = popup.document;
    // A standards-mode document (the initial about:blank one is in quirks mode).
    doc.open();
    doc.write('<!doctype html><html><head><meta charset="utf-8"></head><body></body></html>');
    doc.close();
    doc.title = title;
    const html = document.documentElement;
    doc.documentElement.className = html.className;
    doc.documentElement.lang = html.lang;
    doc.documentElement.dir = html.dir;
    const theme = html.getAttribute('style');
    if (theme) doc.documentElement.setAttribute('style', theme);
    for (const node of document.head.querySelectorAll('link[rel~="stylesheet"], style')) {
      const copy = doc.importNode(node, true) as HTMLElement;
      if (copy.localName === 'link')
        copy.setAttribute('href', (node as HTMLLinkElement).href);
      doc.head.appendChild(copy);
    }
    doc.body.className = cn(document.body.className, 'm-0 h-screen overflow-hidden');
    popup.focus();
  } catch {
    popup.close();
    return null;
  }
  return popup;
}

export function DeckPresenter({
  controls,
  title,
  popup,
}: {
  controls: PresentControls;
  title: string;
  popup: Window;
}) {
  const t = useTranslations('artifacts.deck');
  const { state, order, onKey, next, prev, end } = controls;
  const slides = useDeck((s) => s.slides);
  const notes = slides.find((s) => s.id === state.id)?.notes.trim() ?? '';
  const nextId = order[state.index + 1] ?? null;
  const [fontSize, setFontSize] = useState(NOTES_FONT_DEFAULT);

  useEffect(() => {
    const handler = (e: KeyboardEvent) => void onKey(e);
    popup.addEventListener('keydown', handler, true);
    return () => popup.removeEventListener('keydown', handler, true);
  }, [popup, onKey]);

  return (
    <div
      className="bg-background text-foreground flex h-screen flex-col"
      data-testid="deck-presenter"
    >
      <header className="flex h-12 shrink-0 items-center gap-3 border-b px-3">
        <PresenterTimer />
        <div className="flex flex-1 items-center justify-center gap-1">
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={t('previous')}
            disabled={state.index <= 0}
            onClick={prev}
          >
            <CaretLeftIcon />
          </Button>
          <span className="text-sm tabular-nums" data-testid="presenter-position">
            {t('presentPosition', { current: state.index + 1, total: order.length })}
          </span>
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={t('next')}
            disabled={state.index >= order.length - 1}
            onClick={next}
          >
            <CaretRightIcon />
          </Button>
          {state.screen !== 'slide' ? (
            <span className="text-muted-foreground ml-2 text-xs" data-testid="presenter-screen">
              {state.screen === 'black' ? t('presenterBlack') : t('presenterWhite')}
            </span>
          ) : null}
        </div>
        <Button size="xs" variant="outline" onClick={end}>
          {t('presenterEnd')}
        </Button>
      </header>

      <div className="grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)_minmax(280px,36%)] gap-3 p-3">
        <button
          type="button"
          tabIndex={-1}
          aria-label={t('next')}
          onClick={next}
          className="relative min-h-0 cursor-pointer"
        >
          <PresentFrame
            slideId={state.id}
            fade={false}
            title={title}
            slideClassName="rounded-lg border"
            mute
          />
        </button>

        <div className="flex min-h-0 flex-col gap-3">
          <section className="flex shrink-0 flex-col gap-1.5">
            <h2 className="text-muted-foreground text-xs font-medium">{t('presenterNext')}</h2>
            <div className="bg-muted relative aspect-video overflow-hidden rounded-lg border">
              {/* Kept mounted at the last slide (no frame reload on the way back), shown blank. */}
              <PresentFrame slideId={nextId} fade={false} title={title} mute />
              {nextId ? null : (
                <div className="text-muted-foreground absolute inset-0 grid place-items-center text-sm">
                  {t('presenterEndOfDeck')}
                </div>
              )}
            </div>
          </section>

          <section className="flex min-h-0 flex-1 flex-col gap-1.5">
            <div className="flex items-center justify-between">
              <h2 className="text-muted-foreground text-xs font-medium">{t('notes')}</h2>
              <div className="flex items-center">
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label={t('presenterFontDown')}
                  disabled={fontSize <= NOTES_FONT_MIN}
                  onClick={() => setFontSize((n) => Math.max(NOTES_FONT_MIN, n - NOTES_FONT_STEP))}
                >
                  <span aria-hidden className="text-xs">{NOTES_FONT_GLYPHS.smaller}</span>
                </Button>
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label={t('presenterFontUp')}
                  disabled={fontSize >= NOTES_FONT_MAX}
                  onClick={() => setFontSize((n) => Math.min(NOTES_FONT_MAX, n + NOTES_FONT_STEP))}
                >
                  <span aria-hidden className="text-sm">{NOTES_FONT_GLYPHS.larger}</span>
                </Button>
              </div>
            </div>
            <div
              className="min-h-0 flex-1 overflow-y-auto rounded-lg border p-3"
              data-testid="presenter-notes"
            >
              {notes ? (
                <p
                  className="leading-normal whitespace-pre-wrap"
                  style={{ fontSize }}
                >
                  {notes}
                </p>
              ) : (
                <p className="text-muted-foreground text-sm">{t('notesEmpty')}</p>
              )}
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}

/** Elapsed time since presenting started, with pause/resume and reset. */
function PresenterTimer() {
  const t = useTranslations('artifacts.deck');
  const [clock, setClock] = useState(() => ({ base: 0, since: Date.now() as number | null }));
  const [now, setNow] = useState(() => Date.now());
  const running = clock.since !== null;

  useEffect(() => {
    if (!running) return;
    const id = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(id);
  }, [running]);

  const elapsed = clock.base + (clock.since !== null ? Math.max(0, now - clock.since) : 0);
  const toggle = () => {
    const at = Date.now();
    setNow(at);
    setClock((c) =>
      c.since !== null ? { base: c.base + (at - c.since), since: null } : { base: c.base, since: at },
    );
  };
  const reset = () => {
    const at = Date.now();
    setNow(at);
    setClock((c) => ({ base: 0, since: c.since !== null ? at : null }));
  };

  return (
    <div className="flex items-center gap-0.5">
      <span
        className={cn(
          'min-w-14 text-base font-medium tabular-nums',
          !running && 'text-muted-foreground',
        )}
        data-testid="presenter-timer"
      >
        {formatElapsed(elapsed)}
      </span>
      <Button
        size="icon-sm"
        variant="ghost"
        aria-label={running ? t('presenterPause') : t('presenterResume')}
        onClick={toggle}
      >
        {running ? <PauseIcon weight="fill" /> : <PlayIcon weight="fill" />}
      </Button>
      <Button size="icon-sm" variant="ghost" aria-label={t('presenterReset')} onClick={reset}>
        <ArrowCounterClockwiseIcon />
      </Button>
    </div>
  );
}
