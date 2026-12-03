'use client';

import type { Bot, BotInboxItem } from '@kortix/sdk';
import { useBotInbox, useResolveBotInboxItem } from '@kortix/sdk/react';
import { CaretRightIcon, FileTextIcon, LinkSimpleIcon } from '@phosphor-icons/react';
import { formatDistanceToNowStrict } from 'date-fns';
import { useId, useLayoutEffect, useRef, useState } from 'react';

import { useTranslations } from '../../i18n';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import { ErrorState } from '../../primitives/error-state';
import { InlineMetaTime } from '../../primitives/inline-meta';
import { Label } from '../../primitives/label';
import Loading from '../../primitives/loading';
import { Textarea } from '../../primitives/textarea';
import { errorToast } from '../../primitives/toast';
import { shortRelative } from '../../session/actions/project-session-list-helpers';

/** A link the inbox opens in a new tab; anything else that names a file opens in the panel. */
const isUrl = (link: string) => /^https?:\/\//i.test(link);

/** What a link chip shows: a URL's host and path, a path's file name. The full link is its title. */
function linkLabel(link: string): string {
  if (!isUrl(link)) return link.split('/').filter(Boolean).pop() ?? link;
  try {
    const url = new URL(link);
    return `${url.host}${url.pathname === '/' ? '' : url.pathname}`;
  } catch {
    return link;
  }
}

/**
 * "Needs you": the open items the Bot raised for the viewer, newest first,
 * then a collapsed "Resolved" group that loads when opened. Items are
 * separated by a hairline; nothing is boxed.
 */
export function BotInbox({ projectId, bot, onOpenFile }: { projectId: string; bot: Bot; onOpenFile: (path: string) => void }) {
  const t = useTranslations('botPage.inbox');
  const tPage = useTranslations('botPage');
  const inbox = useBotInbox(projectId, bot.bot_id, { status: 'open' });

  if (inbox.isLoading) {
    return (
      <div aria-busy className="flex justify-center py-10">
        <Loading className="size-5" />
      </div>
    );
  }
  if (inbox.isError && !inbox.data) {
    return (
      <ErrorState
        size="sm"
        className="py-16"
        title={t('loadFailed')}
        action={
          <Button variant="outline" size="sm" onClick={() => void inbox.refetch()}>
            {tPage('tryAgain')}
          </Button>
        }
      />
    );
  }
  const items = [...(inbox.data ?? [])].sort((a, b) => b.created_at.localeCompare(a.created_at));
  return (
    <div className="pb-4">
      {items.length === 0 ? (
        <p className="text-muted-foreground px-5 py-6 text-sm">{t('emptyTitle')}</p>
      ) : (
        <ul className="divide-y">
          {items.map((item) => (
            <InboxItem key={item.item_id} projectId={projectId} botId={bot.bot_id} item={item} readOnly={!!bot.archived_at} onOpenFile={onOpenFile} />
          ))}
        </ul>
      )}
      <ResolvedItems projectId={projectId} botId={bot.bot_id} onOpenFile={onOpenFile} />
    </div>
  );
}

/** "Resolved": a small header that toggles the answered items, read only when opened. */
function ResolvedItems({ projectId, botId, onOpenFile }: { projectId: string; botId: string; onOpenFile: (path: string) => void }) {
  const t = useTranslations('botPage.inbox');
  const [open, setOpen] = useState(false);
  const listId = useId();
  const resolved = useBotInbox(projectId, botId, { status: 'resolved', enabled: open });
  const items = [...(resolved.data ?? [])].sort((a, b) => (b.resolved_at ?? b.created_at).localeCompare(a.resolved_at ?? a.created_at));
  return (
    <section className="border-t pt-2">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={listId}
        onClick={() => setOpen((value) => !value)}
        className="text-muted-foreground hover:text-foreground focus-visible:ring-ring duration-fast mx-2.5 flex h-7 items-center gap-1 rounded-sm px-2.5 text-xs transition-colors outline-none focus-visible:ring-2"
      >
        {t('resolved')}
        <CaretRightIcon aria-hidden className={cn('duration-fast size-3 transition-transform', open && 'rotate-90')} />
      </button>
      {open ? (
        <div id={listId}>
          {resolved.isLoading ? (
            <div aria-busy className="flex justify-center py-4">
              <Loading className="size-4" />
            </div>
          ) : resolved.isError && !resolved.data ? (
            <p className="text-muted-foreground px-5 py-3 text-sm">{t('resolvedLoadFailed')}</p>
          ) : items.length === 0 ? (
            <p className="text-muted-foreground px-5 py-3 text-sm">{t('resolvedEmpty')}</p>
          ) : (
            <ul className="divide-y">
              {items.map((item) => (
                <li key={item.item_id} className="space-y-1 px-5 py-3">
                  <ItemMeta item={item} at={item.resolved_at ?? item.created_at} />
                  <p className="text-foreground text-sm font-medium break-words">{item.title}</p>
                  {item.answer ? <p className="text-muted-foreground text-sm whitespace-pre-wrap break-words">{item.answer}</p> : null}
                  {item.link ? (
                    <div className="pt-1">
                      <InboxLink link={item.link} onOpenFile={onOpenFile} />
                    </div>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}
    </section>
  );
}

/** The kind as a small meta-ink label, and on the right how long ago, with the exact time on hover. */
function ItemMeta({ item, at }: { item: BotInboxItem; at: string }) {
  const t = useTranslations('botPage.inbox');
  return (
    <div className="text-muted-foreground flex items-center justify-between gap-2 text-xs">
      <span>{t(`kind.${item.kind}`)}</span>
      <span className="tabular-nums">
        <InlineMetaTime date={at}>{shortRelative(formatDistanceToNowStrict(new Date(at), { addSuffix: false }))}</InlineMetaTime>
      </span>
    </div>
  );
}

/** The body in meta ink, clamped to three lines with "Show more" when it runs longer. */
function ItemBody({ body }: { body: string }) {
  const t = useTranslations('botPage.inbox');
  const ref = useRef<HTMLParagraphElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [overflows, setOverflows] = useState(false);

  useLayoutEffect(() => {
    const node = ref.current;
    if (!node || expanded) return;
    const measure = () => setOverflows(node.scrollHeight > node.clientHeight + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [body, expanded]);

  return (
    <div>
      <p ref={ref} className={cn('text-muted-foreground text-sm whitespace-pre-wrap break-words', !expanded && 'line-clamp-3')}>
        {body}
      </p>
      {overflows || expanded ? (
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
          className="text-foreground hover:text-muted-foreground focus-visible:ring-ring duration-fast rounded-sm text-xs transition-colors outline-none focus-visible:ring-2"
        >
          {expanded ? t('showLess') : t('showMore')}
        </button>
      ) : null}
    </div>
  );
}

/**
 * One open item: its kind and age, its title and body, the result under
 * review. A decision offers its options as buttons, the Bot's pick in the
 * primary style, and a note only when the viewer asks for one. Review and
 * permission take a written answer; a report only needs "Mark read".
 */
function InboxItem({
  projectId,
  botId,
  item,
  readOnly,
  onOpenFile,
}: {
  projectId: string;
  botId: string;
  item: BotInboxItem;
  readOnly: boolean;
  onOpenFile: (path: string) => void;
}) {
  const t = useTranslations('botPage.inbox');
  const id = useId();
  const resolve = useResolveBotInboxItem(projectId, botId);
  const [answer, setAnswer] = useState('');
  const [noting, setNoting] = useState(false);
  const [sent, setSent] = useState<string | null>(null);
  const pending = resolve.isPending;
  const report = item.kind === 'report';
  const decision = item.options.length > 0;
  const note = answer.trim();

  const send = (value: string | undefined, key: string) => {
    if (pending) return;
    setSent(key);
    resolve.mutate(
      { itemId: item.item_id, ...(value ? { answer: value } : {}) },
      {
        onError: () => {
          setSent(null);
          errorToast(report ? t('markReadFailed') : t('answerFailed'));
        },
      },
    );
  };
  const busy = (key: string) => (pending && sent === key ? { 'aria-busy': true as const } : {});
  const spinner = (key: string) => (pending && sent === key ? <Loading className="size-4 shrink-0" /> : null);

  const answerField = (
    <div className="space-y-1.5">
      <Label htmlFor={`${id}-answer`} className="text-muted-foreground text-xs font-normal">
        {decision ? t('noteLabel') : t('answerLabel')}
      </Label>
      <Textarea
        id={`${id}-answer`}
        value={answer}
        minHeight={52}
        maxHeight={200}
        autoFocus={decision}
        onChange={(event) => setAnswer(event.target.value)}
      />
    </div>
  );

  return (
    <li className="space-y-3 px-5 py-4">
      <div className="space-y-1">
        <ItemMeta item={item} at={item.created_at} />
        <p className="text-foreground text-sm font-medium break-words">{item.title}</p>
        {item.body ? <ItemBody body={item.body} /> : null}
      </div>
      {item.link ? <InboxLink link={item.link} onOpenFile={onOpenFile} /> : null}
      {readOnly ? null : report ? (
        <Button variant="outline" size="sm" disabled={pending} {...busy('read')} onClick={() => send(undefined, 'read')}>
          {spinner('read')}
          {t('markRead')}
        </Button>
      ) : decision ? (
        <fieldset disabled={pending} className="min-w-0 space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            {item.options.map((option) => (
              <Button
                key={option}
                size="sm"
                variant={option === item.recommended ? 'default' : 'outline'}
                {...busy(`option:${option}`)}
                onClick={() => send(note ? `${option}\n\n${note}` : option, `option:${option}`)}
              >
                {spinner(`option:${option}`)}
                {option}
              </Button>
            ))}
            {noting ? null : (
              <Button variant="ghost" size="sm" className="text-muted-foreground" onClick={() => setNoting(true)}>
                {t('addNote')}
              </Button>
            )}
          </div>
          {noting ? answerField : null}
        </fieldset>
      ) : (
        <fieldset disabled={pending} className="min-w-0 space-y-3">
          {answerField}
          <Button size="sm" {...busy('resolve')} onClick={() => send(note || undefined, 'resolve')}>
            {spinner('resolve')}
            {t('sendAnswer')}
          </Button>
        </fieldset>
      )}
    </li>
  );
}

/** A compact chip: a URL opens in a new tab; a workspace path opens the file in this panel. */
function InboxLink({ link, onOpenFile }: { link: string; onOpenFile: (path: string) => void }) {
  const className =
    'text-foreground hover:bg-hover focus-visible:ring-ring duration-fast inline-flex h-7 max-w-full items-center gap-1.5 rounded-md border px-2 text-xs transition-colors outline-none focus-visible:ring-2';
  const label = <span className="min-w-0 truncate font-mono">{linkLabel(link)}</span>;
  if (isUrl(link)) {
    return (
      <a href={link} target="_blank" rel="noreferrer" title={link} className={className}>
        <LinkSimpleIcon aria-hidden className="text-muted-foreground size-3.5 shrink-0" />
        {label}
      </a>
    );
  }
  return (
    <button type="button" title={link} className={className} onClick={() => onOpenFile(link)}>
      <FileTextIcon aria-hidden className="text-muted-foreground size-3.5 shrink-0" />
      {label}
    </button>
  );
}
