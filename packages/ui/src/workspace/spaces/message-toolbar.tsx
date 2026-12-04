'use client';

/**
 * The buttons a message's hover toolbar shares between the channel timeline
 * and the thread panel: one icon-only button, copy the thread's link, and the
 * More menu (copy as text or as Markdown). Every icon is 16px in a 28px
 * (`icon-sm`) button, the toolbar's one size.
 */
import { DotsThreeIcon, LinkSimpleIcon, MarkdownLogoIcon } from '@phosphor-icons/react';
import { Copy } from '../../icons/copy';
import type { ReactNode } from 'react';

import { useTranslations } from '../../i18n';
import { SolidCheckIcon } from '../../internal/icons/solid-check-icon';
import { useCopy } from '../../internal/hooks/use-copy';
import { Button } from '../../primitives/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../../primitives/dropdown-menu';
import Hint from '../../primitives/hint';
import { successToast } from '../../primitives/toast';
import { markdownToPlainText } from './space-timeline';

/** One icon-only toolbar action: its name in the hint and to a screen reader. */
export function ToolbarButton({ label, onClick, children }: { label: string; onClick: () => void; children: ReactNode }) {
  return (
    <Hint label={label} side="top">
      <Button variant="ghost" size="icon-sm" aria-label={label} onClick={onClick} className="[&_svg]:size-4 [&_svg]:shrink-0">
        {children}
      </Button>
    </Hint>
  );
}

/** The page's link with `?thread=<sessionId>`: it opens this thread. */
export function threadLink(sessionId: string): string {
  const url = new URL(window.location.href);
  url.search = '';
  url.searchParams.set('thread', sessionId);
  return url.toString();
}

/** Copy the thread's link. The icon turns into a check for a moment. */
export function CopyThreadLinkButton({ sessionId }: { sessionId: string }) {
  const t = useTranslations('spaces.view');
  const link = useCopy({ toast: false });
  return (
    <ToolbarButton label={link.copied ? t('linkCopied') : t('copyLink')} onClick={() => void link.copy(threadLink(sessionId))}>
      {link.copied ? <SolidCheckIcon /> : <LinkSimpleIcon />}
    </ToolbarButton>
  );
}

/**
 * A message's More menu: copy it as plain text or as Markdown. `children`
 * adds items after them (the channel's Delete).
 */
export function MessageCopyMenu({ text, children }: { text: string; children?: ReactNode }) {
  const t = useTranslations('spaces.view');
  const { copy } = useCopy({ toast: false });
  const copyText = async (value: string) => {
    await copy(value);
    successToast(t('messageCopied'));
  };
  return (
    <DropdownMenu>
      <Hint label={t('moreActions')} side="top">
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="icon-sm" aria-label={t('moreActions')}>
            <DotsThreeIcon weight="bold" className="size-4 shrink-0" />
          </Button>
        </DropdownMenuTrigger>
      </Hint>
      <DropdownMenuContent align="end" className="min-w-48">
        <DropdownMenuItem onSelect={() => void copyText(markdownToPlainText(text))}>
          <Copy />
          {t('copyMessage')}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => void copyText(text)}>
          <MarkdownLogoIcon />
          {t('copyMarkdown')}
        </DropdownMenuItem>
        {children}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
