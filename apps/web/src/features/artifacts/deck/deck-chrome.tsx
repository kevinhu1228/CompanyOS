'use client';

/**
 * The deck editor's chrome: the header controls (View, Add slide, Present), the floating
 * bottom bar (insert tools, slide position, zoom) and the speaker notes panel.
 */

import { cn } from '@kortix/ui';
import { Button } from '@kortix/ui/button';
import { ButtonGroup } from '@kortix/ui/button-group';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from '@kortix/ui/dropdown-menu';
import Hint from '@kortix/ui/hint';
import { Kbd } from '@kortix/ui/kbd';
import {
  CaretDownIcon,
  CaretLeftIcon,
  CaretRightIcon,
  ChatTeardropTextIcon,
  PlayIcon,
  PlusIcon,
  SlidersHorizontalIcon,
} from '@phosphor-icons/react';
import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';

import { useTranslations } from '@/i18n/use-translations';

import { Divider, useModKey } from '../doc-chrome';
import { BAR_GLYPH, FLOATING_BAR } from '../floating-bar';
import { announceDeck } from './deck-ask';
import { useDeck, useDeckStore } from './deck-context';
import { DeckInsertTools } from './deck-insert-bar';
import { addSlideFrom } from './deck-rail';
import { NOTES_MAX, NOTES_MIN, type DeckView } from './deck-store';
import { effectiveScale, ZOOM_PRESETS, zoomLabel } from './deck-view';

/** Header: View ▾, Add slide and Present ▾. Rendered into the artifact header's slot. */
export function DeckHeaderControls({ hasSlides }: { hasSlides: boolean }) {
  const t = useTranslations('artifacts.deck');
  const editable = useDeck((s) => s.editable);
  const view = useDeck((s) => s.view);
  const railOpen = useDeck((s) => s.railOpen);
  const notesOpen = useDeck((s) => s.notesOpen);
  const setView = useDeck((s) => s.setView);
  const setRailOpen = useDeck((s) => s.setRailOpen);
  const setNotesOpen = useDeck((s) => s.setNotesOpen);
  const currentSlideId = useDeck((s) => s.currentSlideId);
  const store = useDeckStore();
  const requestPresent = useDeck((s) => s.requestPresent);
  const propertiesOpen = useDeck((s) => s.propertiesOpen);
  const setPropertiesOpen = useDeck((s) => s.setPropertiesOpen);
  const mod = useModKey();
  const propertiesShortcut = mod === '⌘' ? '⌥⌘P' : 'Ctrl+Alt+P';
  return (
    <div className="flex items-center gap-1">
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild>
          <Button size="xs" variant="ghost" data-testid="deck-view-menu">
            {t('view')}
            <CaretDownIcon aria-hidden className="text-muted-foreground" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-52">
          {/* One check column for every row: the view choice and the two panels read alike. */}
          {(['slide', 'grid'] as const satisfies readonly DeckView[]).map((v) => (
            <DropdownMenuCheckboxItem
              key={v}
              checked={view === v}
              onCheckedChange={() => setView(v)}
            >
              {v === 'slide' ? t('viewSlide') : t('viewGrid')}
            </DropdownMenuCheckboxItem>
          ))}
          <DropdownMenuSeparator />
          <DropdownMenuCheckboxItem
            checked={railOpen}
            disabled={view !== 'slide'}
            onCheckedChange={(on) => setRailOpen(on === true)}
          >
            {t('viewRail')}
          </DropdownMenuCheckboxItem>
          <DropdownMenuCheckboxItem
            checked={notesOpen}
            disabled={view !== 'slide'}
            onCheckedChange={(on) => setNotesOpen(on === true)}
          >
            {t('viewNotes')}
          </DropdownMenuCheckboxItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {editable ? (
        <Hint label={t('addSlide')} side="bottom">
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={t('addSlide')}
            onClick={(e) => addSlideFrom(store, e, currentSlideId)}
          >
            <PlusIcon />
          </Button>
        </Hint>
      ) : null}
      {editable ? (
        <Hint
          side="bottom"
          label={
            <span className="flex items-center gap-1.5">
              {t('props.title')}
              <Kbd>{propertiesShortcut}</Kbd>
            </span>
          }
        >
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={t('props.title')}
            aria-pressed={propertiesOpen}
            disabled={!hasSlides || view !== 'slide'}
            className="aria-pressed:bg-accent"
            onClick={() => setPropertiesOpen(!propertiesOpen)}
            data-testid="deck-properties-toggle"
          >
            <SlidersHorizontalIcon />
          </Button>
        </Hint>
      ) : null}
      {/* One split button: Present takes the chevron's height (28 px), so the two halves line up. */}
      <ButtonGroup>
        <Button
          size="sm"
          disabled={!hasSlides}
          onClick={() => requestPresent(false)}
          data-testid="deck-present"
        >
          <PlayIcon weight="fill" aria-hidden />
          {t('present')}
        </Button>
        <DropdownMenu modal={false}>
          <DropdownMenuTrigger asChild>
            <Button size="icon-sm" disabled={!hasSlides} aria-label={t('presentOptions')}>
              <CaretDownIcon />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onSelect={() => requestPresent(false)}>
              {t('present')}
              <DropdownMenuShortcut>{mod}↵</DropdownMenuShortcut>
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => requestPresent(true)}>
              {t('presentWithNotes')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </ButtonGroup>
    </div>
  );
}

/**
 * The floating bar over the stage: insert tools, Ask Kortix, the slide position
 * with previous and next, and the zoom menu with undo and redo.
 */
export function DeckBottomBar({ canAsk = false }: { canAsk?: boolean }) {
  const t = useTranslations('artifacts.deck');
  const store = useDeckStore();
  const editable = useDeck((s) => s.editable);
  const slides = useDeck((s) => s.slides);
  const current = useDeck((s) => s.currentSlideId);
  const step = useDeck((s) => s.step);
  const at = slides.findIndex((s) => s.id === current);
  return (
    <div className="pointer-events-none absolute inset-x-0 bottom-3 z-10 flex justify-center px-3">
      <div
        role="toolbar"
        aria-label={t('toolbar')}
        className={`pointer-events-auto max-w-full ${FLOATING_BAR}`}
        data-testid="deck-bottom-bar"
      >
        {editable ? (
          <>
            {/* A narrow stage folds the insert tools into one Insert menu. */}
            <div
              className="flex min-w-0 items-center gap-0.5 @max-xl:hidden"
              data-testid="deck-insert-tools"
            >
              <DeckInsertTools />
            </div>
            <div className="hidden items-center @max-xl:flex" data-testid="deck-insert-compact">
              <DeckInsertTools compact />
            </div>
            {canAsk ? (
              <Button
                variant="ghost"
                className="gap-1.5 px-2.5"
                data-testid="deck-ask-button"
                onClick={() => {
                  // The composer opens about what is selected on the slide on screen.
                  const s = store.getState();
                  s.requestAsk({ slideId: s.currentSlideId, elementIds: s.selection.elements });
                }}
              >
                <ChatTeardropTextIcon aria-hidden className={BAR_GLYPH} />
                {t('askKortix')}
              </Button>
            ) : null}
            {/* A separator only between visible groups: with no Ask, it hides with the tools. */}
            <span className={cn('contents', !canAsk && '@max-xl:hidden')}>
              <Divider />
            </span>
          </>
        ) : null}
        <Hint label={t('previous')} side="top">
          <Button
            size="icon"
            variant="ghost"
            aria-label={t('previous')}
            disabled={at <= 0}
            onClick={() => step(-1)}
          >
            <CaretLeftIcon className={BAR_GLYPH} />
          </Button>
        </Hint>
        <span
          className="text-muted-foreground min-w-12 px-1 text-center text-xs tabular-nums"
          aria-live="polite"
          aria-label={t('position', { current: at + 1, total: slides.length })}
          data-testid="deck-position"
        >
          {slides.length ? `${at + 1} / ${slides.length}` : '0 / 0'}
        </span>
        <Hint label={t('next')} side="top">
          <Button
            size="icon"
            variant="ghost"
            aria-label={t('next')}
            disabled={at < 0 || at >= slides.length - 1}
            onClick={() => step(1)}
          >
            <CaretRightIcon className={BAR_GLYPH} />
          </Button>
        </Hint>
        <Divider />
        <ZoomMenu />
      </div>
    </div>
  );
}

function ZoomMenu() {
  const t = useTranslations('artifacts.deck');
  const mod = useModKey();
  const zoom = useDeck((s) => s.zoom);
  const fit = useDeck((s) => s.fitScale);
  const editable = useDeck((s) => s.editable);
  const canUndo = useDeck((s) => s.canUndo);
  const canRedo = useDeck((s) => s.canRedo);
  const setZoom = useDeck((s) => s.setZoom);
  const zoomIn = useDeck((s) => s.zoomIn);
  const zoomOut = useDeck((s) => s.zoomOut);
  const undo = useDeck((s) => s.undo);
  const redo = useDeck((s) => s.redo);
  const label = zoom === 'fit' ? t('fit') : zoomLabel(effectiveScale(zoom, fit));
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          aria-label={t('zoom')}
          className="tabular-nums"
          data-testid="deck-zoom"
        >
          {label}
          <CaretDownIcon aria-hidden className="text-muted-foreground" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="end" className="min-w-52">
        <DropdownMenuItem onSelect={zoomIn}>
          {t('zoomIn')}
          <DropdownMenuShortcut>{mod}+</DropdownMenuShortcut>
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={zoomOut}>
          {t('zoomOut')}
          <DropdownMenuShortcut>{mod}−</DropdownMenuShortcut>
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => setZoom('fit')}>
          {t('zoomFit')}
          <DropdownMenuShortcut>{mod}0</DropdownMenuShortcut>
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuRadioGroup
          value={zoom === 'fit' ? '' : String(zoom)}
          onValueChange={(v) => setZoom(Number(v))}
        >
          {ZOOM_PRESETS.map((z) => (
            <DropdownMenuRadioItem key={z} value={String(z)} className="tabular-nums">
              {zoomLabel(z)}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        {editable ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              disabled={!canUndo}
              onSelect={() => {
                undo();
                announceDeck(t('undone'));
              }}
            >
              {t('undo')}
              <DropdownMenuShortcut>{mod}Z</DropdownMenuShortcut>
            </DropdownMenuItem>
            <DropdownMenuItem
              disabled={!canRedo}
              onSelect={() => {
                redo();
                announceDeck(t('redone'));
              }}
            >
              {t('redo')}
              <DropdownMenuShortcut>⇧{mod}Z</DropdownMenuShortcut>
            </DropdownMenuItem>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Speaker notes of the current slide, under the stage. Its top edge drags to resize it. */
export function DeckNotes() {
  const t = useTranslations('artifacts.deck');
  const editable = useDeck((s) => s.editable);
  const current = useDeck((s) => s.currentSlideId);
  const saved = useDeck((s) => s.slides.find((x) => x.id === s.currentSlideId)?.notes ?? '');
  const height = useDeck((s) => s.notesHeight);
  const setHeight = useDeck((s) => s.setNotesHeight);
  const setNotes = useDeck((s) => s.setNotes);
  const field = useRef<HTMLTextAreaElement>(null);
  // The properties panel's Notes link: the field takes the keyboard (also when it just opened).
  const notesFocus = useDeck((s) => s.notesFocus);
  useEffect(() => {
    if (notesFocus) field.current?.focus({ preventScroll: true });
  }, [notesFocus]);
  const [text, setText] = useState(saved);
  // The notes this field wrote last. Any other value (another slide, an undo, an agent's
  // write) replaces the field's text.
  const pushed = useRef(saved);
  useEffect(() => {
    if (saved === pushed.current) return;
    pushed.current = saved;
    setText(saved);
  }, [saved, current]);

  const drag = useRef<{ y: number; h: number } | null>(null);
  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    drag.current = { y: e.clientY, h: height };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (drag.current) setHeight(drag.current.h + (drag.current.y - e.clientY));
  };
  const onPointerUp = () => {
    drag.current = null;
  };

  return (
    <div
      className="bg-background relative shrink-0 border-t"
      style={{ height }}
      data-testid="deck-notes"
    >
      <div
        role="separator"
        aria-orientation="horizontal"
        aria-label={t('notesResize')}
        aria-valuenow={height}
        aria-valuemin={NOTES_MIN}
        aria-valuemax={NOTES_MAX}
        tabIndex={0}
        data-testid="deck-notes-resize"
        className="hover:bg-ring/40 focus-visible:bg-ring/60 absolute inset-x-0 -top-1 z-10 h-2 cursor-row-resize transition-colors outline-none"
        onKeyDown={(e) => {
          // Up makes the panel taller, as dragging its top edge up does.
          const step = e.shiftKey ? 40 : 10;
          if (e.key === 'ArrowUp') setHeight(height + step);
          else if (e.key === 'ArrowDown') setHeight(height - step);
          else if (e.key === 'Home') setHeight(NOTES_MIN);
          else if (e.key === 'End') setHeight(NOTES_MAX);
          else return;
          e.preventDefault();
          e.stopPropagation();
        }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
      />
      <textarea
        ref={field}
        value={text}
        readOnly={!editable}
        aria-label={t('notes')}
        placeholder={editable ? t('notesPlaceholder') : t('notesEmpty')}
        onChange={(e) => {
          pushed.current = e.target.value;
          setText(e.target.value);
          if (current) setNotes(current, e.target.value);
        }}
        className="placeholder:text-muted-foreground size-full resize-none bg-transparent px-4 py-3 text-sm outline-none"
      />
    </div>
  );
}
