'use client';

import type { Bot } from '@kortix/sdk';
import {
  ChatCircleTextIcon,
  CheckCircleIcon,
  FileTextIcon,
  HammerIcon,
  ListChecksIcon,
  MagnifyingGlassIcon,
  PencilSimpleIcon,
  WrenchIcon,
  type Icon,
} from '@phosphor-icons/react';
import { useEffect, useState } from 'react';

import { useTranslations } from '../../i18n';
import { cn } from '../../lib/utils';
import { Bubble, BubbleContent } from '../../primitives/bubble';
import { MESSAGE_TEXT_CLASS } from '../../session/turn/message-row';
import { focusBotComposer } from './bot-composer';
import { bubbleCorners } from './bot-conversation-items';
import { BotMarkTile } from '../../internal/components/bot-mark';
import { botTemplateExamples, botTemplateOf } from './bot-templates';

/** The screen fades in once, as one piece (no stagger); reduced motion shows it at once. */
const ENTER = 'motion-safe:animate-in motion-safe:fade-in-0 duration-(--duration-normal) ease-out';
/** Bots whose empty chat already faded in on this page: a switch back shows it at once. */
const ENTERED = new Set<string>();

/**
 * The icon of a first task, read from what it asks: a question, a fix, a check,
 * a plan, a piece of writing, a search or something to build. One glyph per
 * row, so the list scans by kind at a glance.
 */
export function exampleIcon(text: string): Icon {
  const t = text.toLowerCase();
  if (/\b(fix|debug|bug|broken|flaky)\b/.test(t)) return WrenchIcon;
  if (/\b(test|check|audit|review|verify)\b/.test(t)) return CheckCircleIcon;
  if (/\b(plan|roadmap|steps|list|prioriti[sz]e)\b/.test(t)) return ListChecksIcon;
  if (/\b(write|draft|tighten|summari[sz]e|document|doc|email|post|copy)\b/.test(t)) return FileTextIcon;
  if (/\b(find|search|research|look up|compare)\b/.test(t)) return MagnifyingGlassIcon;
  if (/\b(add|build|create|make|set up)\b/.test(t)) return HammerIcon;
  return ChatCircleTextIcon;
}

/**
 * A chat with no message yet reads as the Bot's first message: its face and
 * name, a short hello in the Bot's own bubbles (the same bubbles its replies
 * use), then "Put {name} to work": first tasks to start from, and a row to
 * write your own. A pick fills the composer; the person still sends it.
 * Without `onPick` it is the hello alone: the top of a chat that has started.
 */
export function BotConversationEmpty({ bot, onPick }: { bot: Bot; onPick?: (text: string) => void }) {
  const t = useTranslations('botPage');
  const template = botTemplateOf(bot);
  const about = bot.description.trim() || template?.description?.trim() || '';
  const fromTemplate = botTemplateExamples(template);
  const examples = fromTemplate.length > 0 ? fromTemplate : [t('chat.examples.first'), t('chat.examples.second'), t('chat.examples.third')];
  const hello = [t('chat.intro.hello', { name: bot.name }), ...(about ? [about] : []), t('chat.intro.ask')];
  const [enter] = useState(() => !ENTERED.has(bot.bot_id));
  useEffect(() => {
    ENTERED.add(bot.bot_id);
  }, [bot.bot_id]);

  return (
    <div className={cn('flex flex-col gap-8 pt-4 pb-6', enter && ENTER)}>
      <div className="flex flex-col items-center gap-3">
        <BotMarkTile bot={bot} size={21} tile={56} />
        <span className="bg-background text-foreground rounded-full border px-3 py-1 text-sm font-medium">{bot.name}</span>
      </div>

      {/* The Bot's hello: its reply bubbles, joined into one run. */}
      <div className="flex flex-col items-start gap-1">
        {hello.map((line, index) => (
          <Bubble
            key={index}
            variant="secondary"
            align="start"
            className={cn('mr-0 max-w-[80%] min-w-0', bubbleCorners(index, hello.length))}
          >
            <BubbleContent className={MESSAGE_TEXT_CLASS}>{line}</BubbleContent>
          </Bubble>
        ))}
      </div>

      {onPick ? (
        <section
          aria-labelledby="bot-put-to-work"
          className="bg-background overflow-hidden rounded-2xl border"
        >
          <h3 id="bot-put-to-work" className="text-foreground px-4 pt-3.5 pb-1.5 text-sm font-medium">
            {t('chat.intro.putToWork', { name: bot.name })}
          </h3>
          {/* Rows inset p-1 inside the card's rounded-2xl: concentric rounded-xl (14px - 4px). */}
          <ul aria-label={t('chat.examplesLabel')} className="flex flex-col p-1 pt-0">
            {examples.map((example) => (
              <TaskRow key={example} icon={exampleIcon(example)} title={example} onClick={() => onPick(example)} />
            ))}
            <TaskRow icon={PencilSimpleIcon} title={t('chat.intro.ownTitle')} hint={t('chat.intro.ownHint')} onClick={focusBotComposer} />
          </ul>
        </section>
      ) : null}
    </div>
  );
}

/** One first task: an icon tile, the task (and a hint line). A click fills the composer. Hover is color only. */
function TaskRow({ icon: Glyph, title, hint, onClick }: { icon: Icon; title: string; hint?: string; onClick: () => void }) {
  return (
    <li>
      <button
        type="button"
        onClick={onClick}
        className="group/task hover:bg-hover focus-visible:ring-ring flex w-full cursor-pointer items-center gap-3 rounded-xl px-2.5 py-2 text-left transition-colors duration-(--duration-fast) outline-none focus-visible:ring-2"
      >
        <span className="bg-background text-muted-foreground group-hover/task:text-foreground flex size-9 shrink-0 items-center justify-center rounded-xl border transition-colors duration-(--duration-fast)">
          <Glyph className="size-4.5" />
        </span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="text-foreground truncate text-sm">{title}</span>
          {hint ? <span className="text-muted-foreground truncate text-xs">{hint}</span> : null}
        </span>
      </button>
    </li>
  );
}
