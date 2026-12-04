'use client';

import {
  isAppRouteUrl,
  parseLocalhostUrl,
  sessionLogShowGroupCall,
  toolKind,
  type Bot,
  type BotInboxItem,
  type SessionLogMessage,
  type ToolCallBlock,
} from '@kortix/sdk';
import { useBotInbox, useSessionLogThread, type UseSessionResult } from '@kortix/sdk/react';
import { safeHttpUrl } from '@kortix/shared';
import { GitPullRequestIcon } from '@phosphor-icons/react';

import { useTranslations } from '../../i18n';
import { cn } from '../../lib/utils';
import Loading from '../../primitives/loading';
import { LocalTime } from '../../primitives/local-time';
import { showFileTypeIcon } from '../../session/tool/shared/show-helpers';
import { messageTime } from './bot-conversation-items';

/** One thing the Bot produced for the viewer: a workspace file, or a link that opens in a new tab. */
export type BotMediaItem =
  | { kind: 'file'; key: string; name: string; path: string; type: string; at: string }
  | { kind: 'link'; key: string; name: string; url: string; type: string; at: string };

interface ShownItem {
  status?: string;
  type?: string;
  title?: string;
  path?: string;
  url?: string;
}

const baseName = (path: string) => path.replace(/\/+$/, '').split('/').pop() || path;

/** A URL a person can open in a new tab: http(s), and not a port inside the Bot's sandbox. */
function openableUrl(value: string | undefined): string | null {
  const url = safeHttpUrl(value);
  if (!url) return null;
  return parseLocalhostUrl(url) && !isAppRouteUrl(url) ? null : url;
}

/** A link that names a pull request or a merge request. */
const isPullRequest = (url: string) => /\/(pull|pulls|merge_requests)\/\d+/.test(url);

function fromShown(item: ShownItem, at: string): BotMediaItem | null {
  if (item.status && item.status !== 'ready') return null;
  const type = item.type || 'file';
  const title = item.title?.trim();
  if (item.path?.trim()) {
    const path = item.path.trim();
    return { kind: 'file', key: `file:${path}`, name: title || baseName(path), path, type, at };
  }
  const url = openableUrl(item.url);
  if (url) return { kind: 'link', key: `link:${url}`, name: title || url.replace(/^https?:\/\//, ''), url, type: 'url', at };
  // Inline content (text, code, a table) has no file or link to open again.
  return null;
}

function fromInbox(item: BotInboxItem): BotMediaItem | null {
  const link = item.link?.trim();
  if (!link) return null;
  const url = /^https?:\/\//i.test(link) ? openableUrl(link) : null;
  if (url) return { kind: 'link', key: `link:${url}`, name: item.title || url, url, type: 'url', at: item.created_at };
  if (!link.includes('/') && !link.includes('.')) return null;
  return { kind: 'file', key: `file:${link}`, name: baseName(link), path: link, type: 'file', at: item.created_at };
}

/**
 * Everything the Bot produced for the viewer, newest first: the files, pages
 * and links it showed in the chat (`show` calls of the chat's messages) and
 * the results its inbox items point at (a file path, a pull request, a URL).
 * One row per file or URL, at its newest time. Inline content and ports
 * inside the sandbox are left out: there is nothing to open again. Pure.
 */
export function botMediaItems(messages: readonly SessionLogMessage[], inbox: readonly BotInboxItem[]): BotMediaItem[] {
  const byKey = new Map<string, BotMediaItem>();
  const add = (item: BotMediaItem | null) => {
    if (!item) return;
    const known = byKey.get(item.key);
    if (!known || Date.parse(item.at) > Date.parse(known.at)) byKey.set(item.key, item);
  };
  for (const message of messages) {
    if (message.role !== 'assistant' || message.hidden_reason) continue;
    const at = messageTime(message.completed_at, message.created_at);
    for (const block of message.blocks) {
      if (block.type !== 'tool_call' || toolKind(block.name) !== 'show' || block.status === 'error') continue;
      const input = sessionLogShowGroupCall([block]).input as { items?: ShownItem[] } | undefined;
      for (const item of input?.items ?? []) add(fromShown(item, at));
    }
  }
  for (const item of inbox) add(fromInbox(item));
  return [...byKey.values()].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}

/**
 * The files and links one run of `show` calls handed the person, in order, each
 * once: what the chat draws as result cards. Empty while the calls run, and for
 * inline content (text, a table), which has no file or link to open. Pure.
 */
export function shownResults(calls: readonly ToolCallBlock[], at: string): BotMediaItem[] {
  const done = calls.filter((call) => call.status !== 'error');
  if (done.length === 0) return [];
  const input = sessionLogShowGroupCall([...done]).input as { items?: ShownItem[] } | undefined;
  const seen = new Set<string>();
  const out: BotMediaItem[] = [];
  for (const shown of input?.items ?? []) {
    const item = fromShown(shown, at);
    if (!item || seen.has(item.key)) continue;
    seen.add(item.key);
    out.push(item);
  }
  return out;
}

const KIND_LABEL: Readonly<Record<string, string>> = {
  md: 'Markdown',
  mdx: 'Markdown',
  pdf: 'PDF',
  csv: 'CSV',
  tsv: 'TSV',
  html: 'HTML page',
  htm: 'HTML page',
  xlsx: 'Spreadsheet',
  xls: 'Spreadsheet',
  docx: 'Document',
  doc: 'Document',
  pptx: 'Slides',
  txt: 'Text',
  json: 'JSON',
  png: 'Image',
  jpg: 'Image',
  jpeg: 'Image',
  gif: 'Image',
  webp: 'Image',
  svg: 'Image',
  mp4: 'Video',
  mov: 'Video',
  mp3: 'Audio',
  wav: 'Audio',
};

/** A result's second line: its kind and file name ("Markdown · review.md"), or a link's host. Pure. */
export function shownResultDetail(item: BotMediaItem): string {
  if (item.kind === 'link') {
    try {
      return new URL(item.url).host;
    } catch {
      return item.url;
    }
  }
  const file = baseName(item.path);
  const ext = file.includes('.') ? file.split('.').pop()!.toLowerCase() : '';
  const kind = KIND_LABEL[ext] ?? (ext ? ext.toUpperCase() : '');
  return kind && file !== item.name ? `${kind} · ${file}` : kind || file;
}

/** The glyph of a result: a pull request mark, or the file type's icon. */
export function shownResultGlyph(item: BotMediaItem, className = 'size-4') {
  return item.kind === 'link' && isPullRequest(item.url) ? (
    <GitPullRequestIcon className={cn(className, 'shrink-0')} />
  ) : (
    showFileTypeIcon(item.type, item.kind === 'file' ? item.path : undefined, className, item.kind === 'link' ? item.url : undefined)
  );
}

const TIME: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' };

/**
 * The Media tab: what the Bot produced for the viewer, one row each: its
 * type icon, its name, when. A file opens in the panel's file preview, a link
 * in a new tab. Reads the chat already on screen (no request of its own) and
 * the Bot's inbox (the same cache entries as the Needs you tab).
 */
export function BotMedia({
  projectId,
  bot,
  session,
  onOpenFile,
}: {
  projectId: string;
  bot: Bot;
  /** The viewer's chat with the Bot; absent while it opens. */
  session?: UseSessionResult;
  onOpenFile: (path: string) => void;
}) {
  const t = useTranslations('botPage.media');
  const open = useBotInbox(projectId, bot.bot_id, { status: 'open' });
  const resolved = useBotInbox(projectId, bot.bot_id, { status: 'resolved' });
  if (open.isLoading || resolved.isLoading) {
    return (
      <div aria-busy className="flex justify-center py-6">
        <Loading className="size-5" />
      </div>
    );
  }
  const inbox = [...(open.data ?? []), ...(resolved.data ?? [])];
  return session ? (
    <ChatMedia session={session} inbox={inbox} name={bot.name} onOpenFile={onOpenFile} />
  ) : (
    <MediaList items={botMediaItems([], inbox)} empty={t('empty', { name: bot.name })} onOpenFile={onOpenFile} />
  );
}

function ChatMedia({
  session,
  inbox,
  name,
  onOpenFile,
}: {
  session: UseSessionResult;
  inbox: BotInboxItem[];
  name: string;
  onOpenFile: (path: string) => void;
}) {
  const t = useTranslations('botPage.media');
  const thread = useSessionLogThread(session, undefined, { throttleMs: 1_000 });
  const items = botMediaItems(thread?.messages ?? [], inbox);
  return <MediaList items={items} empty={t('empty', { name })} onOpenFile={onOpenFile} />;
}

function MediaList({ items, empty, onOpenFile }: { items: BotMediaItem[]; empty: string; onOpenFile: (path: string) => void }) {
  if (items.length === 0) return <p className="text-muted-foreground px-5 py-5 text-sm">{empty}</p>;
  return (
    <ul className="px-3 py-3">
      {items.map((item) => (
        <MediaRow key={item.key} item={item} onOpenFile={onOpenFile} />
      ))}
    </ul>
  );
}

/** One result on one line, the shape of a Work row: the type glyph, the name, when. */
function MediaRow({ item, onOpenFile }: { item: BotMediaItem; onOpenFile: (path: string) => void }) {
  const t = useTranslations('botPage.media');
  const glyph =
    item.kind === 'link' && isPullRequest(item.url) ? (
      <GitPullRequestIcon className="size-4 shrink-0" />
    ) : (
      showFileTypeIcon(item.type, item.kind === 'file' ? item.path : undefined, 'size-4', item.kind === 'link' ? item.url : undefined)
    );
  const rowClass =
    'hover:bg-hover focus-visible:ring-ring duration-fast flex h-11 w-full items-center gap-3 rounded-md px-2 text-left transition-colors outline-none focus-visible:ring-2';
  const body = (
    <>
      <span className="text-muted-foreground flex w-5 shrink-0 items-center justify-center">{glyph}</span>
      <span className="text-foreground min-w-0 flex-1 truncate text-sm">{item.name}</span>
      <LocalTime value={item.at} options={TIME} className="text-muted-foreground shrink-0 text-xs tabular-nums" />
    </>
  );
  return (
    <li>
      {item.kind === 'link' ? (
        <a href={item.url} target="_blank" rel="noopener noreferrer" className={rowClass} aria-label={t('openLink', { name: item.name })}>
          {body}
        </a>
      ) : (
        <button type="button" className={cn(rowClass, 'cursor-pointer')} title={item.path} onClick={() => onOpenFile(item.path)}>
          {body}
        </button>
      )}
    </li>
  );
}
