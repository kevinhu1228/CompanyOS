'use client';

import type { Bot, BotTask } from '@kortix/sdk';
import { useBots, useBotTasks, useFeatureFlag, usePrefetchBotTask, useUpdateBotTask } from '@kortix/sdk/react';
import { CaretDownIcon } from '@phosphor-icons/react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';

import { useTranslations } from '../../../i18n';
import { cn } from '../../../lib/utils';
import { hasOpenFloatingLayer } from '../../../lib/z-stack';
import { Button } from '../../../primitives/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from '../../../primitives/dropdown-menu';
import { EmptyState } from '../../../primitives/empty-state';
import { ErrorState } from '../../../primitives/error-state';
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from '../../../primitives/resizable';
import { Tabs, TabsList, TabsTrigger } from '../../../primitives/tabs';
import { errorToast, infoToast } from '../../../primitives/toast';
import { useUiParams, useUiPathname, useUiSearchParams, useUiShallowNavigate } from '../../../providers/ui-provider';
import { isMyKortixBot } from '../../../lib/bot-identity';
import { BotMarkTile } from '../../../internal/components/bot-mark';
import {
  groupTasks,
  nextAfterRemoval,
  pagerOf,
  readTasksUrl,
  scheduledTasks,
  stepTask,
  taskKeyAction,
  tasksUrl,
  visibleTasks,
  walkableIds,
  type TaskGroup,
  type TaskGroupId,
  type TasksTab,
} from './task-model';
import { TaskDetail, TaskDetailSkeleton } from './task-detail';
import { TaskQuickAdd } from './task-quick-add';
import { LEAD, TaskRow, TaskRowSkeleton } from './task-row';

/** The split layout from this container width (the `lg` breakpoint, measured on the view, not the window). */
const SPLIT_FROM_PX = 1024;
/** Rows a loading list draws. */
const SKELETON_ROWS = 4;

type BotFace = Pick<Bot, 'bot_id' | 'name' | 'color' | 'builtin'>;

export interface TasksViewProps {
  /** The workspace. Absent: the route's `[id]` (the Bot panel mounts the view inside its route). */
  projectId?: string;
  /**
   * `split`: list and detail side by side (the page at `lg` and wider).
   * `stack`: the list fills the pane and a task replaces it (below `lg`, and
   * in a Bot's panel). `auto` (default): split from 1024px of the view's own width.
   */
  layout?: 'auto' | 'split' | 'stack';
  /** `botId`: one Bot's tasks (its panel): no Bot filter, no Bot chip, no Bot mark on the rows. */
  scope?: { botId?: string | null };
}

/**
 * The Tasks view (flag `kortix_bot`): the caller's tasks with their Bots.
 * One component, two layouts (`layout`). The URL holds the state: `?task`
 * (the open task), `?view=scheduled|done` and `?bot` (page only), so Back
 * and Forward walk the selection and every state is a link.
 *
 * The list: the All and Scheduled tabs, the Bot filter (page, 2+ Bots), the
 * quick-add field, then the groups (Needs you, Failed, Ready for review,
 * Working, Scheduled; Done folded). The keyboard: `c` adds, j/k or ↓/↑ move,
 * ⏎ opens, ⌘⏎ marks as done, Esc goes back.
 */
export function TasksView({ projectId: projectIdProp, layout = 'auto', scope }: TasksViewProps) {
  const params = useUiParams<{ id?: string }>();
  const projectId = projectIdProp ?? params.id ?? '';
  const t = useTranslations('botTasks');
  const remindersOn = useFeatureFlag(projectId, 'reminders').enabled;
  const pathname = useUiPathname();
  const search = useUiSearchParams();
  const navigate = useUiShallowNavigate();
  const url = readTasksUrl(search);
  const scoped = scope?.botId ?? null;
  const botFilter = scoped ?? url.botId;
  const tab: TasksTab = url.tab === 'scheduled' && remindersOn ? 'scheduled' : 'all';
  const base = `${pathname}${search.toString() ? `?${search.toString()}` : ''}`;
  const hrefOf = useCallback((state: Partial<typeof url>) => tasksUrl(base, { ...url, ...state }), [base, url]);

  // Width decides the layout in `auto`: the view's own box, so the page and a wide panel agree.
  const root = useRef<HTMLDivElement | null>(null);
  const [wide, setWide] = useState(layout === 'split');
  useLayoutEffect(() => {
    if (layout !== 'auto' || !root.current) return;
    const node = root.current;
    const measure = () => setWide(node.getBoundingClientRect().width >= SPLIT_FROM_PX);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [layout]);
  const shape: 'split' | 'stack' = layout === 'auto' ? (wide ? 'split' : 'stack') : layout;

  // Reads: the open list (the sidebar counts read the same entry), Done for its folded group, Scheduled on its tab.
  const open = useBotTasks(projectId, { view: 'open', botId: botFilter });
  const done = useBotTasks(projectId, { view: 'done', botId: botFilter, enabled: tab === 'all' });
  const scheduled = useBotTasks(projectId, { view: 'scheduled', botId: botFilter, enabled: tab === 'scheduled' });
  const bots = useBots(projectId);
  const prefetch = usePrefetchBotTask(projectId);
  const update = useUpdateBotTask(projectId);

  const usable: BotFace[] = useMemo(() => (bots.data ?? []).filter((bot) => !bot.archived_at), [bots.data]);
  const botOf = useMemo(() => new Map(usable.map((bot) => [bot.bot_id, bot] as const)), [usable]);
  const myKortix = usable.find((bot) => isMyKortixBot(bot))?.bot_id ?? usable[0]?.bot_id ?? null;
  const [addBot, setAddBot] = useState<string | null>(null);
  const addBotId = scoped ?? addBot ?? botFilter ?? myKortix;

  const [folded, setFolded] = useState<ReadonlySet<TaskGroupId>>(() => (url.doneOpen ? new Set() : new Set(['done'])));
  const groups: TaskGroup[] = useMemo(() => {
    if (tab === 'scheduled') {
      const rows = scheduledTasks(scheduled.data?.tasks ?? []);
      return rows.length ? [{ id: 'scheduled', tasks: rows }] : [];
    }
    return groupTasks([...(open.data?.tasks ?? []), ...(done.data?.tasks ?? [])]);
  }, [tab, open.data, done.data, scheduled.data]);
  const visible = useMemo(() => visibleTasks(groups, folded), [groups, folded]);
  // The pager and j/k walk the tasks; a chat reminder row opens no task.
  const ids = useMemo(() => walkableIds(visible), [visible]);
  const active = tab === 'scheduled' ? scheduled : open;
  const loading = !active.data && active.isLoading;
  const failed = !active.data && active.isError;

  // With no `?task`, the split layout opens the first row; the stack layout shows the list.
  const selected = url.taskId ?? (shape === 'split' ? (visible.find((task) => task.kind === 'task')?.task_id ?? null) : null);
  const selectedRow = visible.find((task) => task.task_id === selected) ?? groups.flatMap((group) => group.tasks).find((task) => task.task_id === selected);
  // Rows name their Bot, and the filter shows, once the person's tasks span two Bots.
  const taskBots = useMemo(
    () => new Set([...(open.data?.tasks ?? []), ...(done.data?.tasks ?? []), ...(scheduled.data?.tasks ?? [])].map((task) => task.bot_id)),
    [open.data, done.data, scheduled.data],
  );
  const showBot = !scoped && taskBots.size > 1;
  const now = useNow();
  const crossBot = (task: Pick<BotTask, 'bot_id'>) => (showBot ? (botOf.get(task.bot_id) ?? null) : null);

  const select = useCallback((taskId: string | null, replace = false) => navigate(hrefOf({ taskId }), { replace }), [navigate, hrefOf]);
  const toggleGroup = (id: TaskGroupId) => {
    setFolded((set) => {
      const next = new Set(set);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const retry = useRef<{ done: (task: BotTask) => void; archive: (task: BotTask) => void }>({ done: () => {}, archive: () => {} });
  const markDone = useCallback(
    (task: BotTask) => {
      const after = task.task_id === selected ? nextAfterRemoval(ids, task.task_id) : undefined;
      update.mutate(
        { taskId: task.task_id, input: { state: 'done' } },
        {
          onSuccess: () =>
            infoToast(t('toast.done'), {
              description: task.title,
              actions: [{ label: t('toast.undo'), onClick: () => update.mutate({ taskId: task.task_id, input: { state: 'started' } }) }],
            }),
          onError: () => errorToast(t('toast.doneFailed'), { description: task.title, actions: [{ label: t('toast.retry'), onClick: () => retry.current.done(task) }] }),
        },
      );
      if (after !== undefined) select(after, true);
    },
    [update, selected, ids, select, t],
  );
  const archive = useCallback(
    (task: BotTask) => {
      const after = task.task_id === selected ? nextAfterRemoval(ids, task.task_id) : undefined;
      update.mutate(
        { taskId: task.task_id, input: { state: 'archived' } },
        {
          onSuccess: () => infoToast(t('toast.archived'), { description: task.title, actions: [{ label: t('toast.undo'), onClick: () => update.mutate({ taskId: task.task_id, input: { state: 'started' } }) }] }),
          onError: () => errorToast(t('toast.archiveFailed'), { description: task.title, actions: [{ label: t('toast.retry'), onClick: () => retry.current.archive(task) }] }),
        },
      );
      if (after !== undefined) select(after, true);
    },
    [update, selected, ids, select, t],
  );

  useLayoutEffect(() => {
    retry.current = { done: markDone, archive };
  });

  // The keyboard. Never while a menu or a dialog is open, never while typing (`taskKeyAction` drops every key in a field).
  const addRef = useRef<HTMLInputElement | null>(null);
  const keyState = useRef({ ids, selected, shape, scoped: !!scoped, open: (id: string) => select(id), done: (_: string) => {} });
  useLayoutEffect(() => {
    keyState.current = {
      ids,
      selected,
      shape,
      scoped: !!scoped,
      open: (id: string) => select(id),
      done: (id: string) => window.dispatchEvent(new CustomEvent('kortix:task-mark-done', { detail: id })),
    };
  });
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || hasOpenFloatingLayer() || document.querySelector('[role="dialog"][data-state="open"]')) return;
      const target = event.target as HTMLElement | null;
      const editable = !!target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));
      const action = taskKeyAction({ key: event.key, metaKey: event.metaKey, ctrlKey: event.ctrlKey, altKey: event.altKey, shiftKey: event.shiftKey, editable, composing: event.isComposing });
      if (!action) return;
      // The view must be on screen: a hidden panel tab does not take the keys.
      if (!root.current || root.current.offsetParent === null) return;
      const state = keyState.current;
      // In a Bot's panel the chat shares the window: the keys act only while focus is in the list.
      if (state.scoped && !root.current.contains(document.activeElement)) return;
      const focused = (document.activeElement?.closest('[data-task-id]') as HTMLElement | null)?.dataset.taskId ?? null;
      // The walk and Enter belong to the rows: focus on a row, or on nothing. A link, a button or a scroll pane
      // elsewhere (the sidebar, the detail) keeps its own Enter and arrow keys.
      const walk = action === 'next' || action === 'prev' || action === 'open';
      const inRows = document.activeElement === document.body || !!document.activeElement?.closest('[data-task-rows]');
      if (walk && !inRows) return;
      if (action === 'open' && target?.closest('a,button,[role="button"]')) return;
      if (action === 'focus-add') {
        if (!addRef.current) return;
        addRef.current.focus();
      }
      else if (action === 'next' || action === 'prev') {
        // The stack layout has no selection while the list shows: it moves from the focused row.
        const to = stepTask(state.ids, state.shape === 'split' ? state.selected : focused, action);
        if (!to) return;
        if (state.shape === 'split') select(to, true);
        else document.querySelector<HTMLElement>(`[data-task-id="${CSS.escape(to)}"] a`)?.focus();
      } else if (action === 'open') {
        const id = focused ?? state.selected;
        if (!id || focused) return; // A focused row link opens itself on Enter.
        state.open(id);
      } else if (action === 'done') {
        if (state.selected) state.done(state.selected);
      } else if (action === 'back') {
        if (state.shape === 'stack' && url.taskId) select(null);
        else return;
      }
      event.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [select, url.taskId]);

  const list = (
    <TaskListPane
      tab={tab}
      remindersOn={remindersOn}
      onTab={(next) => navigate(hrefOf({ tab: next, taskId: null, doneOpen: false }), { replace: true })}
      botFilter={scoped || (!showBot && !url.botId) ? null : { bots: usable, value: url.botId, onChange: (botId) => navigate(hrefOf({ botId, taskId: null }), { replace: true }) }}
      // The Scheduled tab has no add field: a new task starts at once, so it would never show there.
      add={
        projectId && addBotId && tab !== 'scheduled' ? (
          <TaskQuickAdd
            ref={addRef}
            projectId={projectId}
            bots={scoped ? [] : usable}
            botId={addBotId}
            onBotChange={scoped ? undefined : setAddBot}
            onAdded={(taskId) => {
              if (shape === 'split') select(taskId, true);
            }}
          />
        ) : null
      }
      groups={groups}
      folded={folded}
      onToggle={toggleGroup}
      loading={loading}
      failed={failed}
      onRetry={() => void active.refetch()}
      onAddFocus={() => addRef.current?.focus()}
      renderRow={(task) => (
        <TaskRow
          key={task.task_id}
          task={task}
          bot={crossBot(task)}
          href={task.kind === 'task' ? hrefOf({ taskId: task.task_id }) : hrefOf({})}
          selected={task.task_id === selected}
          now={now}
          onPrefetch={prefetch}
          onDone={markDone}
          onArchive={archive}
          onOpen={(row) => select(row.task_id)}
        />
      )}
    />
  );

  const pager = selected ? pagerOf(ids, selected) : null;
  const detail = selected ? (
    <TaskDetail
      key={selected}
      projectId={projectId}
      taskId={selected}
      layout={shape}
      bot={selectedRow ? crossBot(selectedRow) : null}
      pager={pager ? { index: pager.index, total: pager.total, prevHref: pager.prev ? hrefOf({ taskId: pager.prev }) : null, nextHref: pager.next ? hrefOf({ taskId: pager.next }) : null } : null}
      onBack={() => select(null)}
      chatLink={!scoped}
      onDone={markDone}
      onArchive={archive}
    />
  ) : null;

  return (
    <div ref={root} className="flex min-h-0 min-w-0 flex-1 flex-col">
      {shape === 'split' ? (
        <ResizablePanelGroup direction="horizontal" autoSaveId="kortix:tasks-split" className="min-h-0 flex-1">
          <ResizablePanel id="tasks-list" order={1} minSize={24} maxSize={40} defaultSize={30} className="flex min-w-0 flex-col">
            {list}
          </ResizablePanel>
          <ResizableHandle className="w-0 border-l after:absolute after:inset-y-0 after:-left-1.5 after:w-3" />
          <ResizablePanel id="tasks-detail" order={2} minSize={45} className="flex min-w-0 flex-col">
            {detail ?? (loading ? <TaskDetailSkeleton layout="split" /> : <NoneSelected empty={visible.length === 0} />)}
          </ResizablePanel>
        </ResizablePanelGroup>
      ) : (
        (detail ?? list)
      )}
    </div>
  );
}

/** Now, re-read once a minute: the rows' "9m" moves without a read. */
function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

/** The detail pane with nothing open: one quiet line, or nothing at all beside an empty list. */
function NoneSelected({ empty }: { empty: boolean }) {
  const t = useTranslations('botTasks.detail');
  if (empty) return null;
  return <p className="text-muted-foreground m-auto text-sm">{t('select')}</p>;
}

interface TaskListPaneProps {
  tab: TasksTab;
  remindersOn: boolean;
  onTab: (tab: TasksTab) => void;
  botFilter: { bots: readonly BotFace[]; value: string | null; onChange: (botId: string | null) => void } | null;
  add: ReactNode;
  groups: readonly TaskGroup[];
  folded: ReadonlySet<TaskGroupId>;
  onToggle: (id: TaskGroupId) => void;
  loading: boolean;
  failed: boolean;
  onRetry: () => void;
  onAddFocus: () => void;
  renderRow: (task: BotTask) => ReactNode;
}

/**
 * The list pane: the tabs and the Bot filter on one row (only when either
 * shows), the add field (not on the Scheduled tab), then the groups. The tabs, the filter and the field stay
 * mounted in all four states (loading, empty, error, loaded), at the same place.
 */
function TaskListPane({ tab, remindersOn, onTab, botFilter, add, groups, folded, onToggle, loading, failed, onRetry, onAddFocus, renderRow }: TaskListPaneProps) {
  const t = useTranslations('botTasks');
  const filterShown = !!botFilter && botFilter.bots.length > 1;
  let body: ReactNode;
  if (loading) {
    body = (
      <ul aria-busy aria-label={t('title')} className="px-1.5">
        {Array.from({ length: SKELETON_ROWS }, (_, index) => (
          <TaskRowSkeleton key={index} index={index} />
        ))}
      </ul>
    );
  } else if (failed) {
    body = (
      <ErrorState
        size="sm"
        className="py-12"
        title={t('loadFailed')}
        description={t('loadFailedDescription')}
        action={
          <Button variant="outline" onClick={onRetry}>
            {t('tryAgain')}
          </Button>
        }
      />
    );
  } else if (groups.length === 0) {
    body = (
      <EmptyState
        size="sm"
        className="py-12"
        title={tab === 'scheduled' ? t('emptyScheduled.title') : t('empty.title')}
        description={tab === 'scheduled' ? t('emptyScheduled.description') : t('empty.description')}
        action={
          tab === 'scheduled' ? undefined : (
            <Button variant="outline" onClick={onAddFocus}>
              {t('empty.action')}
            </Button>
          )
        }
      />
    );
  } else {
    body = (
      <div className="flex flex-col gap-3 pb-6">
        {groups.map((group) => (
          <TaskGroupSection key={group.id} group={group} open={!folded.has(group.id)} onToggle={() => onToggle(group.id)} renderRow={renderRow} />
        ))}
      </div>
    );
  }
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      {remindersOn || filterShown ? (
        <div className="flex h-11 shrink-0 items-center gap-2 px-3">
          {remindersOn ? (
            <Tabs value={tab} onValueChange={(next) => onTab(next as TasksTab)}>
              <TabsList type="secondary" size="sm" aria-label={t('tabsLabel')}>
                <TabsTrigger value="all">{t('tabs.all')}</TabsTrigger>
                <TabsTrigger value="scheduled">{t('tabs.scheduled')}</TabsTrigger>
              </TabsList>
            </Tabs>
          ) : null}
          <div className="flex-1" />
          {filterShown && botFilter ? <BotFilter {...botFilter} /> : null}
        </div>
      ) : null}
      {/* With no tabs and no filter the add field opens the pane. */}
      {add ? <div className={cn('shrink-0 px-3 pb-2', !remindersOn && !filterShown && 'pt-3')}>{add}</div> : null}
      <div data-task-rows className="min-h-0 flex-1 overflow-y-auto">
        {body}
      </div>
    </div>
  );
}

/** One group: a hairline header (caret, name, count) that folds it, then its rows. */
function TaskGroupSection({ group, open, onToggle, renderRow }: { group: TaskGroup; open: boolean; onToggle: () => void; renderRow: (task: BotTask) => ReactNode }) {
  const t = useTranslations('botTasks.groups');
  const id = `tasks-group-${group.id}`;
  return (
    <section aria-labelledby={id}>
      <h2 id={id} className="px-1.5">
        <button
          type="button"
          aria-expanded={open}
          onClick={onToggle}
          className="hover:text-foreground focus-visible:ring-ring text-muted-foreground flex h-8 w-full items-center gap-3 rounded-lg px-3 text-left text-xs outline-none transition-colors duration-(--duration-fast) focus-visible:ring-2"
        >
          <span className={LEAD}>
            <CaretDownIcon aria-hidden className={cn('size-3 transition-transform duration-(--duration-fast) ease-out motion-reduce:transition-none', !open && '-rotate-90')} />
          </span>
          <span className="text-foreground font-medium">{t(group.id)}</span>
          <span className="tabular-nums">{group.tasks.length}</span>
        </button>
      </h2>
      {open ? <ul className="px-1.5">{group.tasks.map(renderRow)}</ul> : null}
    </section>
  );
}

/** "All Bots ▾": the page lists one Bot's tasks (`?bot`). Shown once the person has two Bots. */
function BotFilter({ bots, value, onChange }: { bots: readonly BotFace[]; value: string | null; onChange: (botId: string | null) => void }) {
  const t = useTranslations('botTasks.filter');
  const picked = value ? bots.find((bot) => bot.bot_id === value) : null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" aria-label={t('label')}>
          {picked ? <BotMarkTile bot={picked} size={14} tile={16} /> : null}
          <span className="max-w-32 truncate">{picked?.name ?? t('all')}</span>
          <CaretDownIcon />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuRadioGroup value={value ?? ''} onValueChange={(next) => onChange(next || null)}>
          <DropdownMenuRadioItem value="">{t('all')}</DropdownMenuRadioItem>
          {bots.map((bot) => (
            <DropdownMenuRadioItem key={bot.bot_id} value={bot.bot_id}>
              <span className="flex min-w-0 items-center gap-2">
                <BotMarkTile bot={bot} size={14} tile={16} />
                <span className="truncate">{bot.name}</span>
              </span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
