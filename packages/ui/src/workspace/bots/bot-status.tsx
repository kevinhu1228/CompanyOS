'use client';

import type { Bot } from '@kortix/sdk';

import { useTranslations } from '../../i18n';
import {
  AgentMarkGlyph,
  agentMarkTileClass,
  agentMarkVars,
  type AgentMarkSize,
} from '../../internal/components/agent-mark';
import { cn } from '../../lib/utils';
import { CountBadge } from '../../primitives/count-badge';
import { STATUS_BG, StatusDot } from '../../primitives/status';

/**
 * A Bot's face: the pixel mark seeded by its `bot_id`, so a rename keeps the
 * face. Pass it as `slug` to `AgentMark`.
 */
export function botMarkSlug(bot: Pick<Bot, 'bot_id'>): string {
  return bot.bot_id;
}

/** Mark size to tile edge in px, as `AgentMark` pairs them (whole-pixel cells). */
const BOT_TILE = { 14: 20, 21: 28 } as const;

/**
 * A pixel mark on its tinted tile, for any slug: a Bot (`botMarkSlug`) or a
 * template (`botTemplateMarkSlug`). `tile` sets the tile edge in px when it
 * must differ from the mark's default pair (the 32px sidebar row, the large
 * template cards). Tiles of 40px and up take the panel radius.
 */
export function PixelMarkTile({
  slug,
  size,
  tile,
  className,
}: {
  slug: string;
  size: AgentMarkSize;
  tile: number;
  className?: string;
}) {
  return (
    <span
      aria-hidden
      data-slot="agent-mark"
      style={{ ...agentMarkVars(slug), width: tile, height: tile }}
      className={cn(
        'inline-flex shrink-0 items-center justify-center bg-(--mark-tile)',
        tile >= 40 ? 'rounded-lg' : tile >= 28 ? 'rounded-md' : 'rounded-sm',
        agentMarkTileClass(slug),
        className,
      )}
    >
      <AgentMarkGlyph slug={slug} size={size} />
    </span>
  );
}

/**
 * The Bot's mark on its tile, without the hover hint: for a control that
 * already names the Bot (a rail button, a sidebar row). 14px on a 20px tile
 * by default; 21px on a 28px tile, or on `tile` px when it is set.
 */
export function BotMarkTile({
  bot,
  size = 14,
  tile,
  className,
}: {
  bot: Pick<Bot, 'bot_id'>;
  size?: keyof typeof BOT_TILE;
  tile?: number;
  className?: string;
}) {
  return <PixelMarkTile slug={botMarkSlug(bot)} size={size} tile={tile ?? BOT_TILE[size]} className={className} />;
}

/**
 * The second line of a Bot's sidebar row: the live state while a run works or
 * waits on the viewer, else the Bot's description, else null (the row then
 * shows the name alone, centred in the same row height).
 */
export function useBotRowPreview(bot: Pick<Bot, 'status' | 'description' | 'archived_at'>): string | null {
  const t = useTranslations('botPage');
  if (!bot.archived_at && bot.status === 'working') return t('status.working');
  if (!bot.archived_at && bot.status === 'waiting') return t('status.waiting');
  const description = bot.description?.trim();
  return description ? description : null;
}

/**
 * How many items wait on the viewer: a `CountBadge` in the waiting hue. The
 * waiting hue is orange everywhere on the Bot surface (the status dot's
 * `STATUS_DOT.warning`), so the badge takes the matching orange tint.
 */
export function BotNeedsYouBadge({ count, className }: { count: number; className?: string }) {
  const t = useTranslations('botPage');
  return (
    <CountBadge
      count={count}
      tone="waiting"
      aria-label={t('needsYouCount', { count })}
      className={cn(STATUS_BG.warning, className)}
    />
  );
}

/** The sum of open items over the Bots that still work: the number the rail and the home page show. */
export function botsNeedingYou(bots: readonly Bot[]): number {
  return bots.reduce((sum, bot) => sum + (bot.archived_at ? 0 : bot.open_inbox_count), 0);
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
 * The trailing lane of a Bot row: the open-item count when something waits on
 * the viewer, else the live dot, else nothing. Archived Bots draw nothing.
 */
export function BotRowState({ bot }: { bot: Bot }) {
  if (bot.archived_at) return null;
  if (bot.open_inbox_count > 0) return <BotNeedsYouBadge count={bot.open_inbox_count} />;
  return <BotStatusDot status={bot.status} className="flex items-center" />;
}

/** The status word for the header: null while idle. */
export function useBotStatusLabel(status: Bot['status']): string | null {
  const t = useTranslations('botPage');
  if (status === 'working') return t('status.working');
  if (status === 'waiting') return t('status.waiting');
  if (status === 'archived') return t('status.archived');
  return null;
}
