'use client';

import type { Bot } from '@kortix/sdk';
import { useBots, useFeatureFlag } from '@kortix/sdk/react';
import { DotsThreeIcon, MagnifyingGlassIcon, PlusIcon, SquaresFourIcon } from '@phosphor-icons/react';
import { useState } from 'react';
import { create } from 'zustand';

import { useTranslations } from '../../i18n';
import { HoverPrefetchLink } from '../../internal/components/hover-prefetch-link';
import { uiRoutes } from '../../lib/routes';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../../primitives/dropdown-menu';
import { FadedScrollArea } from '../../primitives/faded-scroll-area';
import Hint from '../../primitives/hint';
import { InputGroupSearch, InputGroupSearchIcon, InputGroupSearchInput } from '../../primitives/input-group';
import Loading from '../../primitives/loading';
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem, useOptionalSidebar } from '../../primitives/sidebar';
import { UiLink as Link, useUiPathname, useUiRouter } from '../../providers/ui-provider';
import { BotMarkTile, BotRowState, useBotRowPreview } from './bot-status';
import { CreateBotDialog } from './create-bot-dialog';

/** Above this many Bots the list gets a search field (the rail panel lists' threshold). */
const SEARCH_THRESHOLD = 10;

/**
 * "Show archived" from the title row's ⋯ menu. The title row and the list are
 * separate trees (the sidebar header and its content), so they share it here.
 * In memory: a reload starts with the archived Bots hidden again.
 */
const useShowArchivedBots = create<{ shown: boolean; setShown: (shown: boolean) => void }>((set) => ({
  shown: false,
  setShown: (shown) => set({ shown }),
}));

/** The Bot a `/bot/<botId>` route opens, or null on any other route. */
export function botIdFromPath(projectId: string, pathname: string | null | undefined): string | null {
  const base = uiRoutes().bots?.(projectId);
  if (!base || !pathname?.startsWith(`${base}/`)) return null;
  const segment = pathname.slice(base.length + 1).split('/')[0];
  return segment ? decodeURIComponent(segment) : null;
}

/** The order of every Bot list: open items first (most first), then the latest activity. */
export function sortBots(bots: readonly Bot[]): Bot[] {
  return [...bots].sort(
    (a, b) => b.open_inbox_count - a.open_inbox_count || b.updated_at.localeCompare(a.updated_at),
  );
}

/**
 * The Bots list, one two-line row per Bot: its mark, its name, one muted line
 * under it (the live state, else the description), and a fixed trailing lane
 * with the open-item count or the live dot. Archived Bots (only a person who
 * can configure them gets them) follow the rest, in meta ink, when "Show
 * archived" is on in the title row's ⋯ menu, or when a search matches them.
 * No group title: the muted row says it. Above 10 Bots a search field sits on top.
 *
 * One list, two hosts: the sidebar panel beside the rail, and the Bots page's
 * own column where the rail is off. It reads the same `useBots` cache entry
 * as the page and the rail.
 */
export function BotSidebarList({ projectId }: { projectId: string }) {
  const t = useTranslations('botPage');
  const flag = useFeatureFlag(projectId, 'kortix_bot');
  const bots = useBots(flag.enabled ? projectId : null, { archived: true });
  const pathname = useUiPathname();
  const openBotId = botIdFromPath(projectId, pathname);
  const [query, setQuery] = useState('');
  const showArchived = useShowArchivedBots((state) => state.shown);

  const all = bots.data ?? [];
  const needle = query.trim().toLowerCase();
  const matches = (bot: Bot) => !needle || bot.name.toLowerCase().includes(needle);
  const active = sortBots(all.filter((bot) => !bot.archived_at));
  const archived = sortBots(all.filter((bot) => !!bot.archived_at));
  const shownActive = active.filter(matches);
  // A search reaches into the archived group: its matches show with the toggle off.
  // The open Bot shows too, so the row that marks the page never disappears.
  const shownArchived = archived.filter(
    (bot) => (needle ? matches(bot) : showArchived || bot.bot_id === openBotId),
  );

  let body;
  if (!flag.enabled || bots.isLoading) {
    body = (
      <li aria-busy className="flex h-8 items-center px-2">
        <Loading className="size-4" />
      </li>
    );
  } else if (bots.isError) {
    body = (
      <li className="text-muted-foreground flex items-center gap-2 px-2 py-1.5 text-sm">
        <span className="truncate">{t('sidebar.loadFailed')}</span>
        <button
          type="button"
          onClick={() => void bots.refetch()}
          className="text-foreground focus-visible:ring-ring shrink-0 rounded-sm outline-none hover:underline focus-visible:ring-2"
        >
          {t('tryAgain')}
        </button>
      </li>
    );
  } else if (active.length === 0 && shownArchived.length === 0 && !needle) {
    body = <li className="text-muted-foreground px-2 py-1.5 text-sm">{t('sidebar.empty')}</li>;
  } else if (shownActive.length + shownArchived.length === 0) {
    body = <li className="text-muted-foreground px-2 py-1.5 text-sm">{t('sidebar.noMatch')}</li>;
  } else {
    body = (
      <>
        {shownActive.map((bot) => (
          <BotSidebarRow key={bot.bot_id} projectId={projectId} bot={bot} open={bot.bot_id === openBotId} />
        ))}
        {shownArchived.map((bot) => (
          <BotSidebarRow key={bot.bot_id} projectId={projectId} bot={bot} open={bot.bot_id === openBotId} />
        ))}
      </>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col gap-2">
      {active.length > SEARCH_THRESHOLD ? (
        <div className="px-2">
          <InputGroupSearch>
            <InputGroupSearchIcon>
              <MagnifyingGlassIcon />
            </InputGroupSearchIcon>
            <InputGroupSearchInput
              size="xs"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t('sidebar.search')}
              aria-label={t('sidebar.search')}
            />
          </InputGroupSearch>
        </div>
      ) : null}
      <FadedScrollArea fadeColor="from-sidebar" rootClassName="min-h-0 flex-1" className="h-full min-h-0">
        <SidebarMenu aria-label={t('title')} className="gap-0.5">
          {body}
        </SidebarMenu>
      </FadedScrollArea>
    </div>
  );
}

/**
 * One Bot on two lines: the 32px mark, the name in title ink over one muted
 * line, and a fixed trailing lane so every name ends on one x. Every row has
 * the same 48px height whether or not it has a second line, so rows never
 * change rhythm; a name alone sits centred on the mark. The open row is the
 * soft `bg-active` fill. The mark's left edge is the row's `pl-2`, the same
 * x as the panel title above it.
 */
function BotSidebarRow({ projectId, bot, open }: { projectId: string; bot: Bot; open: boolean }) {
  const sidebar = useOptionalSidebar();
  const preview = useBotRowPreview(bot);
  const href = uiRoutes().bots?.(projectId, bot.bot_id);
  if (!href) return null;
  const archived = !!bot.archived_at;
  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        asChild
        isActive={open}
        className="text-sidebar-foreground h-13 gap-3 rounded-lg px-2 [&_[data-slot=agent-mark]>svg]:size-auto!"
      >
        <HoverPrefetchLink
          href={href}
          prefetch
          aria-current={open ? 'page' : undefined}
          onClick={() => {
            if (sidebar?.isMobile) sidebar.setOpenMobile(false);
          }}
        >
          <BotMarkTile bot={bot} size={21} tile={32} className={cn(archived && 'opacity-60')} />
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span
              className={cn(
                'truncate text-sm leading-tight font-medium',
                archived ? 'text-muted-foreground' : 'text-foreground',
              )}
            >
              {bot.name}
            </span>
            {preview ? (
              <span className="text-muted-foreground truncate text-xs leading-tight font-normal">{preview}</span>
            ) : null}
          </span>
          {/* A fixed lane at the row's end, so every name ends on one x whether or not it has a state. */}
          <span className="flex w-6 shrink-0 items-center justify-end">
            <BotRowState bot={bot} />
          </span>
        </HoverPrefetchLink>
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}

/**
 * The Bots title row's actions, at the row's right edge: All bots (the grid,
 * to the Bots page), New bot (+), then the list's ⋯ menu (View templates,
 * and Show archived for a viewer who has archived Bots). Any workspace member
 * may create a Bot (the API's rule).
 *
 * `onCreate`: the host's own create dialog (the Bots page). Without it, +
 * opens a dialog here and then the new Bot.
 */
export function BotRailActions({ projectId, onCreate }: { projectId: string; onCreate?: () => void }) {
  const t = useTranslations('botPage');
  const router = useUiRouter();
  const flag = useFeatureFlag(projectId, 'kortix_bot');
  const bots = useBots(flag.enabled ? projectId : null, { archived: true });
  const showArchived = useShowArchivedBots((state) => state.shown);
  const setShowArchived = useShowArchivedBots((state) => state.setShown);
  const [creating, setCreating] = useState(false);
  const href = uiRoutes().bots?.(projectId);
  if (!href) return null;
  const templatesHref = uiRoutes().botTemplates?.(projectId) ?? null;
  const hasArchived = (bots.data ?? []).some((bot) => !!bot.archived_at);
  const control = 'text-muted-foreground hover:text-foreground data-[state=open]:text-foreground';
  return (
    // `-mr-1.75` cancels the `icon-base` button's inset: the last glyph ends on the row's edge.
    <div className="-mr-1.75 flex shrink-0 items-center gap-0.5">
      <Hint label={t('sidebar.allBots')} side="bottom">
        <Button asChild variant="ghost" size="icon-base" className={control}>
          <Link href={href} prefetch aria-label={t('sidebar.allBots')}>
            <SquaresFourIcon className="size-4" />
          </Link>
        </Button>
      </Hint>
      <Hint label={t('newBot')} side="bottom">
        <Button
          variant="ghost"
          size="icon-base"
          className={control}
          aria-label={t('newBot')}
          onClick={() => (onCreate ? onCreate() : setCreating(true))}
        >
          <PlusIcon className="size-4" />
        </Button>
      </Hint>
      {templatesHref || hasArchived ? (
        <DropdownMenu>
          <Hint label={t('sidebar.moreOptions')} side="bottom">
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" size="icon-base" className={control} aria-label={t('sidebar.moreOptions')}>
                <DotsThreeIcon weight="bold" className="size-4" />
              </Button>
            </DropdownMenuTrigger>
          </Hint>
          <DropdownMenuContent align="end" className="min-w-48">
            {templatesHref ? (
              <DropdownMenuItem asChild inset={hasArchived} className="cursor-pointer">
                <Link href={templatesHref} prefetch>
                  {t('viewTemplates')}
                </Link>
              </DropdownMenuItem>
            ) : null}
            {hasArchived ? (
              <DropdownMenuCheckboxItem indicator="checkbox" checked={showArchived} onCheckedChange={setShowArchived}>
                {t('sidebar.showArchived')}
              </DropdownMenuCheckboxItem>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
      {onCreate ? null : (
        <CreateBotDialog
          projectId={projectId}
          open={creating}
          onOpenChange={setCreating}
          onCreated={(bot) => {
            const to = uiRoutes().bots?.(projectId, bot.bot_id);
            if (to) router.push(to);
          }}
        />
      )}
    </div>
  );
}
