'use client';

import { ApiError, type Bot, type DriveEntry } from '@kortix/sdk';
import { FileTextIcon, FolderSimpleIcon, GlobeSimpleIcon, TerminalIcon } from '@phosphor-icons/react';

import { useDriveAvailability, useDriveFolder, useProjectDrive } from '../../files/drives/use-drives';
import { driveFolderHref } from '../../files/drives/drive-path-param';
import { useTranslations } from '../../i18n';
import { SESSION_BAR_CLASS } from '../../internal/layout/panel-chrome';
import { cn } from '../../lib/utils';
import { Close } from '../../icons/close';
import { Button } from '../../primitives/button';
import { ErrorState } from '../../primitives/error-state';
import Hint from '../../primitives/hint';
import Loading from '../../primitives/loading';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../primitives/tabs';
import { UiLink as Link } from '../../providers/ui-provider';
import { useOptionalSessionPanel } from '../../session/panel/session-panel-provider';
import { TasksView } from './tasks/tasks-view';

/** `tasks`: the viewer's tasks with this Bot (list ↔ detail). `folder`: the Bot's own Drive folder. */
export type BotPanelTab = 'tasks' | 'folder';

export const BOT_PANEL_TABS: ReadonlySet<BotPanelTab> = new Set(['tasks', 'folder']);

/** Most entries the Files tab lists; the rest are one click away in Files. */
const FILES_MAX = 20;

/** The folder an entry sits in, as a Drive path. Pure. */
function parentPath(path: string): string {
  const at = path.replace(/\/+$/, '').lastIndexOf('/');
  return at > 0 ? path.slice(0, at) : '/';
}

/**
 * The Bot's details, on the right of its DM: what the Bot is for, then Tasks
 * (the viewer's tasks with this Bot, the Tasks page's view in its stack
 * layout: the list, and a task's detail in its place) and Folder (its own
 * Drive folder, where the workspace has Drive and the Bot keeps one). With
 * no Folder there is no tab bar: the panel is the tasks. The header opens the
 * chat's Browser, Files and Terminal here. The Bot's configuration lives in
 * the agent editor dialog the header's gear opens, not here.
 */
export function BotPanel({
  projectId,
  bot,
  tab,
  onTabChange,
  onClose,
}: {
  projectId: string;
  bot: Bot;
  tab: BotPanelTab;
  onTabChange: (tab: BotPanelTab) => void;
  onClose: () => void;
}) {
  const t = useTranslations('botPage.panel');
  const tTabs = useTranslations('botPage');
  const tPage = useTranslations('bots.page');
  // Files only where the workspace has Drive and the Bot keeps its own folder (My Kortix keeps none).
  const drive = useDriveAvailability(projectId);
  const filesShown = drive.enabled && !bot.builtin && !!bot.drive_path;
  const current: BotPanelTab = tab === 'folder' && filesShown ? 'folder' : 'tasks';
  const tasks = <TasksView projectId={projectId} layout="stack" scope={{ botId: bot.bot_id }} />;
  // The chat's computer, as on a session page: its browser, its files (the Bot's folder is
  // /drives/agent), its terminal. Each opens in this panel's place.
  const computer = useOptionalSessionPanel();
  const tools = computer
    ? [
        { key: 'browser', label: t('browser'), icon: <GlobeSimpleIcon />, open: () => computer.openBrowser() },
        { key: 'files', label: t('files'), icon: <FolderSimpleIcon />, open: () => computer.openFiles() },
        { key: 'terminal', label: t('terminal'), icon: <TerminalIcon />, open: () => computer.openTerminal() },
      ]
    : [];

  return (
    <aside aria-label={t('label', { name: bot.name })} className="bg-background relative flex min-h-0 w-full flex-1 flex-col">
      {/* The chat's bar (`SESSION_BAR_CLASS`): the two rules meet as one line. */}
      <div className={cn(SESSION_BAR_CLASS, 'kx-titlebar-row relative gap-2 px-2')}>
        <div className="flex min-w-0 flex-1 items-center px-3">
          <h2 className="text-sm font-medium">{t('title')}</h2>
        </div>
        {tools.map((tool) => (
          <Hint key={tool.key} label={tool.label} side="bottom">
            <Button variant="ghost" size="icon" aria-label={tool.label} onClick={tool.open}>
              {tool.icon}
            </Button>
          </Hint>
        ))}
        <Hint label={t('close')} side="bottom">
          <Button variant="ghost" size="icon" aria-label={t('close')} onClick={onClose}>
            <Close />
          </Button>
        </Hint>
      </div>
      {/* The header already shows the Bot's mark and name: only what it is for. */}
      {bot.description ? <p className="text-muted-foreground line-clamp-2 shrink-0 px-5 pt-4 pb-1 text-sm text-pretty">{bot.description}</p> : null}
      {filesShown && bot.drive_path ? (
        <Tabs value={current} onValueChange={(next) => onTabChange(next as BotPanelTab)} className="min-h-0 flex-1 gap-0">
          {/* Section tabs on a hairline; `px-5` puts the first label on the panel's content edge. */}
          <TabsList type="underline" className="border-border shrink-0 justify-start border-b px-5">
            <TabsTrigger value="tasks">{tTabs('tabs.work')}</TabsTrigger>
            <TabsTrigger value="folder">{tPage('files.tab')}</TabsTrigger>
          </TabsList>
          {/* Tasks fills the pane: the list scrolls, a task's detail keeps its composer at the bottom. */}
          <TabsContent value="tasks" className="flex min-h-0 flex-1 flex-col">
            {tasks}
          </TabsContent>
          <TabsContent value="folder" className="min-h-0 flex-1 overflow-y-auto">
            <BotFiles projectId={projectId} bot={bot} path={bot.drive_path} />
          </TabsContent>
        </Tabs>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col">{tasks}</div>
      )}
    </aside>
  );
}

/**
 * "Files": the Bot's own Drive folder (`drive_path`, mounted at
 * `/drives/agent` in its sessions), folders first, then the newest files, at
 * most `FILES_MAX` rows. A row opens Files at that folder (a file: at the
 * folder that holds it). A folder the Bot has not written yet reads as empty.
 * When the folder is switched off, one line says so.
 */
function BotFiles({ projectId, bot, path }: { projectId: string; bot: Bot; path: string }) {
  const t = useTranslations('bots.page.files');
  const tPage = useTranslations('botPage');
  const drive = useProjectDrive(projectId);
  const driveId = drive.data?.driveId ?? null;
  const folder = useDriveFolder(bot.drive_enabled === false ? null : driveId, path);
  const openHref = driveFolderHref(projectId, path);

  if (bot.drive_enabled === false) {
    return <p className="text-muted-foreground px-5 py-4 text-sm">{t('off', { name: bot.name })}</p>;
  }
  if (drive.isLoading || (driveId && folder.isLoading)) {
    return (
      <div aria-busy className="flex justify-center py-10">
        <Loading className="size-5" />
      </div>
    );
  }
  // No folder yet: the Bot creates it on its first write.
  const missing = folder.error instanceof ApiError && folder.error.status === 404;
  if ((drive.isError && !drive.data) || (folder.isError && !folder.data && !missing)) {
    return (
      <ErrorState
        size="sm"
        className="py-16"
        title={t('loadFailed')}
        action={
          <Button variant="outline" onClick={() => void (drive.isError ? drive.refetch() : folder.refetch())}>
            {tPage('tryAgain')}
          </Button>
        }
      />
    );
  }
  const entries = [...(folder.data?.entries ?? [])].sort(
    (a, b) => Number(b.type === 'dir') - Number(a.type === 'dir') || b.mtime - a.mtime,
  );
  const shown = entries.slice(0, FILES_MAX);
  return (
    <div className="space-y-3 px-2.5 py-2">
      {shown.length === 0 ? (
        <p className="text-muted-foreground px-2.5 py-4 text-sm">{t('empty', { name: bot.name })}</p>
      ) : (
        <ul aria-label={t('label')}>
          {shown.map((entry) => (
            <FileRow key={entry.path} projectId={projectId} entry={entry} />
          ))}
        </ul>
      )}
      {openHref ? (
        <div className="px-2.5">
          <Button asChild variant="outline">
            <Link href={openHref}>
              {entries.length > FILES_MAX ? t('openAll', { count: entries.length }) : t('open')}
            </Link>
          </Button>
        </div>
      ) : null}
    </div>
  );
}

/** One entry on one `h-8` line: a folder or file glyph and the name. */
function FileRow({ projectId, entry }: { projectId: string; entry: DriveEntry }) {
  const isDir = entry.type === 'dir';
  const href = driveFolderHref(projectId, isDir ? entry.path : parentPath(entry.path));
  const Glyph = isDir ? FolderSimpleIcon : FileTextIcon;
  const name = <span className="text-foreground min-w-0 flex-1 truncate text-sm">{entry.name}</span>;
  return (
    <li className="hover:bg-hover duration-fast relative flex h-8 items-center gap-2 rounded-lg px-2.5 transition-colors">
      <Glyph aria-hidden className="text-muted-foreground size-4 shrink-0" />
      {href ? (
        <Link
          href={href}
          className="focus-visible:after:ring-ring flex min-w-0 flex-1 outline-none after:absolute after:inset-0 after:rounded-lg focus-visible:after:ring-2"
        >
          {name}
        </Link>
      ) : (
        name
      )}
    </li>
  );
}
