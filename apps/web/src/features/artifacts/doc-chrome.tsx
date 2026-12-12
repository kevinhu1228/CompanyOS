'use client';

import { cn } from '@kortix/ui';
import { Button } from '@kortix/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from '@kortix/ui/dropdown-menu';
import Hint from '@kortix/ui/hint';
import { MENU_INDICATOR_ICON, MENU_SEPARATOR, menuRow } from '@kortix/ui/menu-recipe';
import { Popover, PopoverContent, PopoverTrigger } from '@kortix/ui/popover';
import { Switch } from '@kortix/ui/switch';
import {
  ArrowDownIcon,
  ArrowUpIcon,
  CaretDownIcon,
  CheckIcon,
  CodeBlockIcon,
  FlowArrowIcon,
  ImageIcon,
  ListBulletsIcon,
  ListChecksIcon,
  ListNumbersIcon,
  MagnifyingGlassIcon,
  MinusIcon,
  PencilSimpleIcon,
  QuotesIcon,
  TableIcon,
  TextAaIcon,
  TextAlignLeftIcon,
  TextHOneIcon,
  TextHThreeIcon,
  TextHTwoIcon,
  XIcon,
  type Icon,
} from '@phosphor-icons/react';
import { useEditorState, type Editor } from '@tiptap/react';
import { Fragment, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';

import { useTranslations } from '@/i18n/use-translations';

import { clearFind, readFind, replaceAll, replaceCurrent, setFind, stepFind } from './doc-find';
import type { DocTab } from './doc-tabs';
import { BAR_GLYPH, FLOATING_BAR } from './floating-bar';

export type DocMode = 'editing' | 'viewing';
export type DocZoom = number | 'fit';

export const ZOOM_STEPS = [0.5, 0.75, 0.9, 1, 1.25, 1.5, 2] as const;

const isComposing = (e: ReactKeyboardEvent) => e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229;

const percent = (value: number) => `${Math.round(value * 100)}%`;

/** ⌘ on a Mac, Ctrl elsewhere: the label beside a shortcut. */
export function useModKey() {
  // Read on the first render: the label shows only inside a menu, which never renders on the server.
  const [mod] = useState(() =>
    typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl+',
  );
  return mod;
}

/**
 * Top right of the doc: the mode (Editing, or Viewing to read without
 * changing it) and the zoom, whose menu also opens Find and replace.
 */
export function DocViewControls({
  canEdit,
  mode,
  zoom,
  fitScale,
  onZoom,
  onFind,
}: {
  canEdit: boolean;
  mode: DocMode;
  zoom: DocZoom;
  /** The scale Fit resolves to now: the zoom button shows it. */
  fitScale: number;
  onZoom: (zoom: DocZoom) => void;
  onFind: () => void;
}) {
  const t = useTranslations('artifacts.docPage');
  const mod = useModKey();
  return (
    <div className="bg-background rounded-lg">
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild>
          <Button variant="secondary" aria-label={t('zoomLabel')} className="tabular-nums">
            {percent(zoom === 'fit' ? fitScale : zoom)}
            <CaretDownIcon aria-hidden className="text-muted-foreground" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuRadioGroup
            value={String(zoom)}
            onValueChange={(value) => onZoom(value === 'fit' ? 'fit' : Number(value))}
          >
            <DropdownMenuRadioItem value="fit">{t('fit')}</DropdownMenuRadioItem>
            <DropdownMenuSeparator />
            {ZOOM_STEPS.map((step) => (
              <DropdownMenuRadioItem key={step} value={String(step)} className="tabular-nums">
                {percent(step)}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={onFind}>
            {t(canEdit && mode === 'editing' ? 'findReplace' : 'find')}
            <DropdownMenuShortcut>{mod}F</DropdownMenuShortcut>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

/**
 * Top left of the doc: its tabs. Pick one, add one ("New tab…", then Enter),
 * rename one (double-click), remove one, and choose whether the tabs show as
 * a row on the page.
 */
export function DocTabMenu({
  tabs,
  active,
  editable,
  show,
  onPick,
  onAdd,
  onRename,
  onRemove,
  onShow,
}: {
  tabs: DocTab[];
  active: number;
  editable: boolean;
  show: boolean;
  onPick: (index: number) => void;
  onAdd: (name: string) => void;
  onRename: (index: number, name: string) => void;
  onRemove: (index: number) => void;
  onShow: (show: boolean) => void;
}) {
  const t = useTranslations('artifacts.docPage');
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState('');
  const [renaming, setRenaming] = useState<number | null>(null);
  const many = tabs.length > 1;
  // Only a doc with something to choose offers the menu to a reader.
  if (!editable && !many) return null;
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) {
          setDraft('');
          setRenaming(null);
        }
      }}
    >
      <Hint label={t('tabs')} side="bottom">
        <PopoverTrigger asChild>
          <Button
            variant="ghost"
            aria-label={t('tabs')}
            data-many={many || undefined}
            className="group/tabs bg-background aria-expanded:bg-accent gap-0"
          >
            <TextAlignLeftIcon aria-hidden />
            {/* One tab: the name slides open on hover, focus or while the menu is open. Several tabs: it stays open. */}
            <span
              aria-hidden
              className="grid grid-cols-[0fr] opacity-0 blur-[2px] transition-[grid-template-columns,opacity,filter] duration-moderate ease-out group-hover/tabs:grid-cols-[1fr] group-hover/tabs:opacity-100 group-hover/tabs:blur-none group-focus-visible/tabs:grid-cols-[1fr] group-focus-visible/tabs:opacity-100 group-focus-visible/tabs:blur-none group-aria-expanded/tabs:grid-cols-[1fr] group-aria-expanded/tabs:opacity-100 group-aria-expanded/tabs:blur-none group-data-many/tabs:grid-cols-[1fr] group-data-many/tabs:opacity-100 group-data-many/tabs:blur-none motion-reduce:blur-none"
            >
              <span className="flex min-w-0 items-center gap-1 overflow-hidden pl-1.5">
                <span className="max-w-28 truncate @md/doc:max-w-40">{tabs[active]?.name}</span>
                <CaretDownIcon aria-hidden className="text-muted-foreground shrink-0" />
              </span>
            </span>
          </Button>
        </PopoverTrigger>
      </Hint>
      <PopoverContent align="start" className="w-64 p-1">
        <div role="group" aria-label={t('tabs')} className="flex max-h-72 flex-col overflow-y-auto">
          {tabs.map((tab, i) =>
            renaming === i ? (
              <input
                key={i}
                autoFocus
                defaultValue={tab.name}
                aria-label={t('renameTab')}
                className={menuRow('sm', 'default', 'bg-accent outline-none')}
                onFocus={(e) => e.currentTarget.select()}
                onBlur={(e) => {
                  onRename(i, e.currentTarget.value);
                  setRenaming(null);
                }}
                onKeyDown={(e) => {
                  if (isComposing(e)) return;
                  if (e.key === 'Enter') e.currentTarget.blur();
                  if (e.key === 'Escape') {
                    e.preventDefault();
                    e.stopPropagation();
                    setRenaming(null);
                  }
                }}
              />
            ) : (
              <div key={i} className="group/tab relative flex items-center">
                <button
                  type="button"
                  aria-current={i === active ? 'page' : undefined}
                  className={menuRow('sm', 'default', 'min-w-0 flex-1 pr-20')}
                  onClick={() => {
                    onPick(i);
                    setOpen(false);
                  }}
                  onDoubleClick={() => editable && setRenaming(i)}
                >
                  <span className="min-w-0 flex-1 truncate text-left">{tab.name}</span>
                </button>
                <span className="absolute right-1 flex items-center gap-0.5">
                  {editable ? (
                    <Hint label={t('renameTab')} side="right">
                      <Button
                        size="icon"
                        variant="ghost"
                        aria-label={t('renameTabNamed', { name: tab.name })}
                        className="opacity-0 group-hover/tab:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100"
                        onClick={() => setRenaming(i)}
                      >
                        <PencilSimpleIcon aria-hidden />
                      </Button>
                    </Hint>
                  ) : null}
                  {editable && many ? (
                    <Hint label={t('removeTab')} side="right">
                      <Button
                        size="icon"
                        variant="ghost"
                        aria-label={t('removeTabNamed', { name: tab.name })}
                        className="opacity-0 group-hover/tab:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100"
                        onClick={() => onRemove(i)}
                      >
                        <XIcon aria-hidden />
                      </Button>
                    </Hint>
                  ) : null}
                  {i === active ? (
                    <CheckIcon aria-hidden className={cn(MENU_INDICATOR_ICON, 'mx-1 text-foreground')} />
                  ) : (
                    <span className="mx-1 size-3.5" />
                  )}
                </span>
              </div>
            ),
          )}
        </div>
        {editable ? (
          <>
            <input
              value={draft}
              placeholder={t('newTab')}
              aria-label={t('newTab')}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (isComposing(e) || e.key !== 'Enter') return;
                e.preventDefault();
                onAdd(draft);
                setDraft('');
                setOpen(false);
              }}
              className={menuRow(
                'sm',
                'default',
                'placeholder:text-muted-foreground focus:bg-accent mt-0.5 w-full bg-transparent outline-none',
              )}
            />
            <div className={MENU_SEPARATOR} />
            <label className={menuRow('sm', 'default', 'justify-between')}>
              {t('showOnPage')}
              <Switch checked={show} onCheckedChange={onShow} aria-label={t('showOnPage')} />
            </label>
          </>
        ) : null}
      </PopoverContent>
    </Popover>
  );
}

/** The tabs as a row on the page, above the doc (the tab menu's "Show on page"). */
export function DocTabStrip({
  tabs,
  active,
  onPick,
}: {
  tabs: DocTab[];
  active: number;
  onPick: (index: number) => void;
}) {
  const t = useTranslations('artifacts.docPage');
  return (
    <nav aria-label={t('tabs')} className="-mx-2 mb-8 flex flex-wrap gap-1 not-prose">
      {tabs.map((tab, i) => (
        <button
          key={i}
          type="button"
          aria-current={i === active ? 'page' : undefined}
          onClick={() => onPick(i)}
          className={cn(
            'rounded-lg px-2 py-1 text-sm transition-colors duration-fast',
            i === active
              ? 'bg-accent text-foreground'
              : 'text-muted-foreground hover:text-foreground hover:bg-accent/60',
          )}
        >
          {tab.name}
        </button>
      ))}
    </nav>
  );
}

type Block = { id: string; icon: Icon; labelKey: string; active: (e: Editor) => boolean; run: (e: Editor) => void };

/**
 * Every block the toolbar inserts, in the slash menu's groups and order:
 * headings, lists, media, then the rest.
 */
function toolGroups(onPickMedia: () => void): Block[][] {
  return [
    [
      { id: 'h1', icon: TextHOneIcon, labelKey: 'styleH1', active: (e) => e.isActive('heading', { level: 1 }), run: (e) => e.chain().focus().toggleHeading({ level: 1 }).run() },
      { id: 'h2', icon: TextHTwoIcon, labelKey: 'styleH2', active: (e) => e.isActive('heading', { level: 2 }), run: (e) => e.chain().focus().toggleHeading({ level: 2 }).run() },
      { id: 'h3', icon: TextHThreeIcon, labelKey: 'styleH3', active: (e) => e.isActive('heading', { level: 3 }), run: (e) => e.chain().focus().toggleHeading({ level: 3 }).run() },
    ],
    [
      { id: 'ul', icon: ListBulletsIcon, labelKey: 'styleBullets', active: (e) => e.isActive('bulletList'), run: (e) => e.chain().focus().toggleBulletList().run() },
      { id: 'ol', icon: ListNumbersIcon, labelKey: 'styleNumbers', active: (e) => e.isActive('orderedList'), run: (e) => e.chain().focus().toggleOrderedList().run() },
      { id: 'todo', icon: ListChecksIcon, labelKey: 'checklist', active: (e) => e.isActive('taskList'), run: (e) => e.chain().focus().toggleTaskList().run() },
    ],
    [
      { id: 'image', icon: ImageIcon, labelKey: 'insertImage', active: () => false, run: () => onPickMedia() },
      { id: 'table', icon: TableIcon, labelKey: 'insertTable', active: (e) => e.isActive('table'), run: (e) => e.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run() },
    ],
    [
      { id: 'code', icon: CodeBlockIcon, labelKey: 'blockCode', active: (e) => e.isActive('codeBlock'), run: (e) => e.chain().focus().toggleCodeBlock().run() },
      {
        id: 'diagram',
        icon: FlowArrowIcon,
        labelKey: 'blockDiagram',
        active: () => false,
        run: (e) =>
          e.chain().focus().insertContent({ type: 'codeBlock', attrs: { language: 'mermaid' }, content: [{ type: 'text', text: 'flowchart LR\n  A[Start] --> B[Finish]' }] }).run(),
      },
      { id: 'quote', icon: QuotesIcon, labelKey: 'blockQuote', active: (e) => e.isActive('blockquote'), run: (e) => e.chain().focus().toggleBlockquote().run() },
      { id: 'hr', icon: MinusIcon, labelKey: 'blockDivider', active: () => false, run: (e) => e.chain().focus().setHorizontalRule().run() },
    ],
  ];
}

/**
 * The bar at the foot of the doc: every block the slash menu inserts, in its
 * groups. Only while the doc can be written; the chat lives in the header.
 */
export function DocToolbar({
  editor,
  editing,
  onPickMedia,
}: {
  editor: Editor;
  editing: boolean;
  onPickMedia: () => void;
}) {
  const t = useTranslations('artifacts.docPage');
  const state = useEditorState({
    editor,
    // The ids of the blocks the caret sits in: their buttons show pressed.
    selector: ({ editor: e }) => ({
      active: toolGroups(() => {})
        .flat()
        .filter((tool) => tool.active(e))
        .map((tool) => tool.id),
    }),
  });
  if (!editing) return null;
  return (
    <div className="pointer-events-none sticky bottom-0 z-10 flex flex-col items-center gap-2 px-3 pb-4">
      <div
        role="toolbar"
        aria-label={t('toolbar')}
        className={`pointer-events-auto max-w-full overflow-x-auto ${FLOATING_BAR}`}
      >
        {toolGroups(onPickMedia).map((group, index) => (
              <Fragment key={index}>
                {index ? <Divider /> : null}
                {group.map((tool) => (
                  <ToolButton
                    key={tool.id}
                    icon={tool.icon}
                    label={t(tool.labelKey)}
                    active={state.active.includes(tool.id)}
                    disabled={tool.id === 'table' && state.active.includes('table')}
                    onClick={() => tool.run(editor)}
                  />
                ))}
              </Fragment>
            ))}
      </div>
    </div>
  );
}

export function Divider() {
  return <span aria-hidden className="bg-border mx-1 h-5 w-px shrink-0" />;
}

export function ToolButton({
  icon: Glyph,
  label,
  active,
  disabled,
  onClick,
}: {
  icon: Icon;
  label: string;
  active?: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <Hint label={label} side="top">
      <Button
        size="icon"
        variant="ghost"
        aria-label={label}
        aria-pressed={active}
        disabled={disabled}
        onClick={onClick}
        className="aria-pressed:bg-accent"
      >
        <Glyph aria-hidden className={BAR_GLYPH} />
      </Button>
    </Hint>
  );
}

/**
 * Find (and replace, while editing) in the open tab. Enter: next match,
 * Shift+Enter: previous, Escape: close. The highlight is the editor's own
 * (`DocFind`), so it follows the text as it changes.
 */
export function DocFindBar({
  editor,
  replace,
  focusKey,
  onClose,
}: {
  editor: Editor;
  replace: boolean;
  /** A new value moves the keyboard to the find field (⌘F again while the bar is open). */
  focusKey: number;
  onClose: () => void;
}) {
  const t = useTranslations('artifacts.docPage');
  const find = useEditorState({
    editor,
    selector: ({ editor: e }) => {
      const s = readFind(e);
      return { query: s.query, matchCase: s.matchCase, current: s.current, count: s.matches.length };
    },
  });
  const [replacement, setReplacement] = useState('');
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => () => clearFind(editor), [editor]);
  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, [focusKey]);
  const onKey = (e: ReactKeyboardEvent) => {
    if (isComposing(e)) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onClose();
    }
  };
  const has = find.count > 0;
  return (
    <div
      role="search"
      aria-label={t(replace ? 'findReplace' : 'find')}
      onKeyDown={onKey}
      className="bg-popover pointer-events-auto flex w-80 max-w-full flex-col overflow-hidden rounded-xl border shadow-xs motion-safe:animate-in motion-safe:fade-in-0"
    >
      {/* Each row carries its own inset, so the rule between them runs edge to edge. */}
      <div className="flex items-center gap-0.5 p-1">
        <MagnifyingGlassIcon aria-hidden className="text-muted-foreground mx-1.5 size-3.5 shrink-0" />
        <input
          ref={input}
          // Mounted focused: keys typed right after ⌘F land here, not in the doc.
          autoFocus
          defaultValue={find.query}
          placeholder={t('findPlaceholder')}
          aria-label={t('find')}
          onChange={(e) => setFind(editor, { query: e.target.value })}
          onKeyDown={(e) => {
            if (isComposing(e) || e.key !== 'Enter') return;
            e.preventDefault();
            stepFind(editor, e.shiftKey ? -1 : 1);
          }}
          className="placeholder:text-muted-foreground min-w-0 flex-1 bg-transparent text-sm outline-none"
        />
        <span aria-live="polite" className="text-muted-foreground shrink-0 px-1 text-xs tabular-nums">
          {find.query ? (has ? `${find.current + 1}/${find.count}` : t('noMatches')) : null}
        </span>
        <Hint label={t('matchCase')} side="bottom">
          <Button
            size="icon"
            variant="ghost"
            aria-label={t('matchCase')}
            aria-pressed={find.matchCase}
            onClick={() => setFind(editor, { matchCase: !find.matchCase })}
            className="aria-pressed:bg-accent aria-pressed:text-foreground"
          >
            <TextAaIcon aria-hidden />
          </Button>
        </Hint>
        <Hint label={t('previousMatch')} side="bottom">
          <Button size="icon" variant="ghost" aria-label={t('previousMatch')} disabled={!has} onClick={() => stepFind(editor, -1)}>
            <ArrowUpIcon aria-hidden />
          </Button>
        </Hint>
        <Hint label={t('nextMatch')} side="bottom">
          <Button size="icon" variant="ghost" aria-label={t('nextMatch')} disabled={!has} onClick={() => stepFind(editor, 1)}>
            <ArrowDownIcon aria-hidden />
          </Button>
        </Hint>
        <Hint label={t('closeFind')} side="bottom">
          <Button size="icon" variant="ghost" aria-label={t('closeFind')} onClick={onClose}>
            <XIcon aria-hidden />
          </Button>
        </Hint>
      </div>
      {replace ? (
        <div className="flex items-center gap-0.5 border-t p-1">
          <span aria-hidden className="mx-1.5 size-3.5 shrink-0" />
          <input
            value={replacement}
            placeholder={t('replacePlaceholder')}
            aria-label={t('replaceWith')}
            onChange={(e) => setReplacement(e.target.value)}
            onKeyDown={(e) => {
              if (isComposing(e) || e.key !== 'Enter') return;
              e.preventDefault();
              replaceCurrent(editor, replacement);
            }}
            className="placeholder:text-muted-foreground min-w-0 flex-1 bg-transparent text-sm outline-none"
          />
          <Button variant="ghost" disabled={!has} onClick={() => replaceCurrent(editor, replacement)}>
            {t('replace')}
          </Button>
          <Button variant="ghost" disabled={!has} onClick={() => replaceAll(editor, replacement)}>
            {t('replaceAll')}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
