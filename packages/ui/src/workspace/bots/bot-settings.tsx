'use client';

import type { Bot, ProjectSpace } from '@kortix/sdk';
import {
  type Agent,
  useAddBotChannel,
  useArchiveBot,
  useBotChannels,
  useRemoveBotChannel,
  useUnarchiveBot,
  useUpdateBot,
  useVisibleAgents,
  useWorkspaceSpaces,
} from '@kortix/sdk/react';
import { HashIcon, PlusIcon } from '@phosphor-icons/react';
import { type KeyboardEvent, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { useTranslations } from '../../i18n';
import { uiRoutes } from '../../lib/routes';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import { ConfirmDialog } from '../../primitives/confirm-dialog';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../../primitives/dropdown-menu';
import { EmptyArt } from '../../primitives/empty-art';
import { EmptyState } from '../../primitives/empty-state';
import Loading from '../../primitives/loading';
import { type AutosizeTextAreaRef, Textarea } from '../../primitives/textarea';
import { errorToast, successToast } from '../../primitives/toast';
import { UiLink as Link } from '../../providers/ui-provider';
import { AgentSelector } from '../../session/composer/agent-selector';
import { BOT_SETTINGS_CARD, BOT_SETTINGS_ROW, BotSettingsRow } from './bot-settings-section';

/** `BOT_LIMITS` in `@kortix/api-contract` bots.ts. */
export const INSTRUCTIONS_MAX = 20_000;
/** The agent picker's row for `agent_name: null`: the workspace default agent. */
const DEFAULT_AGENT = '__workspace_default__';
/** The instructions field grows with its text up to this height, then scrolls under a fade. */
const INSTRUCTIONS_MIN_HEIGHT = 200;
const INSTRUCTIONS_MAX_HEIGHT = 420;

/**
 * The Bot's instructions: a field that grows with its text up to
 * `INSTRUCTIONS_MAX_HEIGHT`, then scrolls. While more text sits below the
 * fold, one straight fade from the field's surface to transparent covers its
 * last lines. ⌘Enter / Ctrl+Enter saves; the count shows near the limit.
 */
export function BotInstructionsField({
  id,
  labelledBy,
  value,
  onChange,
  onSave,
  disabled,
}: {
  id: string;
  labelledBy: string;
  value: string;
  onChange: (value: string) => void;
  onSave: () => void;
  disabled?: boolean;
}) {
  const t = useTranslations('botPage.settings');
  const ref = useRef<AutosizeTextAreaRef>(null);
  const [below, setBelow] = useState(false);

  const measure = useCallback(() => {
    const el = ref.current?.textArea;
    if (!el) return;
    setBelow(el.scrollHeight - el.scrollTop - el.clientHeight > 1);
  }, []);

  // The field resizes itself after a typing pause, so watch its box as well as its scroll.
  useEffect(() => {
    const el = ref.current?.textArea;
    if (!el) return;
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    el.addEventListener('scroll', measure, { passive: true });
    return () => {
      observer.disconnect();
      el.removeEventListener('scroll', measure);
    };
  }, [measure]);
  useEffect(measure, [value, measure]);

  return (
    <div className="space-y-2">
      <div className="relative">
        <Textarea
          ref={ref}
          id={id}
          aria-labelledby={labelledBy}
          value={value}
          maxLength={INSTRUCTIONS_MAX}
          minHeight={INSTRUCTIONS_MIN_HEIGHT}
          maxHeight={INSTRUCTIONS_MAX_HEIGHT}
          disabled={disabled}
          className="font-normal"
          placeholder={t('instructionsPlaceholder')}
          onKeyDown={(event: KeyboardEvent<HTMLTextAreaElement>) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
              event.preventDefault();
              onSave();
            }
          }}
          onChange={(event) => onChange(event.target.value)}
        />
        {/* Inside the field's 1px border, on its surface colour (`bg-popover`, the input surface): one even ramp to transparent. */}
        <div
          aria-hidden
          className={cn(
            'from-popover pointer-events-none absolute inset-x-px bottom-px h-12 rounded-b-md bg-gradient-to-t to-transparent',
            below ? 'opacity-100' : 'opacity-0',
          )}
        />
      </div>
      {value.length > INSTRUCTIONS_MAX * 0.8 ? (
        <p className="text-muted-foreground text-right text-xs tabular-nums">
          {value.length.toLocaleString()} / {INSTRUCTIONS_MAX.toLocaleString()}
        </p>
      ) : null}
    </div>
  );
}

/** Agent: the agent the Bot runs on, the workspace default first. Saves at once; a failure puts the old pick back. */
export function BotAgentCard({ projectId, bot }: { projectId: string; bot: Bot }) {
  const t = useTranslations('botPage.settings');
  const tModal = useTranslations('botPage.modal');
  const update = useUpdateBot(projectId);
  const visibleAgents = useVisibleAgents({ projectId });
  const [pending, setPending] = useState<{ value: string | null } | null>(null);
  const agent = pending ? pending.value : bot.agent_name;

  // A saved agent that left the roster stays listed, so the picker never shows a value it cannot name.
  const agents = useMemo<Agent[]>(() => {
    const entry = (agentName: string, title?: string) =>
      ({ name: agentName, title, mode: 'primary', permission: {}, options: {} }) as unknown as Agent;
    const names = new Set(visibleAgents.map((candidate) => candidate.name));
    return [
      entry(DEFAULT_AGENT, t('agentDefault')),
      ...visibleAgents,
      ...(bot.agent_name && !names.has(bot.agent_name) ? [entry(bot.agent_name)] : []),
    ];
  }, [visibleAgents, bot.agent_name, t]);

  const pick = (next: string | null) => {
    const value = !next || next === DEFAULT_AGENT ? null : next;
    if (value === bot.agent_name) return;
    setPending({ value });
    update.mutate(
      { botId: bot.bot_id, input: { agent_name: value } },
      { onError: () => errorToast(t('agentFailed')), onSettled: () => setPending(null) },
    );
  };

  return (
    <div className={BOT_SETTINGS_CARD}>
      <BotSettingsRow label={t('agent')} description={tModal('agentRowHint')}>
        <div className="w-56 min-w-0">
          <AgentSelector
            agents={agents}
            appearance="field"
          popoverAlign="end"
            selectedAgent={agent ?? DEFAULT_AGENT}
            disabled={update.isPending || !!bot.archived_at}
            onSelect={pick}
          />
        </div>
      </BotSettingsRow>
    </div>
  );
}

/**
 * The channels the Bot works in: shared work there is seen by every member.
 * One card of channel rows, its last row "Add to channel" (the channels the
 * viewer is in and the Bot is not). No channel yet: the empty state with the
 * same menu.
 */
export function BotChannelsPane({ projectId, bot }: { projectId: string; bot: Bot }) {
  const t = useTranslations('botPage.settings');
  const tModal = useTranslations('botPage.modal');
  const channels = useBotChannels(projectId, bot.bot_id);
  const spaces = useWorkspaceSpaces(projectId);
  const add = useAddBotChannel(projectId, bot.bot_id);
  const remove = useRemoveBotChannel(projectId, bot.bot_id);
  const [removing, setRemoving] = useState<string | null>(null);
  const archived = !!bot.archived_at;

  const byId = new Map((spaces.data ?? []).map((space) => [space.space_id, space]));
  const joined = channels.data ?? [];
  const joinedIds = new Set(joined.map((channel) => channel.space_id));
  const addable = (spaces.data ?? []).filter(
    (space: ProjectSpace) =>
      space.kind === 'channel' && !space.archived_at && space.is_member !== false && !joinedIds.has(space.space_id),
  );
  const label = (spaceId: string) => byId.get(spaceId)?.slug ?? byId.get(spaceId)?.name ?? spaceId;

  const onAdd = (space: ProjectSpace) => {
    const name = space.slug ?? space.name;
    add.mutate(space.space_id, {
      onSuccess: () => successToast(t('channelAdded', { channel: name })),
      onError: () => errorToast(t('channelAddFailed', { channel: name })),
    });
  };
  const onRemove = (spaceId: string) => {
    const name = label(spaceId);
    setRemoving(spaceId);
    remove.mutate(spaceId, {
      onSuccess: () => successToast(t('channelRemoved', { channel: name })),
      onError: () => errorToast(t('channelRemoveFailed', { channel: name })),
      onSettled: () => setRemoving(null),
    });
  };

  const addMenu = (trigger: ReactNode) => (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>{trigger}</DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="max-h-72 w-56 overflow-y-auto">
        {addable.length === 0 ? (
          <DropdownMenuItem disabled>{t('noChannelsToAdd')}</DropdownMenuItem>
        ) : (
          addable.map((space) => (
            <DropdownMenuItem key={space.space_id} onSelect={() => onAdd(space)}>
              <span className="truncate">#{space.slug ?? space.name}</span>
            </DropdownMenuItem>
          ))
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
  const addButton = (
    <Button variant="outline" size="sm" className="gap-1.5" disabled={add.isPending} aria-busy={add.isPending || undefined}>
      <PlusIcon className="size-3.5 shrink-0" />
      {t('addChannel')}
    </Button>
  );

  if (channels.isLoading) {
    return (
      <div aria-busy className="flex justify-center py-6">
        <Loading className="size-5" />
      </div>
    );
  }
  if (channels.isError && !channels.data) {
    return <p className="text-muted-foreground text-sm">{t('channelsLoadFailed')}</p>;
  }
  if (joined.length === 0) {
    return (
      <EmptyState
        size="sm"
        className="py-12"
        media={<EmptyArt icon={HashIcon} />}
        title={t('noChannels')}
        description={tModal('channelsEmptyDescription', { name: bot.name })}
        action={archived ? undefined : addMenu(addButton)}
      />
    );
  }
  return (
    <ul className={BOT_SETTINGS_CARD}>
      {joined.map((channel) => {
        const space = byId.get(channel.space_id);
        const href = space?.slug ? uiRoutes().channel(projectId, space.slug) : null;
        const name = `#${label(channel.space_id)}`;
        return (
          <li key={channel.space_id} className={BOT_SETTINGS_ROW}>
            {href ? (
              <Link href={href} className="text-foreground hover:text-muted-foreground duration-fast min-w-0 flex-1 truncate text-sm transition-colors">
                {name}
              </Link>
            ) : (
              <span className="text-muted-foreground min-w-0 flex-1 truncate text-sm">{name}</span>
            )}
            {archived ? null : (
              <Button
                variant="ghost"
                size="sm"
                className="text-muted-foreground -mr-2.5 shrink-0"
                aria-label={t('removeLabel', { channel: label(channel.space_id) })}
                disabled={removing === channel.space_id}
                aria-busy={removing === channel.space_id || undefined}
                onClick={() => onRemove(channel.space_id)}
              >
                {t('remove')}
              </Button>
            )}
          </li>
        );
      })}
      {archived ? null : (
        <li className="px-2 py-1.5">
          {addMenu(
            <Button variant="ghost" size="sm" className="text-muted-foreground w-full justify-start gap-1.5 px-2" disabled={add.isPending} aria-busy={add.isPending || undefined}>
              <PlusIcon className="size-3.5 shrink-0" />
              {t('addChannel')}
            </Button>,
          )}
        </li>
      )}
    </ul>
  );
}

/** Archive (behind a confirm), or Unarchive for an archived Bot: one card row. */
export function BotArchiveCard({ projectId, bot }: { projectId: string; bot: Bot }) {
  const t = useTranslations('botPage.settings');
  const archive = useArchiveBot(projectId);
  const unarchive = useUnarchiveBot(projectId);
  const [confirming, setConfirming] = useState(false);
  const archived = !!bot.archived_at;

  return (
    <div className={BOT_SETTINGS_CARD}>
      <BotSettingsRow label={archived ? t('unarchiveLabel') : t('archiveLabel')}>
        {archived ? (
          <Button
            variant="outline"
            size="sm"
            disabled={unarchive.isPending}
            aria-busy={unarchive.isPending || undefined}
            onClick={() =>
              unarchive.mutate(bot.bot_id, {
                onSuccess: () => successToast(t('unarchived')),
                onError: () => errorToast(t('unarchiveFailed')),
              })
            }
          >
            {t('unarchive')}
          </Button>
        ) : (
          <Button variant="outline" size="sm" className="text-destructive hover:text-destructive" onClick={() => setConfirming(true)}>
            {t('archiveButton')}
          </Button>
        )}
      </BotSettingsRow>
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title={t('archiveTitle', { name: bot.name })}
        description={t('archiveDescription', { name: bot.name })}
        confirmLabel={t('archive')}
        confirmVariant="destructive"
        isPending={archive.isPending}
        onConfirm={() =>
          archive.mutate(bot.bot_id, {
            onSuccess: () => {
              setConfirming(false);
              successToast(t('archived'));
            },
            onError: () => errorToast(t('archiveFailed')),
          })
        }
      />
    </div>
  );
}
