'use client';

import type { Bot } from '@kortix/sdk';
import { useSessionParticipants } from '@kortix/sdk/react';
import { useEffect, useState } from 'react';

import { useTranslations } from '../../i18n';
import { cn } from '../../lib/utils';
import { AvatarGroup, AvatarGroupCount } from '../../primitives/avatar';
import { Button } from '../../primitives/button';
import { Popover, PopoverContent, PopoverTrigger } from '../../primitives/popover';
import { Progress } from '../../primitives/progress';
import { STATUS_DOT } from '../../primitives/status';
import { UserAvatar } from '../../primitives/user-avatar';
import { ContextRing } from '../../session/composer/context-ring';
import { formatContextCount } from '../../session/composer/context-usage';
import { useSessionContextUsage } from '../../session/panel/easy/context-meter';
import { participantLabel, SessionParticipantStack } from '../../session/participants/session-participants';

/** Faces on the Share button before the rest collapse into a count. */
const STACK_LIMIT = 3;

/**
 * How full the chat's conversation is, in the header before the gear: the
 * composer's ring and the percent (the tokens used when the model's window is
 * unknown). A click opens one card: the title, the percent, the tokens used
 * of the window, and what happens when it fills. Hidden until the first reply
 * reports usage. The composer's own `TokenProgress` is unchanged.
 */
export function BotContextMeter() {
  const t = useTranslations('botPage.meter');
  const usage = useSessionContextUsage();
  // The bar draws in from 0 each time the card opens; `Progress` owns the transition.
  const [open, setOpen] = useState(false);
  const [drawn, setDrawn] = useState(false);
  useEffect(() => {
    if (!open) return;
    const frame = requestAnimationFrame(() => setDrawn(true));
    return () => cancelAnimationFrame(frame);
  }, [open]);
  if (!usage) return null;

  const { breakdown, limit, percent, tone } = usage;
  const used = formatContextCount(breakdown.total);
  const reading = limit ? t('percentFull', { percent }) : t('tokensUsed', { used });
  const nearlyFull = limit !== null && tone !== 'info';

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setDrawn(false);
      }}
    >
      <PopoverTrigger asChild>
        <Button variant="ghost" size="sm" className="text-muted-foreground gap-1.5 px-2 tabular-nums" aria-label={t('triggerLabel', { reading })}>
          <ContextRing percent={percent} tone={tone} className="size-4" />
          <span className="text-xs">{limit ? `${percent}%` : used}</span>
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" sideOffset={6} className="w-72 space-y-3 p-4">
        <div className="space-y-2">
          <div className="flex items-baseline justify-between gap-3">
            <p className="text-foreground text-sm font-medium">{t('title')}</p>
            {limit ? <span className="text-muted-foreground shrink-0 text-xs tabular-nums">{t('percentFull', { percent })}</span> : null}
          </div>
          {limit ? (
            <Progress
              value={drawn ? percent : 0}
              aria-label={t('title')}
              className="bg-muted h-1.5"
              // Nearly full: the composer ring's tone (yellow from 70%, red from 85%); calm ink below that.
              indicatorClassName={cn(nearlyFull ? STATUS_DOT[tone] : 'bg-foreground', 'motion-reduce:transition-none')}
            />
          ) : null}
          <p className="text-muted-foreground text-xs tabular-nums">
            {limit ? t('usedOfLimit', { used, limit: formatContextCount(limit) }) : t('tokensUsed', { used })}
          </p>
        </div>
        <p className="text-muted-foreground border-t pt-3 text-xs text-pretty">{t('whenFull')}</p>
      </PopoverContent>
    </Popover>
  );
}

/**
 * The people in the chat and Share, in the header before the meter. A viewer
 * who may share sees one button: the faces (when more than one person is in
 * the chat) and "Share", which opens the People pane of the settings. Anyone
 * else sees the faces alone, named on hover, and nothing in a one-person chat.
 */
export function BotPeopleButton({
  projectId,
  bot,
  sessionId,
  onShare,
}: {
  projectId: string;
  bot: Bot;
  /** The chat's current session; absent while the chat opens. */
  sessionId?: string;
  /** Opens the sharing UI; absent: the viewer may not share. */
  onShare?: () => void;
}) {
  const t = useTranslations('botPage.chatHeader');
  const participants = useSessionParticipants(projectId, sessionId).data;
  const multi = !!participants?.multi_user && participants.total > 1;

  if (!onShare) {
    return <SessionParticipantStack participants={participants} label={multi ? t('peopleLabel', { count: participants.total }) : undefined} />;
  }

  const shown = multi ? participants.participants.slice(0, STACK_LIMIT) : [];
  const more = multi ? participants.total - shown.length : 0;
  const names = shown.map((person) => participantLabel(person)).filter(Boolean).join(', ');
  return (
    <Button
      variant="ghost"
      size="sm"
      className="gap-2 px-2"
      aria-label={multi ? t('shareWithPeople', { names, count: participants.total }) : t('share')}
      onClick={onShare}
    >
      {multi ? (
        <AvatarGroup aria-hidden className="-space-x-1">
          {shown.map((person) => (
            <UserAvatar
              key={person.user_id}
              size="xs"
              name={person.name}
              email={person.email ?? ''}
              avatarUrl={person.avatar_url ?? null}
              colorKey={person.user_id}
            />
          ))}
          {more > 0 ? <AvatarGroupCount className="h-5 w-auto min-w-5 px-1 text-xs tabular-nums">+{more}</AvatarGroupCount> : null}
        </AvatarGroup>
      ) : null}
      {t('share')}
    </Button>
  );
}
