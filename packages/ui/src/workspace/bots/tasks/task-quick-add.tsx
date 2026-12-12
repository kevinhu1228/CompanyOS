'use client';

import { ApiError, generateSessionId, type Bot } from '@kortix/sdk';
import { useCreateBotTask } from '@kortix/sdk/react';
import { CaretDownIcon, CheckIcon, PlusIcon } from '@phosphor-icons/react';
import { forwardRef, useState } from 'react';

import { useTranslations } from '../../../i18n';
import { cn } from '../../../lib/utils';
import { Button } from '../../../primitives/button';
import {
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandPopover,
  CommandPopoverContent,
  CommandPopoverTrigger,
} from '../../../primitives/command';
import { InputGroup, InputGroupAddon, InputGroupInput } from '../../../primitives/input-group';
import { Kbd } from '../../../primitives/kbd';
import { errorToast } from '../../../primitives/toast';
import { BotMarkTile } from '../../../internal/components/bot-mark';
import { quickAddTitle, TASK_TITLE_MAX } from './task-model';
import { useTaskWhen } from './task-status';

/** The Bot picker shows its search field from this many Bots. */
const PICKER_SEARCH_FROM = 8;

/**
 * "Add a task and <Bot> starts on it": one field at the top of the list.
 * Enter starts the task at once (optimistic, `useCreateBotTask`): the row is
 * the feedback, the field clears and keeps focus for the next one. On the
 * page a Bot chip in the field picks who does it (My Kortix by default); a
 * Bot's own panel has no chip. A refusal takes the row back out and says
 * why, with a Retry that sends the same task (same `task_id`, so a create
 * that did land is not made twice).
 */
export const TaskQuickAdd = forwardRef<
  HTMLInputElement,
  {
    projectId: string;
    /** The Bots the person may give a task to; the chip lists them. Empty: no chip. */
    bots: readonly Pick<Bot, 'bot_id' | 'name' | 'color' | 'builtin'>[];
    botId: string;
    onBotChange?: (botId: string) => void;
    /** A task was added: the page selects it. */
    onAdded: (taskId: string) => void;
  }
>(function TaskQuickAdd({ projectId, bots, botId, onBotChange, onAdded }, ref) {
  const t = useTranslations('botTasks');
  const when = useTaskWhen();
  const [text, setText] = useState('');
  const create = useCreateBotTask(projectId, botId);
  const bot = bots.find((candidate) => candidate.bot_id === botId) ?? null;
  const botName = bot?.name ?? t('add.yourBot');

  const send = (draft: { title: string; task_id: string }) =>
    create.mutate(draft, {
      onError: (error) => {
        const retryAt = error instanceof ApiError ? retryAtOf(error) : null;
        errorToast(retryAt ? t('toast.limit', { time: when(retryAt) }) : t('toast.addFailed'), {
          description: draft.title,
          actions: [{ label: t('toast.retry'), onClick: () => send(draft) }],
        });
      },
    });

  const submit = () => {
    const title = quickAddTitle(text, TASK_TITLE_MAX);
    if (!title) return;
    const draft = { title, task_id: generateSessionId() };
    setText('');
    send(draft);
    onAdded(draft.task_id);
  };

  return (
    <InputGroup>
      <InputGroupAddon>
        <PlusIcon aria-hidden />
      </InputGroupAddon>
      <InputGroupInput
        ref={ref}
        value={text}
        maxLength={TASK_TITLE_MAX + 50}
        placeholder={t('add.placeholder', { bot: botName })}
        aria-label={t('add.label')}
        aria-keyshortcuts="c"
        enterKeyHint="send"
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.nativeEvent.isComposing && !event.shiftKey) {
            event.preventDefault();
            submit();
          }
          if (event.key === 'Escape' && text) {
            event.stopPropagation();
            setText('');
          }
        }}
      />
      {/* Fixed trailing slots: the ↵ hint appears in its own place, the chip never moves. */}
      <InputGroupAddon align="inline-end" className="gap-1.5">
        <Kbd aria-hidden className={cn('transition-opacity duration-(--duration-fast)', text.trim() ? 'opacity-100' : 'opacity-0')}>
          ↵
        </Kbd>
        {bots.length > 1 && onBotChange ? <BotChip bots={bots} botId={botId} onChange={onBotChange} /> : null}
      </InputGroupAddon>
    </InputGroup>
  );
});

/** The Bot that will do the task, as a chip at the end of the field: its mark and name, a list to pick another. */
function BotChip({
  bots,
  botId,
  onChange,
}: {
  bots: readonly Pick<Bot, 'bot_id' | 'name' | 'color' | 'builtin'>[];
  botId: string;
  onChange: (botId: string) => void;
}) {
  const t = useTranslations('botTasks');
  const [open, setOpen] = useState(false);
  const picked = bots.find((bot) => bot.bot_id === botId) ?? null;
  return (
    <CommandPopover open={open} onOpenChange={setOpen}>
      <CommandPopoverTrigger>
        <Button variant="ghost" size="xs" aria-label={picked ? t('add.botPicked', { bot: picked.name }) : t('add.botPicker')}>
          {picked ? <BotMarkTile bot={picked} size={14} tile={16} /> : null}
          <span className="max-w-28 truncate">{picked?.name ?? t('add.botPicker')}</span>
          <CaretDownIcon />
        </Button>
      </CommandPopoverTrigger>
      <CommandPopoverContent side="bottom" align="end" sideOffset={6} className="w-[min(260px,calc(100vw-1.5rem))]">
        <div className={bots.length >= PICKER_SEARCH_FROM ? undefined : 'sr-only'}>
          <CommandInput compact placeholder={t('add.botSearch')} />
        </div>
        <CommandList className="max-h-[320px]">
          <CommandGroup forceMount>
            {bots.map((bot) => (
              <CommandItem
                key={bot.bot_id}
                value={`${bot.name} ${bot.bot_id}`}
                className="gap-2"
                onSelect={() => {
                  onChange(bot.bot_id);
                  setOpen(false);
                }}
              >
                <BotMarkTile bot={bot} size={14} tile={16} />
                <span className="min-w-0 flex-1 truncate">{bot.name}</span>
                {bot.bot_id === botId ? <CheckIcon className="text-foreground size-4 shrink-0" /> : null}
              </CommandItem>
            ))}
          </CommandGroup>
        </CommandList>
      </CommandPopoverContent>
    </CommandPopover>
  );
}

/** `retry_at` of a 409 `bot_task_limit`, when the server sent one. */
function retryAtOf(error: ApiError): string | null {
  for (const source of [error.details, error.data, error.detail]) {
    const value = source && typeof source === 'object' ? (source as { retry_at?: unknown }).retry_at : undefined;
    if (typeof value === 'string') return value;
  }
  return null;
}
