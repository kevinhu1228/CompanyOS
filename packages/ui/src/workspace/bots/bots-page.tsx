'use client';

import type { Bot } from '@kortix/sdk';
import { useBots, useFeatureFlag } from '@kortix/sdk/react';
import { PlusIcon, RobotIcon } from '@phosphor-icons/react';
import { useState, type ReactNode } from 'react';

import { AgentCoverCard } from '../../customize/agents/agent-cover-card';
import { CatalogNoMatch } from '../../customize/shared/catalog/catalog-empty-state';
import { GRID_CLASSNAME } from '../../customize/shared/catalog/catalog-grid-tokens';
import { FeatureGateScreen } from '../../customize/shared/feature-gate-screen';
import { useLocale, useTranslations } from '../../i18n';
import { useIsMobile } from '../../internal/hooks';
import { ProjectPageHeader } from '../../internal/layout/project-page-header';
import { SidebarToggle } from '../../internal/layout/sidebar-toggle';
import { relativeTime } from '../../internal/lib/relative-time';
import { uiRoutes } from '../../lib/routes';
import { Button } from '../../primitives/button';
import { EmptyArt } from '../../primitives/empty-art';
import { EmptyState } from '../../primitives/empty-state';
import { ErrorState } from '../../primitives/error-state';
import { ExpandableSearch } from '../../primitives/expandable-search';
import Loading from '../../primitives/loading';
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from '../../primitives/resizable';
import { useOptionalSidebar } from '../../primitives/sidebar';
import { UiLink as Link, useUiRouter } from '../../providers/ui-provider';
import { BotRailActions, BotSidebarList, sortBots } from './bot-sidebar-list';
import { botMarkSlug, BotRowState } from './bot-status';
import { BotView } from './bot-view';
import { BOT_TEMPLATE_SHORTCUTS, findBotTemplate, type BotTemplate } from './bot-templates';
import { CreateBotDialog } from './create-bot-dialog';

/** The template library, from the same entry point (`@kortix/ui/workspace/bots/bots-page`). */
export { BotTemplatesPage } from './bot-templates-page';

/** The one leading slot of every row and group header: all names start on one x. */
const LEAD = 'flex w-5 shrink-0 justify-center';

type HomeGroup = 'needsYou' | 'working' | 'idle' | 'archived';
/** Order of urgency: what waits on the viewer, what runs, what rests. */
const GROUP_ORDER: readonly HomeGroup[] = ['needsYou', 'working', 'idle', 'archived'];

function groupOf(bot: Bot): HomeGroup {
  if (bot.archived_at) return 'archived';
  if (bot.open_inbox_count > 0 || bot.status === 'waiting') return 'needsYou';
  if (bot.status === 'working') return 'working';
  return 'idle';
}

/**
 * `/workspaces/<id>/bot[/<botId>]` (flag `kortix_bot`). Bots are the point of
 * contact: a person chats with a Bot, and the Bot does the work in the
 * background and brings back the result.
 *
 * `/bot`: the Bots home, every Bot in groups by what it needs, or the first-Bot
 * empty state with template shortcuts. `/bot/<botId>`: the Bot's chat. With
 * the icon rail the sidebar panel lists the Bots; without it the chat page
 * keeps its own resizable Bots column, the same `BotSidebarList`. Below `md`
 * the chat stands alone.
 */
export function BotsPage({ projectId, botId = null }: { projectId: string; botId?: string | null }) {
  const t = useTranslations('botPage');
  const flag = useFeatureFlag(projectId, 'kortix_bot');
  const railFlag = useFeatureFlag(projectId, 'sidebar_rail').enabled;
  const isMobile = useIsMobile();
  // Archived Bots come too: the API adds only the ones the viewer can configure (and so unarchive).
  const bots = useBots(flag.enabled ? projectId : null, { archived: true });
  const router = useUiRouter();
  const [creating, setCreating] = useState(false);
  // A template shortcut opens the dialog at its form, filled from that template.
  const [startTemplateId, setStartTemplateId] = useState<string | null>(null);
  const startCreating = (templateId: string | null = null) => {
    setStartTemplateId(templateId);
    setCreating(true);
  };

  if (flag.isLoading) return null;
  if (!flag.enabled) {
    return <FeatureGateScreen featureKey="kortix_bot" featureName={t('title')} description={t('description')} />;
  }

  const dialog = (
    <CreateBotDialog
      projectId={projectId}
      open={creating}
      onOpenChange={setCreating}
      startTemplateId={startTemplateId}
      onCreated={(bot) => {
        const href = uiRoutes().bots?.(projectId, bot.bot_id);
        if (href) router.push(href);
      }}
    />
  );

  if (!botId) {
    return (
      <div className="bg-background flex h-svh max-h-svh min-h-0 flex-1 flex-col overflow-clip">
        <BotsHome
          projectId={projectId}
          bots={bots.data ?? []}
          loading={bots.isLoading}
          error={bots.isError}
          onRetry={() => void bots.refetch()}
          onCreate={startCreating}
        />
        {dialog}
      </div>
    );
  }

  // With the rail on a desktop, the sidebar panel is the Bots list (resized by
  // the sidebar's own edge): no second column here. Without the rail the Bots
  // column and the chat share one resizable group; the width is saved per
  // browser (`autoSaveId`). Below `md` the chat stands alone, its header links back.
  if (railFlag || isMobile) {
    return (
      <div className="bg-background flex h-svh max-h-svh min-h-0 flex-1 overflow-clip">
        <div className="flex min-w-0 flex-1 flex-col">
          <BotView key={botId} projectId={projectId} botId={botId} />
        </div>
        {dialog}
      </div>
    );
  }
  return (
    <div className="bg-background flex h-svh max-h-svh min-h-0 flex-1 overflow-clip">
      <ResizablePanelGroup direction="horizontal" autoSaveId="kortix:bots-column-split" className="min-h-0 flex-1">
        <ResizablePanel id="bots-column" order={1} minSize={15} maxSize={35} defaultSize={22} className="flex min-w-0 flex-col">
          <BotsColumnHeader projectId={projectId} onCreate={() => startCreating()} />
          {/* `px-1` plus the row's `pl-2`: each mark starts on the header's 11px edge. */}
          <nav aria-label={t('title')} className="min-h-0 flex-1 px-1 py-2">
            <BotSidebarList projectId={projectId} />
          </nav>
        </ResizablePanel>
        <ResizableHandle className="w-0 border-l after:absolute after:inset-y-0 after:-left-1.5 after:w-3" />
        <ResizablePanel id="bots-chat" order={2} minSize={40} className="flex min-w-0 flex-col">
          <BotView key={botId} projectId={projectId} botId={botId} />
        </ResizablePanel>
      </ResizablePanelGroup>
      {dialog}
    </div>
  );
}

/**
 * The Bots column's title row, beside the Bot's own header: the same classes
 * as `BotHeader` in bot-view.tsx (`kx-titlebar-row`, `px-2`, an inner `h-10`
 * row with `px-1`), so the two rows are one height on the web and in the
 * desktop title band, and their bottom borders form one line. The sidebar
 * opener, the title, then All bots, New bot and the ⋯ menu.
 */
function BotsColumnHeader({ projectId, onCreate }: { projectId: string; onCreate: () => void }) {
  const t = useTranslations('botPage');
  const sidebar = useOptionalSidebar();
  return (
    <div
      className="kx-titlebar-row kx-capability-titlebar border-border relative flex shrink-0 items-center gap-2 border-b px-2"
      data-sidebar-collapsed={sidebar?.state === 'collapsed' || undefined}
    >
      <div className="kx-titlebar-tabs flex h-12 min-w-0 flex-1 items-center gap-1.5 px-1">
        <SidebarToggle />
        <h2 className="text-foreground min-w-0 flex-1 truncate text-sm font-medium">{t('title')}</h2>
        <BotRailActions projectId={projectId} onCreate={onCreate} />
      </div>
    </div>
  );
}

/**
 * `/bot` with no Bot open: one header, then the Bots in groups (Needs you,
 * Working, Idle, Archived), each row one link with its mark, name, one line
 * of description, the open-item count or live dot, and when it last moved.
 * No Bot yet: the first-Bot empty state and three template shortcuts.
 */
function BotsHome({
  projectId,
  bots,
  loading,
  error,
  onRetry,
  onCreate,
}: {
  projectId: string;
  bots: Bot[];
  loading: boolean;
  error: boolean;
  onRetry: () => void;
  onCreate: (templateId?: string | null) => void;
}) {
  const t = useTranslations('botPage');
  const hasBots = !loading && !error && bots.length > 0;
  const templatesHref = uiRoutes().botTemplates?.(projectId) ?? null;
  const [query, setQuery] = useState('');

  let body: ReactNode;
  if (loading) {
    body = (
      <div aria-busy className="flex justify-center py-16">
        <Loading className="size-5" />
      </div>
    );
  } else if (error) {
    body = (
      <ErrorState
        size="sm"
        className="py-16"
        title={t('home.loadFailed')}
        description={t('home.loadFailedDescription')}
        action={
          <Button variant="outline" size="sm" onClick={onRetry}>
            {t('tryAgain')}
          </Button>
        }
      />
    );
  } else if (bots.length === 0) {
    body = (
      <div className="flex flex-col items-center gap-6 px-3 pt-4 pb-16">
        <EmptyState
          media={<EmptyArt icon={RobotIcon} />}
          title={t('home.emptyTitle')}
          description={t('home.emptyDescription')}
          action={
            <Button size="sm" className="gap-1.5" onClick={() => onCreate()}>
              <PlusIcon className="size-3.5 shrink-0" />
              {t('newBot')}
            </Button>
          }
        />
        <TemplateShortcuts onPick={onCreate} />
      </div>
    );
  } else {
    const needle = query.trim().toLowerCase();
    const sorted = sortBots(bots).filter(
      (bot) => !needle || `${bot.name} ${bot.description ?? ''}`.toLowerCase().includes(needle),
    );
    body = sorted.length === 0 ? (
      <CatalogNoMatch query={query} />
    ) : (
      <div className="space-y-8">
        {GROUP_ORDER.map((group) => {
          const groupBots = sorted.filter((bot) => groupOf(bot) === group);
          if (groupBots.length === 0) return null;
          const headingId = `bot-home-group-${group}`;
          return (
            <section key={group} aria-labelledby={headingId} className="space-y-2">
              <h2 id={headingId} className="text-foreground text-sm font-medium">
                {t(`home.groups.${group}`)}{' '}
                <span className="text-muted-foreground font-normal tabular-nums">{groupBots.length}</span>
              </h2>
              <div className={GRID_CLASSNAME}>
                {groupBots.map((bot) => (
                  <BotHomeCard key={bot.bot_id} projectId={projectId} bot={bot} />
                ))}
              </div>
            </section>
          );
        })}
      </div>
    );
  }

  return (
    <>
      <ProjectPageHeader title={t('title')}>
        {hasBots ? (
          <ExpandableSearch
            value={query}
            onValueChange={setQuery}
            label={t('home.search')}
            size="sm"
            buttonVariant="outline"
            className="w-40 sm:w-56"
          />
        ) : null}
        {templatesHref ? (
          <Button asChild variant="outline" size="sm">
            <Link href={templatesHref} prefetch>
              {t('viewTemplates')}
            </Link>
          </Button>
        ) : null}
        {/* The empty state carries its own New bot: one call to action per screen. */}
        {hasBots ? (
          <Button size="sm" className="gap-1.5" onClick={() => onCreate()}>
            <PlusIcon className="size-3.5 shrink-0" />
            {t('newBot')}
          </Button>
        ) : null}
      </ProjectPageHeader>
      {/* The Apps gallery's column: capped at 7xl, the same gutter, so the grid
          spans the page with the sidebar open or closed. */}
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex min-h-full w-full max-w-7xl flex-col px-4 py-6 pb-20 md:px-8">{body}</div>
      </div>
    </>
  );
}

/**
 * One Bot as the Agents page's cover card: the Bot's pixel mark on its own
 * tile, then name, description, and its state with the last update.
 */
function BotHomeCard({ projectId, bot }: { projectId: string; bot: Bot }) {
  const locale = useLocale();
  const href = uiRoutes().bots?.(projectId, bot.bot_id);
  if (!href) return null;
  return (
    <AgentCoverCard
      slug={botMarkSlug(bot)}
      href={href}
      title={bot.name}
      description={bot.description}
      meta={
        <>
          <BotRowState bot={bot} />
          <span className="tabular-nums">{relativeTime(bot.updated_at, locale)}</span>
        </>
      }
    />
  );
}

/** Under the first-Bot empty state: a few templates that open "New bot" at its form, already filled in. */
function TemplateShortcuts({ onPick }: { onPick: (templateId: string) => void }) {
  const t = useTranslations('botPage');
  const templates = BOT_TEMPLATE_SHORTCUTS.map(findBotTemplate).filter((tpl): tpl is BotTemplate => tpl !== undefined);
  return (
    <section aria-labelledby="bot-template-shortcuts" className="w-full max-w-md space-y-2">
      <h2 id="bot-template-shortcuts" className="text-muted-foreground px-3 text-xs font-medium">
        {t('home.templates')}
      </h2>
      <ul className="divide-border border-border bg-background divide-y overflow-hidden rounded-md border">
        {templates.map((template) => {
          const TemplateIcon = template.icon;
          return (
            <li key={template.id}>
              <button
                type="button"
                className="focus-visible:ring-ring duration-fast hover:bg-hover flex h-11 w-full items-center gap-3 px-3 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset"
                onClick={() => onPick(template.id)}
              >
                <span className={LEAD}>
                  <TemplateIcon className="text-muted-foreground size-4" />
                </span>
                <span className="text-foreground shrink-0 truncate text-sm">{template.name}</span>
                <span className="text-muted-foreground min-w-0 flex-1 truncate text-xs">{template.tagline}</span>
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
