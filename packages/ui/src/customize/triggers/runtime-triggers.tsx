'use client';

/**
 * The runtime half of the Triggers page: triggers stored in the database, not
 * kortix.yaml — loops, and rows an agent or the CLI created with
 * `POST /triggers/runtime`. Each row is the kortix.yaml list's row: the tile
 * of what fires it with its status dot, the name over
 * `<event or schedule> → <do>`, and the next run over the last run. A runtime
 * row has no editor; its ⋯ menu pauses or resumes it, runs it once, or
 * deletes it.
 *
 * It renders nothing while the project has none, so a project without runtime
 * triggers sees the page it saw before.
 */
import { parseDurationSeconds } from '@kortix/manifest-schema';
import type { ProjectTrigger, UnifiedTrigger } from '@kortix/sdk';
import { useNow, useUnifiedTriggers } from '@kortix/sdk/react';
import { DotsThreeIcon, PauseIcon, PlayIcon, TrashIcon } from '@phosphor-icons/react';
import { useEffect, useRef, useState } from 'react';

import { useLocale, useTranslations } from '../../i18n';
import { Button } from '../../primitives/button';
import { ConfirmDialog } from '../../primitives/confirm-dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../../primitives/dropdown-menu';
import { Label } from '../../primitives/label';
import Loading from '../../primitives/loading';
import { errorToast } from '../../primitives/toast';
import { useUiSearchParams } from '../../providers/ui-provider';
import { describeTriggerEvent, triggerSubtitle } from './schedule/schedule-copy';
import { readTriggerSheet } from './schedule/trigger-filter';
import { TriggerRowCells, triggerRowClass } from './schedule/trigger-list';

/** The kortix.yaml kind a runtime source reads as: a schedule is a `cron` row. */
const VIEW_TYPE: Record<UnifiedTrigger['source']['type'], ProjectTrigger['type']> = {
  schedule: 'cron',
  webhook: 'webhook',
  event: 'event',
  app: 'app',
  change_request: 'change_request',
  log: 'log',
};

/**
 * A runtime row as the kortix.yaml row reads it, so both lists share one row,
 * one tile and one sentence. Only the fields those read are filled.
 */
export function runtimeTriggerView(a: UnifiedTrigger): ProjectTrigger {
  const source = a.source;
  const schedule = source.type === 'schedule';
  const cron = schedule && source.cron ? (source.cron.trim().split(/\s+/).length === 5 ? `0 ${source.cron.trim()}` : source.cron) : null;
  const every = schedule && source.every ? parseDurationSeconds(String(source.every)) : null;
  return {
    slug: a.id,
    path: '',
    name: a.name ?? '',
    type: VIEW_TYPE[source.type],
    agent: a.agent,
    model: null,
    // A fired one-shot is finished, not paused: its row says Done.
    enabled: a.state !== 'paused',
    cron,
    every_seconds: every,
    run_at: schedule && !cron && !every ? (source.at ?? null) : null,
    timezone: source.timezone ?? 'UTC',
    secret_env: source.secret_env ?? null,
    app: source.app ?? null,
    filter: source.type === 'change_request' && source.base ? { base: source.base } : null,
    log: source.type === 'log' ? { types: source.events ?? [], source: source.source ?? null, subject: source.subject ?? null } : null,
    event:
      source.type === 'event'
        ? {
            connector: source.connector ?? '',
            account: source.account ?? null,
            type: source.event ?? '',
            config: {},
            provider: null,
            app: null,
            status: 'active',
            error: null,
            last_event_at: null,
          }
        : null,
    target: a.target.kind === 'app' ? { app: a.target.app, path: '/', method: 'POST' } : null,
    prompt_template: a.prompt,
    session_mode: 'fresh',
    session_id: null,
    session_key: null,
    session_access: { mode: 'private', memberIds: [], groupIds: [] },
    auto_paused_at: a.auto_paused ? (a.last_fired_at ?? new Date(0).toISOString()) : null,
    next_fire_at: a.state === 'active' ? a.next_fire_at : null,
    last_fired_at: a.last_fired_at,
    last_status: a.last_status,
    last_error: a.last_error,
    webhook_url: source.webhook_url ?? null,
    run: null,
    mode: null,
    interval_seconds: null,
    expect_event_within_seconds: null,
  };
}

/** What a fire does: "Run sales", "Wake Weekly review" (a session), "Call orders" (an App). */
export function runtimeThenText(target: UnifiedTrigger['target']): string {
  if (target.kind === 'session') return `Wake ${target.session_name || target.session_id.slice(0, 8)}`;
  if (target.kind === 'app') return `Call ${target.app}`;
  return `Run ${target.agent}`;
}

/** The row's sentence: `<event or schedule> → <do>`, as the kortix.yaml rows read. */
export function runtimeWhenText(a: UnifiedTrigger): string {
  return `${describeTriggerEvent(runtimeTriggerView(a))} → ${runtimeThenText(a.target)}`;
}

/** The row's name: its own, else the first line of its prompt, else its sentence. */
export function runtimeName(a: UnifiedTrigger): string {
  const first = a.prompt
    .split('\n')
    .map((line) => line.trim())
    .find(Boolean);
  return a.name?.trim() || first || runtimeWhenText(a);
}

/** `true` for a row this page lists: runtime, and (on an agent's page) one that starts that agent. */
export function runtimeRowsFor(triggers: readonly UnifiedTrigger[], agentName: string | null): UnifiedTrigger[] {
  return triggers.filter(
    (a) => a.origin === 'runtime' && (!agentName || (a.target.kind === 'agent' && a.target.agent === agentName)),
  );
}

/** A one-shot schedule's run time (`source.at`) in the viewer's locale, or null. */
export function oneShotText(source: UnifiedTrigger['source'], locale: string): string | null {
  if (source.type !== 'schedule' || source.cron || source.every || !source.at) return null;
  const at = new Date(source.at);
  if (Number.isNaN(at.getTime())) return null;
  return new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(at);
}

/** Active and paused rows first, then the one-shots that already fired. Stable within each group. */
export function sortRuntimeRows(rows: readonly UnifiedTrigger[]): UnifiedTrigger[] {
  return [...rows.filter((a) => a.state !== 'done'), ...rows.filter((a) => a.state === 'done')];
}

export function RuntimeTriggers({ projectId, agentName = null }: { projectId: string; agentName?: string | null }) {
  const t = useTranslations('hardcodedUi.i18nComplete');
  const locale = useLocale();
  const triggers = useUnifiedTriggers(projectId);
  // A 30 s tick for the countdowns, as the kortix.yaml list does.
  const now = useNow(30_000);
  const [deleteTarget, setDeleteTarget] = useState<UnifiedTrigger | null>(null);
  const rows = sortRuntimeRows(runtimeRowsFor(triggers.data?.triggers ?? [], agentName));
  const projectPaused = triggers.data?.triggers_paused ?? false;
  // `?id=<runtime id>` names one row (a loop's Manage link): mark it and bring it into view once.
  const openId = readTriggerSheet(useUiSearchParams()).slug;
  const openRow = rows.some((a) => a.id === openId) ? openId : null;
  const openRef = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (openRow) openRef.current?.scrollIntoView({ block: 'center' });
  }, [openRow]);
  if (rows.length === 0) return null;

  const onError = (error: unknown) => errorToast((error as Error)?.message ?? String(error));

  return (
    <section className="space-y-2 pt-4">
      <div className="space-y-0.5">
        <Label>{t.raw('text41bec5c0977c')}</Label>
        <p className="text-muted-foreground text-xs">{t.raw('text8898c02a816e')}</p>
      </div>
      <ul className="bg-card border-border flex flex-col rounded-lg border p-1">
        {rows.map((a) => {
          const updating = triggers.update.isPending && triggers.update.variables?.triggerId === a.id;
          const running = triggers.run.isPending && triggers.run.variables?.triggerId === a.id;
          const done = a.state === 'done';
          const view = runtimeTriggerView(a);
          const name = runtimeName(a);
          const once = oneShotText(a.source, locale);
          // The API runs a fired one-shot again on request (POST …/run has no state gate).
          const runLabel = done ? t.raw('text3e310b75051c') : t.raw('text0991397702fa');
          const toggleLabel = a.state === 'active' ? t.raw('text858e4ba7a29f') : t.raw('textd640c7421da0');
          return (
            <li
              key={a.id}
              ref={a.id === openRow ? openRef : undefined}
              data-trigger-id={a.id}
              aria-current={a.id === openRow ? 'true' : undefined}
              className={triggerRowClass(a.id === openRow, false)}
            >
              <TriggerRowCells
                trigger={view}
                now={now}
                running={running}
                // A row that runs through the workspace pause ("Run just this one") is not paused by it.
                projectPaused={projectPaused && !a.pause_exempt}
                name={name}
                subtitle={triggerSubtitle(name, runtimeWhenText(a), a.prompt)}
                // A fired one-shot is finished: "Done", with the time it was set for on hover.
                nextLabel={done ? t.raw('text11a6767d5674') : undefined}
                lastTitle={a.last_error ?? (done && once ? once : undefined)}
              />
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={`${t.raw('textf8d46c2570e7')}: ${name}`}
                    className="text-muted-foreground shrink-0"
                  >
                    {updating ? <Loading className="size-4 shrink-0" /> : <DotsThreeIcon className="size-4 shrink-0" />}
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-48">
                  {done ? null : (
                    <DropdownMenuItem
                      disabled={updating}
                      onClick={() =>
                        triggers.update.mutate({ triggerId: a.id, enabled: a.state !== 'active' }, { onError })
                      }
                    >
                      {a.state === 'active' ? <PauseIcon /> : <PlayIcon />}
                      {toggleLabel}
                    </DropdownMenuItem>
                  )}
                  <DropdownMenuItem
                    disabled={running}
                    onClick={() => triggers.run.mutate({ triggerId: a.id }, { onError })}
                  >
                    <PlayIcon />
                    {runLabel}
                  </DropdownMenuItem>
                  <DropdownMenuItem variant="destructive" onClick={() => setDeleteTarget(a)}>
                    <TrashIcon />
                    {t.raw('texte2d0a54968ea')}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </li>
          );
        })}
      </ul>
      <ConfirmDialog
        open={!!deleteTarget}
        onOpenChange={(next) => {
          if (!next) setDeleteTarget(null);
        }}
        title={t.raw('text08a462df4350')}
        description={t.raw('textf4f30f5b483c')}
        confirmLabel={t.raw('texte2d0a54968ea')}
        confirmVariant="destructive"
        isPending={triggers.remove.isPending}
        onConfirm={() =>
          deleteTarget &&
          triggers.remove.mutate(
            { triggerId: deleteTarget.id },
            { onError, onSettled: () => setDeleteTarget(null) },
          )
        }
      />
    </section>
  );
}
