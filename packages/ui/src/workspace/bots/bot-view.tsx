'use client';

import { ApiError, type Bot, type BotChat as BotChatState } from '@kortix/sdk';
import { useBot, useBotChat, useSession, type UseSessionResult } from '@kortix/sdk/react';
import { CaretLeftIcon, ChatCircleIcon, GearSixIcon, SidebarSimpleIcon } from '@phosphor-icons/react';
import { useCallback, useEffect, useState, type ReactNode } from 'react';

import { useTranslations } from '../../i18n';
import { AgentMark } from '../../internal/components/agent-mark';
import { markSessionOnScreen } from '../../internal/lib/web-notifications';
import { ProjectScope } from '../../internal/project-scope';
import { useFilePreviewStore } from '../../internal/stores/file-preview-store';
import { uiRoutes } from '../../lib/routes';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import { EmptyArt } from '../../primitives/empty-art';
import { EmptyState } from '../../primitives/empty-state';
import { ErrorState } from '../../primitives/error-state';
import Hint from '../../primitives/hint';
import { Kbd, KbdGroup } from '../../primitives/kbd';
import Loading from '../../primitives/loading';
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from '../../primitives/resizable';
import { useOptionalSidebar } from '../../primitives/sidebar';
import { UiLink as Link } from '../../providers/ui-provider';
import { SessionDetailPanel } from '../../session/panel/session-detail-panel';
import { SessionPanelProvider, useOptionalSessionPanel } from '../../session/panel/session-panel-provider';
import { useSessionPanelSessionSync } from '../../session/panel/use-session-panel-state';
import { BotConversation } from './bot-conversation';
import { BotContextMeter, BotPeopleButton } from './bot-header-controls';
import { BOT_PANEL_TABS, BotPanel, type BotPanelTab } from './bot-panel';
import { BotSettingsModal, botSettingsPanes, type BotSettingsPane } from './bot-settings-modal';
import { BotNeedsYouBadge, BotStatusDot, botMarkSlug, useBotStatusLabel } from './bot-status';

/** The panel tab ⌘I and the panel button open on, per browser. */
const PANEL_TAB_KEY = 'kortix:bot-panel-tab';
const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);
const MOD_KEY = isMac ? '⌘' : 'Ctrl';

/**
 * One Bot: its one chat, one right panel that shows either the Bot's details
 * (Needs you, Work, Media) or a file the chat opened, and the settings dialog
 * the gear opens. The panel starts closed: the chat is the page. Below `xl`
 * the open panel takes the whole column; its close button brings the chat back.
 */
export function BotView({ projectId, botId }: { projectId: string; botId: string }) {
  const t = useTranslations('botPage');
  const bot = useBot(projectId, botId);

  if (bot.isLoading) {
    return (
      <div aria-busy className="flex min-h-0 flex-1 justify-center py-16">
        <Loading className="size-5" />
      </div>
    );
  }
  if (bot.isError || !bot.data) {
    const gone = bot.error instanceof ApiError && (bot.error.status === 404 || bot.error.status === 403);
    const botsHref = uiRoutes().bots?.(projectId);
    return (
      <ErrorState
        size="sm"
        className="py-16"
        title={gone ? t('notFoundTitle') : t('botLoadFailed')}
        description={gone ? t('notFoundDescription') : t('botLoadFailedDescription')}
        action={
          gone ? (
            botsHref ? (
              <Button asChild variant="outline" size="sm">
                <Link href={botsHref}>{t('backToBots')}</Link>
              </Button>
            ) : null
          ) : (
            <Button variant="outline" size="sm" onClick={() => void bot.refetch()}>
              {t('tryAgain')}
            </Button>
          )
        }
      />
    );
  }
  return <BotChat projectId={projectId} bot={bot.data} />;
}

/**
 * The Bot's one chat, shared by everyone who uses it: `useBotChat` gets or
 * creates it on mount. Until it answers, the layout draws the chat's loading
 * or error state; the details panel works either way. A replaced session (a
 * new `generation`) has a new id, so everything under it remounts on it; the
 * older sessions read on above it as one history.
 */
function BotChat({ projectId, bot }: { projectId: string; bot: Bot }) {
  const t = useTranslations('botPage');
  const chat = useBotChat(projectId, bot.bot_id);
  if (chat.data) return <BotChatSession key={chat.data.session_id} projectId={projectId} bot={bot} chat={chat.data} />;

  let body: ReactNode;
  if (chat.isLoading) {
    body = (
      <div aria-busy className="flex min-h-0 flex-1 items-center justify-center">
        <Loading className="size-5" />
      </div>
    );
  } else if (bot.archived_at) {
    body = (
      <EmptyState
        size="sm"
        className="py-16"
        media={<EmptyArt icon={ChatCircleIcon} />}
        title={t('chat.archivedTitle')}
        description={t('chat.archivedDescription')}
      />
    );
  } else {
    body = (
      <ErrorState
        size="sm"
        className="py-16"
        title={t('chat.openFailed')}
        description={t('chat.openFailedDescription')}
        action={
          <Button variant="outline" size="sm" onClick={() => void chat.refetch()}>
            {t('tryAgain')}
          </Button>
        }
      />
    );
  }
  return <BotLayout projectId={projectId} bot={bot}>{body}</BotLayout>;
}

/**
 * The chat's session, and the session page's file panel around the chat and
 * the right panel (`SessionPanelProvider`, as `SessionWorkspace` mounts it).
 * With the provider mounted and the runtime up, every file intent in the chat
 * (a card's Open, a clickable path) opens in the right panel, not in the
 * preview dialog. Before the runtime is up the provider runs on the Kortix
 * session id as a boot shell, so nothing remounts when the runtime arrives.
 */
function BotChatSession({ projectId, bot, chat }: { projectId: string; bot: Bot; chat: BotChatState }) {
  const sessionId = chat.session_id;
  const session = useSession(projectId, sessionId);
  // The route names the Bot, not the session: say the session is on screen, so its notifications stay quiet.
  useEffect(() => markSessionOnScreen(sessionId), [sessionId]);
  const runtimeSessionId = session.runtimeSessionId ?? null;
  const panelSessionId = runtimeSessionId ?? session.sessionId;
  return (
    <ProjectScope projectId={projectId} sessionId={session.sessionId}>
      <SessionPanelProvider
        sessionId={panelSessionId}
        projectId={projectId}
        projectSessionId={session.sessionId}
        isSessionBusy={session.isBusy}
        booting={!session.switched || !runtimeSessionId}
      >
        <PanelSessionSync sessionId={panelSessionId} projectSessionId={session.sessionId} transient={!runtimeSessionId} />
        <BotLayout projectId={projectId} bot={bot} session={session}>
          <BotConversation bot={bot} session={session} previousSessionIds={chat.previous_session_ids} memberCount={chat.member_count} />
        </BotLayout>
      </SessionPanelProvider>
    </ProjectScope>
  );
}

/** Tells the panel stores which session owns the right side (what `SessionWorkspace` does for a session page). */
function PanelSessionSync(props: { sessionId: string; projectSessionId: string; transient: boolean }) {
  useSessionPanelSessionSync(props);
  return null;
}

type PanelMode = 'details' | 'file';

function readPanelTab(): BotPanelTab | null {
  try {
    const stored = window.localStorage.getItem(PANEL_TAB_KEY);
    // A tab stored before Apps and Settings moved to the settings dialog reads as none.
    return BOT_PANEL_TABS.has(stored as BotPanelTab) ? (stored as BotPanelTab) : null;
  } catch {
    return null;
  }
}

function writePanelTab(tab: BotPanelTab) {
  try {
    window.localStorage.setItem(PANEL_TAB_KEY, tab);
  } catch {
    // Storage off: the tab is remembered only while the page is open.
  }
}

/**
 * The chat beside one right panel. The panel shows the details or a file,
 * never both: a file the chat opens takes the panel, and closing it brings
 * back the details if they were open before. The panel button and ⌘I open
 * the details, close them, or swap a file for them. The gear opens the
 * settings dialog (only for a viewer who can configure the Bot); Share opens
 * it on People.
 */
function BotLayout({
  projectId,
  bot,
  session,
  children,
}: {
  projectId: string;
  bot: Bot;
  session?: UseSessionResult;
  children: ReactNode;
}) {
  const sessionPanel = useOptionalSessionPanel();
  // A file, the browser, the files or the terminal holds the panel (the session panel's own views).
  const fileOpen = !!sessionPanel?.detail || !!sessionPanel?.terminalOpen;
  const closeDetail = sessionPanel?.closeDetail;
  const closeTerminal = sessionPanel?.closeTerminal;
  const closeFile = useCallback(() => {
    closeDetail?.();
    closeTerminal?.();
  }, [closeDetail, closeTerminal]);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [tab, setTabState] = useState<BotPanelTab>(() => readPanelTab() ?? 'work');
  const [settingsPane, setSettingsPane] = useState<BotSettingsPane | null>(null);
  const settingsPanes = botSettingsPanes(bot.access);
  const openSettings = settingsPanes.includes('general') ? () => setSettingsPane('general') : undefined;
  const openSharing = bot.access.share && !bot.archived_at && settingsPanes.includes('people') ? () => setSettingsPane('people') : undefined;
  const setTab = useCallback((next: BotPanelTab) => {
    setTabState(next);
    writePanelTab(next);
  }, []);
  const mode: PanelMode | null = fileOpen ? 'file' : detailsOpen ? 'details' : null;

  const toggleDetails = useCallback(() => {
    if (fileOpen) {
      closeFile?.();
      setDetailsOpen(true);
    } else {
      setDetailsOpen((open) => !open);
    }
  }, [fileOpen, closeFile]);
  const openNeeds = () => {
    if (fileOpen) closeFile?.();
    setTabState('needs');
    setDetailsOpen(true);
  };
  const onOpenFile = useCallback((path: string) => useFilePreviewStore.getState().openPreview(path), []);

  // ⌘I / Ctrl+I: the same rule as the panel button. The desktop shell sends it as a command from inside a preview frame.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;
      if (event.key !== 'i' && event.key !== 'I') return;
      event.preventDefault();
      toggleDetails();
    };
    const onCommand = (event: Event) => {
      if ((event as CustomEvent<string>).detail === 'toggle-right-panel') toggleDetails();
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('kortix-desktop-command', onCommand);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('kortix-desktop-command', onCommand);
    };
  }, [toggleDetails]);

  // Esc closes the details when focus is not in a field, a menu or a dialog. A file closes on its own Esc (the viewer's).
  useEffect(() => {
    if (mode !== 'details') return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest('input, textarea, select, [contenteditable="true"], [role="dialog"], [role="menu"]')) return;
      if (document.querySelector('[role="dialog"][data-state="open"], [role="menu"][data-state="open"]')) return;
      setDetailsOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [mode]);

  return (
    <ResizablePanelGroup direction="horizontal" autoSaveId="kortix:bot-panel-split" className="min-h-0 flex-1 overflow-hidden">
      <ResizablePanel
        id="bot-chat"
        order={1}
        minSize={35}
        defaultSize={65}
        className={cn('flex min-w-0 flex-col', mode && 'max-xl:hidden')}
      >
        <BotHeader
          projectId={projectId}
          bot={bot}
          session={session}
          detailsOpen={mode === 'details'}
          onToggleDetails={toggleDetails}
          onOpenNeeds={openNeeds}
          onOpenSettings={openSettings}
          onShare={openSharing}
        />
        {children}
      </ResizablePanel>
      {mode ? (
        <>
          {/* A 1px hairline with a 12px hit strip, as between a channel and its details. */}
          <ResizableHandle className="w-0 border-l after:absolute after:inset-y-0 after:-left-1.5 after:w-3 max-xl:hidden" />
          <ResizablePanel id="bot-details" order={2} minSize={25} maxSize={50} defaultSize={35} className="flex min-w-0 flex-col">
            {mode === 'file' ? (
              <SessionDetailPanel />
            ) : (
              <BotPanel
                projectId={projectId}
                bot={bot}
                session={session}
                tab={tab}
                onTabChange={setTab}
                onClose={() => setDetailsOpen(false)}
                onOpenFile={onOpenFile}
              />
            )}
          </ResizablePanel>
        </>
      ) : null}
      {settingsPanes.length > 0 ? (
        <BotSettingsModal
          projectId={projectId}
          bot={bot}
          pane={settingsPane}
          onPaneChange={setSettingsPane}
          onOpenChange={(open) => setSettingsPane(open ? (settingsPane ?? settingsPanes[0] ?? null) : null)}
        />
      ) : null}
    </ResizablePanelGroup>
  );
}

/**
 * The Bot's mark and name, and what the Bot does now (only while it works or
 * waits). At the right, in this order: "Needs you" with its count (while the
 * details are closed and an item waits), the people and Share, how full the
 * conversation is, the gear (settings, for a viewer who can configure the
 * Bot), and the details panel button (⌘I).
 */
function BotHeader({
  projectId,
  bot,
  session,
  detailsOpen,
  onToggleDetails,
  onOpenNeeds,
  onOpenSettings,
  onShare,
}: {
  projectId: string;
  bot: Bot;
  /** The chat's session, for its people and the conversation meter. */
  session?: UseSessionResult;
  detailsOpen: boolean;
  onToggleDetails: () => void;
  onOpenNeeds: () => void;
  /** Opens the settings dialog; absent: the viewer cannot configure the Bot. */
  onOpenSettings?: () => void;
  /** Opens the settings dialog on People; absent: the viewer cannot share the Bot. */
  onShare?: () => void;
}) {
  const t = useTranslations('botPage');
  const statusLabel = useBotStatusLabel(bot.status);
  const archived = !!bot.archived_at;
  const liveStatus = archived ? t('header.archived') : bot.status === 'working' || bot.status === 'waiting' ? statusLabel : null;
  const botsHref = uiRoutes().bots?.(projectId);
  const waiting = archived ? 0 : bot.open_inbox_count;
  const sidebar = useOptionalSidebar();
  return (
    // Below `md` this row is the page's first: the same title-bar classes as `ProjectPageHeader` clear the desktop window controls.
    <div
      className="kx-titlebar-row kx-capability-titlebar border-border relative flex shrink-0 items-center gap-2 border-b px-2"
      data-sidebar-collapsed={sidebar?.state === 'collapsed' || undefined}
    >
      <div className="kx-titlebar-tabs flex h-12 min-w-0 flex-1 items-center gap-2 px-1">
        {botsHref ? (
          <Button asChild variant="ghost" size="icon-base" className="md:hidden">
            <Link href={botsHref} aria-label={t('backToBots')}>
              <CaretLeftIcon />
            </Link>
          </Button>
        ) : null}
        {/* The 21px mark on its 28px tile: the Bot's face, one step up from a row's 14px. */}
        <AgentMark slug={botMarkSlug(bot)} size={21} label={bot.name} />
        {onOpenSettings ? (
          // A flex h1 sizes to the button's full width (padding included), so the name truncates only when the row is really full.
          <h1 className="-mx-1 flex min-w-0">
            <Hint label={t('chatHeader.openSettings')} side="bottom">
              <button
                type="button"
                className="text-foreground hover:bg-hover focus-visible:ring-ring duration-fast min-w-0 cursor-pointer truncate rounded-md px-1 text-sm font-medium transition-colors outline-none focus-visible:ring-2"
                onClick={onOpenSettings}
              >
                {bot.name}
              </button>
            </Hint>
          </h1>
        ) : (
          <h1 className="text-foreground min-w-0 truncate text-sm font-medium">{bot.name}</h1>
        )}
        {liveStatus ? (
          <span className="text-muted-foreground flex shrink-0 items-center gap-1.5 text-xs">
            {archived ? null : <BotStatusDot status={bot.status} className="flex items-center" />}
            {liveStatus}
          </span>
        ) : null}
      </div>
      <div className="flex shrink-0 items-center gap-px">
        {waiting > 0 && !detailsOpen ? (
          <Button variant="ghost" size="sm" className="gap-1.5" onClick={onOpenNeeds}>
            {t('header.needsYou')}
            <BotNeedsYouBadge count={waiting} />
          </Button>
        ) : null}
        <BotPeopleButton projectId={projectId} bot={bot} sessionId={session?.sessionId} onShare={onShare} />
        {session ? <BotContextMeter /> : null}
        {onOpenSettings ? (
          <Hint side="bottom" label={t('header.settings')}>
            <Button variant="ghost" size="icon-base" aria-label={t('header.settings')} aria-haspopup="dialog" onClick={onOpenSettings}>
              <GearSixIcon />
            </Button>
          </Hint>
        ) : null}
        <Hint
          side="bottom"
          label={
            <span className="flex items-center gap-1.5">
              {t('chatHeader.details')}
              <KbdGroup>
                <Kbd className="font-mono">{MOD_KEY}</Kbd>
                <Kbd className="font-mono">I</Kbd>
              </KbdGroup>
            </span>
          }
        >
          <Button
            variant="ghost"
            size="icon-base"
            aria-label={t('chatHeader.details')}
            aria-pressed={detailsOpen}
            aria-keyshortcuts="Meta+I Control+I"
            className={cn(detailsOpen && 'bg-active')}
            onClick={onToggleDetails}
          >
            {/* Mirrored: the panel it opens is on the right. */}
            <SidebarSimpleIcon className="-scale-x-100" />
          </Button>
        </Hint>
      </div>
    </div>
  );
}
