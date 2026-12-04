'use client';

import type { Bot } from '@kortix/sdk';
import type { UseSessionResult } from '@kortix/sdk/react';

import { FolderSimpleIcon, GlobeSimpleIcon, TerminalIcon } from '@phosphor-icons/react';

import { useTranslations } from '../../i18n';
import { Close } from '../../icons/close';
import { AgentMark } from '../../internal/components/agent-mark';
import { Button } from '../../primitives/button';
import Hint from '../../primitives/hint';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../primitives/tabs';
import { useOptionalSessionPanel } from '../../session/panel/session-panel-provider';
import { BotInbox } from './bot-inbox';
import { BotMedia } from './bot-media';
import { BotRuns } from './bot-runs';
import { BotNeedsYouBadge, botMarkSlug } from './bot-status';

export type BotPanelTab = 'needs' | 'work' | 'media';

export const BOT_PANEL_TABS: ReadonlySet<BotPanelTab> = new Set(['needs', 'work', 'media']);

/**
 * The Bot's details, on the right of its chat: the Bot's identity, then
 * Needs you (what the Bot asks the viewer), Work (its runs) and Media (what
 * it produced). The header opens the chat's Browser, Files and Terminal here. The Bot's configuration lives in the settings dialog the
 * header's gear opens, not here.
 */
export function BotPanel({
  projectId,
  bot,
  session,
  tab,
  onTabChange,
  onClose,
  onOpenFile,
}: {
  projectId: string;
  bot: Bot;
  /** The viewer's chat with the Bot, for Media; absent while it opens. */
  session?: UseSessionResult;
  tab: BotPanelTab;
  onTabChange: (tab: BotPanelTab) => void;
  onClose: () => void;
  /** Show a workspace file (an inbox link, a memory path, a result) in the panel's file mode. */
  onOpenFile: (path: string) => void;
}) {
  const t = useTranslations('botPage.panel');
  const tTabs = useTranslations('botPage');
  const current: BotPanelTab = BOT_PANEL_TABS.has(tab) ? tab : 'needs';
  const waiting = bot.archived_at ? 0 : bot.open_inbox_count;
  // The chat's computer, as on a session page: its browser, its files (the Bot's folder is
  // /drives/bot), its terminal. Each opens in this panel's place.
  const computer = useOptionalSessionPanel();
  const tools = computer
    ? [
        { key: 'browser', label: t('browser'), icon: <GlobeSimpleIcon className="size-4" />, open: () => computer.openBrowser() },
        { key: 'files', label: t('files'), icon: <FolderSimpleIcon className="size-4" />, open: () => computer.openFiles() },
        { key: 'terminal', label: t('terminal'), icon: <TerminalIcon className="size-4" />, open: () => computer.openTerminal() },
      ]
    : [];

  return (
    <aside aria-label={t('label', { name: bot.name })} className="bg-background relative flex min-h-0 w-full flex-1 flex-col">
      <div className="kx-titlebar-row border-border relative flex shrink-0 items-center gap-2 border-b px-2">
        <div className="kx-titlebar-tabs flex h-12 min-w-0 flex-1 items-center px-3">
          <h2 className="text-sm font-medium">{t('title')}</h2>
        </div>
        {tools.map((tool) => (
          <Hint key={tool.key} label={tool.label} side="bottom">
            <Button variant="ghost" size="icon-base" aria-label={tool.label} onClick={tool.open}>
              {tool.icon}
            </Button>
          </Hint>
        ))}
        <Hint label={t('close')} side="bottom">
          <Button variant="ghost" size="icon-base" aria-label={t('close')} onClick={onClose}>
            <Close />
          </Button>
        </Hint>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="flex flex-col items-center gap-2 px-6 pt-6 pb-6 text-center">
          <AgentMark slug={botMarkSlug(bot)} label={bot.name} size={28} />
          <h3 className="w-full truncate text-lg font-semibold">{bot.name}</h3>
          {bot.description ? <p className="text-muted-foreground line-clamp-2 text-sm text-pretty">{bot.description}</p> : null}
        </div>
        <Tabs value={current} onValueChange={(next) => onTabChange(next as BotPanelTab)} className="gap-0">
          {/* Small button tabs (the sidebar's secondary tabs) in a bordered row; `px-2.5` on the
              row puts the first label on the panel's content edge, as the header's. */}
          <div className="border-border flex shrink-0 items-center border-b px-2.5 py-2">
            <TabsList variant="secondary" size="sm" className="w-full justify-start gap-0.5 overflow-x-auto">
              <TabsTrigger value="needs" className="w-fit flex-none gap-1.5 px-2.5">
                {tTabs('tabs.needsYou')}
                {waiting > 0 ? <BotNeedsYouBadge count={waiting} /> : null}
              </TabsTrigger>
              <TabsTrigger value="work" className="w-fit flex-none px-2.5">
                {tTabs('tabs.work')}
              </TabsTrigger>
              <TabsTrigger value="media" className="w-fit flex-none px-2.5">
                {tTabs('tabs.media')}
              </TabsTrigger>
            </TabsList>
          </div>
          <TabsContent value="needs">
            <BotInbox projectId={projectId} bot={bot} onOpenFile={onOpenFile} />
          </TabsContent>
          <TabsContent value="work">
            <BotRuns projectId={projectId} bot={bot} />
          </TabsContent>
          <TabsContent value="media">
            <BotMedia projectId={projectId} bot={bot} session={session} onOpenFile={onOpenFile} />
          </TabsContent>
        </Tabs>
      </div>
    </aside>
  );
}
