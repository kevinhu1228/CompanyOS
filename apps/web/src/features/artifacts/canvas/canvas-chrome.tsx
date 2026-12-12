'use client';

/**
 * The canvas's controls, placed as Claude's Design canvas places them: the
 * tool bar at the bottom centre (Select, Hand, Text, Artboard, Sticky, Pen,
 * Shapes, then Ask Kortix), the page menu at the top left, zoom at the bottom
 * right, and a small bar over the selection for its colour, size, status and
 * order.
 */

import { CANVAS_FILLS, CANVAS_INKS, FILL_HEX, INK_CSS, itemBox, noteKind, TASK_STATUSES, type CanvasDoc, type CanvasOp, type TaskStatus } from '@kortix/shared/canvas';
import { Button } from '@kortix/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from '@kortix/ui/dropdown-menu';
import Hint from '@kortix/ui/hint';
import {
  ArrowSquareOutIcon,
  ArrowUpRightIcon,
  CaretDownIcon,
  ChatTeardropTextIcon,
  CheckSquareIcon,
  CircleIcon,
  CopyIcon,
  CursorClickIcon,
  DiamondIcon,
  FrameCornersIcon,
  HandIcon,
  HashIcon,
  LineSegmentIcon,
  LockSimpleIcon,
  LockSimpleOpenIcon,
  MinusIcon,
  NavigationArrowIcon,
  NoteBlankIcon,
  PaintBrushIcon,
  PencilSimpleIcon,
  PlusIcon,
  SquareIcon,
  StackIcon,
  TextTIcon,
  TrashIcon,
  type Icon,
} from '@phosphor-icons/react';
import { useRef, useState, type FormEvent, type ReactNode } from 'react';

import { useTranslations } from '@/i18n/use-translations';

import { FLOATING_BAR } from '../floating-bar';

export type CanvasTool = 'select' | 'hand' | 'text' | 'board' | 'sticky' | 'pen' | 'rect' | 'oval' | 'diamond' | 'arrow' | 'line' | 'section' | 'task';

const SHAPES: { tool: CanvasTool; icon: Icon; key: string }[] = [
  { tool: 'rect', icon: SquareIcon, key: 'R' },
  { tool: 'oval', icon: CircleIcon, key: 'O' },
  { tool: 'diamond', icon: DiamondIcon, key: '' },
  { tool: 'arrow', icon: ArrowUpRightIcon, key: 'A' },
  { tool: 'line', icon: LineSegmentIcon, key: 'L' },
  { tool: 'section', icon: FrameCornersIcon, key: 'G' },
  { tool: 'task', icon: CheckSquareIcon, key: 'K' },
];

/** A floating bar: the card look the canvas's controls share. */
function Bar({ className, children }: { className?: string; children: ReactNode }) {
  return (
    <div
      className={`cv-ui absolute z-10 ${FLOATING_BAR} ${className ?? ''}`}
      onPointerDown={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
    >
      {children}
    </div>
  );
}

function Tool({ icon: Glyph, label, keys, active, onClick }: { icon: Icon; label: string; keys?: string; active?: boolean; onClick: () => void }) {
  return (
    <Hint label={keys ? `${label} · ${keys}` : label} side="top">
      <Button
        size="icon"
        variant="ghost"
        aria-label={label}
        aria-pressed={active}
        onClick={onClick}
        className="aria-pressed:bg-accent aria-pressed:text-[var(--cv-accent)]"
      >
        <Glyph aria-hidden weight={active ? 'fill' : 'regular'} className="size-[18px]" />
      </Button>
    </Hint>
  );
}

const Sep = () => <span aria-hidden className="bg-border mx-1 h-5 w-px shrink-0" />;

export function CanvasToolbar({
  tool,
  editable,
  onTool,
  onAsk,
  doc,
  selection,
}: {
  tool: CanvasTool;
  editable: boolean;
  onTool: (tool: CanvasTool) => void;
  onAsk?: (text: string) => void;
  doc: CanvasDoc;
  selection: string[];
}) {
  const t = useTranslations('artifacts.canvas');
  const [asking, setAsking] = useState(false);
  const shape = SHAPES.find((s) => s.tool === tool) ?? SHAPES[0]!;
  return (
    <Bar className="bottom-4 left-1/2 -translate-x-1/2">
      <Tool icon={NavigationArrowIcon} label={t('tools.select')} keys="V" active={tool === 'select'} onClick={() => onTool('select')} />
      <Tool icon={HandIcon} label={t('tools.hand')} keys="H" active={tool === 'hand'} onClick={() => onTool('hand')} />
      {editable ? (
        <>
          <Sep />
          <Tool icon={TextTIcon} label={t('tools.text')} keys="T" active={tool === 'text'} onClick={() => onTool('text')} />
          <Tool icon={HashIcon} label={t('tools.board')} keys="F" active={tool === 'board'} onClick={() => onTool('board')} />
          <Tool icon={NoteBlankIcon} label={t('tools.sticky')} keys="S" active={tool === 'sticky'} onClick={() => onTool('sticky')} />
          <Tool icon={PencilSimpleIcon} label={t('tools.pen')} keys="P" active={tool === 'pen'} onClick={() => onTool('pen')} />
          <Tool icon={shape.icon} label={t(`tools.${shape.tool}`)} keys={shape.key || undefined} active={SHAPES.some((s) => s.tool === tool)} onClick={() => onTool(shape.tool)} />
          <DropdownMenu>
            <Hint label={t('tools.shapes')} side="top">
              <DropdownMenuTrigger asChild>
                <Button size="icon-xs" variant="ghost" aria-label={t('tools.shapes')} className="-ml-1 w-4">
                  <CaretDownIcon aria-hidden className="size-3" />
                </Button>
              </DropdownMenuTrigger>
            </Hint>
            <DropdownMenuContent side="top" align="center" className="min-w-44">
              {SHAPES.map((s) => (
                <DropdownMenuItem key={s.tool} onSelect={() => onTool(s.tool)}>
                  <s.icon aria-hidden />
                  {t(`tools.${s.tool}`)}
                  {s.key ? <DropdownMenuShortcut>{s.key}</DropdownMenuShortcut> : null}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        </>
      ) : null}
      {onAsk ? (
        <>
          <Sep />
          {asking ? (
            <AskBox doc={doc} selection={selection} onAsk={(text) => { setAsking(false); onAsk(text); }} onCancel={() => setAsking(false)} />
          ) : (
            <Button variant="ghost" className="gap-1.5 px-2.5" onClick={() => setAsking(true)}>
              <ChatTeardropTextIcon aria-hidden className="size-[18px]" />
              {t('ask')}
            </Button>
          )}
        </>
      ) : null}
    </Bar>
  );
}

/** What the agent is asked: the person's words, then the canvas and the items they mean. */
export function askText(doc: CanvasDoc, selection: string[], text: string, t: (key: string, values?: Record<string, string | number>) => string): string {
  if (!selection.length) return t('askCanvas', { text, title: doc.title });
  const named = selection.slice(0, 12).map((id) => {
    const board = doc.boards[id];
    if (board) return `${id}${board.title ? ` ("${board.title}")` : ''}`;
    const note = doc.notes[id];
    const words = (note?.text ?? '').replace(/\s+/g, ' ').slice(0, 60);
    return `${id} (${note ? noteKind(note) : '?'}${words ? `: "${words}"` : ''})`;
  });
  return t('askSelection', { text, title: doc.title, items: named.join(', ') + (selection.length > 12 ? ` +${selection.length - 12}` : '') });
}

function AskBox({ doc, selection, onAsk, onCancel }: { doc: CanvasDoc; selection: string[]; onAsk: (text: string) => void; onCancel: () => void }) {
  const t = useTranslations('artifacts.canvas');
  const [value, setValue] = useState('');
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!value.trim()) return;
    onAsk(askText(doc, selection, value.trim(), t));
  };
  return (
    <form onSubmit={submit} className="flex items-center gap-1 pr-1">
      <ChatTeardropTextIcon aria-hidden className="text-muted-foreground ml-2 size-[18px] shrink-0" />
      <input
        // biome-ignore lint/a11y/noAutofocus: the box opens because the person asked to type
        autoFocus
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Escape') onCancel(); }}
        onBlur={() => { if (!value.trim()) onCancel(); }}
        placeholder={selection.length ? t('askPlaceholderSelection', { n: selection.length }) : t('askPlaceholder')}
        aria-label={t('ask')}
        className="placeholder:text-muted-foreground h-8 w-72 bg-transparent px-1 text-sm outline-none"
      />
      <Button type="submit" size="sm" disabled={!value.trim()}>{t('send')}</Button>
    </form>
  );
}

export function CanvasPageBar({
  doc,
  page,
  editable,
  onPage,
  onOps,
}: {
  doc: CanvasDoc;
  page: string | null;
  editable: boolean;
  onPage: (id: string | null) => void;
  onOps: (ops: CanvasOp[]) => void;
}) {
  const t = useTranslations('artifacts.canvas');
  const [renaming, setRenaming] = useState(false);
  // Rename from the menu starts once the menu has closed, so the field keeps the focus.
  const renameNext = useRef(false);
  const pages = doc.pages.length ? doc.pages : [{ id: '', name: t('pageN', { n: 1 }) }];
  const current = pages.find((p) => p.id === (page ?? '')) ?? pages[0]!;
  return (
    <Bar className="top-3 left-3">
      {renaming ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const name = String(new FormData(e.currentTarget).get('name') ?? '').trim();
            setRenaming(false);
            if (!name || name === current.name) return;
            onOps(doc.pages.length ? [{ op: 'page.rename', id: current.id, name }] : [{ op: 'page.add', name: t('pageN', { n: 2 }) }, { op: 'page.rename', id: 'p1', name }, { op: 'page.remove', id: 'p2' }]);
          }}
        >
          <input
            name="name"
            // biome-ignore lint/a11y/noAutofocus: renaming starts with the field focused
            autoFocus
            defaultValue={current.name}
            onBlur={(e) => e.currentTarget.form?.requestSubmit()}
            onKeyDown={(e) => { if (e.key === 'Escape') setRenaming(false); }}
            aria-label={t('renamePage')}
            className="h-8 w-40 bg-transparent px-2 text-sm font-medium outline-none"
          />
        </form>
      ) : (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" className="gap-1 px-2.5 font-medium" onDoubleClick={() => editable && setRenaming(true)}>
              {current.name}
              <CaretDownIcon aria-hidden className="size-3.5" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="start"
            className="min-w-52"
            onCloseAutoFocus={(e) => {
              if (!renameNext.current) return;
              renameNext.current = false;
              e.preventDefault();
              setRenaming(true);
            }}
          >
            {pages.map((p) => (
              <DropdownMenuItem key={p.id || 'first'} onSelect={() => onPage(p.id || null)} className={p.id === current.id ? 'font-medium' : undefined}>
                <StackIcon aria-hidden />
                {p.name}
              </DropdownMenuItem>
            ))}
            {editable ? (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem onSelect={() => onOps([{ op: 'page.add', name: t('pageN', { n: pages.length + 1 }) }])}>
                  <PlusIcon aria-hidden />
                  {t('addPage')}
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => { renameNext.current = true; }}>
                  <PencilSimpleIcon aria-hidden />
                  {t('renamePage')}
                </DropdownMenuItem>
                {doc.pages.length > 1 ? (
                  <DropdownMenuItem variant="destructive" onSelect={() => { onOps([{ op: 'page.remove', id: current.id }]); onPage(null); }}>
                    <TrashIcon aria-hidden />
                    {t('deletePage')}
                  </DropdownMenuItem>
                ) : null}
              </>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </Bar>
  );
}

export function CanvasZoom({
  zoom,
  onZoom,
  onFit,
  onReset,
  onFitSelection,
}: {
  zoom: number;
  onZoom: (factor: number) => void;
  onFit: () => void;
  onReset: () => void;
  onFitSelection?: () => void;
}) {
  const t = useTranslations('artifacts.canvas');
  return (
    <Bar className="right-3 bottom-4">
      <Hint label={t('zoomOut')} side="top">
        <Button size="icon-sm" variant="ghost" aria-label={t('zoomOut')} onClick={() => onZoom(0.8)}><MinusIcon aria-hidden /></Button>
      </Hint>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="sm" className="text-muted-foreground w-14 justify-center tabular-nums">{Math.round(zoom * 100)}%</Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent side="top" align="end" className="min-w-48">
          <DropdownMenuItem onSelect={onFit}>{t('zoomFit')}<DropdownMenuShortcut>⇧1</DropdownMenuShortcut></DropdownMenuItem>
          {onFitSelection ? <DropdownMenuItem onSelect={onFitSelection}>{t('zoomSelection')}<DropdownMenuShortcut>⇧2</DropdownMenuShortcut></DropdownMenuItem> : null}
          <DropdownMenuItem onSelect={onReset}>{t('zoom100')}</DropdownMenuItem>
          <DropdownMenuItem onSelect={() => onZoom(1.25)}>{t('zoomIn')}<DropdownMenuShortcut>⌘+</DropdownMenuShortcut></DropdownMenuItem>
          <DropdownMenuItem onSelect={() => onZoom(0.8)}>{t('zoomOut')}<DropdownMenuShortcut>⌘−</DropdownMenuShortcut></DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <Hint label={t('zoomIn')} side="top">
        <Button size="icon-sm" variant="ghost" aria-label={t('zoomIn')} onClick={() => onZoom(1.25)}><PlusIcon aria-hidden /></Button>
      </Hint>
    </Bar>
  );
}

const STATUS_DOT: Record<TaskStatus, string> = { todo: '#8a8a85', doing: '#2f6fdf', blocked: '#d9483b', done: '#2f9e44' };

export function CanvasSelectionBar({
  doc,
  selection,
  camera,
  width,
  editable,
  onOps,
  onDuplicate,
  onInteract,
  onDesign,
  openUrl,
  onAsk,
}: {
  doc: CanvasDoc;
  selection: string[];
  camera: { x: number; y: number; z: number };
  /** The canvas's width in px: the bar stays inside it. */
  width: number;
  editable: boolean;
  onOps: (ops: CanvasOp[]) => void;
  onDuplicate: () => void;
  onInteract: (id: string) => void;
  /** Open the board's HTML in the design editor. */
  onDesign?: (id: string) => void;
  openUrl: (file: string) => string;
  onAsk?: (text: string) => void;
}) {
  const t = useTranslations('artifacts.canvas');
  const [asking, setAsking] = useState(false);
  const boxes = selection.map((id) => itemBox(doc, id)).filter(Boolean) as { x: number; y: number; w: number }[];
  if (!boxes.length) return null;
  const x0 = Math.min(...boxes.map((b) => b.x)), x1 = Math.max(...boxes.map((b) => b.x + b.w)), y0 = Math.min(...boxes.map((b) => b.y));
  // Over the selection's middle, kept inside the canvas (half the bar's widest, about 220 px, from each edge).
  const left = Math.min(Math.max(camera.x + ((x0 + x1) / 2) * camera.z, 220), Math.max(220, width - 220));
  const top = Math.max(56, camera.y + y0 * camera.z - (doc.boards[selection[0]!] ? 44 : 16));
  const notes = selection.map((id) => doc.notes[id]).filter(Boolean);
  const kinds = new Set(notes.map((n) => noteKind(n!)));
  const fillable = notes.length > 0 && notes.length === selection.length && [...kinds].every((k) => ['sticky', 'rect', 'oval', 'diamond', 'section', 'task'].includes(k));
  const sized = notes.length > 0 && [...kinds].every((k) => ['sticky', 'text', 'rect', 'oval', 'diamond', 'task'].includes(k));
  // Words and lines take an ink: text, titles, arrows, lines and pen strokes.
  const inkable = notes.length > 0 && notes.length === selection.length && [...kinds].every((k) => ['text', 'title1', 'arrow', 'line', 'pen'].includes(k));
  const lines = notes.length > 0 && notes.length === selection.length && [...kinds].every((k) => ['arrow', 'line'].includes(k));
  const dashed = lines && notes.every((n) => n!.dash);
  const task = selection.length === 1 && notes[0] && noteKind(notes[0]) === 'task' ? notes[0] : null;
  const board = selection.length === 1 ? doc.boards[selection[0]!] : null;
  const locked = selection.every((id) => (doc.boards[id] ?? doc.notes[id])?.locked);
  const removable = selection.filter((id) => !(doc.boards[id] ?? doc.notes[id])?.locked);
  const setAll = (set: Record<string, unknown>) => onOps(selection.map((id) => ({ op: 'update', id, set })));
  return (
    <div className="pointer-events-none absolute z-20" style={{ left, top, transform: 'translate(-50%, -100%)' }}>
      <Bar className="pointer-events-auto relative">
        {asking && onAsk ? (
          <AskBox doc={doc} selection={selection} onAsk={(text) => { setAsking(false); onAsk(text); }} onCancel={() => setAsking(false)} />
        ) : (
          <>
            {editable && fillable ? (
              <div className="flex items-center gap-1 px-1" role="group" aria-label={t('fill')}>
                {CANVAS_FILLS.filter((f) => f !== 'white').map((fill) => (
                  <button
                    key={fill}
                    type="button"
                    aria-label={t(`fills.${fill}`)}
                    title={t(`fills.${fill}`)}
                    onClick={() => setAll({ fill })}
                    className="size-5 rounded-full border border-black/10 transition-transform hover:scale-110"
                    style={{ background: FILL_HEX[fill] }}
                  />
                ))}
              </div>
            ) : null}
            {editable && inkable ? (
              <div className="flex items-center gap-1 px-1" role="group" aria-label={t('ink')}>
                {CANVAS_INKS.map((ink) => (
                  <button
                    key={ink}
                    type="button"
                    aria-label={t(`inks.${ink}`)}
                    title={t(`inks.${ink}`)}
                    aria-pressed={notes.every((n) => (n!.color ?? 'ink') === ink)}
                    onClick={() => setAll({ color: ink })}
                    className="size-5 rounded-full border border-black/10 transition-transform hover:scale-110 aria-pressed:ring-2 aria-pressed:ring-[var(--cv-accent,#2f6fdf)] aria-pressed:ring-offset-1"
                    style={{ backgroundColor: INK_CSS[ink] }}
                  />
                ))}
              </div>
            ) : null}
            {editable && lines ? (
              <>
                <Sep />
                <Button size="sm" variant="ghost" aria-pressed={dashed} className="aria-pressed:bg-muted" onClick={() => setAll({ dash: !dashed })}>
                  {t('dashed')}
                </Button>
              </>
            ) : null}
            {editable && sized ? (
              <>
                {fillable || inkable ? <Sep /> : null}
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button variant="ghost" size="sm" aria-label={t('size')}>{t('size')}<CaretDownIcon aria-hidden /></Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="center" className="min-w-36">
                    {(['s', 'm', 'l', 'xl', 'xxl'] as const).map((s) => (
                      <DropdownMenuItem key={s} onSelect={() => setAll({ size: s })}>{t(`sizes.${s}`)}</DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>
              </>
            ) : null}
            {editable && task ? (
              <>
                <Sep />
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button variant="ghost" size="sm">
                      <span aria-hidden className="size-2 rounded-full" style={{ background: STATUS_DOT[task.status ?? 'todo'] }} />
                      {t(`status.${task.status ?? 'todo'}`)}
                      <CaretDownIcon aria-hidden />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="center" className="min-w-40">
                    {TASK_STATUSES.map((s) => (
                      <DropdownMenuItem key={s} onSelect={() => onOps([{ op: 'task.status', id: selection[0]!, status: s }])}>
                        <span aria-hidden className="size-2 rounded-full" style={{ background: STATUS_DOT[s] }} />
                        {t(`status.${s}`)}
                      </DropdownMenuItem>
                    ))}
                    {task.owner ? (
                      <>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem onSelect={() => onOps([{ op: 'update', id: selection[0]!, set: { owner: null, lease_until: null, status: task.status === 'doing' ? 'todo' : task.status } }])}>
                          {t('release', { owner: task.owner })}
                        </DropdownMenuItem>
                      </>
                    ) : null}
                  </DropdownMenuContent>
                </DropdownMenu>
              </>
            ) : null}
            {board ? (
              <>
                {onDesign ? (
                  <Button size="sm" variant="ghost" onClick={() => onDesign(selection[0]!)}>
                    <PaintBrushIcon aria-hidden />
                    {t('editDesign')}
                  </Button>
                ) : null}
                <Hint label={t('interact')} side="top">
                  <Button size="icon-sm" variant="ghost" aria-label={t('interact')} onClick={() => onInteract(selection[0]!)}><CursorClickIcon aria-hidden /></Button>
                </Hint>
                <Hint label={t('openBoard')} side="top">
                  <Button size="icon-sm" variant="ghost" aria-label={t('openBoard')} asChild>
                    <a href={openUrl(selection[0]!)} target="_blank" rel="noopener noreferrer"><ArrowSquareOutIcon aria-hidden /></a>
                  </Button>
                </Hint>
              </>
            ) : null}
            {editable ? (
              <>
                {fillable || inkable || sized || task || board ? <Sep /> : null}
                <Hint label={t('duplicate')} side="top">
                  <Button size="icon-sm" variant="ghost" aria-label={t('duplicate')} onClick={onDuplicate}><CopyIcon aria-hidden /></Button>
                </Hint>
                <DropdownMenu>
                  <Hint label={t('more')} side="top">
                    <DropdownMenuTrigger asChild>
                      <Button size="icon-sm" variant="ghost" aria-label={t('more')}><StackIcon aria-hidden /></Button>
                    </DropdownMenuTrigger>
                  </Hint>
                  <DropdownMenuContent align="center" className="min-w-44">
                    <DropdownMenuItem onSelect={() => onOps([{ op: 'order', ids: selection, to: 'front' }])}>{t('front')}</DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => onOps([{ op: 'order', ids: selection, to: 'back' }])}>{t('back')}</DropdownMenuItem>
                    {selection.length > 1 ? (
                      <>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem onSelect={() => onOps([{ op: 'arrange', ids: selection, layout: 'row' }])}>{t('arrangeRow')}</DropdownMenuItem>
                        <DropdownMenuItem onSelect={() => onOps([{ op: 'arrange', ids: selection, layout: 'column' }])}>{t('arrangeColumn')}</DropdownMenuItem>
                        <DropdownMenuItem onSelect={() => onOps([{ op: 'arrange', ids: selection, layout: 'grid' }])}>{t('arrangeGrid')}</DropdownMenuItem>
                        <DropdownMenuItem onSelect={() => onOps([{ op: 'align', ids: selection, edge: 'left' }])}>{t('alignLeft')}</DropdownMenuItem>
                        <DropdownMenuItem onSelect={() => onOps([{ op: 'align', ids: selection, edge: 'top' }])}>{t('alignTop')}</DropdownMenuItem>
                      </>
                    ) : null}
                    <DropdownMenuSeparator />
                    <DropdownMenuItem onSelect={() => setAll({ locked: !locked })}>
                      {locked ? <LockSimpleOpenIcon aria-hidden /> : <LockSimpleIcon aria-hidden />}
                      {locked ? t('unlock') : t('lock')}
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
                <Hint label={t('delete')} side="top">
                  <Button size="icon-sm" variant="ghost" aria-label={t('delete')} disabled={!removable.length} onClick={() => onOps([{ op: 'remove', ids: removable }])}><TrashIcon aria-hidden /></Button>
                </Hint>
              </>
            ) : null}
            {onAsk ? (
              <>
                <Sep />
                <Hint label={t('ask')} side="top">
                  <Button size="icon-sm" variant="ghost" aria-label={t('ask')} onClick={() => setAsking(true)}><ChatTeardropTextIcon aria-hidden /></Button>
                </Hint>
              </>
            ) : null}
          </>
        )}
      </Bar>
    </div>
  );
}
