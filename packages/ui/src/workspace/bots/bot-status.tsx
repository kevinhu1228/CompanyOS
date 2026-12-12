'use client';

import type { Bot } from '@kortix/sdk';

import { useTranslations } from '../../i18n';
import { cn } from '../../lib/utils';
import { STATUS_DOT, StatusDot } from '../../primitives/status';
import { botRowPreview, botRowSignal } from './bot-nav-model';

/**
 * The second line of a Bot's sidebar row: the last message of the caller's
 * chat ("You: " before the caller's own), else the Bot's description, else
 * null (the row then shows the name alone, centred in the same row height).
 */
export function useBotRowPreview(bot: Pick<Bot, 'description'> & { last_message?: Bot['last_message'] }): string | null {
  const t = useTranslations('bots.nav');
  return botRowPreview(bot, (text) => t('you', { text }));
}

/**
 * A Bot's live state as a dot: green while a run works, orange while an item
 * waits for a person. Idle and archived draw nothing: a resting state is not
 * news, and the archived group already says so.
 */
export function BotStatusDot({ status, className }: { status: Bot['status']; className?: string }) {
  const t = useTranslations('botPage');
  if (status === 'working') {
    return (
      <span role="img" aria-label={t('status.working')} className={className}>
        <StatusDot tone="success" />
      </span>
    );
  }
  if (status === 'waiting') {
    return (
      <span role="img" aria-label={t('status.waiting')} className={className}>
        <StatusDot tone="warning" />
      </span>
    );
  }
  return null;
}

/**
 * The trailing lane of a Bot row: an unread dot (filled) when the Bot wrote
 * since the viewer last read the chat, else the working ring (hollow) while
 * one of its tasks works, else nothing (`botRowSignal`). Dot and ring differ
 * in shape, not only in hue. Never a count: the sidebar's Tasks row counts
 * task work, and Review counts the workspace inbox.
 */
export function BotRowState({ bot }: { projectId?: string; bot: Bot }) {
  const t = useTranslations('bots.nav');
  const signal = botRowSignal(bot);
  if (signal === 'unread') {
    return (
      <span role="img" aria-label={t('unread')} className="flex items-center">
        <span className={cn('size-1.5 rounded-full', STATUS_DOT.info)} />
      </span>
    );
  }
  if (signal === 'working') {
    return (
      <span role="img" aria-label={t('working')} className="flex items-center">
        <StatusDot tone="success" hollow />
      </span>
    );
  }
  return null;
}

/** The status word for the header: null while idle. */
export function useBotStatusLabel(status: Bot['status']): string | null {
  const t = useTranslations('botPage');
  if (status === 'working') return t('status.working');
  if (status === 'waiting') return t('status.waiting');
  if (status === 'archived') return t('status.archived');
  return null;
}
