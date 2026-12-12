'use client';

import { useBots, useFeatureFlag } from '@kortix/sdk/react';
import { CirclesThreePlusIcon, DotsThreeIcon, ListChecksIcon, MagnifyingGlassIcon, PushPinSlashIcon, RobotIcon } from '@phosphor-icons/react';
import { useState, type MouseEvent, type ReactNode } from 'react';

import { useTranslations } from '../../i18n';
import { SidebarGlyph as PanelLeft } from '../../icons/sidebar-toggle';
import { Home } from '../../internal/icons/home';
import { CustomizeGlyph, useCapabilityAccess } from '../../internal/layout/project-settings-nav';
import { adminPath, uiRoutes } from '../../lib/routes';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from '../../primitives/context-menu';
import Hint from '../../primitives/hint';
import { Kbd, KbdGroup } from '../../primitives/kbd';
import { Popover, PopoverContent, PopoverTrigger } from '../../primitives/popover';
import { SidebarMenu, useSidebar } from '../../primitives/sidebar';
import { UiLink as Link, useUiPathname } from '../../providers/ui-provider';
import { botIdFromPath } from '../bots/bot-sidebar-list';
import { BotMarkTile } from '../../internal/components/bot-mark';
import { chatSidebarLayout } from '../bots/bot-nav-model';
import { CountBadge } from '../../primitives/count-badge';
import { useTasksHref, useTasksNavCount } from './footer/project-tasks-nav';
import { ProjectNavItems } from './project-nav-items';
import { isRailPanelPage, type RailPanelPage } from './rail-page-panel';
import { PinnedRailItem, useRailPins, type PinnablePage } from './rail-pins';

const isMac = typeof navigator !== 'undefined' && /Mac|iPod|iPhone|iPad/.test(navigator.platform);
const modSymbol = isMac ? '⌘' : 'Ctrl';
/** Every rail control: Button size `icon` (`size-8`), `rounded-lg`, with a ~17px glyph (`size-4.5`). */
// `!`: Button's own `[&_svg:not([class*='size-'])]:size-4` is more specific and kept every
// Phosphor glyph at its own size while Home (which carries a size class) took ours.
export const RAIL_CONTROL = 'shrink-0 rounded-lg [&_svg]:size-4.5!';
/** The gap between a `size-9` rail item and its name; a `size-8` control adds 2px so every name starts at one x. */
export const RAIL_HINT_OFFSET = 10;

/**
 * The project's icon rail (desktop, flag `sidebar_rail`): fixed at the
 * window's left edge beside the sidebar panel, on screen whether the panel is
 * open or not.
 *
 * Top: Home (the panel's sessions), Tasks (`kortix_bot`: an orange corner dot
 * while a task needs the viewer or is ready for review, the count in its
 * hint), Bots (`kortix_bot`, no dot; on a Bot's page that Bot's mark sits
 * right under it), Search (the command palette), Spaces
 * (`session_groups`), the pages pinned from More (each More row has a pin;
 * kept per workspace in this browser; right-click or double-click one to hide
 * it), then More (a menu of every other page: Review, Drive, Apps,
 * Goals, Artifacts; with `chat` on, Review stays first in the Spaces list).
 * Bottom: Help, Customize (workspace settings), and the panel toggle. The
 * toggle hides the panel, never the rail.
 *
 * Hovering Home shows the panel on the sessions, hovering Spaces on the
 * spaces, Bots, Apps, Artifacts or Goals on that page's items, and Customize on the
 * workspace settings list, wherever the page is. Collapsed, the hover peeks
 * the panel (the same hover intent as the edge strip it replaces); docked
 * open, it swaps the panel's list until the pointer leaves the rail and the panel.
 */
export function ProjectRail({
  projectId,
  onOpenSearch,
  help,
  settingsOpen,
  onPeek,
  onPreviewEnter,
  onPreviewLeave,
}: {
  projectId: string;
  /** A hover on Home, Spaces, Customize, Bots, Apps, Artifacts or Goals: the panel shows that list. */
  onPeek: (section: 'home' | 'spaces' | 'customize' | RailPanelPage) => void;
  /** Docked open: a hover on one of those items starts the panel's list preview. */
  onPreviewEnter: () => void;
  /** Docked open: the pointer left the item; the preview ends unless it reaches the panel. */
  onPreviewLeave: () => void;
  onOpenSearch?: () => void;
  /** The help menu's own icon trigger (apps/web passes `HelpMenu`). */
  help?: ReactNode;
  /** The route is workspace settings: Customize is the current item. */
  settingsOpen: boolean;
}) {
  const t = useTranslations('sidebar');
  const tRail = useTranslations('sidebar.iconRail');
  const tGroups = useTranslations('sidebar.sessionGroups');
  const { state, toggleSidebar, peekEnter, peekLeave } = useSidebar();
  const pathname = useUiPathname();
  const collapsed = state === 'collapsed';
  const [moreOpen, setMoreOpen] = useState(false);
  const railPins = useRailPins(projectId);
  /** The pointer handlers that show the panel on one list: peek when collapsed, preview when docked open. */
  const hoverShows = (section: 'home' | 'spaces' | 'customize' | RailPanelPage) => ({
    onPointerEnter: () => {
      onPeek(section);
      (collapsed ? peekEnter : onPreviewEnter)();
    },
    onPointerLeave: collapsed ? peekLeave : onPreviewLeave,
  });

  const groupsOn = useFeatureFlag(projectId, 'session_groups').enabled;
  const spacesHref = groupsOn ? (uiRoutes().sessionSpaces?.(projectId) ?? null) : null;
  const onSpaces = !!spacesHref && !!pathname && (pathname === spacesHref || pathname.startsWith(`${spacesHref}/`));
  // Kortix Bot (`kortix_bot`): bots work in the background and bring back a result. One page, under Home.
  const botOn = useFeatureFlag(projectId, 'kortix_bot').enabled;
  const botHref = botOn ? (uiRoutes().bots?.(projectId) ?? null) : null;
  // The template library is part of Bots: the rail keeps Bots current there.
  const botTemplatesHref = botOn ? (uiRoutes().botTemplates?.(projectId) ?? null) : null;
  const onBot =
    !!pathname &&
    ((!!botHref && (pathname === botHref || pathname.startsWith(`${botHref}/`))) ||
      (!!botTemplatesHref && pathname === botTemplatesHref));
  // The Bots page's cache entry (archived included): the rail adds no request of its own.
  const bots = useBots(botHref ? projectId : null, { archived: true });
  // On `/bot/<botId>` the open Bot gets its own rail item under Bots, until the route leaves it.
  const openBotId = botIdFromPath(projectId, pathname);
  const openBot = openBotId ? (bots.data ?? []).find((bot) => bot.bot_id === openBotId) : undefined;
  const openBotHref = openBot ? (uiRoutes().bots?.(projectId, openBot.bot_id) ?? null) : null;
  // `chat` on: Review is the first row of the panel's Spaces list, so More leaves it out.
  // With Bots on, `chat` no longer changes the sidebar (`chatSidebarLayout`).
  const chat = chatSidebarLayout({ chat: useFeatureFlag(projectId, 'chat').enabled === true, kortixBot: botOn === true });

  const access = useCapabilityAccess(projectId);
  const customizeHref =
    access.settled && access.tabs.length > 0
      ? access.tabs.includes('agent')
        ? adminPath(projectId, 'agents')
        : adminPath(projectId)
      : null;

  /** One pinned page: right-click or double-click for Hide tab; Apps, Artifacts and Goals peek the panel on hover. */
  const renderPin = (id: PinnablePage) => (
        <PinnedRailItem
          key={id}
          projectId={projectId}
          id={id}
          render={(page, current) => (
            <ContextMenu>
              <ContextMenuTrigger
                asChild
                onDoubleClick={(event) => {
                  // A double-click opens the same menu, at the pointer.
                  event.currentTarget.dispatchEvent(
                    new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: event.clientX, clientY: event.clientY }),
                  );
                }}
              >
                <span className="flex">
                  {/* Apps, Artifacts, Goals: a hover shows the panel on the page's list, as Home and Spaces do. */}
                  <RailButton
                    label={page.label}
                    href={page.href}
                    current={current}
                    {...(isRailPanelPage(id) ? hoverShows(id) : {})}
                  >
                    {page.icon}
                  </RailButton>
                </span>
              </ContextMenuTrigger>
              <ContextMenuContent>
                <ContextMenuItem onClick={() => railPins.toggle(id)}>
                  <PushPinSlashIcon />
                  {tRail('unpinTab')}
                </ContextMenuItem>
              </ContextMenuContent>
            </ContextMenu>
          )}
        />
  );

  return (
    <nav aria-label={tRail('navigation')} className="flex h-full w-full flex-col items-center gap-1 py-2">
      {/* The desktop app's window controls sit in the top-left band (0 on the web): the rail starts below it. */}
      <div aria-hidden className="h-(--kx-titlebar-inset) shrink-0" />
      <RailButton
        label={tRail('home')}
        href={uiRoutes().project(projectId)}
        current={!settingsOpen && !onSpaces && !onBot}
        {...hoverShows('home')}
      >
        <Home />
      </RailButton>
      {/* Bots on: Tasks above Bots. Tasks carries the dot while a task waits on the person;
          Bots carries none (a Bot row shows only unread or working, in the panel). */}
      <RailTasksButton projectId={projectId} />
      {botHref ? (
        <RailButton label={tRail('bot')} href={botHref} current={onBot} {...hoverShows('bots')}>
          <RobotIcon />
        </RailButton>
      ) : null}
      {openBot && openBotHref ? (
        <RailButton
          label={openBot.name}
          href={openBotHref}
          current
          className="[&_[data-slot=agent-mark]>svg]:size-auto!"
        >
          <BotMarkTile bot={openBot} />
        </RailButton>
      ) : null}
      {onOpenSearch ? (
        <RailButton
          label={
            <span className="flex items-center gap-1.5">
              {t('search')}
              <KbdGroup>
                <Kbd>{modSymbol}</Kbd>
                <Kbd>K</Kbd>
              </KbdGroup>
            </span>
          }
          ariaLabel={t('search')}
          onClick={onOpenSearch}
        >
          <MagnifyingGlassIcon />
        </RailButton>
      ) : null}
      {/* Review sits right after Search, ahead of Spaces, when it is pinned. */}
      {railPins.pins.filter((id) => id === 'review').map(renderPin)}
      {spacesHref ? (
        <RailButton
          label={tGroups('heading')}
          href={spacesHref}
          current={onSpaces}
          {...hoverShows('spaces')}
        >
          <CirclesThreePlusIcon />
        </RailButton>
      ) : null}
      {/* The pages pinned from More, above it, in pin order. Right-click or
          double-click one for Hide tab. A page this workspace stops offering drops out. */}
      {railPins.pins.filter((id) => id !== 'review').map(renderPin)}
      <Popover open={moreOpen} onOpenChange={setMoreOpen}>
        <Hint side="right" alignOffset={0} label={tRail('more')}>
          <PopoverTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label={tRail('more')}
              className={cn(RAIL_CONTROL, 'text-muted-foreground hover:text-foreground', moreOpen && 'bg-sidebar-accent text-foreground')}
            >
              <DotsThreeIcon weight="bold" />
            </Button>
          </PopoverTrigger>
        </Hint>
        {/* Every other page, each row with its own flag and permission gate; Apps keeps its hover card.
            No counts here. */}
        <PopoverContent side="right" align="start" className="w-56 p-1" onClick={() => setMoreOpen(false)}>
          <SidebarMenu>
            <ProjectNavItems
              projectId={projectId}
              review={!chat}
              bots={false}
              customize={false}
              pin={railPins}
              counts={false}
            />
          </SidebarMenu>
        </PopoverContent>
      </Popover>

      <div className="mt-auto flex flex-col items-center gap-1">
        {/* The help menu brings its own trigger: sized here to match the rail. */}
        {help ? <div className="[&_button]:size-8 [&_button]:rounded-lg [&_svg]:size-4.5!">{help}</div> : null}
        {customizeHref ? (
          <RailButton
            label={t('customize')}
            href={customizeHref}
            current={settingsOpen}
            {...hoverShows('customize')}
          >
            <CustomizeGlyph />
          </RailButton>
        ) : null}
        <RailButton
          label={
            <span className="flex items-center gap-1.5">
              {collapsed ? t('pin') : t('collapse')}
              <KbdGroup>
                <Kbd>{modSymbol}</Kbd>
                <Kbd>B</Kbd>
              </KbdGroup>
            </span>
          }
          ariaLabel={collapsed ? t('pin') : t('collapse')}
          onClick={toggleSidebar}
        >
          <PanelLeft className="cn-rtl-flip" />
        </RailButton>
      </div>
    </nav>
  );
}

/**
 * One rail control: an `icon` button, or a link when `href` is set, with its
 * name in a hint on the right. Hover changes color only.
 */
export function RailButton({
  label,
  ariaLabel,
  href,
  current,
  onClick,
  onPointerEnter,
  onPointerLeave,
  className: extraClassName,
  children,
}: {
  label: ReactNode;
  /** Required when `label` is not plain text. */
  ariaLabel?: string;
  href?: string | null;
  current?: boolean;
  onClick?: (event: MouseEvent<HTMLButtonElement>) => void;
  onPointerEnter?: () => void;
  onPointerLeave?: () => void;
  className?: string;
  children: ReactNode;
}) {
  const name = ariaLabel ?? (typeof label === 'string' ? label : undefined);
  // `relative`: a corner overlay (the Bots needs-you dot) positions against the button.
  const className = cn(
    RAIL_CONTROL,
    'relative text-muted-foreground hover:text-foreground',
    current && 'bg-sidebar-accent text-foreground',
    extraClassName,
  );
  return (
    // Always to the right, centred on the item, at the same distance from the rail as the larger
    // agent tiles (`size-9`, offset 10): never flipped over the item above or below.
    <Hint side="right" align="center" alignOffset={0} sideOffset={RAIL_HINT_OFFSET + 2} avoidCollisions={false} label={label}>
      {href ? (
        <Button asChild variant="ghost" size="icon" className={className}>
          <Link
            href={href}
            prefetch
            aria-label={name}
            aria-current={current ? 'page' : undefined}
            onPointerEnter={onPointerEnter}
            onPointerLeave={onPointerLeave}
          >
            {children}
          </Link>
        </Button>
      ) : (
        <Button
          type="button"
          variant="ghost"
          size="icon"
          aria-label={name}
          aria-current={current ? 'page' : undefined}
          onClick={onClick}
          onPointerEnter={onPointerEnter}
          onPointerLeave={onPointerLeave}
          className={className}
        >
          {children}
        </Button>
      )}
    </Hint>
  );
}

/**
 * The rail's Tasks button (`kortix_bot`): the caller's Bot tasks, with a 6px
 * corner dot while any of them needs the person or is ready for review
 * (`tasksNavCount`); the count is in its name. Shared by the icon rail and
 * the agent rail. Nothing while the flag is off.
 */
export function RailTasksButton({ projectId }: { projectId: string }) {
  const t = useTranslations('sidebar');
  const pathname = useUiPathname();
  const href = useTasksHref(projectId);
  const count = useTasksNavCount(projectId, !!href);
  if (!href) return null;
  const path = href.split('?')[0]!;
  const current = !!pathname && (pathname === path || pathname.startsWith(`${path}/`));
  return (
    <RailButton
      label={
        count > 0 ? (
          <span className="flex items-center gap-1.5">
            {t('tasks')}
            <CountBadge count={count} tone="waiting" />
          </span>
        ) : (
          t('tasks')
        )
      }
      ariaLabel={count > 0 ? t('tasksCount', { count }) : t('tasks')}
      href={href}
      current={current}
    >
      <ListChecksIcon />
      {count > 0 ? (
        // A 6px dot on the button's top-right corner, cut out of the rail by a 2px ring
        // in the rail's own background, so it reads on hover and current fills too.
        <span aria-hidden className="bg-kortix-orange ring-background absolute top-1 right-1 size-1.5 rounded-full ring-2" />
      ) : null}
    </RailButton>
  );
}
