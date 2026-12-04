'use client';

import { ApiError, type Bot, type ProjectMemoryPageSummary } from '@kortix/sdk';
import { useAddBotMemoryNote, useProjectMemoryPage, useWorkspaceMemoryLayer, useWorkspaceMemoryPages } from '@kortix/sdk/react';
import { BrainIcon, CaretRightIcon } from '@phosphor-icons/react';
import { useCallback, useEffect, useId, useMemo, useState } from 'react';

import { useLocale, useTranslations } from '../../i18n';
import { relativeTime } from '../../internal/lib/relative-time';
import { Button } from '../../primitives/button';
import { EmptyArt } from '../../primitives/empty-art';
import { EmptyState } from '../../primitives/empty-state';
import { ErrorState } from '../../primitives/error-state';
import Loading from '../../primitives/loading';
import { SplitSheet, SplitSheetMain } from '../../primitives/split-sheet';
import { Tabs, TabsList, TabsTrigger } from '../../primitives/tabs';
import { Textarea } from '../../primitives/textarea';
import { successToast } from '../../primitives/toast';
import { MemoryHistory } from '../memory/memory-history';
import { sortMemoryPages } from '../memory/memory-page-list';
import { MemoryReader } from '../memory/memory-reader';
import { BOT_SETTINGS_CARD } from './bot-settings-section';

/** `shared`: everyone who uses the Bot reads it, people who configure it write it. `mine`: the viewer's own. */
export type BotMemoryScope = 'shared' | 'mine';

/**
 * The memory layer key of one of a Bot's two memories, for the memory hooks
 * and `RememberPopover`; null when the API did not send keys (an older API).
 */
export function botMemoryLayerKey(bot: Pick<Bot, 'memory_layer_keys'>, scope: BotMemoryScope): string | null {
  const keys = bot.memory_layer_keys as Bot['memory_layer_keys'] | undefined;
  return (scope === 'shared' ? keys?.bot : keys?.mine) ?? null;
}

/** The API's cap on a note (`MEMORY_LIMITS.note_chars`). */
const NOTE_MAX = 1000;

type Failure = 'secret' | 'readOnly' | 'forbidden' | 'failed';
const FAILURE_BY_CODE: Record<string, Failure> = { secret_detected: 'secret', layer_read_only: 'readOnly', forbidden: 'forbidden' };

type HistoryState = { versionId: string | null; mode: 'sheet' | 'preview' | 'closed' };

/**
 * The Memory pane of the Bot settings. A switch between "Shared" (what the
 * Bot knows for everyone who uses it) and "Only you" (what it keeps about the
 * viewer), one line on who reads that memory, a box to remember one sentence
 * (for a viewer who can write), then the pages as one card of rows: title,
 * the page's opening, and when it changed. A row opens the page in the pane,
 * with a way back to the list.
 */
export function BotSettingsMemory({ projectId, bot }: { projectId: string; bot: Bot }) {
  const t = useTranslations('botPage.settings');
  const [scope, setScope] = useState<BotMemoryScope>('shared');
  // The page open in the pane, per layer: a switch of scope goes back to that layer's list.
  const [open, setOpen] = useState<{ layerKey: string; pageId: string } | null>(null);
  const layerKey = botMemoryLayerKey(bot, scope);
  const openPageId = open && open.layerKey === layerKey ? open.pageId : null;
  const closePage = useCallback(() => setOpen(null), []);

  if (layerKey && openPageId) {
    return <OpenMemoryPage key={openPageId} projectId={projectId} layerKey={layerKey} pageId={openPageId} onClose={closePage} />;
  }
  return (
    <div className="space-y-4 px-8 pb-10">
      <div className="space-y-2">
        <Tabs value={scope} onValueChange={(next) => setScope(next as BotMemoryScope)}>
          <TabsList size="sm">
            <TabsTrigger value="shared">
              {t('memoryShared')}
            </TabsTrigger>
            <TabsTrigger value="mine">
              {t('memoryMine')}
            </TabsTrigger>
          </TabsList>
        </Tabs>
        <p className="text-muted-foreground text-xs text-pretty">
          {scope === 'shared' ? t('memorySharedHint', { name: bot.name }) : t('memoryMineHint', { name: bot.name })}
        </p>
      </div>
      {layerKey ? (
        <MemoryLayer
          key={layerKey}
          projectId={projectId}
          bot={bot}
          scope={scope}
          layerKey={layerKey}
          onOpen={(pageId) => setOpen({ layerKey, pageId })}
        />
      ) : null}
    </div>
  );
}

function MemoryLayer({
  projectId,
  bot,
  scope,
  layerKey,
  onOpen,
}: {
  projectId: string;
  bot: Bot;
  scope: BotMemoryScope;
  layerKey: string;
  onOpen: (pageId: string) => void;
}) {
  const t = useTranslations('botPage.settings');
  const tModal = useTranslations('botPage.modal');
  const tPage = useTranslations('botPage');
  const layer = useWorkspaceMemoryLayer(projectId, layerKey);
  const pages = useWorkspaceMemoryPages(projectId, layerKey);
  const sorted = useMemo(() => sortMemoryPages(pages.data ?? []), [pages.data]);

  if ((layer.isError && !layer.data) || (pages.isError && !pages.data)) {
    return (
      <ErrorState
        size="sm"
        className="py-12"
        title={t('memoryLoadFailed')}
        action={
          <Button variant="outline" size="sm" onClick={() => void Promise.all([layer.refetch(), pages.refetch()])}>
            {tPage('tryAgain')}
          </Button>
        }
      />
    );
  }
  if (!layer.data || !pages.data) {
    return (
      <div aria-busy className="flex justify-center py-12">
        <Loading className="size-5" />
      </div>
    );
  }
  const canWrite = layer.data.can_write && !layer.data.read_only;
  return (
    <div className="space-y-4">
      {canWrite ? <NoteComposer projectId={projectId} bot={bot} scope={scope} /> : null}
      {sorted.length === 0 ? (
        <div className={BOT_SETTINGS_CARD}>
          <EmptyState
            size="sm"
            className="py-10"
            media={<EmptyArt icon={BrainIcon} />}
            title={tModal('memoryEmptyTitle')}
            description={
              scope === 'shared' ? tModal('memoryEmptyShared', { name: bot.name }) : tModal('memoryEmptyMine', { name: bot.name })
            }
          />
        </div>
      ) : (
        <ul className={BOT_SETTINGS_CARD} aria-label={tModal('memoryPages')}>
          {sorted.map((page) => (
            <MemoryPageRow key={page.page_id} page={page} onOpen={() => onOpen(page.page_id)} />
          ))}
        </ul>
      )}
    </div>
  );
}

/** One page: its title and when it changed on the first line, its opening in one muted line under it. */
function MemoryPageRow({ page, onOpen }: { page: ProjectMemoryPageSummary; onOpen: () => void }) {
  const tModal = useTranslations('botPage.modal');
  const locale = useLocale();
  const line = (page.summary || page.excerpt).trim();
  return (
    <li>
      <button
        type="button"
        onClick={onOpen}
        className="hover:bg-hover focus-visible:ring-ring duration-fast flex w-full items-center gap-3 px-4 py-3 text-left transition-colors outline-none first:rounded-t-md last:rounded-b-md focus-visible:ring-2 focus-visible:ring-inset"
      >
        <span className="min-w-0 flex-1">
          <span className="flex items-baseline gap-3">
            <span className="text-foreground min-w-0 flex-1 truncate text-sm leading-tight">{page.title}</span>
            <span className="text-muted-foreground shrink-0 text-xs leading-tight tabular-nums">
              {tModal('memoryUpdated', { time: relativeTime(page.updated_at, locale) })}
            </span>
          </span>
          {line ? <span className="text-muted-foreground mt-1 block truncate text-xs leading-tight">{line}</span> : null}
        </span>
        <CaretRightIcon aria-hidden className="text-muted-foreground size-3.5 shrink-0" />
      </button>
    </li>
  );
}

/**
 * One page, open in the pane: the memory reader (read, edit in place, delete)
 * with its History in a sheet beside it, as the channel memory view draws it.
 * The reader's "All pages" goes back to the list.
 */
function OpenMemoryPage({
  projectId,
  layerKey,
  pageId,
  onClose,
}: {
  projectId: string;
  layerKey: string;
  pageId: string;
  onClose: () => void;
}) {
  const list = useWorkspaceMemoryPages(projectId, layerKey);
  const pages = useMemo(() => sortMemoryPages(list.data ?? []), [list.data]);
  const [currentId, setCurrentId] = useState(pageId);
  const summary = pages.find((entry) => entry.page_id === currentId);
  const page = useProjectMemoryPage(projectId, summary?.page_id);
  const [editing, setEditing] = useState(false);
  const [editorRun, setEditorRun] = useState(0);
  const [history, setHistory] = useState<HistoryState | null>(null);

  // The page left the list (deleted elsewhere): back to the list.
  const gone = !!list.data && !summary;
  useEffect(() => {
    if (gone) onClose();
  }, [gone, onClose]);

  if (!summary) {
    return (
      <div aria-busy className="flex justify-center py-12">
        <Loading className="size-5" />
      </div>
    );
  }
  const select = (next: string) => {
    setEditing(false);
    setHistory(null);
    setCurrentId(next);
  };
  return (
    <SplitSheet
      size="lg"
      open={history?.mode === 'sheet' && !!page.data}
      onOpenChange={(next) => !next && setHistory(null)}
      className="flex min-h-0 min-w-0 flex-1"
    >
      <SplitSheetMain className="flex flex-col">
        <MemoryReader
          projectId={projectId}
          summary={summary}
          page={page.data?.page_id === summary.page_id ? page.data : undefined}
          pageError={page.isError}
          pages={pages}
          editing={editing && !!page.data}
          editorRun={editorRun}
          onRetry={() => void page.refetch()}
          onSelectPage={select}
          onBack={onClose}
          onEdit={() => setEditing(true)}
          onHistory={() => setHistory((current) => ({ versionId: current?.versionId ?? null, mode: 'sheet' }))}
          onEditDone={() => setEditing(false)}
          onReload={() => void page.refetch().then(() => setEditorRun((run) => run + 1))}
          onRemoved={onClose}
          previewId={history && history.mode !== 'closed' ? history.versionId : null}
          previewFocus={history?.mode === 'preview'}
          onPreviewEnd={() =>
            setHistory((current) =>
              current?.mode === 'preview' ? { ...current, mode: 'closed' } : current && { versionId: null, mode: 'sheet' },
            )
          }
        />
      </SplitSheetMain>
      {history?.mode === 'sheet' && page.data ? (
        <MemoryHistory
          projectId={projectId}
          page={page.data}
          previewId={history.versionId}
          onPreview={(versionId, covered) => setHistory({ versionId, mode: covered && versionId ? 'preview' : 'sheet' })}
          onRestored={() => setHistory({ versionId: null, mode: 'sheet' })}
        />
      ) : null}
    </SplitSheet>
  );
}

/** One sentence for the Bot's memory, in the prompt input's shape. Enter saves; Shift+Enter starts a new line. */
function NoteComposer({ projectId, bot, scope }: { projectId: string; bot: Bot; scope: BotMemoryScope }) {
  const t = useTranslations('botPage.settings');
  const hintId = useId();
  const add = useAddBotMemoryNote(projectId, bot);
  const [text, setText] = useState('');
  const [failure, setFailure] = useState<Failure | null>(null);

  const save = () => {
    const note = text.trim();
    if (!note || add.isPending) return;
    // `mutateAsync`: the first note turns the empty state into the page list, and
    // TanStack drops the call-time callbacks of a caller that re-rendered away.
    add.mutateAsync({ scope: scope === 'shared' ? 'bot' : 'mine', text: note }).then(
      () => {
        setText('');
        successToast(t('memorySaved'));
      },
      (err) => setFailure((err instanceof ApiError && err.code && FAILURE_BY_CODE[err.code]) || 'failed'),
    );
  };

  return (
    <form
      className="bg-popover has-[:focus-visible]:border-ring duration-fast rounded-md border transition-colors"
      onSubmit={(event) => {
        event.preventDefault();
        save();
      }}
    >
      <Textarea
        value={text}
        maxLength={NOTE_MAX}
        minHeight={56}
        maxHeight={200}
        aria-label={t('memoryNoteLabel')}
        aria-invalid={failure ? true : undefined}
        aria-describedby={failure ? hintId : undefined}
        placeholder={t('memoryNotePlaceholder', { name: bot.name })}
        className="rounded-none border-0 bg-transparent px-3 pt-3 font-normal shadow-none focus:ring-0 focus-visible:ring-0"
        onChange={(event) => {
          setText(event.target.value);
          setFailure(null);
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault();
            save();
          }
        }}
      />
      <div className="flex items-center justify-between gap-3 px-3 pb-2.5">
        <p id={hintId} role={failure ? 'alert' : undefined} className="text-destructive min-w-0 text-xs">
          {failure ? t(`memoryFailure.${failure}`) : null}
        </p>
        <Button type="submit" size="sm" disabled={!text.trim() || add.isPending} aria-busy={add.isPending || undefined}>
          {t('memoryRemember')}
        </Button>
      </div>
    </form>
  );
}
