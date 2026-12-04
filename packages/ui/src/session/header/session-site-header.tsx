'use client';

import { uiRoutes } from '../../lib/routes';
import { useTranslations } from '../../i18n';
import { useSessionListActions } from '../actions/use-session-list-actions';
import { useLocalizedUiCatalog } from '../../i18n/ui-catalog/use-localized-ui-catalog';

import { Button } from '../../primitives/button';
import { sessionCanBeStopped } from '../actions/session-label';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../../primitives/dropdown-menu';
import Hint from '../../primitives/hint';
import Loading from '../../primitives/loading';
import { Skeleton } from '../../primitives/skeleton';
import { useOptionalSidebar } from '../../primitives/sidebar';
import { useIsMobile } from '../../hooks/use-mobile';
import { useSessionIds } from '../../providers/session-ids';
import { errorToast, successToast } from '../../primitives/toast';
import { copyToClipboard } from '../../internal/lib/utils/clipboard';
import { CompactModal } from './compact-modal';
import { SessionChangesIndicator } from './session-changes-indicator';
import { SessionParticipantStack } from '../participants/session-participants';
import { PreviousRepositoryNotice } from '../status/previous-repository-session';
import {
  SessionConfigIndicator,
  SessionConfigReloadConfirm,
} from './session-config-indicator';
import { SessionPendingApprovalsIndicator } from './session-pending-approvals-indicator';
import { SessionGoalIndicator } from './session-goal-indicator';
import { SessionRemindersIndicator } from './session-reminders-indicator';
import { SessionTitleInput } from './session-title-input';
import { SessionEmbedMenuItem } from './session-embed-menu-item';
import { subagentTitle } from '../agents/agent-model';
import { SubagentHoverCard } from './subagent-hover-card';
import { Copy } from '../../icons/copy';
import { Home } from '../../internal/icons/home';
import { openSessionQuickView } from '../panel/open-session-quick-view';
import { useDesktopShell } from '../../internal/layout/sidebar-opener';
import { SidebarToggle } from '../../internal/layout/sidebar-toggle';
import { useRenameSession } from '../actions/use-rename-session';
import { SessionDeleteModal } from '../actions/session-delete-modal';
import {
  useUiComponents,
  useUiHostConfig,
  useUiPathname,
  useUiRouter,
  useUiViewerId,
} from '../../providers/ui-provider';
import { getSessionDisplayTitle } from '../actions/project-session-list-helpers';
import { useReloadSessionConfig } from '../../internal/hooks/projects/use-session-config-freshness';
import { cn } from '../../lib/utils';
import { useSessionHistoryViewStore } from '../../internal/stores/session-history-view-store';
import {
  type QuickView,
  useIsActionPanelOpen,
  useIsSidePanelOpen,
  useReadyChip,
  useToggleActionPanel,
  useToggleRightPanel,
} from '../../internal/stores/kortix-computer-store';
import { SESSION_BAR_CLASS } from '../../internal/layout/panel-chrome';
import { Kbd, KbdGroup } from '../../primitives/kbd';
import { createProjectSession, directSubsessions, restartProjectSession, stopProjectSession } from '@kortix/sdk';
import {
  qk,
  useHasSessionDesktop,
  useProjectSession,
  useRuntimeSupports,
  useSessionChildren,
  useSessionParticipants,
  useSessionWatch,
} from '@kortix/sdk/react';
import {
  ArchiveIcon,
  ArrowsClockwiseIcon,
  BellIcon,
  BellSlashIcon,
  GitForkIcon,
  LinkSimpleIcon,
  ListBulletsIcon,
  CaretDownIcon,
  CodeSimpleIcon as Code2,
  FolderSimpleIcon,
  AppWindowIcon,
  MonitorIcon,
  StackIcon as Layers,
  PencilSimpleIcon,
  PushPinIcon,
  PushPinSlashIcon,
  ArrowCounterClockwiseIcon as RotateCcw,
  ShareNetworkIcon as Share,
  SquareIcon as Square,
  TerminalIcon,
  TrashIcon,
} from '@phosphor-icons/react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useMemo, useRef, useState } from 'react';

const modKey =
  typeof navigator !== 'undefined' && /Mac|iPod|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl';

/** Sandbox surfaces reachable from the header. One list drives both the
 *  desktop segment and the mobile sheet, so growing to 4-5 is a one-line add.
 *  Every entry fires the same `openSessionQuickView(view, 'header')` call. */
const DEV_TOOLS: {
  view: QuickView;
  label: string;
  Icon: React.ComponentType<{ className?: string }>;
}[] = [
    { view: 'terminal', label: 'Terminal', Icon: TerminalIcon },
    { view: 'browser', label: 'Browser', Icon: AppWindowIcon },
    // The computer's live screen (`session-desktop.tsx`).
    { view: 'desktop', label: 'Desktop', Icon: MonitorIcon },
    { view: 'files', label: 'Files', Icon: FolderSimpleIcon },
  ];

interface SessionSiteHeaderProps {
  sessionId: string;
  sessionTitle: string;
  isMobileView?: boolean;
  leadingAction?: React.ReactNode;
  /** A subsession's parent: rendered as a "Home" breadcrumb before the name. */
  parent?: { onOpen: () => void };
  /** The session works now: its child list polls every 5 s instead of every 30 s. */
  live?: boolean;
}

export function SessionSiteHeader({
  sessionId,
  sessionTitle,
  isMobileView,
  leadingAction,
  parent,
  live = false,
}: SessionSiteHeaderProps) {
  const tI18nHardcoded = useTranslations('hardcodedUi');
  const tHardcodedUi = useTranslations('hardcodedUi');
  const tPalette = useTranslations('commandPalette');
  const tNotifications = useTranslations('notifications');
  const tPinArchive = useTranslations('sidebar.pinArchive');
  const localizedDevTools = useLocalizedUiCatalog(DEV_TOOLS);
  // A host that cannot reach the pty WebSocket turns the terminal off (`config.terminalEnabled`).
  const { terminalEnabled, publicSharesEnabled } = useUiHostConfig();
  // A template on a base other than Ubuntu 24.04, or an old image, has no desktop.
  const hasDesktop = useHasSessionDesktop() === true;
  const devTools = useMemo(
    () =>
      localizedDevTools.filter(
        (tool) => (tool.view !== 'terminal' || terminalEnabled) && (tool.view !== 'desktop' || hasDesktop),
      ),
    [localizedDevTools, terminalEnabled, hasDesktop],
  );
  const router = useUiRouter();
  const pathname = useUiPathname();
  const queryClient = useQueryClient();
  // Desktop shell with the sidebar hidden (offcanvas): this header reaches the
  // window's top-left corner, which the OS owns — the macOS traffic lights and
  // the shell's one "Open sidebar" toggle both live in that band. The row
  // indents past them and drops onto their centre line; `.kx-titlebar-row`
  // carries both offsets so no window px are hard-coded here.
  // Optional: a host without a project sidebar (SessionThread alone) has no provider.
  const sidebar = useOptionalSidebar();
  const viewportIsMobile = useIsMobile();
  const sidebarState = sidebar?.state ?? 'expanded';
  const isMobileViewport = sidebar?.isMobile ?? viewportIsMobile;
  const desktopShell = useDesktopShell();
  const sidebarHidden = desktopShell !== null && sidebarState === 'collapsed';

  const [compactOpen, setCompactOpen] = useState(false);
  // E1: a runtime without on-demand compaction (pi) offers no Compact item.
  const canCompact = useRuntimeSupports('session.compact');
  // A runtime with the context record starts a fresh context: nothing is summarized.
  const contextRecord = useRuntimeSupports('session.context_record');
  const tReset = useTranslations('contextReset');
  const [shareOpen, setShareOpen] = useState(false);
  const { ShareSessionModal } = useUiComponents();
  // The name edits in place: the name button swaps for a field. The menu's
  // Rename item opens the same field, so there is one rename surface.
  const [isRenaming, setIsRenaming] = useState(false);
  // Set by the menu's Rename item. The menu returns focus to the caret trigger
  // when the menu closes, which would blur, and so save, the field that just
  // opened; `onCloseAutoFocus` reads this and keeps focus in the field.
  const renameFromMenu = useRef(false);
  const [deleteOpen, setDeleteOpen] = useState(false);

  // Lifecycle actions (Share / Restart / Delete) operate on the project-level
  // session.
  // The ids come from the session view (`SessionIdsProvider`); a host whose
  // URL has another shape still gets them. apps/web's route is the fallback.
  const sessionIds = useSessionIds();
  const projectRoute = pathname?.match(/^\/(?:workspaces|projects)\/([^/]+)\/sessions\/([^/]+)/);
  const projectId = sessionIds.projectId ?? projectRoute?.[1];
  const projectSessionId = sessionIds.sessionId ?? projectRoute?.[2];
  const isProjectSession = !!projectId && !!projectSessionId;

  // The header needs ONE session — the one in the URL. It used to fetch the
  // project's whole session list and find that row in it, which broke the
  // moment the list became a bounded page: a session older than the first page
  // is absent from it, and `projectSession` fell back to null — which reads as
  // "you may not share or stop this", silently hiding Share, Stop and Reload.
  // The read-by-id is exact at any age.
  const { data: projectSession = null } = useProjectSession(projectId, projectSessionId, {
    enabled: isProjectSession,
  });
  // Two verdicts, deliberately not one flag. `can_manage_sharing` is the
  // owner's right to change who can open the session; `can_manage_lifecycle`
  // is the manager-tier right to stop/restart/reload it. Reading the first for
  // a lifecycle control would hide Stop and Reload from every project manager
  // who did not create the session.
  const { data: sessionParticipants } = useSessionParticipants(projectId, projectSessionId, {
    enabled: isProjectSession,
  });
  // Mute: the caller's watch on this session (KRTX-1742). Anyone who can open
  // it may mute it; unmuting a session you never watched makes you a watcher.
  const viewerId = useUiViewerId();
  const sessionWatch = useSessionWatch({
    userId: viewerId,
    projectId,
    sessionId: projectSessionId,
    enabled: isProjectSession && !parent,
  });
  const watching = sessionWatch.data?.watching;
  const toggleWatch = () => {
    if (watching === undefined) return;
    sessionWatch
      .setWatching(!watching)
      .then(() =>
        successToast(
          watching ? tNotifications('session.muted') : tNotifications('session.unmuted'),
        ),
      )
      .catch(() => {});
  };
  // Pin and archive: the viewer's own list (KRTX-2418). Absent `pinned_at` =
  // no list state for this caller, and no items.
  const listActions = useSessionListActions(projectId ?? '');
  const listState =
    projectSession && projectSessionId && projectSession.pinned_at !== undefined
      ? { pinned: !!projectSession.pinned_at, archived: !!projectSession.archived_at }
      : null;
  const canManageSharing = !!projectSession && projectSession.can_manage_sharing !== false;
  const canManageLifecycle = !!projectSession && projectSession.can_manage_lifecycle !== false;
  // Share opens the access dialog; on a phone it is a row of the session menu.
  const shareInMenu = Boolean(isProjectSession && projectSession && ShareSessionModal);
  // The Share button's accessible name. A member who cannot change access
  // opens the same dialog read-only, so the name says what they get there.
  const shareLabel = canManageSharing
    ? tI18nHardcoded.raw('i18nComplete.text29887a5ff984')
    : tI18nHardcoded.raw('i18nComplete.textadc01d813da0');

  /**
   * The name shown in the header, matched to the sidebar row.
   *
   * `sessionTitle` is OPENCODE's `session.title` — the summary it writes for
   * itself ("Greeting"). The sidebar shows Kortix's session name ("Just A
   * Simple Hey"), and a rename only ever touches that one, so the two drifted
   * apart the moment opencode auto-titled: the same session read as two
   * different things depending on where you looked.
   *
   * Uses the SIDEBAR's helper, not `sessionDisplayLabel`, so the two strings
   * cannot diverge on the fallback either — they differ for an untitled session
   * ("New session" vs a branch/id slice).
   *
   * Falls back to the prop when there is no project session: the share viewer
   * and the instant shell render this header without one.
   */
  const projectTitle = projectSession ? getSessionDisplayTitle(projectSession) : sessionTitle;
  // A subsession has no project session row of its own — `projectSession` is
  // the parent's. It shows its own OpenCode title, minus the
  // "(@general subagent)" suffix, and is not renamable from here.
  const headerTitle = parent
    ? subagentTitle(sessionTitle)
    : projectTitle;

  const renameMutation = useRenameSession(projectId ?? '', projectSessionId ?? null);
  const canRename = isProjectSession && !!projectSession && !parent;
  const subsessions = projectSession && !parent ? directSubsessions(projectSession) : [];
  const childSessions = useSessionChildren(projectId ?? '', projectSessionId ?? '', {
    enabled: isProjectSession && !parent,
    // An idle session starts no child: poll every 30 s, every 5 s while it works.
    refetchInterval: live ? 5_000 : 30_000,
  });
  const startRename = () => {
    if (canRename) setIsRenaming(true);
  };

  const titleButton = (
    <Button
      type="button"
      variant="ghost"
      onClick={startRename}
      className="text-foreground h-7 min-w-0 shrink justify-start rounded-md px-2.5 py-1 transition-[color,background-color] duration-(--duration-normal) ease-out"
    >
      <span className="min-w-0 truncate">{headerTitle}</span>
    </Button>
  );

  const restartMutation = useMutation({
    mutationFn: () => restartProjectSession(projectId!, projectSessionId!),
    onSuccess: () => {
      successToast(tI18nHardcoded.raw('i18nComplete.text7538e921d62a'));
      queryClient.invalidateQueries({ queryKey: qk.project.sessionsScope(projectId ?? '') });
    },
    onError: (err) => {
      errorToast(
        err instanceof Error ? err.message : tI18nHardcoded.raw('i18nComplete.text1604d2906a45'),
      );
    },
  });

  const stopMutation = useMutation({
    mutationFn: () => stopProjectSession(projectId!, projectSessionId!),
    onSuccess: () => {
      successToast(tI18nHardcoded.raw('i18nComplete.texte68e737da34d'));
      queryClient.invalidateQueries({ queryKey: qk.project.sessionsScope(projectId ?? '') });
    },
    onError: (err) => {
      errorToast(
        err instanceof Error ? err.message : tI18nHardcoded.raw('i18nComplete.texte0e30badc30c'),
      );
    },
  });
  const canStop = !!projectSession && sessionCanBeStopped(projectSession) && canManageLifecycle;

  // The capability gates the action; history is copied into an independent
  // platform session rather than another runtime thread in this sandbox.
  const canFork = useRuntimeSupports('session.fork') && isProjectSession;
  const forkSession = useMutation({
    mutationFn: ({ sessionId }: { sessionId: string }) =>
      createProjectSession(projectId!, { fork_from_session_id: sessionId }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: qk.project.sessionsScope(projectId ?? '') }),
  });

  // Hoisted so the chip and the ⋯ item share one pending state and one confirm
  // dialog. `canManageLifecycle` is the client mirror of the reload route's own
  // gate (session owner or project manager) — the IAM leaf both member and
  // editor hold would still 403 here.
  const reloadConfig = useReloadSessionConfig(projectId!, projectSessionId!);

  // Mobile-only action-panel toggle — see its render site below.
  const isActionPanelOpen = useIsActionPanelOpen();
  const toggleActionPanel = useToggleActionPanel();
  const toggleRightPanel = useToggleRightPanel();
  const isDetailPanelOpen = useIsSidePanelOpen();
  const readyChip = useReadyChip();
  // Something is docked on the right: the sections column or a detail panel.
  // On a phone only the sections drawer answers to this control.
  const rightPaneOpen = isMobileViewport
    ? isActionPanelOpen
    : isActionPanelOpen || isDetailPanelOpen;
  const rightPaneLabel = tI18nHardcoded.raw(
    rightPaneOpen ? 'i18nComplete.text40cd6293d193' : 'i18nComplete.text2534086de9fe',
  );
  // P5.6: show or hide the messages outside the agent's context (a failed attempt), per
  // session. Listed only while the transcript on screen holds one: otherwise it changes nothing.
  const historyKey = projectSessionId || sessionId;
  const tHistory = useTranslations('sessionUi.history');
  const outOfContextPresent = useSessionHistoryViewStore((s) => !!s.outOfContext[historyKey]);
  const outOfContextHidden = useSessionHistoryViewStore((s) => s.hidden.includes(historyKey));
  const setOutOfContextHidden = useSessionHistoryViewStore((s) => s.setHidden);

  // The desktop shell has no address bar, so the menu is the only way to
  // share a session: the ID for support and the CLI, the link for people.
  const copyValue = async (label: string, value: string) => {
    if (await copyToClipboard(value)) successToast(tPalette('copied', { label }));
    else errorToast(tPalette('copyFailed'));
  };

  // The embed snippet left the Session access dialog (KRTX-4639): a developer
  // affordance does not belong in a permissions dialog. Its one entry point is
  // the Embed submenu in the session menu below, gated like the dialog's
  // section was: the same `can_manage_sharing` server verdict, and the host
  // serves public shares at all.
  const canEmbed = isProjectSession && canManageSharing && publicSharesEnabled;

  const sessionActionItems = (
    <>
      {isProjectSession && (
        <>
          {canRename && (
            <>
              <DropdownMenuItem
                className="cursor-pointer"
                onSelect={() => {
                  renameFromMenu.current = true;
                  startRename();
                }}
              >
                <PencilSimpleIcon />
                {tI18nHardcoded.raw(
                  'autoFeaturesSessionHeaderSessionSiteHeaderJsxTextRename41731a53',
                )}
              </DropdownMenuItem>
              <DropdownMenuSeparator />
            </>
          )}

          {/* Restart, Reload, Stop and Delete belong to the session owner or
              a project manager: the server answers anyone else 403. */}
          {canManageLifecycle && (
            <>
              <DropdownMenuItem
                className="cursor-pointer"
                disabled={restartMutation.isPending}
                onClick={() => restartMutation.mutate()}
              >
                {restartMutation.isPending ? <Loading /> : <RotateCcw />}
                {tI18nHardcoded.raw('i18nComplete.text6b983a81e5e8')}
              </DropdownMenuItem>
              <DropdownMenuItem
                className="cursor-pointer"
                disabled={reloadConfig.isPending}
                onClick={() => reloadConfig.reload()}
              >
                {reloadConfig.isPending ? <Loading /> : <ArrowsClockwiseIcon />}
                {tI18nHardcoded.raw('i18nComplete.textb4b21a20cc58')}
              </DropdownMenuItem>
              {canStop && (
                <DropdownMenuItem
                  className="cursor-pointer"
                  disabled={stopMutation.isPending}
                  onClick={() => stopMutation.mutate()}
                >
                  {stopMutation.isPending ? <Loading /> : <Square />}
                  {tI18nHardcoded.raw('i18nComplete.textcae7d57bc067')}
                </DropdownMenuItem>
              )}

              <DropdownMenuSeparator />
            </>
          )}
        </>
      )}

      {isProjectSession && (
        <>
          <DropdownMenuItem
            className="cursor-pointer"
            onClick={() => copyValue(tPalette('copySessionId'), projectSessionId!)}
          >
            <Copy />
            {tPalette('copyAction', { label: tPalette('copySessionId') })}
          </DropdownMenuItem>
          <DropdownMenuItem
            className="cursor-pointer"
            onClick={() => copyValue(tPalette('copySessionLink'), window.location.href)}
          >
            <LinkSimpleIcon />
            {tPalette('copyAction', { label: tPalette('copySessionLink') })}
          </DropdownMenuItem>
          {canEmbed && projectId && projectSessionId && (
            <SessionEmbedMenuItem projectId={projectId} sessionId={projectSessionId} />
          )}
          {watching !== undefined && (
            <DropdownMenuItem className="cursor-pointer" onClick={toggleWatch}>
              {watching ? <BellSlashIcon /> : <BellIcon />}
              {watching ? tNotifications('session.mute') : tNotifications('session.unmute')}
            </DropdownMenuItem>
          )}
          {listState && (
            <>
              <DropdownMenuItem
                className="cursor-pointer"
                onClick={() => void listActions.setPinned(projectSessionId!, !listState.pinned)}
              >
                {listState.pinned ? <PushPinSlashIcon /> : <PushPinIcon />}
                {tPinArchive(listState.pinned ? 'unpin' : 'pin')}
              </DropdownMenuItem>
              <DropdownMenuItem
                className="cursor-pointer"
                onClick={() => void listActions.setArchived(projectSessionId!, !listState.archived)}
              >
                <ArchiveIcon />
                {tPinArchive(listState.archived ? 'unarchive' : 'archive')}
              </DropdownMenuItem>
            </>
          )}
          {canFork && (
            <DropdownMenuItem
              className="cursor-pointer"
              disabled={forkSession.isPending}
              onClick={() =>
                forkSession.mutate(
                  { sessionId: projectSessionId! },
                  {
                    onSuccess: (fork) => {
                      successToast(tI18nHardcoded.raw('i18nComplete.text95de71e25038'));
                      if (projectId && projectSessionId) {
                        const href = uiRoutes().session(projectId, fork.session_id);
                        router.prefetch(href);
                        // nav-contract: prefetch-only — the new platform id exists only after create succeeds.
                        router.push(href);
                      }
                    },
                    onError: (err) => {
                      errorToast(
                        err instanceof Error
                          ? err.message
                          : tI18nHardcoded.raw('i18nComplete.text32ad3abe4479'),
                      );
                    },
                  },
                )
              }
            >
              {forkSession.isPending ? <Loading /> : <GitForkIcon />}
              {tI18nHardcoded.raw('i18nComplete.text0e5f7f6732e0')}
            </DropdownMenuItem>
          )}
        </>
      )}

      {outOfContextPresent && (
        <DropdownMenuCheckboxItem
          className="cursor-pointer"
          checked={!outOfContextHidden}
          onCheckedChange={(checked) => setOutOfContextHidden(historyKey, !checked)}
        >
          {tHistory('showOutOfContext')}
        </DropdownMenuCheckboxItem>
      )}

      {canCompact && (
        <DropdownMenuItem
          className="cursor-pointer"
          onClick={() => setCompactOpen(true)}
        >
          <Layers />
          {contextRecord ? tReset('dialogAction') : tI18nHardcoded.raw('i18nComplete.textca838377bb5a')}
        </DropdownMenuItem>
      )}

      {isProjectSession && canManageLifecycle && (
        <>
          <DropdownMenuSeparator />

          <DropdownMenuItem className="cursor-pointer" onClick={() => setDeleteOpen(true)}>
            <TrashIcon />
            {tI18nHardcoded.raw('i18nComplete.texte2d0a54968ea')}
          </DropdownMenuItem>
        </>
      )}
    </>
  );

  return (
    <>
      <div className="relative z-50 w-full">
        {/* Desktop shell: this row IS the title-bar band, so it takes the
            band's own offsets rather than picking its own. `.kx-titlebar-row`
            indents the leading side past the OS controls plus the shell's
            toggle (macOS: lights + toggle; Win/Linux: toggle) and reserves the
            right edge for the Win/Linux min/max/close cluster — which this row
            previously ran straight underneath. `--kx-titlebar-control-top`
            plus the 28px children put the row on the controls' centre line;
            the old literals (pt-12 / h-28 → y=26 against lights at y=30) were
            copied by hand and had drifted 4px out.

            Both groups stay in flow so justify-between keeps the trailing
            cluster on the right. No margin transition: the indent only changes
            when the sidebar docks/undocks, and gliding it made the row a
            fourth competing timeline in that toggle — it snaps with the panel
            instead. */}
        <div
          className={cn(
            // The shared bar: same height and bottom rule as the detail
            // panel's bar, so the two rules meet as one line (`panel-chrome.ts`).
            SESSION_BAR_CLASS,
            // A phone keeps 8px sides: at 354px every pixel goes to the title.
            'justify-between px-2 md:px-3.5 md:pr-4',
            // A phone's notch inset adds to the bar instead of squeezing the
            // 28px controls against its rule. Phones have no pane beside the
            // chat, so a taller bar there breaks no line.
            'max-md:h-auto max-md:min-h-[calc(var(--spacing)*11+env(safe-area-inset-top))] max-md:pt-[env(safe-area-inset-top)]', // audit:allow device safe-area inset, not a spacing step
            // Unconditional on the shell. The LEFT indent depends on the
            // sidebar (expanded, it covers the macOS lights itself) and is
            // gated by the data attribute — but the RIGHT one does not: this
            // column's right edge is the window's right edge whatever the
            // sidebar does, so on Win/Linux the trailing dev-tools cluster
            // sits under min/max/close either way.
            desktopShell !== null && 'kx-titlebar-row',
            // Desktop shell, sidebar hidden: no padding override. The window
            // controls sit at `--kx-titlebar-control-top` (6px) and are 28px
            // tall (centre y=20 at zoom 1); the fixed bar centres its controls
            // at ~20.2px, about 1px off at the default 0.94 desktop zoom (the
            // old padded row was ~2px off). The bar keeps its height, so its
            // rule stays on the detail pane's rule.
          )}
          data-sidebar-collapsed={sidebarHidden || undefined}
        >
          <div
            className={cn(
              'pointer-events-auto flex min-w-0 items-center gap-0.5',
              sidebarHidden && 'h-[var(--kx-titlebar-control-size)]',
            )}
          >
            <SidebarToggle />

            {/* Subsession breadcrumb: "Home" (the parent session), a slash,
                then this subsession's own title. */}
            {parent && (
              <>
                <Button
                  type="button"
                  variant="ghost"
                  onClick={parent.onOpen}
                  className="text-foreground h-7 shrink-0 gap-1.5 rounded-md px-2 py-1 transition-[color,background-color] duration-(--duration-normal) ease-out"
                >
                  <Home className="size-3.5 shrink-0" />
                  {tI18nHardcoded.raw('i18nComplete.text3a78695388b3')}
                </Button>
                <span aria-hidden className="text-muted-foreground shrink-0 text-sm select-none">
                  /
                </span>
              </>
            )}

            {/* Split control: the name renames in place, the caret opens the
                session menu. Two buttons, not one trigger, so a click on the
                name edits it instead of opening a menu. */}
            <div className="flex min-w-0 items-center gap-0.5">
              {isRenaming && projectSession ? (
                // Starts from the name on screen, not `sessionDisplayLabel`:
                // that one falls back to a uuid slice for an untitled session.
                <SessionTitleInput
                  initialValue={headerTitle}
                  ariaLabel={tI18nHardcoded.raw(
                    'autoFeaturesCoWorkerProjectSidebarModalRenameSessionModalJsx265e123d',
                  )}
                  onCommit={(name) => {
                    setIsRenaming(false);
                    renameMutation.mutate(name);
                  }}
                  onCancel={() => setIsRenaming(false)}
                />
              ) : !headerTitle ? (
                // No name yet: `SavedSessionSkeleton` renders this header
                // before the session row has answered.
                <Skeleton className="mx-2.5 h-3.5 w-24 py-0 motion-reduce:animate-none" />
              ) : isProjectSession && !parent && (subsessions.length > 0 || childSessions.sessions.length > 0) ? (
                // A parent session: hovering its name lists the subagents it
                // spawned. The card replaces the "Rename" hint — two floating
                // surfaces on one hover is one too many; a click still renames.
                <SubagentHoverCard
                  projectId={projectId!}
                  projectSessionId={projectSessionId!}
                  subsessions={subsessions}
                  spawnedSessions={childSessions.sessions}
                  onLoadMore={childSessions.hasNextPage ? () => { void childSessions.fetchNextPage(); } : undefined}
                  loadingMore={childSessions.isFetchingNextPage}
                >
                  {titleButton}
                </SubagentHoverCard>
              ) : canRename ? (
                <Hint
                  side="bottom"
                  sideOffset={4}
                  label={tI18nHardcoded.raw(
                    'autoFeaturesCoWorkerProjectSidebarModalRenameSessionModalJsx265e123d',
                  )}
                >
                  {titleButton}
                </Hint>
              ) : (
                // Share viewer and instant shell: no project session row, so
                // nothing to rename. The name is plain text.
                <span className="text-foreground min-w-0 truncate px-2.5 text-sm font-medium">
                  {headerTitle}
                </span>
              )}

              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={tI18nHardcoded.raw(
                      'componentsProjectsProjectSessionList.line312JsxAttrAriaLabelSessionActions',
                    )}
                    className="text-foreground data-[state=open]:bg-card shrink-0 rounded-md transition-[color,background-color,transform] duration-(--duration-normal) ease-out active:scale-[0.96]"
                  >
                    <CaretDownIcon className="size-3.5" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  align="start"
                  className="w-56"
                  onCloseAutoFocus={(e) => {
                    if (!renameFromMenu.current) return;
                    renameFromMenu.current = false;
                    e.preventDefault();
                  }}
                >
                  {/* A phone's row has no room for Share beside the title and
                      the tools: it is the first row of this menu there. The
                      dev tools keep their own button at the row's right end. */}
                  {isMobileViewport && shareInMenu && (
                    <>
                      <DropdownMenuItem className="cursor-pointer" onSelect={() => setShareOpen(true)}>
                        <Share />
                        {shareLabel}
                      </DropdownMenuItem>
                      <DropdownMenuSeparator />
                    </>
                  )}
                  {sessionActionItems}
                </DropdownMenuContent>
              </DropdownMenu>
            </div>

            {leadingAction}
          </div>

          <div
            className={cn(
              'pointer-events-auto flex items-center gap-1 md:gap-1.5',
              sidebarHidden && 'h-[var(--kx-titlebar-control-size)]',
            )}
          >
            <SessionChangesIndicator sessionId={sessionId} />

            <SessionPendingApprovalsIndicator sessionId={sessionId} />

            {isProjectSession ? <SessionGoalIndicator /> : null}

            {isProjectSession ? <SessionRemindersIndicator runtimeSessionId={sessionId} /> : null}

            {isProjectSession && (
              <SessionConfigIndicator
                projectId={projectId!}
                sessionId={projectSessionId!}
                chatSessionId={sessionId}
                baseRef={projectSession?.base_ref}
                reload={reloadConfig.reload}
                isPending={reloadConfig.isPending}
                phase={reloadConfig.phase}
                canReload={canManageLifecycle}
              />
            )}

            {/* The right pane's toggle, first of the panel controls, the way a
                docked pane's toggle sits in its window's header. A detail panel
                is up (browser, terminal, files, a preview): it closes the right
                side, as ⌘I does. Otherwise it shows or hides the sections
                column. Never ⌘I's "reopen the last thing" — a button must not
                bring back a terminal the user just closed. On a phone the
                sections live in the bottom drawer, so it opens that. */}
            <Hint
              side="bottom"
              sideOffset={4}
              label={
                <span className="flex items-center gap-1.5">
                  {rightPaneLabel}
                  {!isMobileViewport && (
                    <KbdGroup>
                      <Kbd className="font-mono">{modKey}</Kbd>
                      <Kbd className="font-mono">I</Kbd>
                    </KbdGroup>
                  )}
                </span>
              }
            >
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={rightPaneLabel}
                aria-expanded={rightPaneOpen}
                aria-keyshortcuts={isMobileViewport ? undefined : 'Meta+I Control+I'}
                onClick={!isMobileViewport && isDetailPanelOpen ? toggleRightPanel : toggleActionPanel}
                data-state={rightPaneOpen ? 'open' : 'closed'}
                className="text-foreground data-[state=open]:bg-card cursor-pointer transition-colors active:scale-[0.96]"
              >
                <span className="relative inline-flex">
                  <ListBulletsIcon className="size-4" />
                  {/* Badge, not a tag: attached to this control and purely
                      informational. `setIsActionPanelOpen` clears it. */}
                  {readyChip?.sessionId === sessionId && !rightPaneOpen && (
                    <span
                      className="bg-kortix-green ring-background absolute -top-1 -right-1 size-2 rounded-full ring-2"
                      aria-hidden
                    />
                  )}
                </span>
              </Button>
            </Hint>

            <div className="hidden items-center gap-1.5 lg:flex">
              {devTools.map(({ view, label, Icon }) => (
                <Hint key={view} side="bottom" sideOffset={4} label={label}>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={label}
                    onClick={() => openSessionQuickView(view, 'header')}
                    className="text-foreground cursor-pointer transition-colors active:scale-[0.96]"
                  >
                    <Icon className="h-4 w-4" />
                  </Button>
                </Hint>
              ))}
            </div>

            {devTools.length > 0 && (
            <DropdownMenu>
              <Hint
                side="bottom"
                sideOffset={4}
                label={tI18nHardcoded.raw('i18nComplete.text96f0c06bbcb7')}
              >
                <DropdownMenuTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={tI18nHardcoded.raw('i18nComplete.text96f0c06bbcb7')}
                    className="text-foreground cursor-pointer transition-colors active:scale-[0.96] lg:hidden"
                  >
                    <Code2 className="h-4 w-4" />
                  </Button>
                </DropdownMenuTrigger>
              </Hint>

              <DropdownMenuContent align="end" className="w-44">
                {devTools.map(({ view, label, Icon }) => (
                  <DropdownMenuItem
                    key={view}
                    className="cursor-pointer"
                    onClick={() => openSessionQuickView(view, 'header')}
                  >
                    <Icon />
                    {label}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
            )}

            {/* The one Share entry point (it left the session menu). Shown to
                everyone in the session: the owner changes access here,
                everyone else reads who has it. The embed snippet lives in the
                session menu (KRTX-4639), not in the access dialog. `xs` is h-7,
                the row's 28px control size. Below `md` (the same 768px as
                `isMobileViewport`) it is the first row of the session menu. */}
            {/* Who can open the session; hover lists them. Renders for two or
                more people. */}
            {isProjectSession && projectSession && !isMobileViewport && (
              <SessionParticipantStack participants={sessionParticipants} />
            )}
            {shareInMenu && !isMobileViewport && (
              <Button
                variant="secondary"
                size="xs"
                aria-label={shareLabel}
                onClick={() => setShareOpen(true)}
                className="cursor-pointer rounded-md active:scale-[0.96]"
              >
                <Share />
                {tI18nHardcoded.raw('i18nComplete.text29887a5ff984')}
              </Button>
            )}

          </div>
        </div>
        {/* Floats under this row, anchored to it, so it tracks the titlebar
            band's height instead of guessing an offset. Null unless the route
            marked this session as started from a previous repository. */}
        {isProjectSession && <PreviousRepositoryNotice />}
      </div>

      <CompactModal sessionId={sessionId} open={compactOpen} onOpenChange={setCompactOpen} />

      {isProjectSession && (
        <>
          {/* Mounted here, not inside the chip: a successful reload can make
              the chip unmount, and a dialog that disappears mid-question is
              worse than no dialog. */}
          <SessionConfigReloadConfirm
            busyReason={reloadConfig.busyReason}
            isPending={reloadConfig.isPending}
            onConfirm={() => reloadConfig.reload({ force: true })}
            onDismiss={reloadConfig.clearBusy}
          />
          {ShareSessionModal && (
            <ShareSessionModal
              projectId={projectId!}
              session={projectSession}
              open={shareOpen}
              onOpenChange={setShareOpen}
              onSaved={() =>
                queryClient.invalidateQueries({
                  queryKey: qk.project.sessionsScope(projectId ?? ''),
                })
              }
            />
          )}
          <SessionDeleteModal
            projectId={projectId!}
            sessionId={projectSessionId!}
            sessionLabel={projectTitle}
            open={deleteOpen}
            onOpenChange={setDeleteOpen}
            onDeleted={() => router.push(uiRoutes().project(projectId))}
          />
        </>
      )}
    </>
  );
}
