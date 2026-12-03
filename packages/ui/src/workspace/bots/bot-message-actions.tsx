'use client';

import { ArrowBendUpLeftIcon, ArrowUpRightIcon, BookmarkSimpleIcon, DotsThreeIcon, MarkdownLogoIcon } from '@phosphor-icons/react';
import { createContext, useContext, type ReactNode } from 'react';

import { AnimatedCopyIcon } from '../../animated-copy-icon';
import { useTranslations } from '../../i18n';
import { Copy } from '../../icons/copy';
import { useCopy } from '../../internal/hooks/use-copy';
import { SolidCheckIcon } from '../../internal/icons/solid-check-icon';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../../primitives/dropdown-menu';
import Hint from '../../primitives/hint';
import { UiLink as Link } from '../../providers/ui-provider';
import { markdownToPlainText } from '../spaces/space-timeline';

/**
 * "Remember this" for a Bot reply: the chat provides it (it knows the Bot and
 * the session); without a provider the menu item is not shown.
 */
export const BotRememberContext = createContext<((text: string) => void) | null>(null);

/** A small round ghost icon button beside a bubble. */
const ACTION = 'text-muted-foreground hover:text-foreground rounded-full';
/** Every action glyph: one size, one weight, the button's colour. */
const ICON = 'size-4 shrink-0';

/**
 * The hover actions of one chat message, beside its bubble: shown on hover,
 * on keyboard focus and while the More menu is open; transparent, not
 * unmounted, so Tab reaches them. Reply and Copy on every message, Reply
 * nearest the bubble: a reply copies as plain text, a person's message as
 * typed. A reply adds the More menu: Copy as Markdown, Remember this and
 * View work. Copying confirms in place, the icon turns into a check; no toast.
 *
 * The parent row must carry `group/message`.
 */
export function BotMessageActions({
  text,
  reply,
  workHref,
  onReply,
  time,
}: {
  text: string;
  /** A Bot reply (markdown): copy as plain text; its menu adds Markdown, Remember and View work. */
  reply?: boolean;
  /** The chat's session page, for "View work". */
  workHref?: string;
  /** Start a reply to this message in the composer. */
  onReply?: () => void;
  /** When the message was sent, shown as the first line of the More menu. */
  time?: ReactNode;
}) {
  const t = useTranslations('botPage');
  // One copy state for the button and the menu: Copy as Markdown flips the same icon.
  const { copied, copy } = useCopy({ toast: false });
  const remember = useContext(BotRememberContext);
  const label = copied ? t('chat.copied') : t('chat.copy');

  const copyButton = (
    <Hint key="copy" label={label} side="top">
      <Button
        variant="ghost"
        size="icon-sm"
        className={ACTION}
        aria-label={label}
        onClick={() => void copy(reply ? markdownToPlainText(text) : text)}
      >
        <span className="relative inline-flex size-4 shrink-0 items-center justify-center">
          <AnimatedCopyIcon copied={copied}>{copied ? <SolidCheckIcon className={ICON} /> : <Copy className={ICON} />}</AnimatedCopyIcon>
        </span>
      </Button>
    </Hint>
  );
  const replyButton = onReply ? (
    <Hint key="reply" label={t('chat.reply')} side="top">
      <Button variant="ghost" size="icon-sm" className={ACTION} aria-label={t('chat.reply')} onClick={onReply}>
        <ArrowBendUpLeftIcon className={ICON} />
      </Button>
    </Hint>
  ) : null;
  const moreMenu = (
    <DropdownMenu key="more">
      <Hint label={t('chat.moreActions')} side="top">
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="icon-sm" className={ACTION} aria-label={t('chat.moreActions')}>
            <DotsThreeIcon className={ICON} />
          </Button>
        </DropdownMenuTrigger>
      </Hint>
      <DropdownMenuContent align={reply ? 'start' : 'end'} className="min-w-48">
        {time ? (
          <>
            <DropdownMenuLabel className="text-muted-foreground font-normal tabular-nums">{time}</DropdownMenuLabel>
            <DropdownMenuSeparator />
          </>
        ) : null}
        {reply ? (
          <DropdownMenuItem onSelect={() => void copy(text)}>
            <MarkdownLogoIcon />
            {t('chat.copyMarkdown')}
          </DropdownMenuItem>
        ) : (
          <DropdownMenuItem onSelect={() => void copy(text)}>
            <Copy />
            {t('chat.copy')}
          </DropdownMenuItem>
        )}
        {reply && remember ? (
          <DropdownMenuItem onSelect={() => remember(markdownToPlainText(text))}>
            <BookmarkSimpleIcon />
            {t('chat.rememberThis')}
          </DropdownMenuItem>
        ) : null}
        {reply && workHref ? (
          <MenuLink href={workHref}>
            <ArrowUpRightIcon />
            {t('chat.viewWork')}
          </MenuLink>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
  // Read outward from the bubble: Copy, Reply, More. A Bot reply's actions sit
  // right of its bubble, a person's left of theirs, so the person's run mirrors.
  // A person's message has no More menu: Copy and Reply only.
  const actions = reply ? [copyButton, replyButton, moreMenu] : [copyButton, replyButton];
  return (
    <div
      data-slot="message-actions"
      className={cn(
        'pointer-events-none flex shrink-0 items-center gap-0.5 opacity-0',
        'group-hover/message:pointer-events-auto group-hover/message:opacity-100',
        'group-focus-within/message:pointer-events-auto group-focus-within/message:opacity-100',
        'has-[[data-state=open]]:pointer-events-auto has-[[data-state=open]]:opacity-100',
      )}
    >
      {reply ? actions : [...actions].reverse()}
      {/* Announces the copy to a screen reader: the check is visual only. */}
      <span role="status" aria-live="polite" className="sr-only">
        {copied ? t('chat.copied') : ''}
      </span>
    </div>
  );
}

function MenuLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <DropdownMenuItem asChild>
      <Link href={href}>{children}</Link>
    </DropdownMenuItem>
  );
}
