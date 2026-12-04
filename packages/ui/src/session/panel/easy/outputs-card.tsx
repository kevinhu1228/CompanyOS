'use client';

import { useTranslations } from '../../../i18n';
/**
 * `OutputsCard` — "what you got." Everything the agent produced that you can
 * actually open, which is not only files: ask for a landing page or a React app
 * and the deliverable is a server on a port, with nothing on disk to click. A
 * running app is an output in every sense the user cares about, so it sits in
 * this list beside the spreadsheets and the PDFs. Each row opens in the detail
 * layer (see `EasyPanel`'s `onOpenOutput`).
 *
 * Empty, it is a promise: soft placeholder art + one plain sentence, exactly
 * `PanelCard`'s contract — no technical detail until there is something to show.
 */

import { Button } from '../../../primitives/button';
import { FadedScrollArea } from '../../../primitives/faded-scroll-area';
import Hint from '../../../primitives/hint';
import Loading from '../../../primitives/loading';
import { readRuntimeFileWithRetry } from '../../../internal/files/runtime-file-read';
import { downloadFilesAsZip, readFileAsBlob } from '../../../internal/files/runtime-files';
import { getFileIcon } from '../../../files/project/components/file-icon';
import { ObjectUrlCache } from '../../../internal/lib/object-url-cache';
import { track } from '../../../lib/telemetry';
import { cn } from '../../../lib/utils';
import {
  AppWindowIcon as AppWindow,
  CaretDownIcon as ChevronDown,
  FileTextIcon as FileText,
  ImageIcon,
  PresentationIcon,
  VideoIcon,
} from '@phosphor-icons/react';
import { useEffect, useState } from 'react';
import type { OutputItem } from '../shared/derive-panels';
import { deliverableKindLabel, isScaffoldingOutput } from '../shared/output-priority';
import { groupOutputsByKind, outputKey } from './easy-panel-logic';
import { PANEL_ROW, PANEL_ROW_ICON, PanelCard } from './panel-card';
import { Download } from '../../../internal/icons/download';

const KIND_ICON = {
  file: FileText,
  image: ImageIcon,
  video: VideoIcon,
  presentation: PresentationIcon,
  app: AppWindow,
  artifact: FileText,
} as const;

/** `callID:path` → object URL, shared across rows and re-renders. Keyed by
 * call, not bare path: paths repeat across sessions (`output.png`), and callID
 * is unique per tool call, so one session can never be served another's bytes.
 * Not revoked on unmount: a session shows dozens of thumbs at ~28px, and
 * revoking there would refetch on every expand/collapse. BOUNDED, though —
 * "never revoke" and "never evict" were two decisions and only the first was
 * needed. A long session opens dozens of image-producing tool calls and every
 * blob behind these URLs stayed pinned for the tab's lifetime, because a
 * session page never unmounts a turn. Least-recently-USED, so re-expanding the
 * same output still never refetches. */
const thumbCache = new ObjectUrlCache(64);

/**
 * A 28×28 image thumbnail — the glyph is a promise ("this is an image"), the
 * real pixels are the proof. Starts as the kind glyph (nothing fetched yet)
 * and swaps to the actual bytes once loaded; stays the glyph on error rather
 * than showing a broken-image icon.
 */
function ImageThumb({ path, callID, name }: { path: string; callID: string; name: string }) {
  const cacheKey = `${callID}:${path}`;
  const [src, setSrc] = useState<string | null>(() => thumbCache.get(cacheKey) ?? null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (src || failed) return;
    let cancelled = false;
    const abortController = new AbortController();
    readRuntimeFileWithRetry(path, () => readFileAsBlob(path), undefined, abortController.signal)
      .then((blob) => {
        if (cancelled) return;
        const url = URL.createObjectURL(blob);
        thumbCache.set(cacheKey, url);
        setSrc(url);
      })
      .catch(() => !cancelled && setFailed(true));
    return () => {
      cancelled = true;
      abortController.abort();
    };
  }, [path, cacheKey, src, failed]);

  if (!src || failed) {
    // `size-4`, like every other leading glyph in this list — the fallback
    // stands where the thumbnail will, so it must not be a smaller mark.
    const Ico = KIND_ICON.image;
    return <Ico />;
  }
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={src}
      alt={name}
      className="outline-foreground/10 size-5 rounded-xs object-cover outline outline-1 -outline-offset-1"
    />
  );
}

/**
 * A file gets its real per-extension glyph, the same one the files explorer
 * uses, in meta ink. An image with a path shows its real pixels instead: the
 * glyph says "picture", the thumbnail shows which one.
 */
function OutputIcon({ output }: { output: OutputItem }) {
  if (output.kind === 'image' && output.path) {
    return <ImageThumb path={output.path} callID={output.callID} name={output.name} />;
  }
  if (output.kind === 'file') return getFileIcon(output.name, { variant: 'monochrome' });
  const Ico = KIND_ICON[output.kind];
  return <Ico />;
}

/** An output leads somewhere only if there's something to open: a file has a
 *  path, a running app has a URL. Media the agent generated may have neither. */
function isOpenable(output: OutputItem): boolean {
  return Boolean(output.path || output.url);
}

/**
 * The outputs, as tappable rows. Shared: the Outputs card uses it, and so does a
 * Progress step that touched more than one file — a "Wrote 3 files" step and the
 * Outputs card are showing the same kind of thing, so they should look like the
 * same kind of thing.
 */
/**
 * How many rows before the rest folds away. The list arrives sorted by what a
 * person came for (see `sortOutputs`), so the fold only ever hides the tail —
 * overflow deliverables, then scaffolding — never the top of the list. A
 * run touching 200 files would otherwise turn this card into the whole panel.
 */
const VISIBLE_LIMIT = 8;

/** One tappable row — split out of `OutputRows` so the grouped and flat
 *  branches render the identical row markup instead of two copies drifting
 *  apart. */
function OutputRow({
  output,
  onOpenOutput,
}: {
  output: OutputItem;
  onOpenOutput: (output: OutputItem) => void;
}) {
  const t = useTranslations('sessionUi.panel');
  return (
    <li className="flex">
      <button
        type="button"
        disabled={!isOpenable(output)}
        onClick={() => isOpenable(output) && onOpenOutput(output)}
        title={`${output.title ?? output.name} · ${deliverableKindLabel(output)}`}
        className={PANEL_ROW}
      >
        <span className={PANEL_ROW_ICON}>
          <OutputIcon output={output} />
        </span>
        <span className="text-foreground min-w-0 flex-1 truncate">{output.title ?? output.name}</span>
        {output.fresh === 'new' && (
          <span className="text-muted-foreground shrink-0 text-xs">{t('outputNew')}</span>
        )}
        {output.fresh === 'updated' && (
          <span className="text-muted-foreground shrink-0 text-xs">{t('outputUpdated')}</span>
        )}
      </button>
    </li>
  );
}

export function OutputRows({
  outputs,
  onOpenOutput,
  initialShowAll,
}: {
  outputs: OutputItem[];
  /** Only called for outputs that are actually openable — see `isOpenable`. */
  onOpenOutput: (output: OutputItem) => void;
  /**
   * Seeds the fold's open/closed state — the same "start already resolved"
   * trick `PanelCard`'s `defaultExpanded` uses, here so the grouped expanded
   * view is reachable from a static render. Real callers never pass this:
   * `apps/web`'s `bun test` runs with no jsdom/`@testing-library/react`
   * harness, so there is no click to
   * simulate on the "N more files" row — a test that wants the expanded,
   * grouped list has to seed it instead.
   */
  initialShowAll?: boolean;
}) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const [showAll, setShowAll] = useState(initialShowAll ?? false);
  // Scaffolding (data/config/source) never occupies a visible row while a
  // real deliverable exists — it lives behind the fold with the overflow.
  const deliverables = outputs.filter((o) => !isScaffoldingOutput(o));
  const base = deliverables.length > 0 ? deliverables : outputs;
  const visible = showAll ? outputs : base.slice(0, VISIBLE_LIMIT);
  const visibleSet = new Set(visible);
  const hiddenRows = outputs.filter((o) => !visibleSet.has(o));
  const hidden = hiddenRows.length;
  const hiddenNoun = `${hiddenRows.every((o) => o.kind === 'file') ? 'file' : 'item'}${hidden === 1 ? '' : 's'}`;
  // Grouping only ever organizes the expanded long list (see
  // `groupOutputsByKind`'s own doc comment) — the collapsed, pre-fold slice
  // stays a flat list, so this is `null` whenever `showAll` is false.
  const groups = showAll ? groupOutputsByKind(visible) : null;

  return (
    <FadedScrollArea
      fadeColor="from-pane"
      rootClassName="h-auto min-h-0 flex-1"
      className="overscroll-contain"
    >
      {groups ? (
        <div className="flex flex-col gap-0">
          {groups.map((group, i) => (
            <div key={group.kind}>
              <p
                className={cn(
                  'text-muted-foreground px-3 pb-1 text-xs',
                  i > 0 && 'pt-3',
                )}
              >
                {group.label}
              </p>
              <ul className="flex flex-col gap-0">
                {group.items.map((o) => (
                  <OutputRow key={outputKey(o)} output={o} onOpenOutput={onOpenOutput} />
                ))}
              </ul>
            </div>
          ))}
        </div>
      ) : (
        <ul className="flex flex-col gap-0">
          {visible.map((o) => (
            <OutputRow key={outputKey(o)} output={o} onOpenOutput={onOpenOutput} />
          ))}
        </ul>
      )}

      {hidden > 0 && !showAll && (
        <div className="flex">
        <button
          type="button"
          onClick={() => setShowAll(true)}
          className={cn(PANEL_ROW, 'text-muted-foreground hover:text-foreground cursor-pointer')}
        >
          <span className={PANEL_ROW_ICON}>
            <ChevronDown className="size-3.5!" />
          </span>
          {/* Say what they are, not just how many — "8 more" is a mystery box;
              "8 more files" is a decision the user can make without clicking.
              The noun follows the hidden rows: an all-file fold keeps "files",
              a mixed one (video, deck, app) says "items". */}
          {/* `tabular-nums`: the count climbs while a run streams outputs in,
              and proportional digits shift the whole label sideways each time
              it crosses a width boundary (9 → 10 → 100). */}
          <span className="truncate tabular-nums">
            {hidden} {tI18nComplete.raw('text187897ce0afc')} {hiddenNoun}
          </span>
        </button>
        </div>
      )}
    </FadedScrollArea>
  );
}

/**
 * The card header's "download all" affordance (W15). Only worth offering once
 * there's more than one file to bundle — for a single file, opening its row
 * lands in the detail layer, whose own toolbar carries a `DownloadButton`.
 * Same fetch-then-act shape as that button: a spinner while the sandbox reads
 * bytes, and the browser's own failure reporting on error (no toast to wire).
 */
function DownloadAllAction({ outputs }: { outputs: OutputItem[] }) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const [busy, setBusy] = useState(false);
  const files = outputs.filter((o): o is OutputItem & { path: string } => Boolean(o.path));
  if (files.length < 2) return null;

  const handleDownload = async () => {
    if (busy) return;
    setBusy(true);
    try {
      // Zip named literally 'outputs' — the session title isn't part of this
      // card's props, and threading it in just for a filename isn't worth the
      // added surface. See the commit message for the same note.
      await downloadFilesAsZip(
        files.map((f) => ({ path: f.path, name: f.name })),
        'outputs',
      );
      track('deliverable_downloaded', { scope: 'all', count: files.length });
    } catch {
      // The browser reports its own failure; the control just needs to recover.
    } finally {
      setBusy(false);
    }
  };

  return (
    <Hint label={tI18nComplete.raw('textf7917eced9c2')} side="bottom">
      <Button
        variant="ghost"
        size="icon"
        onClick={() => void handleDownload()}
        disabled={busy}
        aria-label={tI18nComplete.raw('textf7917eced9c2')}
        aria-busy={busy}
        className="size-7 active:scale-[0.96] disabled:opacity-100"
      >
        {busy ? (
          <Loading className="text-muted-foreground size-3.5 motion-reduce:animate-none" />
        ) : (
          <Download className="size-3.5" />
        )}
      </Button>
    </Hint>
  );
}

export function OutputsCard({
  outputs,
  onOpenOutput,
  fill = true,
}: {
  outputs: OutputItem[];
  fill?: boolean;
  onOpenOutput: (output: OutputItem) => void;
}) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  if (outputs.length === 0) return null;
  return (
    <PanelCard
      title={tI18nComplete.raw('texte7ce99764a2d')}
      isEmpty={false}
      contentClassName={cn('flex min-h-0 flex-col pb-2', !fill && 'max-h-40 overflow-y-auto')}
      fill={fill}
      headerAction={<DownloadAllAction outputs={outputs} />}
    >
      <OutputRows outputs={outputs} onOpenOutput={onOpenOutput} />
    </PanelCard>
  );
}

