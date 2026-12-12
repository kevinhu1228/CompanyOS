'use client';

/**
 * The insert tools of the deck's bottom bar: Text, Image, Video ▾, Table, Shapes ▾, Chart ▾
 * and Comment. Also the two other ways in for files: drop on the stage and paste
 * (`useDeckFileDrop`, `useDeckImagePaste`). A new element lands on the slide on screen and is
 * selected; a text box opens for typing, a table in its first cell.
 *
 * Files: the bytes become an asset of the artifact (`deck-assets.ts`), saved before the deck
 * that points at it. Until then the editor shows the local copy. A narrow stage shows one
 * Insert menu instead of the row of tools.
 */

import { cn } from '@kortix/ui';
import { Button } from '@kortix/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@kortix/ui/dropdown-menu';
import Hint from '@kortix/ui/hint';
import { Input } from '@kortix/ui/input';
import { Popover, PopoverAnchor, PopoverContent } from '@kortix/ui/popover';
import { errorToast } from '@kortix/ui/toast';
import {
  ChartBarHorizontalIcon,
  ChartBarIcon,
  ChartDonutIcon,
  ChartLineIcon,
  ChartPieIcon,
  ChatTeardropTextIcon,
  ImageIcon,
  LinkSimpleIcon,
  PlusIcon,
  ShapesIcon,
  TableIcon,
  TextTIcon,
  UploadSimpleIcon,
  VideoCameraIcon,
  type Icon,
} from '@phosphor-icons/react';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';

import { useTranslations } from '@/i18n/use-translations';

import { ToolButton } from '../doc-chrome';
import { BAR_GLYPH } from '../floating-bar';
import {
  ACCEPT,
  assetPath,
  checkFile,
  fitSize,
  IMAGE_MAX_BYTES,
  placeBox,
  sanitizeSvg,
  sha8,
  VIDEO_MAX_BYTES,
  type AssetKind,
} from './deck-assets';
import { CHART_H, CHART_TYPES, CHART_W, renderChart, sampleChart, type ChartType } from './deck-chart';
import { useDeck, useDeckStore } from './deck-context';
import {
  boxStyle,
  centered,
  embedHtml,
  imageHtml,
  replaceImage,
  NEUTRAL_POSTER,
  parseVideoUrl,
  SHAPES,
  shapeHtml,
  TABLE_MAX,
  tableHtml,
  textBoxHtml,
  videoHtml,
  type ShapeKind,
} from './deck-insert';
import { assetPreview } from './deck-urls';
import { SLIDE_H, SLIDE_W } from './deck-view';

/** The editor's asset queue: an added asset is saved before the deck that points at it. */
export interface DeckAssets {
  /** Queue the bytes at `path`. False when the artifact has that path already. */
  add(path: string, bytes: Uint8Array): boolean;
  /** The saved or queued path of the bytes with this content hash (dedup), or null. */
  pathForHash(hash: string): string | null;
  /** Show `url` for `path` until the server copy is in; the editor revokes it when it closes. */
  preview(path: string, url: string): void;
}

export const DeckAssetsContext = createContext<DeckAssets | null>(null);

type Point = { x: number; y: number };

const MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  mp4: 'video/mp4',
  webm: 'video/webm',
};

/** An image's natural size (0 × 0 when it has none, an SVG without width and height). */
async function naturalSize(url: string): Promise<{ w: number; h: number }> {
  const img = new Image();
  img.src = url;
  try {
    await img.decode();
  } catch {
    return { w: 0, h: 0 };
  }
  return { w: img.naturalWidth, h: img.naturalHeight };
}

/** A still of the video (its first half second) as a JPEG, and the video's size. */
async function capturePoster(url: string): Promise<{ bytes: Uint8Array; w: number; h: number } | null> {
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';
  video.src = url;
  const once = (event: string) =>
    new Promise<boolean>((resolve) => {
      const timer = window.setTimeout(() => resolve(false), 8000);
      video.addEventListener(
        event,
        () => {
          window.clearTimeout(timer);
          resolve(true);
        },
        { once: true },
      );
      video.addEventListener('error', () => resolve(false), { once: true });
    });
  try {
    if (!(await once('loadeddata'))) return null;
    const w = video.videoWidth;
    const h = video.videoHeight;
    if (!w || !h) return null;
    video.currentTime = Math.min(0.5, (video.duration || 1) / 2);
    await once('seeked');
    const k = Math.min(1, 1280 / w);
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(w * k);
    canvas.height = Math.round(h * k);
    canvas.getContext('2d')?.drawImage(video, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.82));
    if (!blob) return null;
    return { bytes: new Uint8Array(await blob.arrayBuffer()), w, h };
  } catch {
    return null;
  } finally {
    video.removeAttribute('src');
    video.load();
  }
}

/** Show the stage's selection and keys after an insert that does not start editing. */
function focusStage() {
  requestAnimationFrame(() =>
    document.querySelector<HTMLElement>('[data-deck-stage]')?.focus({ preventScroll: true }),
  );
}

/** Insert actions bound to this editor's store, assets and strings. */
export function useDeckInsert() {
  const t = useTranslations('artifacts.deck.insert');
  const store = useDeckStore();
  const assets = useContext(DeckAssetsContext);

  const fileError = useCallback(
    (name: string, kind: AssetKind, reason: 'empty' | 'type' | 'size') => {
      if (reason === 'empty') errorToast(t('fileEmpty', { name }));
      else if (reason === 'size')
        errorToast(
          t('fileTooLarge', {
            name,
            max: Math.round((kind === 'image' ? IMAGE_MAX_BYTES : VIDEO_MAX_BYTES) / 1024 / 1024),
          }),
        );
      else errorToast(kind === 'image' ? t('fileNotImage', { name }) : t('fileNotVideo', { name }));
    },
    [t],
  );

  /**
   * Bytes → a queued asset with a local preview. The same bytes under any name reuse the first
   * path and its preview. `url` shows the bytes until `release()`. Null when the file is refused.
   */
  const stage = useCallback(
    async (file: File, kind: AssetKind) => {
      if (!assets) return null;
      const check = checkFile(file, kind);
      if (!check.ok) {
        fileError(file.name, kind, check.reason);
        return null;
      }
      let bytes = new Uint8Array(await file.arrayBuffer());
      if (check.ext === 'svg') {
        const clean = sanitizeSvg(new TextDecoder().decode(bytes));
        if (!clean) {
          errorToast(t('fileNotImage', { name: file.name }));
          return null;
        }
        bytes = new TextEncoder().encode(clean);
      }
      const hash = await sha8(bytes);
      const known = assets.pathForHash(hash);
      const shared = known ? assetPreview(known) : undefined;
      if (known && shared) return { path: known, url: shared, release: () => {} };
      const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: MIME[check.ext] }));
      if (known) {
        // On the server already: the local copy only measures it.
        return { path: known, url, release: () => URL.revokeObjectURL(url) };
      }
      const path = assetPath(hash, file.name, check.ext);
      assets.preview(path, url);
      assets.add(path, bytes);
      return { path, url, release: () => {} };
    },
    [assets, fileError, t],
  );

  const insertImage = useCallback(
    async (file: File, at?: Point) => {
      const asset = await stage(file, 'image');
      if (!asset) return;
      const size = fitSize(await naturalSize(asset.url));
      asset.release();
      const alt = file.name.replace(/\.[^.]*$/, '');
      if (store.getState().insertElements(imageHtml({ src: asset.path, box: placeBox(size, at), alt })).length)
        focusStage();
    },
    [stage, store],
  );

  /** Another picture in the box of image `id`: same box, the new file fitted inside it. */
  const replaceImageFile = useCallback(
    async (id: string, file: File) => {
      const asset = await stage(file, 'image');
      if (!asset) return;
      asset.release();
      const s = store.getState();
      if (!s.editable) return;
      if (s.applyElements(replaceImage(s.deck, id, asset.path, file.name.replace(/\.[^.]*$/, '')), [id]))
        focusStage();
    },
    [stage, store],
  );

  const insertVideo = useCallback(
    async (file: File, at?: Point) => {
      const asset = await stage(file, 'video');
      if (!asset || !assets) return;
      const still = await capturePoster(asset.url);
      asset.release();
      let poster: string | null = null;
      if (still) {
        const hash = await sha8(still.bytes);
        poster = assets.pathForHash(hash);
        if (!poster) {
          poster = assetPath(hash, `${file.name.replace(/\.[^.]*$/, '')}-poster`, 'jpg');
          assets.preview(poster, URL.createObjectURL(new Blob([still.bytes as BlobPart], { type: 'image/jpeg' })));
          assets.add(poster, still.bytes);
        }
      }
      const size = fitSize(still ? { w: still.w, h: still.h } : { w: 1280, h: 720 });
      if (store.getState().insertElements(videoHtml({ src: asset.path, poster, box: placeBox(size, at) })).length)
        focusStage();
    },
    [stage, assets, store],
  );

  /** Dropped or pasted files: images and videos, each a little below and right of the last. */
  const insertFiles = useCallback(
    async (files: File[], at?: Point) => {
      let i = 0;
      for (const file of files) {
        const shift = at ? { x: at.x + i * 24, y: at.y + i * 24 } : undefined;
        if (file.type.startsWith('video/') || /\.(mp4|webm)$/i.test(file.name)) await insertVideo(file, shift);
        else await insertImage(file, shift);
        i += 1;
      }
    },
    [insertImage, insertVideo],
  );

  return { insertImage, insertVideo, insertFiles, replaceImage: replaceImageFile, stageFile: stage };
}

/** Files dragged from the desktop onto the stage: inserted where they are dropped. */
export function useDeckFileDrop(box: RefObject<HTMLElement | null>, scale: number) {
  const editable = useDeck((s) => s.editable);
  const { insertFiles } = useDeckInsert();
  const [over, setOver] = useState(false);
  const hasFiles = (e: React.DragEvent) => e.dataTransfer.types.includes('Files');
  return {
    over,
    props: editable
      ? {
          onDragOver: (e: React.DragEvent) => {
            if (!hasFiles(e)) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = 'copy';
            if (!over) setOver(true);
          },
          onDragLeave: (e: React.DragEvent) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(false);
          },
          onDrop: (e: React.DragEvent) => {
            if (!hasFiles(e)) return;
            e.preventDefault();
            setOver(false);
            const r = box.current?.getBoundingClientRect();
            const at = r
              ? {
                  x: Math.max(0, Math.min(SLIDE_W, (e.clientX - r.left) / scale)),
                  y: Math.max(0, Math.min(SLIDE_H, (e.clientY - r.top) / scale)),
                }
              : undefined;
            void insertFiles([...e.dataTransfer.files], at);
          },
        }
      : {},
  };
}

/**
 * An image pasted while the deck has the keyboard (not a field, not text being edited):
 * inserted at the slide center. Copied slide elements keep their own paste.
 */
export function useDeckImagePaste(root: RefObject<HTMLElement | null>) {
  const editable = useDeck((s) => s.editable);
  const { insertFiles } = useDeckInsert();
  useEffect(() => {
    if (!editable) return;
    const onPaste = (e: ClipboardEvent) => {
      const active = document.activeElement;
      const editor = root.current?.closest('[data-testid="deck-editor"]');
      if (e.defaultPrevented || !editor || !active || !editor.contains(active)) return;
      if (active.closest('input, textarea, [contenteditable="true"]')) return;
      const data = e.clipboardData;
      if (!data || data.getData('text/html').includes('data-kortix-elements')) return;
      const files = [...data.files].filter((f) => f.type.startsWith('image/'));
      if (!files.length) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      void insertFiles(files);
    };
    document.addEventListener('paste', onPaste, true);
    return () => document.removeEventListener('paste', onPaste, true);
  }, [editable, insertFiles, root]);
}

// ---------------------------------------------------------------------------
// The bar

const keepFocus = (e: Event) => e.preventDefault();

function MenuTool({
  icon: Glyph,
  label,
  testId,
  children,
}: {
  icon: Icon;
  label: string;
  testId: string;
  children: ReactNode;
}) {
  return (
    <DropdownMenu modal={false}>
      <Hint label={label} side="top">
        <DropdownMenuTrigger asChild>
          <Button size="icon" variant="ghost" aria-label={label} data-testid={testId}>
            <Glyph aria-hidden className={BAR_GLYPH} />
          </Button>
        </DropdownMenuTrigger>
      </Hint>
      <DropdownMenuContent side="top" align="center" className="min-w-44" onCloseAutoFocus={keepFocus}>
        {children}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** A small picture of each shape for its menu row, in the text color. */
function ShapeGlyph({ kind }: { kind: ShapeKind }) {
  const common = { fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinejoin: 'round' as const };
  return (
    <svg aria-hidden viewBox="0 0 16 16" className="size-4">
      {kind === 'rect' ? <rect x="2" y="3.5" width="12" height="9" {...common} /> : null}
      {kind === 'rounded' ? <rect x="2" y="3.5" width="12" height="9" rx="2.5" {...common} /> : null}
      {kind === 'ellipse' ? <ellipse cx="8" cy="8" rx="6" ry="5" {...common} /> : null}
      {kind === 'triangle' ? <path d="M8 2.5 14 13H2Z" {...common} /> : null}
      {kind === 'star' ? (
        <path d="m8 2 1.8 3.9 4.2.5-3.1 2.9.8 4.2L8 11.4l-3.7 2.1.8-4.2L2 6.4l4.2-.5Z" {...common} />
      ) : null}
      {kind === 'line' ? <path d="M2 8h12" {...common} strokeLinecap="round" /> : null}
      {kind === 'arrow' ? <path d="M2 8h11M10 5l3 3-3 3" {...common} strokeLinecap="round" /> : null}
    </svg>
  );
}

const CHART_ICONS: Record<ChartType, Icon> = {
  bar: ChartBarHorizontalIcon,
  column: ChartBarIcon,
  line: ChartLineIcon,
  pie: ChartPieIcon,
  donut: ChartDonutIcon,
};

/** The table size picker: an 8 × 8 grid, hover or arrow keys to size, click or Enter to insert. */
function TablePicker({ onPick }: { onPick: (rows: number, cols: number) => void }) {
  const t = useTranslations('artifacts.deck.insert');
  const [size, setSize] = useState({ rows: 1, cols: 1 });
  const sizeId = useId();
  const label = t('tableSize', { rows: size.rows, cols: size.cols });
  return (
    <div className="flex flex-col items-center gap-2 p-1">
      <div
        role="group"
        tabIndex={0}
        aria-label={t('tablePicker')}
        aria-describedby={sizeId}
        data-testid="deck-table-picker"
        className="focus-visible:outline-ring grid gap-0.5 rounded-sm outline-none focus-visible:outline-2 focus-visible:outline-offset-2"
        style={{ gridTemplateColumns: `repeat(${TABLE_MAX}, 1fr)` }}
        onKeyDown={(e) => {
          const step: Record<string, [number, number]> = {
            ArrowRight: [0, 1],
            ArrowLeft: [0, -1],
            ArrowDown: [1, 0],
            ArrowUp: [-1, 0],
          };
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onPick(size.rows, size.cols);
            return;
          }
          const d = step[e.key];
          if (!d) return;
          e.preventDefault();
          setSize((s) => ({
            rows: Math.max(1, Math.min(TABLE_MAX, s.rows + d[0])),
            cols: Math.max(1, Math.min(TABLE_MAX, s.cols + d[1])),
          }));
        }}
      >
        {Array.from({ length: TABLE_MAX * TABLE_MAX }, (_, i) => {
          const r = Math.floor(i / TABLE_MAX) + 1;
          const c = (i % TABLE_MAX) + 1;
          const on = r <= size.rows && c <= size.cols;
          return (
            <span
              key={i}
              aria-hidden
              data-cell={`${r}x${c}`}
              onMouseEnter={() => setSize({ rows: r, cols: c })}
              onClick={() => onPick(r, c)}
              className={cn(
                'size-4 rounded-[3px] border transition-colors duration-75',
                on ? 'border-ring bg-ring/20' : 'border-border bg-background',
              )}
            />
          );
        })}
      </div>
      <span id={sizeId} className="text-muted-foreground text-xs tabular-nums" aria-live="polite">
        {label}
      </span>
    </div>
  );
}

/**
 * The insert tools of the bottom bar. `compact` (a narrow stage) puts them all in one Insert
 * menu. The video link field and the table picker open in one popover above the tools.
 */
export function DeckInsertTools({ compact = false }: { compact?: boolean }) {
  const t = useTranslations('artifacts.deck');
  const ti = useTranslations('artifacts.deck.insert');
  const store = useDeckStore();
  const commentMode = useDeck((s) => s.commentMode);
  const setCommentMode = useDeck((s) => s.setCommentMode);
  const { insertImage, insertVideo } = useDeckInsert();
  const imageInput = useRef<HTMLInputElement>(null);
  const videoInput = useRef<HTMLInputElement>(null);
  const anchor = useRef<HTMLSpanElement>(null);
  const [panel, setPanel] = useState<'embed' | 'table' | null>(null);
  const [embedUrl, setEmbedUrl] = useState('');
  const [embedError, setEmbedError] = useState(false);
  const [embedBusy, setEmbedBusy] = useState(false);

  const insert = useCallback(
    (html: string, edit?: 'all' | 'end') => {
      const ids = store.getState().insertElements(html, edit ? { edit } : {});
      if (ids.length && !edit) focusStage();
    },
    [store],
  );

  const chartNames = useMemo(
    () => ({ series: (n: number) => ti('chartSeries', { n }) }),
    [ti],
  );

  const embed = async () => {
    const parsed = parseVideoUrl(embedUrl);
    if (!parsed) {
      setEmbedError(true);
      return;
    }
    setEmbedBusy(true);
    let poster = parsed.poster;
    if (!poster) {
      try {
        const res = await fetch(
          `https://vimeo.com/api/oembed.json?url=${encodeURIComponent(parsed.page)}`,
          { signal: AbortSignal.timeout(5000) },
        );
        const body = (await res.json()) as { thumbnail_url?: unknown };
        if (typeof body.thumbnail_url === 'string' && body.thumbnail_url.startsWith('https://'))
          poster = body.thumbnail_url;
      } catch {
        // No thumbnail: the neutral poster below.
      }
    }
    setEmbedBusy(false);
    setPanel(null);
    setEmbedUrl('');
    insert(embedHtml(parsed, poster ?? NEUTRAL_POSTER, centered(1152, 648)));
  };

  const onFiles = (kind: AssetKind) => (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = [...(e.target.files ?? [])];
    e.target.value = '';
    void (async () => {
      for (const file of files) await (kind === 'image' ? insertImage(file) : insertVideo(file));
    })();
  };

  const text = () => insert(textBoxHtml(ti('textPlaceholder')), 'all');
  const comment = () => {
    setCommentMode(!commentMode);
    focusStage();
  };
  const togglePanel = (next: 'embed' | 'table') => setPanel((p) => (p === next ? null : next));
  const chart = (type: ChartType) =>
    insert(renderChart(sampleChart(type, chartNames), { style: boxStyle(centered(CHART_W, CHART_H)) }));
  const shapeItems = SHAPES.map((kind) => (
    <DropdownMenuItem key={kind} onSelect={() => insert(shapeHtml(kind))}>
      <ShapeGlyph kind={kind} /> {ti(`shape.${kind}`)}
    </DropdownMenuItem>
  ));
  const chartItems = CHART_TYPES.map((type) => {
    const Glyph = CHART_ICONS[type];
    return (
      <DropdownMenuItem key={type} onSelect={() => chart(type)}>
        <Glyph /> {ti(`chartType.${type}`)}
      </DropdownMenuItem>
    );
  });
  const videoItems = (
    <>
      <DropdownMenuItem onSelect={() => videoInput.current?.click()}>
        <UploadSimpleIcon /> {ti('videoUpload')}
      </DropdownMenuItem>
      <DropdownMenuItem onSelect={() => setPanel('embed')}>
        <LinkSimpleIcon /> {ti('videoEmbed')}
      </DropdownMenuItem>
    </>
  );

  const tools = compact ? (
    <MenuTool icon={PlusIcon} label={ti('menu')} testId="deck-insert-menu">
      <DropdownMenuItem onSelect={text}>
        <TextTIcon /> {t('insertText')}
      </DropdownMenuItem>
      <DropdownMenuItem onSelect={() => imageInput.current?.click()}>
        <ImageIcon /> {t('insertImage')}
      </DropdownMenuItem>
      {videoItems}
      <DropdownMenuItem onSelect={() => setPanel('table')}>
        <TableIcon /> {t('insertTable')}
      </DropdownMenuItem>
      <DropdownMenuSub>
        <DropdownMenuSubTrigger>
          <ShapesIcon /> {t('insertShape')}
        </DropdownMenuSubTrigger>
        <DropdownMenuSubContent className="min-w-44">{shapeItems}</DropdownMenuSubContent>
      </DropdownMenuSub>
      <DropdownMenuSub>
        <DropdownMenuSubTrigger>
          <ChartBarIcon /> {ti('chart')}
        </DropdownMenuSubTrigger>
        <DropdownMenuSubContent className="min-w-44">{chartItems}</DropdownMenuSubContent>
      </DropdownMenuSub>
      <DropdownMenuSeparator />
      <DropdownMenuItem onSelect={comment}>
        <ChatTeardropTextIcon /> {commentMode ? ti('commentActive') : t('comment')}
      </DropdownMenuItem>
    </MenuTool>
  ) : (
    <>
      <ToolButton icon={TextTIcon} label={t('insertText')} onClick={text} />
      <ToolButton icon={ImageIcon} label={t('insertImage')} onClick={() => imageInput.current?.click()} />
      <MenuTool icon={VideoCameraIcon} label={t('insertVideo')} testId="deck-insert-video">
        {videoItems}
      </MenuTool>
      <ToolButton
        icon={TableIcon}
        label={t('insertTable')}
        active={panel === 'table'}
        onClick={() => togglePanel('table')}
      />
      <MenuTool icon={ShapesIcon} label={t('insertShape')} testId="deck-insert-shape">
        {shapeItems}
      </MenuTool>
      <MenuTool icon={ChartBarIcon} label={ti('chart')} testId="deck-insert-chart">
        {chartItems}
      </MenuTool>
      <ToolButton
        icon={ChatTeardropTextIcon}
        label={commentMode ? ti('commentActive') : t('comment')}
        active={commentMode}
        onClick={comment}
      />
    </>
  );

  return (
    <Popover
      open={panel !== null}
      onOpenChange={(open) => {
        if (open) return;
        setPanel(null);
        setEmbedError(false);
      }}
    >
      <PopoverAnchor asChild>
        <span ref={anchor} className="inline-flex items-center gap-0.5">
          {tools}
        </span>
      </PopoverAnchor>
      <input
        ref={imageInput}
        type="file"
        accept={ACCEPT.image}
        multiple
        hidden
        data-testid={compact ? undefined : "deck-image-input"}
        onChange={onFiles('image')}
      />
      <input
        ref={videoInput}
        type="file"
        accept={ACCEPT.video}
        hidden
        data-testid={compact ? undefined : "deck-video-input"}
        onChange={onFiles('video')}
      />
      <PopoverContent
        side="top"
        align="center"
        className={panel === 'embed' ? 'w-80' : 'w-auto'}
        data-testid={panel === 'embed' ? 'deck-embed' : 'deck-table-popover'}
        onCloseAutoFocus={keepFocus}
        // A click on the tools themselves (the Table button toggling) is not a click outside.
        onInteractOutside={(e) => {
          if (anchor.current?.contains(e.target as Node)) e.preventDefault();
        }}
      >
        {panel === 'table' ? (
          <TablePicker
            onPick={(rows, cols) => {
              setPanel(null);
              insert(tableHtml(rows, cols), 'end');
            }}
          />
        ) : panel === 'embed' ? (
          <form
            className="flex flex-col gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              void embed();
            }}
          >
            <div className="flex items-center gap-2">
              <Input
                autoFocus
                value={embedUrl}
                aria-label={ti('embedLabel')}
                aria-invalid={embedError || undefined}
                placeholder={ti('embedPlaceholder')}
                onChange={(e) => {
                  setEmbedUrl(e.target.value);
                  setEmbedError(false);
                }}
              />
              <Button type="submit" size="xs" disabled={!embedUrl.trim() || embedBusy}>
                {ti('embedInsert')}
              </Button>
            </div>
            {embedError ? (
              <p role="alert" className="text-destructive text-xs">
                {ti('embedInvalid')}
              </p>
            ) : null}
          </form>
        ) : null}
      </PopoverContent>
    </Popover>
  );
}
