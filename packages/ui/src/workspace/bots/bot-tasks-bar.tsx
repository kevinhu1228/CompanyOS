'use client';

import type { BotRun } from '@kortix/sdk';

import { useTranslations } from '../../i18n';
import { SessionStatusMark } from '../../session/list/session-status-mark';
import { taskLabel, useTaskClock } from './bot-conversation-rows';
import { runDuration } from './bot-runs';

/** Rows the bar lists before it folds the rest into "+N more". */
const SHOWN = 3;

/**
 * What the Bot is working on right now, docked above the composer: the tasks it
 * handed to background sessions that still run, newest first, each with its
 * goal and how long it has run. The chat's task cards scroll away; this stays
 * in view until the last task reports back, and its result lands in the chat.
 * Nothing runs: no bar.
 */
export function BotTasksBar({ runs }: { runs: readonly BotRun[] }) {
  const t = useTranslations('botPage.tasks');
  const running = runs
    .filter((run) => run.trigger === 'child' && run.status === 'running')
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
  const now = useTaskClock(running.length > 0);
  if (running.length === 0) return null;
  const more = running.length - SHOWN;
  return (
    <section aria-label={t('bar', { count: running.length })} className="bg-muted/40 mb-2 rounded-xl border px-1 py-1">
      <p className="text-muted-foreground px-2 pt-1 pb-0.5 text-xs">{t('bar', { count: running.length })}</p>
      <ul className="flex flex-col">
        {running.slice(0, SHOWN).map((run) => (
          <li key={run.run_id}>
            <div title={run.title} className="flex h-8 items-center gap-2 rounded-lg px-2">
              <span className="flex size-4 shrink-0 items-center justify-center">
                <SessionStatusMark status="running" waitingOn="answer" />
              </span>
              <span className="text-foreground min-w-0 flex-1 truncate text-sm">{taskLabel(run)}</span>
              <span className="text-muted-foreground shrink-0 text-xs tabular-nums">{runDuration(run, now)}</span>
            </div>
          </li>
        ))}
      </ul>
      {more > 0 ? <p className="text-muted-foreground px-2 pb-1 text-xs">{t('more', { count: more })}</p> : null}
    </section>
  );
}
