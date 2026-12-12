'use client';

/**
 * The floating text toolbar: over the selected text element (under it when there is no room
 * above), 32px tall, in the editor's DOM beside the stage overlay. It reads and edits the element
 * through `TextSession` (`deck-text-session.ts`), which also runs in-place editing. Its menus are
 * marked `data-deck-text-ui`: a press there does not end the edit, and focus goes back into the
 * text when they close.
 */

import { Button } from '@kortix/ui/button';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@kortix/ui/dropdown-menu';
import Hint from '@kortix/ui/hint';
import { Input } from '@kortix/ui/input';
import { Kbd } from '@kortix/ui/kbd';
import { Popover, PopoverContent, PopoverTrigger } from '@kortix/ui/popover';
import {
  AlignBottomIcon,
  AlignCenterVerticalIcon,
  AlignTopIcon,
  CaretDownIcon,
  DotsThreeIcon,
  LinkSimpleIcon,
  ListBulletsIcon,
  ListNumbersIcon,
  ParagraphIcon,
  SparkleIcon,
  TextAlignCenterIcon,
  TextAlignJustifyIcon,
  TextAlignLeftIcon,
  TextAlignRightIcon,
  TextAUnderlineIcon,
  TextBIcon,
  TextItalicIcon,
  TextUnderlineIcon,
  type Icon,
} from '@phosphor-icons/react';
import {
  createContext,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type MutableRefObject,
  type ReactNode,
  type RefObject,
} from 'react';

import { useTranslations } from '@/i18n/use-translations';

import { Divider } from '../doc-chrome';
import { DeckAskContext } from './deck-ask';
import { DeckSaveContext, useDeck, useDeckStore } from './deck-context';
import { clearOfPins } from './deck-comments-model';
import { aabb, ROTATE_GAP } from './deck-geometry';
import type { DeckStore } from './deck-store';
import { isSafeColor, safeHref } from './deck-text-edit';
import {
  TextSession,
  type HAlign,
  type TextStylePreview,
  type TextToolState,
  type ThemeColor,
  type VAlign,
} from './deck-text-session';
import { DeckBaseContext } from './deck-thumb';

const BAR_H = 32;
const GAP = 8;
/** Above a selected (not edited) element the frame shows its rotate handle: the bar stays clear of it. */
const HANDLE_CLEAR = ROTATE_GAP + 5 + GAP / 2;
const EDGE = 4;
const UI = { 'data-deck-text-ui': '' };
/** Menus and panels open away from the text: up when the toolbar sits above it. */
const PanelSide = createContext<'top' | 'bottom'>('bottom');
const IS_MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);
const MOD = IS_MAC ? '⌘' : 'Ctrl+';

/** Recent colors, per deck editor, for this page's life. */
const recentColors = new WeakMap<DeckStore, string[]>();

const HALIGN: { id: HAlign; icon: Icon; key: string }[] = [
  { id: 'left', icon: TextAlignLeftIcon, key: 'alignLeft' },
  { id: 'center', icon: TextAlignCenterIcon, key: 'alignCenter' },
  { id: 'right', icon: TextAlignRightIcon, key: 'alignRight' },
  { id: 'justify', icon: TextAlignJustifyIcon, key: 'alignJustify' },
];
const VALIGN: { id: VAlign; icon: Icon; key: string }[] = [
  { id: 'top', icon: AlignTopIcon, key: 'alignTop' },
  { id: 'middle', icon: AlignCenterVerticalIcon, key: 'alignMiddle' },
  { id: 'bottom', icon: AlignBottomIcon, key: 'alignBottom' },
];

const titleCase = (name: string) =>
  name
    .split('-')
    .filter(Boolean)
    .map((w) => w[0].toUpperCase() + w.slice(1))
    .join(' ');

/** Mounted by the stage: runs text editing and draws the toolbar for the selected text element. */
export function DeckTextTools({
  frame,
  scale,
  paintRef,
  scroller,
  container,
}: {
  frame: RefObject<HTMLIFrameElement | null>;
  scale: number;
  paintRef: MutableRefObject<(() => void) | null>;
  scroller: RefObject<HTMLDivElement | null>;
  container: RefObject<HTMLDivElement | null>;
}) {
  const store = useDeckStore();
  const base = useContext(DeckBaseContext);
  const baseRef = useRef(base);
  const scaleRef = useRef(scale);
  const save = useContext(DeckSaveContext);
  const saveRef = useRef(save);
  useLayoutEffect(() => {
    baseRef.current = base;
    scaleRef.current = scale;
    saveRef.current = save;
    editingRef.current = editing;
  });
  const bar = useRef<HTMLDivElement>(null);
  const [session, setSession] = useState<TextSession | null>(null);
  const [state, setState] = useState<TextToolState | null>(null);
  const [linkOpen, setLinkOpen] = useState(false);
  const [side, setSide] = useState<'top' | 'bottom'>('top');
  const gesture = useDeck((s) => s.gesture);
  const editing = useDeck((s) => s.editingId !== null);
  const editingRef = useRef(editing);

  useEffect(() => {
    const s = new TextSession({
      store,
      frame: () => frame.current,
      base: () => baseRef.current,
      repaint: () => paintRef.current?.(),
      focusStage: () =>
        container.current
          ?.querySelector<HTMLElement>('[data-deck-stage]')
          ?.focus({ preventScroll: true }),
      openLink: () => setLinkOpen(true),
      onSave: () => saveRef.current?.(),
      focusToolbar: () => focusBar(bar.current),
    });
    setSession(s);
    return () => s.dispose();
  }, [store, frame, paintRef, container]);

  /** Above the element; below it when the stage has no room above; never over the caret's line. */
  const place = useRef(() => {});
  useLayoutEffect(() => {
    place.current = () => {
      const node = bar.current;
      const anchor = session?.anchor();
      const view = scroller.current?.getBoundingClientRect();
      const box = container.current?.getBoundingClientRect();
      if (!node || !anchor || !view || !box) return;
      const k = scaleRef.current;
      const r = aabb(anchor.box);
      const visTop = view.top - box.top + EDGE;
      const visBottom = view.bottom - box.top - EDGE;
      const visLeft = view.left - box.left + EDGE;
      // In a small window the side panel lies over the stage: the bar stays left of it.
      const panel = container.current
        ?.closest('[data-testid=deck-editor]')
        ?.querySelector('[data-testid=deck-properties]')
        ?.getBoundingClientRect();
      const visRight = Math.min(view.right, panel && panel.left > view.left ? panel.left : Infinity) - box.left - EDGE;
      const above = r.y * k - (editingRef.current ? GAP : HANDLE_CLEAR) - BAR_H;
      const below = (r.y + r.h) * k + GAP;
      let top = above;
      if (above < visTop) {
        if (below + BAR_H <= visBottom) top = below;
        else {
          // Taller than the view: pin to an edge, the one away from the caret's line.
          top = visTop;
          const c = anchor.caret;
          if (c && c.bottom * k > top && c.top * k < top + BAR_H) top = visBottom - BAR_H;
        }
      }
      // A view narrower than the bar (a small window with the side panel open): the bar takes
      // the view's width and scrolls sideways, so no tool hides under the panel.
      node.style.maxWidth = `${Math.max(0, visRight - visLeft)}px`;
      const left = Math.max(visLeft, Math.min(r.x * k, visRight - node.offsetWidth));
      // Comment pins sit above their element too: the bar moves up past them, never over them.
      if (top === above) {
        const pins = [...(container.current?.querySelectorAll<HTMLElement>('[data-testid=deck-comment-pin]') ?? [])]
          .map((p) => ({ left: p.offsetLeft, top: p.offsetTop, w: p.offsetWidth, h: p.offsetHeight }));
        // No room above them: under the element, clear of any pin there too, when it fits.
        const bar = { left, top, w: node.offsetWidth, h: BAR_H };
        top = clearOfPins(bar, pins, visTop, GAP / 2)
          ?? clearOfPins({ ...bar, top: below }, pins, visBottom, GAP / 2, 'down')
          ?? above;
      }
      node.style.transform = `translate(${Math.round(left)}px, ${Math.round(top)}px)`;
      setSide(top < r.y * k ? 'top' : 'bottom');
    };
    place.current();
  });

  useEffect(() => {
    if (!session) return;
    const read = () => {
      setState(session.state());
      place.current();
    };
    read();
    return session.subscribe(read);
  }, [session]);

  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const run = () => place.current();
    el.addEventListener('scroll', run, { passive: true });
    window.addEventListener('resize', run);
    return () => {
      el.removeEventListener('scroll', run);
      window.removeEventListener('resize', run);
    };
  }, [scroller]);

  if (!session || !state || gesture) return null;
  return (
    <PanelSide value={side}>
      <TextToolbar
        ref={bar}
        session={session}
        state={state}
        store={store}
        linkOpen={linkOpen}
        onLinkOpen={setLinkOpen}
      />
    </PanelSide>
  );
}

/** The toolbar's own buttons (not those in its menus, which portal elsewhere). */
const barButtons = (bar: HTMLElement) =>
  [...bar.querySelectorAll<HTMLButtonElement>('button')].filter((b) => !b.disabled);

/** Focus the toolbar's one tab stop. */
function focusBar(bar: HTMLElement | null): void {
  if (!bar) return;
  const buttons = barButtons(bar);
  (buttons.find((b) => b.tabIndex === 0) ?? buttons[0])?.focus();
}

function TextToolbar({
  ref,
  session,
  state,
  store,
  linkOpen,
  onLinkOpen,
}: {
  ref: RefObject<HTMLDivElement | null>;
  session: TextSession;
  state: TextToolState;
  store: DeckStore;
  linkOpen: boolean;
  onLinkOpen: (open: boolean) => void;
}) {
  const t = useTranslations('artifacts.deck');
  const canAsk = !!useContext(DeckAskContext);
  const inline = state.inline;
  const AlignGlyph = HALIGN.find((a) => a.id === state.align)?.icon ?? TextAlignLeftIcon;
  const ListGlyph = state.list === 'ol' ? ListNumbersIcon : ListBulletsIcon;
  /** Menus give the caret back to the text when they close. */
  const back = (e: Event) => {
    e.preventDefault();
    session.refocus();
  };
  // One tab stop (roving tabindex): the arrow keys, Home and End move along the bar.
  const stop = useRef(0);
  useLayoutEffect(() => {
    const bar = ref.current;
    if (!bar) return;
    const buttons = barButtons(bar);
    stop.current = Math.min(stop.current, buttons.length - 1);
    buttons.forEach((b, i) => (b.tabIndex = i === stop.current ? 0 : -1));
  });
  const onKeyDown = (e: React.KeyboardEvent) => {
    const bar = ref.current;
    // Keys from a menu or panel reach here through the React tree: they are not the bar's.
    if (!bar || !bar.contains(e.target as Node)) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      session.refocus();
      return;
    }
    const buttons = barButtons(bar);
    const at = buttons.indexOf(e.target as HTMLButtonElement);
    if (at < 0) return;
    const next =
      e.key === 'ArrowRight'
        ? (at + 1) % buttons.length
        : e.key === 'ArrowLeft'
          ? (at - 1 + buttons.length) % buttons.length
          : e.key === 'Home'
            ? 0
            : e.key === 'End'
              ? buttons.length - 1
              : -1;
    if (next < 0) return;
    e.preventDefault();
    buttons.forEach((b, i) => (b.tabIndex = i === next ? 0 : -1));
    stop.current = next;
    buttons[next].focus();
  };
  return (
    <div
      ref={ref}
      {...UI}
      role="toolbar"
      aria-label={t('text.toolbar')}
      data-testid="deck-text-toolbar"
      className="bg-popover absolute top-0 left-0 z-10 flex h-8 items-center gap-0.5 overflow-x-auto overflow-y-hidden rounded-lg border px-0.5 shadow-xs [scrollbar-width:none] *:shrink-0"
      // Plain buttons must not take the focus from the text being edited.
      onMouseDown={(e) => {
        if (!(e.target as Element).closest('input')) e.preventDefault();
      }}
      onPointerDown={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onKeyDown={onKeyDown}
    >
      <TextStyleMenu session={session} current={state.textStyle} onClose={back} />
      <ColorMenu session={session} store={store} current={inline.color} onClose={back} />
      <Divider />
      <Tool
        icon={TextBIcon}
        label={t('text.bold')}
        keys={`${MOD}B`}
        active={inline.bold}
        onClick={() => session.format('b')}
      />
      <Tool
        icon={TextItalicIcon}
        label={t('text.italic')}
        keys={`${MOD}I`}
        active={inline.italic}
        onClick={() => session.format('i')}
      />
      <Tool
        icon={TextUnderlineIcon}
        label={t('text.underline')}
        keys={`${MOD}U`}
        active={inline.underline}
        onClick={() => session.format('u')}
      />
      <LinkTool
        session={session}
        href={inline.link}
        open={linkOpen}
        onOpenChange={onLinkOpen}
        onClose={back}
      />
      <Divider />
      <ToolMenu icon={ListGlyph} label={t('text.list')} active={!!state.list} onClose={back}>
        <DropdownMenuRadioGroup
          value={state.list ?? 'none'}
          onValueChange={(v) => session.setList(v === 'none' ? null : (v as 'ul' | 'ol'))}
        >
          <DropdownMenuRadioItem value="ul">
            <ListBulletsIcon aria-hidden />
            {t('text.listBulleted')}
          </DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="ol">
            <ListNumbersIcon aria-hidden />
            {t('text.listNumbered')}
          </DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="none">
            <ParagraphIcon aria-hidden />
            {t('text.listNone')}
          </DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
      </ToolMenu>
      <ToolMenu icon={AlignGlyph} label={t('text.align')} onClose={back}>
        <DropdownMenuRadioGroup value={state.align} onValueChange={(v) => session.setAlign(v as HAlign)}>
          {HALIGN.map(({ id, icon: Glyph, key }) => (
            <DropdownMenuRadioItem key={id} value={id}>
              <Glyph aria-hidden />
              {t(`text.${key}`)}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        <DropdownMenuRadioGroup value={state.valign} onValueChange={(v) => session.setVAlign(v as VAlign)}>
          {VALIGN.map(({ id, icon: Glyph, key }) => (
            <DropdownMenuRadioItem key={id} value={id}>
              <Glyph aria-hidden />
              {t(`text.${key}`)}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </ToolMenu>
      {/* No Ask where it cannot run (the session that made the deck: its chat is beside it). */}
      {canAsk ? (
        <>
          <Divider />
          <Button size="xs" variant="ghost" onClick={() => session.ask()} data-testid="deck-text-ask">
            <SparkleIcon aria-hidden />
            {t('text.askKortix')}
          </Button>
        </>
      ) : null}
      <ToolMenu icon={DotsThreeIcon} label={t('text.more')} align="end" onClose={back}>
        <DropdownMenuCheckboxItem checked={inline.strike} onCheckedChange={() => session.format('s')}>
          {t('text.strikethrough')}
        </DropdownMenuCheckboxItem>
        <DropdownMenuItem inset onSelect={() => session.clearFormatting()}>
          {t('text.clearFormatting')}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuCheckboxItem checked={state.fit} onCheckedChange={(on) => session.setFit(on === true)}>
          {t('text.shrinkToFit')}
        </DropdownMenuCheckboxItem>
      </ToolMenu>
    </div>
  );
}

function Tool({
  icon: Glyph,
  label,
  keys,
  active,
  onClick,
}: {
  icon: Icon;
  label: string;
  keys?: string;
  active?: boolean;
  onClick: () => void;
}) {
  // Tooltips open where the panels do: away from the text being edited.
  const side = useContext(PanelSide);
  return (
    <Hint
      side={side}
      label={
        keys ? (
          <span className="flex items-center gap-1.5">
            {label}
            <Kbd>{keys}</Kbd>
          </span>
        ) : (
          label
        )
      }
    >
      <Button
        size="icon-sm"
        variant="ghost"
        aria-label={label}
        aria-pressed={active}
        onClick={onClick}
        className="aria-pressed:bg-accent"
      >
        <Glyph aria-hidden />
      </Button>
    </Hint>
  );
}

function ToolMenu({
  icon: Glyph,
  label,
  active,
  align = 'start',
  onClose,
  children,
}: {
  icon: Icon;
  label: string;
  active?: boolean;
  align?: 'start' | 'center' | 'end';
  onClose: (e: Event) => void;
  children: ReactNode;
}) {
  const side = useContext(PanelSide);
  return (
    <DropdownMenu modal={false}>
      <Hint label={label} side={side}>
        <DropdownMenuTrigger asChild>
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={label}
            aria-pressed={active}
            className="aria-pressed:bg-accent"
          >
            <Glyph aria-hidden />
          </Button>
        </DropdownMenuTrigger>
      </Hint>
      <DropdownMenuContent {...UI} side={side} align={align} onCloseAutoFocus={onClose}>
        {children}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function TextStyleMenu({
  session,
  current,
  onClose,
}: {
  session: TextSession;
  current: string | null;
  onClose: (e: Event) => void;
}) {
  const side = useContext(PanelSide);
  const deck = useDeck((s) => s.deck);
  const names = deck.theme().textStyles.map((s) => s.name);
  return (
    <TextStylePicker
      current={current}
      read={() => session.textStyles(names)}
      onPick={(name) => session.setTextStyle(name)}
      onClose={onClose}
      side={side}
      contentProps={UI}
    />
  );
}

/**
 * The Text style menu: every `.ts-*` style, its label drawn in that style's family, weight,
 * tracking and case, with "Family · size" below. Shared by the text toolbar and the properties
 * panel (`field`: a full-width field trigger; `mixed`: the selection has several styles).
 */
export function TextStylePicker({
  current,
  read,
  onPick,
  onClose,
  side = 'bottom',
  contentProps,
  field = false,
  mixed = false,
}: {
  current: string | null;
  read: () => TextStylePreview[];
  onPick: (name: string | null) => void;
  onClose?: (e: Event) => void;
  side?: 'top' | 'bottom' | 'left' | 'right';
  contentProps?: Record<string, string>;
  field?: boolean;
  mixed?: boolean;
}) {
  const t = useTranslations('artifacts.deck');
  const [previews, setPreviews] = useState<TextStylePreview[]>([]);
  const label = mixed ? t('props.mixed') : current ? titleCase(current) : t('text.textStyle');
  return (
    <DropdownMenu
      modal={false}
      onOpenChange={(open) => {
        if (open) setPreviews(read());
      }}
    >
      <DropdownMenuTrigger asChild>
        <Button
          size="xs"
          variant={field ? 'outline' : 'ghost'}
          className={field ? 'w-full justify-between font-normal' : undefined}
          aria-label={current && !mixed ? t('text.textStyleCurrent', { style: titleCase(current) }) : t('text.textStyle')}
          data-testid={field ? 'deck-props-text-style' : 'deck-text-style'}
        >
          <span className={field && mixed ? 'text-muted-foreground' : undefined}>{label}</span>
          <CaretDownIcon aria-hidden className="text-muted-foreground" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent {...contentProps} side={side} align="start" className="max-h-96 min-w-60 overflow-y-auto" onCloseAutoFocus={onClose}>
        <DropdownMenuRadioGroup
          value={mixed ? '' : (current ?? '')}
          onValueChange={(v) => onPick(v || null)}
        >
          {previews.map((p) => (
            <DropdownMenuRadioItem key={p.name} value={p.name} className="items-start py-1.5">
              <span className="flex min-w-0 flex-col">
                <span
                  className="truncate leading-tight"
                  style={{
                    ...(p.style as React.CSSProperties),
                    fontSize: `${Math.max(13, Math.min(22, Math.round(p.size * 0.3)))}px`,
                  }}
                >
                  {titleCase(p.name)}
                </span>
                {p.family ? (
                  <span className="text-muted-foreground text-xs font-normal">
                    {t('text.styleMeta', { family: p.family, size: p.size })}
                  </span>
                ) : null}
              </span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Recent custom colors of a deck editor, newest first (8 at most). */
export function recentColorsOf(store: DeckStore): string[] {
  return recentColors.get(store) ?? [];
}

export function rememberColor(store: DeckStore, value: string): string[] {
  const list = [value, ...recentColorsOf(store).filter((c) => c !== value)].slice(0, 8);
  recentColors.set(store, list);
  return list;
}

function ColorMenu({
  session,
  store,
  current,
  onClose,
}: {
  session: TextSession;
  store: DeckStore;
  current: string | null;
  onClose: (e: Event) => void;
}) {
  const side = useContext(PanelSide);
  const t = useTranslations('artifacts.deck');
  const deck = useDeck((s) => s.deck);
  const [open, setOpen] = useState(false);
  const [theme, setTheme] = useState<ThemeColor[]>([]);
  // A pick closes the panel, like the other menus; focus goes back to the text.
  const pick = (value: string | null) => {
    setOpen(false);
    session.setColor(value);
  };
  const shown = (value: string) => theme.find((c) => `var(${c.name})` === value)?.display ?? value;
  return (
    <Popover
      modal={false}
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) setTheme(session.themeColors(deck.theme().vars));
      }}
    >
      <Hint label={t('text.color')} side={side}>
        <PopoverTrigger asChild>
          <Button size="icon-sm" variant="ghost" aria-label={t('text.color')} className="relative" data-testid="deck-text-color">
            <TextAUnderlineIcon aria-hidden />
            <span
              aria-hidden
              className="absolute inset-x-1.5 bottom-1 h-0.5 rounded-full"
              style={{ background: current ? shown(current) : 'currentColor' }}
            />
          </Button>
        </PopoverTrigger>
      </Hint>
      <PopoverContent
        {...UI}
        side={side}
        align="start"
        className="w-64"
        aria-label={t('text.color')}
        // The panel itself takes the keyboard, so Esc closes it (not the edit), and no swatch
        // tooltip opens with it.
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          (e.target as HTMLElement).focus({ preventScroll: true });
        }}
        onCloseAutoFocus={onClose}
      >
        <ColorPanel store={store} theme={theme} current={current} onPick={pick} />
      </PopoverContent>
    </Popover>
  );
}

const HEX_COLOR_FORMAT = '#RRGGBB';

/**
 * The color picker's body: theme swatches (written as `var(--name)`), recent custom colors, a
 * hex field and Default. Shared by the text toolbar and the properties panel. `onPick(null)`:
 * Default (or None, with `noneLabel`).
 */
export function ColorPanel({
  store,
  theme,
  current,
  onPick,
  noneLabel,
}: {
  store: DeckStore;
  theme: ThemeColor[];
  current: string | null;
  onPick: (value: string | null) => void;
  noneLabel?: string;
}) {
  const t = useTranslations('artifacts.deck');
  const [recent, setRecent] = useState<string[]>(() => recentColorsOf(store));
  const [hex, setHex] = useState('');
  const pick = (value: string | null) => {
    if (value && !value.startsWith('var(')) setRecent(rememberColor(store, value));
    onPick(value);
  };
  // Recent lists only custom colors: a theme color already has its swatch above.
  const custom = recent.filter((c) => !c.startsWith('var('));
  const hexValue = `#${hex.replace(/^#/, '')}`;
  const hexOk = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(hexValue) && isSafeColor(hexValue);
  return (
    <div className="flex flex-col gap-3">
      {theme.length ? (
        <Swatches
          label={t('text.colorTheme')}
          colors={theme.map((c) => ({ value: `var(${c.name})`, display: c.display, name: c.name.slice(2) }))}
          current={current}
          onPick={pick}
        />
      ) : null}
      {custom.length ? (
        <Swatches
          label={t('text.colorRecent')}
          colors={custom.map((c) => ({ value: c, display: c, name: c }))}
          current={current}
          onPick={pick}
        />
      ) : null}
      <form
        className="flex items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (hexOk) pick(hexValue.toLowerCase());
        }}
      >
        <span
          aria-hidden
          className="size-5 shrink-0 rounded-full border"
          style={{ background: hexOk ? hexValue : 'transparent' }}
        />
        <Input
          size="sm"
          value={hex}
          onChange={(e) => setHex(e.target.value.replace(/[^#0-9a-f]/gi, '').slice(0, 7))}
          placeholder={HEX_COLOR_FORMAT}
          aria-label={t('text.colorCustom')}
          aria-invalid={hex !== '' && !hexOk}
          spellCheck={false}
          className="font-mono"
          data-testid="deck-text-hex"
        />
      </form>
      <Button size="xs" variant="ghost" className="-mx-2 justify-start" onClick={() => pick(null)}>
        {noneLabel ?? t('text.colorDefault')}
      </Button>
    </div>
  );
}

function Swatches({
  label,
  colors,
  current,
  onPick,
}: {
  label: string;
  colors: { value: string; display: string; name: string }[];
  current: string | null;
  onPick: (value: string) => void;
}) {
  const t = useTranslations('artifacts.deck');
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-muted-foreground text-xs">{label}</span>
      <div className="flex flex-wrap gap-1.5">
        {colors.map((c) => (
          <Hint key={c.value} label={c.name} side="bottom">
            <button
              type="button"
              aria-label={t('text.colorNamed', { color: c.name })}
              aria-pressed={current === c.value}
              onClick={() => onPick(c.value)}
              className="ring-offset-popover size-6 rounded-full border aria-pressed:ring-2 aria-pressed:ring-ring aria-pressed:ring-offset-2"
              style={{ background: c.display }}
            />
          </Hint>
        ))}
      </div>
    </div>
  );
}

function LinkTool({
  session,
  href,
  open,
  onOpenChange,
  onClose,
}: {
  session: TextSession;
  href: string | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onClose: (e: Event) => void;
}) {
  const side = useContext(PanelSide);
  const t = useTranslations('artifacts.deck');
  const label = t('text.link');
  return (
    <Popover modal={false} open={open} onOpenChange={onOpenChange}>
      <Hint
        side={side}
        label={
          <span className="flex items-center gap-1.5">
            {label}
            <Kbd>{`${MOD}K`}</Kbd>
          </span>
        }
      >
        <PopoverTrigger asChild>
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={label}
            aria-pressed={!!href}
            className="aria-pressed:bg-accent"
            data-testid="deck-text-link"
          >
            <LinkSimpleIcon aria-hidden />
          </Button>
        </PopoverTrigger>
      </Hint>
      <PopoverContent {...UI} side={side} align="start" className="w-80" aria-label={label} onCloseAutoFocus={onClose}>
        <LinkForm
          href={href}
          onApply={(value) => {
            session.setLink(value.trim() ? value : null);
            onOpenChange(false);
          }}
          onRemove={() => {
            session.setLink(null);
            onOpenChange(false);
          }}
        />
      </PopoverContent>
    </Popover>
  );
}

/** The link field: mounted on each open, so it starts from the link under the caret. */
function LinkForm({
  href,
  onApply,
  onRemove,
}: {
  href: string | null;
  onApply: (value: string) => void;
  onRemove: () => void;
}) {
  const t = useTranslations('artifacts.deck');
  const [value, setValue] = useState(href ?? '');
  // A refused address (a script URL, an unknown scheme) keeps the field open with a reason.
  const [invalid, setInvalid] = useState(false);
  const errorId = useId();
  return (
    <>
      <form
        className="flex items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (value.trim() && safeHref(value) === null) {
            setInvalid(true);
            return;
          }
          onApply(value);
        }}
      >
        <Input
          size="sm"
          autoFocus
          value={value}
          onChange={(e) => {
            setValue(e.target.value);
            setInvalid(false);
          }}
          placeholder={t('text.linkPlaceholder')}
          aria-label={t('text.linkUrl')}
          aria-invalid={invalid}
          aria-describedby={invalid ? errorId : undefined}
          spellCheck={false}
          data-testid="deck-text-link-url"
        />
        <Button size="xs" variant="ghost" type="submit">
          {t('text.linkApply')}
        </Button>
      </form>
      {invalid ? (
        <p id={errorId} role="alert" className="text-destructive mt-2 text-xs" data-testid="deck-text-link-error">
          {t('text.linkInvalid')}
        </p>
      ) : null}
      {href ? (
        <Button size="xs" variant="ghost" className="mt-2 justify-start" onClick={onRemove}>
          {t('text.linkRemove')}
        </Button>
      ) : null}
    </>
  );
}
