'use client';

import type { Bot } from '@kortix/sdk';
import { useBots, useFeatureFlag, usePrefetchBot } from '@kortix/sdk/react';
import { MagnifyingGlassIcon, PlusIcon, SquaresFourIcon } from '@phosphor-icons/react';
import { useEffect, useMemo, useState, type KeyboardEvent } from 'react';

import { useTranslations } from '../../i18n';
import { HoverPrefetchLink } from '../../internal/components/hover-prefetch-link';
import { uiRoutes } from '../../lib/routes';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import { FadedScrollArea } from '../../primitives/faded-scroll-area';
import Hint from '../../primitives/hint';
import { InputGroupSearch, InputGroupSearchIcon, InputGroupSearchInput } from '../../primitives/input-group';
import Loading from '../../primitives/loading';
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem, useOptionalSidebar } from '../../primitives/sidebar';
import { UiLink as Link, useUiPathname, useUiRouter } from '../../providers/ui-provider';
import { createSessionOpenIntent } from '../sidebar/session-open-intent';
import { botMatches } from './bot-nav-model';
import { BotMarkTile } from '../../internal/components/bot-mark';
import { BotRowState, useBotRowPreview } from './bot-status';
import { CreateBotDialog } from './create-bot-dialog';

/** Above this many Bots the list gets a search field (the rail panel lists' threshold). */
const SEARCH_THRESHOLD = 10;

/** The Bot a `/bot/<botId>` route opens, or null on any other route. */
export function botIdFromPath(projectId: string, pathname: string | null | undefined): string | null {
  const base = uiRoutes().bots?.(projectId);
  if (!base || !pathname?.startsWith(`${base}/`)) return null;
  const segment = pathname.slice(base.length + 1).split('/')[0];
  return segment ? decodeURIComponent(segment) : null;
}

/**
 * Event handlers for a link that opens a Bot: on intent (a resting pointer,
 * focus, touch) they start the Bot's read and, when its chat is cached, the
 * chat session's open read (`usePrefetchBot`). A pointer that sweeps past
 * starts nothing (the session rows' rest delay). Never opens the chat.
 */
export function useBotOpenIntent(projectId: string, botId: string) {
  // One function per project (`usePrefetchBot`): the intent is made once per Bot.
  const prefetchBot = usePrefetchBot(projectId);
  const intent = useMemo(() => createSessionOpenIntent(() => prefetchBot(botId)), [prefetchBot, botId]);
  useEffect(() => () => intent.dispose(), [intent]);
  return {
    onMouseEnter: intent.pointerEnter,
    onMouseLeave: intent.pointerLeave,
    onFocus: intent.immediate,
    onTouchStart: intent.immediate,
  };
}

/** The Bot rows of a list: ArrowUp and ArrowDown move focus from one to the next. */
function moveBetweenRows(event: KeyboardEvent<HTMLElement>) {
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
  const rows = [...event.currentTarget.querySelectorAll<HTMLElement>('[data-bot-row]')];
  const index = rows.indexOf(document.activeElement as HTMLElement);
  if (index < 0) return;
  const next = rows[event.key === 'ArrowDown' ? Math.min(rows.length - 1, index + 1) : Math.max(0, index - 1)];
  event.preventDefault();
  next?.focus();
}

/**
 * The Bots column: the Bots only, one two-line row each in the API's order
 * (My Kortix first): the mark, the name, one muted line (the last message,
 * else the description), and a fixed trailing lane (the unread dot, else the
 * working ring; never a count). Above 10 Bots a search field sits on top.
 * What waits on the person (asks, results to review, what closed today) lives
 * on the Tasks page and in Review, not here.
 *
 * One column, two hosts: the sidebar panel beside the rail, and the Bots
 * page's own column under the agent rail. The plain sidebar draws the same
 * rows, one line each (`BotSidebarRow compact`, project-bots-nav.tsx). It reads the same `useBots` cache
 * entry as the page and the rail. ArrowUp and ArrowDown move between the Bot rows.
 */
export function BotSidebarList({ projectId }: { projectId: string }) {
  const t = useTranslations('botPage');
  const flag = useFeatureFlag(projectId, 'kortix_bot');
  // The same cache entry as the rail and the Bots page (`archived: true`); v1 has no archived Bots, so none are drawn.
  const bots = useBots(flag.enabled ? projectId : null, { archived: true });
  const pathname = useUiPathname();
  const openBotId = botIdFromPath(projectId, pathname);
  const [query, setQuery] = useState('');

  const all = (bots.data ?? []).filter((bot) => !bot.archived_at);
  const needle = query.trim().toLowerCase();
  const shown = all.filter((bot) => botMatches(bot, needle));

  // A row click never marks a Bot read: a Cmd/Ctrl-click opens it in a background tab nobody reads yet.
  // The open Bot's chat marks itself read while it is visible (`BotView`).

  // The flag answered no: nothing to list (a spinner here would never stop).
  if (!flag.isLoading && !flag.enabled) return null;

  let body;
  if (flag.isLoading || bots.isLoading) {
    body = (
      <li aria-busy className="flex h-8 items-center px-2">
        <Loading className="size-4" />
      </li>
    );
  } else if (bots.isError) {
    body = (
      <li className="text-muted-foreground flex items-center gap-2 px-2 py-1.5 text-sm">
        <span className="truncate">{t('sidebar.loadFailed')}</span>
        <Button variant="ghost" className="shrink-0" onClick={() => void bots.refetch()}>
          {t('tryAgain')}
        </Button>
      </li>
    );
  } else if (all.length === 0) {
    body = <li className="text-muted-foreground px-2 py-1.5 text-sm">{t('sidebar.empty')}</li>;
  } else if (shown.length === 0) {
    body = <li className="text-muted-foreground px-2 py-1.5 text-sm">{t('sidebar.noMatch')}</li>;
  } else {
    body = shown.map((bot) => (
      <BotSidebarRow
        key={bot.bot_id}
        projectId={projectId}
        bot={bot}
        open={bot.bot_id === openBotId}
      />
    ));
  }

  return (
    <div className="flex h-full min-h-0 flex-col gap-2">
      {all.length > SEARCH_THRESHOLD ? (
        <div className="px-2">
          <InputGroupSearch>
            <InputGroupSearchIcon>
              <MagnifyingGlassIcon />
            </InputGroupSearchIcon>
            <InputGroupSearchInput
              size="sm"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t('sidebar.search')}
              aria-label={t('sidebar.search')}
            />
          </InputGroupSearch>
        </div>
      ) : null}
      <FadedScrollArea fadeColor="from-sidebar" rootClassName="min-h-0 flex-1" className="h-full min-h-0">
        <div className="flex flex-col gap-4 pb-4">
          <SidebarMenu aria-label={t('title')} className="gap-0.5" onKeyDown={moveBetweenRows}>
            {body}
          </SidebarMenu>
        </div>
      </FadedScrollArea>
    </div>
  );
}

/**
 * One Bot on two lines: the 32px mark, the name in title ink over one muted
 * line, and a fixed trailing lane so every name ends on one x. Every row has
 * the same height whether or not it has a second line, so rows never change
 * rhythm; a name alone sits centred on the mark. The open row is the soft
 * `bg-active` fill. The mark's left edge is the row's `pl-2`, the same x as
 * the panel title above it.
 *
 * `compact`: one line in the main sidebar's nav rhythm (the plain sidebar's
 * Bots section): the 18px mark on the nav icons' lane, the name, the same
 * trailing lane. No second line.
 */
export function BotSidebarRow({
  projectId,
  bot,
  open,
  compact = false,
}: {
  projectId: string;
  bot: Bot;
  open: boolean;
  compact?: boolean;
}) {
  const sidebar = useOptionalSidebar();
  const preview = useBotRowPreview(bot);
  const intent = useBotOpenIntent(projectId, bot.bot_id);
  const href = uiRoutes().bots?.(projectId, bot.bot_id);
  if (!href) return null;
  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        asChild
        isActive={open}
        tooltip={compact ? bot.name : undefined}
        className={cn(
          'text-sidebar-foreground [&_[data-slot=agent-mark]>svg]:size-auto!',
          compact ? 'gap-2' : 'h-13 gap-3 rounded-xl px-2',
        )}
      >
        <HoverPrefetchLink
          {...intent}
          href={href}
          prefetch
          data-bot-row=""
          aria-current={open ? 'page' : undefined}
          onClick={() => {
            if (sidebar?.isMobile) sidebar.setOpenMobile(false);
          }}
        >
          {/* The nav icons above are `size-4`: the tile is 2px wider, and `-mx-px` puts it on the same 1rem lane, so marks and names line up. */}
          {compact ? <BotMarkTile bot={bot} tile={18} className="-mx-px size-[calc(var(--spacing)*4+2px)]!" /> : <BotMarkTile bot={bot} size={21} tile={32} />}
          {compact ? (
            <span className="min-w-0 flex-1 truncate">{bot.name}</span>
          ) : (
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="text-foreground truncate text-sm leading-tight font-medium">{bot.name}</span>
              {preview ? (
                <span className="text-muted-foreground truncate text-xs leading-tight font-normal">{preview}</span>
              ) : null}
            </span>
          )}
          {/* A lane at the row's end, at least 22px, so every name ends on one x whether or not it has a
              state. It grows for a wide count ("99+"): the menu button truncates its last child, and a
              fixed lane clipped the count's left edge. */}
          <span className="flex min-w-6 shrink-0 items-center justify-end">
            <BotRowState projectId={projectId} bot={bot} />
          </span>
        </HoverPrefetchLink>
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}

/**
 * The Bots title row's actions, at the row's right edge: New Bot (+), then
 * All bots (the grid, to the Bots page, whose header links the templates).
 * Any workspace member may create a Bot (the API's rule).
 *
 * `onCreate`: the host's own create dialog (the Bots page). Without it, +
 * opens a dialog here and then the new Bot.
 */
export function BotRailActions({ projectId, onCreate }: { projectId: string; onCreate?: () => void }) {
  const t = useTranslations('botPage');
  const router = useUiRouter();
  const [creating, setCreating] = useState(false);
  const href = uiRoutes().bots?.(projectId);
  if (!href) return null;
  const control = 'text-muted-foreground hover:text-foreground data-[state=open]:text-foreground';
  return (
    // `-mr-1.75` cancels the `icon` button's inset: the last glyph ends on the row's edge.
    <div className="-mr-1.75 flex shrink-0 items-center gap-0.5">
      <Hint label={t('newBot')} side="bottom">
        <Button
          variant="ghost"
          size="icon"
          className={control}
          aria-label={t('newBot')}
          onClick={() => (onCreate ? onCreate() : setCreating(true))}
        >
          <PlusIcon />
        </Button>
      </Hint>
      <Hint label={t('sidebar.allBots')} side="bottom">
        <Button asChild variant="ghost" size="icon" className={control}>
          <Link href={href} prefetch aria-label={t('sidebar.allBots')}>
            <SquaresFourIcon />
          </Link>
        </Button>
      </Hint>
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
