'use client';

/**
 * The floating format toolbar under the grid: text style, alignment, colours,
 * borders, merge, number format, freeze, and Ask about the selection. A CSV
 * keeps values only, so it gets Ask alone.
 */

import type { XlsxCellStyleInput, XlsxViewerController } from '@extend-ai/react-xlsx';
import { Button } from '@kortix/ui/button';
import { ColorPickerPanel } from '@kortix/ui/color-picker';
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
import { Popover, PopoverContent, PopoverTrigger } from '@kortix/ui/popover';
import {
  ArrowElbowDownLeftIcon,
  ArrowsMergeIcon,
  CaretDownIcon,
  ChatTeardropTextIcon,
  DotsThreeIcon,
  EraserIcon,
  GridNineIcon,
  PaintBucketIcon,
  SnowflakeIcon,
  TextAlignCenterIcon,
  TextAlignLeftIcon,
  TextAlignRightIcon,
  TextAUnderlineIcon,
  TextBIcon,
  TextItalicIcon,
  TextStrikethroughIcon,
  TextUnderlineIcon,
  type Icon,
} from '@phosphor-icons/react';
import { useMemo, useState, type FormEvent, type ReactNode } from 'react';

import { useTranslations } from '@/i18n/use-translations';

import { Divider, ToolButton } from '../doc-chrome';
import { BAR_GLYPH, FLOATING_BAR } from '../floating-bar';
import { clampToUsed, selectionRef, type SheetFormat } from './sheet-chrome';
import type { SheetAskRequest } from './sheet-editor';

type Controller = XlsxViewerController;

/** The style of the active cell, read from the engine (null on an empty, unstyled cell). */
interface CellStyle {
  font?: {
    bold?: boolean;
    italic?: boolean;
    underline?: string;
    strikethrough?: boolean;
    color?: { hex?: string };
  };
  fill?: { fillType?: string; color?: { hex?: string } };
  alignment?: { horizontal?: string; wrapText?: boolean };
  numberFormat?: { formatType?: string; formatString?: string };
}

function useActiveStyle(controller: Controller): CellStyle | null {
  const row = controller.activeCell?.row;
  const col = controller.activeCell?.col;
  const { getActiveWorksheet, revision } = controller;
  return useMemo(() => {
    void revision;
    if (row === undefined || col === undefined) return null;
    try {
      return (getActiveWorksheet()?.getCellStyleAt(row, col) as CellStyle | null) ?? null;
    } catch {
      return null;
    }
  }, [row, col, getActiveWorksheet, revision]);
}

const hexOf = (color?: { hex?: string }) =>
  color?.hex ? `#${color.hex.replace(/^#/, '').slice(-6).toLowerCase()}` : null;
const rgb = (hex: string) => ({
  colorType: 'rgb' as const,
  hex: hex.replace(/^#/, '').toUpperCase(),
});

/** Apply a style to every selected range (or the active cell). */
function styleSelection(controller: Controller, style: XlsxCellStyleInput) {
  if (controller.selectionRanges.length)
    controller.setRangeStyle(controller.selectionRanges, style);
  else controller.setSelectedCellStyle(style);
}

// ── Format toolbar ──────────────────────────────────────────────────────────

// Cell colors are file data, not interface paint: Excel stores each one as an RGB hex in the
// workbook, and every spreadsheet app shows the same value in light and dark.
// prettier-ignore
const TEXT_COLORS = ['#1f2328', '#6b7280', '#dc2626', '#ea580c', '#ca8a04', '#16a34a', '#2563eb', '#9333ea'] as const;
// prettier-ignore
const FILL_COLORS = ['#f3f4f6', '#fee2e2', '#ffedd5', '#fef9c3', '#dcfce7', '#dbeafe', '#f3e8ff'] as const;

const NUMBER_FORMATS = [
  { id: 'general', labelKey: 'formatAutomatic', sample: '', format: null },
  { id: 'number', labelKey: 'formatNumber', sample: '1,000.12', format: '#,##0.00' },
  { id: 'percent', labelKey: 'formatPercent', sample: '10.12%', format: '0.00%' },
  { id: 'currency', labelKey: 'formatCurrency', sample: '$1,000.12', format: '"$"#,##0.00' },
  { id: 'date', labelKey: 'formatDate', sample: '2026-12-08', format: 'yyyy-mm-dd' },
  {
    id: 'datetime',
    labelKey: 'formatDateTime',
    sample: '2026-12-08 14:30',
    format: 'yyyy-mm-dd hh:mm',
  },
  { id: 'text', labelKey: 'formatText', sample: '', format: '@' },
] as const;

const ALIGNS: {
  id: 'left' | 'center' | 'right';
  icon: Icon;
  labelKey: 'alignLeft' | 'alignCenter' | 'alignRight';
}[] = [
  { id: 'left', icon: TextAlignLeftIcon, labelKey: 'alignLeft' },
  { id: 'center', icon: TextAlignCenterIcon, labelKey: 'alignCenter' },
  { id: 'right', icon: TextAlignRightIcon, labelKey: 'alignRight' },
];

const THIN = { style: 'thin' as const, color: rgb('#1f2328') };
const NO_LINE = { style: 'none' as const };

/** A toolbar button that opens a menu: the same 26px ghost button, with its hint above. */
function ToolMenu({
  icon: Glyph,
  label,
  children,
  align = 'center',
}: {
  icon: Icon;
  label: string;
  children: ReactNode;
  align?: 'start' | 'center' | 'end';
}) {
  return (
    <DropdownMenu modal={false}>
      <Hint label={label} side="top">
        <DropdownMenuTrigger asChild>
          <Button size="icon" variant="ghost" aria-label={label}>
            <Glyph aria-hidden className={BAR_GLYPH} />
          </Button>
        </DropdownMenuTrigger>
      </Hint>
      <DropdownMenuContent side="top" align={align}>
        {children}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Text or fill colour: the button's bar shows the active cell's colour. */
function ColorTool({
  icon: Glyph,
  label,
  value,
  presets,
  resetLabel,
  onPick,
  onReset,
}: {
  icon: Icon;
  label: string;
  value: string | null;
  presets: readonly string[];
  resetLabel: string;
  onPick: (hex: string) => void;
  onReset: () => void;
}) {
  const t = useTranslations('artifacts.sheet');
  return (
    <Popover modal={false}>
      <Hint label={label} side="top">
        <PopoverTrigger asChild>
          <Button size="icon" variant="ghost" aria-label={label} className="relative">
            <Glyph aria-hidden className={BAR_GLYPH} />
            <span
              aria-hidden
              className="absolute inset-x-1.5 bottom-1 h-0.5 rounded-full"
              style={{ background: value ?? 'transparent' }}
            />
          </Button>
        </PopoverTrigger>
      </Hint>
      <PopoverContent side="top" className="w-72 p-0" aria-label={label}>
        <ColorPickerPanel
          value={value ?? ''}
          presets={presets}
          onChange={onPick}
          customLabel={t('customColor')}
          presetLabel={(hex) => t('colorNamed', { color: hex })}
        />
        <div className="border-t p-1">
          <Button variant="ghost" className="w-full justify-start" onClick={onReset}>
            {resetLabel}
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}

/**
 * The floating toolbar under the grid, as on a doc: text style, alignment,
 * colours, borders and merge, the number format, more, and Ask Kortix. A CSV
 * keeps values only, so it shows Ask Kortix alone.
 */
export function SheetToolbar({
  controller,
  format,
  askOpen,
  onAskOpen,
  chatOpen,
}: {
  controller: Controller;
  format: SheetFormat;
  askOpen: boolean;
  onAskOpen: (open: boolean) => void;
  /** The chat is open beside the sheet: it takes the requests, so the toolbar has no Ask. */
  chatOpen: boolean;
}) {
  const t = useTranslations('artifacts.sheet');
  const style = useActiveStyle(controller);
  const ask = chatOpen ? null : <SheetAskButton open={askOpen} onOpenChange={onAskOpen} />;
  if (format !== 'xlsx') {
    if (!ask) return null;
    return (
      <div
        role="toolbar"
        aria-label={t('toolbar')}
        className={`pointer-events-auto ${FLOATING_BAR}`}
      >
        {ask}
      </div>
    );
  }
  const font = style?.font;
  const align = style?.alignment?.horizontal;
  const AlignGlyph = ALIGNS.find((a) => a.id === align)?.icon ?? TextAlignLeftIcon;
  const cell = controller.activeCell;
  const merged =
    !!cell &&
    (controller.activeSheet?.mergedRanges ?? []).some(
      (r) =>
        cell.row >= r.start.row &&
        cell.row <= r.end.row &&
        cell.col >= r.start.col &&
        cell.col <= r.end.col,
    );
  const multi =
    !!controller.selection &&
    (controller.selection.start.row !== controller.selection.end.row ||
      controller.selection.start.col !== controller.selection.end.col);
  const formatId = style?.numberFormat?.formatString
    ? (NUMBER_FORMATS.find((f) => f.format === style.numberFormat?.formatString)?.id ?? '')
    : 'general';

  const borders = (kind: 'all' | 'outer' | 'bottom' | 'none') => {
    const ranges = controller.selectionRanges.length
      ? controller.selectionRanges
      : cell
        ? [{ start: cell, end: cell }]
        : [];
    for (const raw of ranges) {
      const range = clampToUsed(controller, raw);
      if (kind === 'all' || kind === 'none') {
        const line = kind === 'all' ? THIN : NO_LINE;
        controller.setRangeStyle(range, {
          border: { top: line, bottom: line, left: line, right: line },
        });
      } else if (kind === 'bottom') {
        controller.setRangeStyle(
          { start: { row: range.end.row, col: range.start.col }, end: range.end },
          { border: { bottom: THIN } },
        );
      } else {
        const updates: { cell: { row: number; col: number }; style: XlsxCellStyleInput }[] = [];
        for (let r = range.start.row; r <= range.end.row; r++)
          for (let c = range.start.col; c <= range.end.col; c++) {
            const edge = {
              ...(r === range.start.row ? { top: THIN } : {}),
              ...(r === range.end.row ? { bottom: THIN } : {}),
              ...(c === range.start.col ? { left: THIN } : {}),
              ...(c === range.end.col ? { right: THIN } : {}),
            };
            if (Object.keys(edge).length)
              updates.push({ cell: { row: r, col: c }, style: { border: edge } });
          }
        controller.setCellStyles(updates);
      }
    }
  };

  return (
    <div
      role="toolbar"
      aria-label={t('toolbar')}
      className={`pointer-events-auto max-w-full ${FLOATING_BAR}`}
    >
      {/* On a narrow screen the format tools scroll; Ask stays in view at the end. */}
      <div className="scrollbar-hide flex min-w-0 items-center gap-0.5 overflow-x-auto">
        <ToolButton
          icon={TextBIcon}
          label={t('bold')}
          active={!!font?.bold}
          onClick={() => styleSelection(controller, { font: { bold: !font?.bold } })}
        />
        <ToolButton
          icon={TextItalicIcon}
          label={t('italic')}
          active={!!font?.italic}
          onClick={() => styleSelection(controller, { font: { italic: !font?.italic } })}
        />
        <ToolButton
          icon={TextUnderlineIcon}
          label={t('underline')}
          active={!!font?.underline && font.underline !== 'none'}
          onClick={() =>
            styleSelection(controller, {
              font: { underline: font?.underline && font.underline !== 'none' ? 'none' : 'single' },
            })
          }
        />
        <ToolButton
          icon={TextStrikethroughIcon}
          label={t('strikethrough')}
          active={!!font?.strikethrough}
          onClick={() =>
            styleSelection(controller, { font: { strikethrough: !font?.strikethrough } })
          }
        />
        <Divider />
        <ToolMenu icon={AlignGlyph} label={t('align')}>
          <DropdownMenuRadioGroup
            value={align ?? 'general'}
            onValueChange={(value) =>
              styleSelection(controller, { alignment: { horizontal: value as 'left' } })
            }
          >
            {ALIGNS.map(({ id, icon: Glyph, labelKey }) => (
              <DropdownMenuRadioItem key={id} value={id}>
                <Glyph aria-hidden /> {t(labelKey)}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
          <DropdownMenuSeparator />
          <DropdownMenuCheckboxItem
            checked={!!style?.alignment?.wrapText}
            onCheckedChange={(checked) =>
              styleSelection(controller, { alignment: { wrapText: checked === true } })
            }
          >
            {t('wrapText')}
          </DropdownMenuCheckboxItem>
        </ToolMenu>
        <ColorTool
          icon={TextAUnderlineIcon}
          label={t('textColor')}
          value={hexOf(font?.color)}
          presets={TEXT_COLORS}
          resetLabel={t('colorAutomatic')}
          onPick={(hex) => styleSelection(controller, { font: { color: rgb(hex) } })}
          onReset={() => styleSelection(controller, { font: { color: { colorType: 'auto' } } })}
        />
        <ColorTool
          icon={PaintBucketIcon}
          label={t('fillColor')}
          value={style?.fill?.fillType === 'solid' ? hexOf(style.fill.color) : null}
          presets={FILL_COLORS}
          resetLabel={t('noFill')}
          onPick={(hex) =>
            styleSelection(controller, { fill: { fillType: 'solid', color: rgb(hex) } })
          }
          onReset={() => styleSelection(controller, { fill: { fillType: 'none' } })}
        />
        <Divider />
        <ToolMenu icon={GridNineIcon} label={t('borders')}>
          <DropdownMenuItem onSelect={() => borders('all')}>{t('bordersAll')}</DropdownMenuItem>
          <DropdownMenuItem onSelect={() => borders('outer')}>{t('bordersOuter')}</DropdownMenuItem>
          <DropdownMenuItem onSelect={() => borders('bottom')}>
            {t('bordersBottom')}
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => borders('none')}>{t('bordersNone')}</DropdownMenuItem>
        </ToolMenu>
        <ToolButton
          icon={ArrowsMergeIcon}
          label={t(merged ? 'unmerge' : 'merge')}
          active={merged}
          disabled={!merged && !multi}
          onClick={() =>
            merged ? controller.unmergeSelection() : controller.mergeSelection('cells')
          }
        />
        <DropdownMenu modal={false}>
          <Hint label={t('numberFormat')} side="top">
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                aria-label={t('numberFormat')}
                className="tabular-nums"
              >
                123
                <CaretDownIcon aria-hidden className="text-muted-foreground" />
              </Button>
            </DropdownMenuTrigger>
          </Hint>
          <DropdownMenuContent side="top" align="center">
            <DropdownMenuRadioGroup
              value={formatId}
              onValueChange={(id) => {
                const pick = NUMBER_FORMATS.find((f) => f.id === id);
                if (!pick) return;
                styleSelection(controller, {
                  numberFormat: pick.format
                    ? { formatType: 'custom', formatString: pick.format }
                    : { formatType: 'general' },
                });
              }}
            >
              {NUMBER_FORMATS.map((f) => (
                <DropdownMenuRadioItem key={f.id} value={f.id}>
                  {t(f.labelKey)}
                  {f.sample ? (
                    <DropdownMenuShortcut className="tabular-nums">{f.sample}</DropdownMenuShortcut>
                  ) : null}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
        <ToolMenu icon={DotsThreeIcon} label={t('more')}>
          <DropdownMenuItem
            disabled={!controller.canFreezePanes}
            onSelect={() => controller.freezePanes({ row: 1, col: 0 })}
          >
            <SnowflakeIcon aria-hidden /> {t('freezeRow')}
          </DropdownMenuItem>
          <DropdownMenuItem
            disabled={!controller.canFreezePanes}
            onSelect={() => controller.freezePanes({ row: 0, col: 1 })}
          >
            <SnowflakeIcon aria-hidden /> {t('freezeColumn')}
          </DropdownMenuItem>
          <DropdownMenuItem
            disabled={!controller.canFreezePanes || !cell || (cell.row === 0 && cell.col === 0)}
            onSelect={() => cell && controller.freezePanes(cell)}
          >
            <SnowflakeIcon aria-hidden />{' '}
            {t('freezeHere', { cell: controller.activeCellAddress ?? '' })}
          </DropdownMenuItem>
          {controller.frozenPanes ? (
            <DropdownMenuItem onSelect={() => controller.unfreezePanes()}>
              <SnowflakeIcon aria-hidden /> {t('unfreeze')}
            </DropdownMenuItem>
          ) : null}
          <DropdownMenuSeparator />
          <DropdownMenuItem
            onSelect={() =>
              styleSelection(controller, {
                font: {
                  bold: false,
                  italic: false,
                  underline: 'none',
                  strikethrough: false,
                  color: { colorType: 'auto' },
                },
                fill: { fillType: 'none' },
                border: { top: NO_LINE, bottom: NO_LINE, left: NO_LINE, right: NO_LINE },
                alignment: { horizontal: 'general', wrapText: false },
                numberFormat: { formatType: 'general' },
              })
            }
          >
            <EraserIcon aria-hidden /> {t('clearFormatting')}
          </DropdownMenuItem>
        </ToolMenu>
      </div>
      {ask ? (
        <>
          <Divider />
          {ask}
        </>
      ) : null}
    </div>
  );
}

/** The toolbar's Ask: opens the prompt bar above the toolbar, or closes it. */
function SheetAskButton({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const t = useTranslations('artifacts.sheet');
  return (
    <Button variant="ghost" className="gap-1.5 px-2.5" aria-expanded={open} onClick={() => onOpenChange(!open)}>
      <ChatTeardropTextIcon aria-hidden className={BAR_GLYPH} />
      {t('askKortix')}
    </Button>
  );
}

/**
 * Ask's prompt bar: one line about the selection, as wide as the toolbar under it. Enter sends it
 * (the chat opens beside the sheet); Escape, or leaving it empty, closes it.
 */
export function SheetAskBar({
  controller,
  onAsk,
  onClose,
}: {
  controller: Controller;
  onAsk: (request: SheetAskRequest) => void;
  onClose: () => void;
}) {
  const t = useTranslations('artifacts.sheet');
  const [text, setText] = useState('');
  const range = selectionRef(controller);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const words = text.trim();
    if (!words) return;
    onAsk({ text: words, range });
    setText('');
    onClose();
  };
  return (
    <form
      onSubmit={submit}
      aria-label={t('ask')}
      className={`motion-safe:animate-in motion-safe:fade-in-0 focus-within:border-ring/50 pointer-events-auto w-full min-w-72 pe-2 transition-colors ${FLOATING_BAR}`}
    >
      <ChatTeardropTextIcon aria-hidden className={`text-muted-foreground ms-2 shrink-0 ${BAR_GLYPH}`} />
      <input
        autoFocus
        aria-label={t('ask')}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key !== 'Escape' || e.nativeEvent.isComposing) return;
          e.preventDefault();
          onClose();
        }}
        onBlur={() => {
          if (!text.trim()) onClose();
        }}
        placeholder={range ? t('askAboutRange', { range }) : t('askAboutSheet')}
        className="placeholder:text-muted-foreground h-8 w-0 min-w-0 flex-1 bg-transparent px-1 text-sm outline-none max-sm:text-base"
      />
      <ArrowElbowDownLeftIcon aria-hidden className="text-muted-foreground size-4 shrink-0" />
    </form>
  );
}
