'use client';

/**
 * One event beside the Events list: what it is (type, subject, who produced
 * it, when), what happened to it (its handled state, each trigger run with
 * its status, reason and session, and a retry for a failed run), its place
 * in the chain (what caused it, what it caused, the sessions it started),
 * its data, and the claim on its subject (claim and release emit
 * `work.claimed` / `work.released`; a claim holds agent triggers on the
 * subject).
 */

import {
  ApiError,
  type WorkspaceEvent,
  type WorkspaceEventDetail,
  type WorkspaceEventHandlerRun,
} from '@kortix/sdk';
import {
  useEmitWorkspaceEvents,
  useUnifiedTriggers,
  useWorkspaceEvent,
  useWorkspaceEvents,
  useWorkspaceTriggers,
  workspaceEventsKey,
} from '@kortix/sdk/react';
import { ArrowCounterClockwiseIcon, ArrowSquareOutIcon } from '@phosphor-icons/react';
import { Copy } from '../../../icons/copy';
import { useQueryClient } from '@tanstack/react-query';
import type { ReactNode } from 'react';

import { useLocale, useTranslations } from '../../../i18n';
import { projectSessionHref } from '../../../internal/lib/navigation/session-href';
import { relativeTime } from '../../../internal/lib/relative-time';
import { cn } from '../../../internal/lib/utils';
import { copyToClipboard } from '../../../internal/lib/utils/clipboard';
import { uiRoutes } from '../../../lib/routes';
import { Button } from '../../../primitives/button';
import { ErrorState } from '../../../primitives/error-state';
import Hint from '../../../primitives/hint';
import Loading from '../../../primitives/loading';
import { Skeleton } from '../../../primitives/skeleton';
import {
  SplitSheetBody,
  SplitSheetContent,
  SplitSheetDescription,
  SplitSheetHeader,
  SplitSheetTitle,
} from '../../../primitives/split-sheet';
import { errorToast, successToast } from '../../../primitives/toast';
import { UiLink as Link, useUiViewerId } from '../../../providers/ui-provider';
import { useTriggerControls } from '../schedule/trigger-controls';
import { workspaceEventHref } from './events-href';
import { claimOf, eventProducer, formatEventData } from './events-logic';
import { useStateLabel } from './events-view';

const absolute = (iso: string, locale: string) =>
  new Date(iso).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'medium' });

/** The dot of a run's status: hue only where the run reports a live or failed state (law 4). */
const RUN_DOT: Record<WorkspaceEventHandlerRun['status'], string> = {
  queued: 'bg-kortix-yellow',
  running: 'bg-kortix-green',
  fired: 'bg-muted-foreground',
  skipped: 'bg-muted-foreground',
  failed: 'bg-kortix-red',
};

/** The open event as the second column of the Triggers page. Renders nothing without an id. */
export function EventDetailSplitContent({ projectId, eventId }: { projectId: string; eventId: string | null }) {
  if (!eventId) return null;
  return (
    <SplitSheetContent>
      <EventPanel key={eventId} projectId={projectId} eventId={eventId} />
    </SplitSheetContent>
  );
}

/** A label and its value, one row of the facts grid. Nothing in it truncates (law 6). */
function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex gap-3 text-xs">
      <dt className="text-muted-foreground w-22 shrink-0">{label}</dt>
      <dd className="text-muted-foreground min-w-0 flex-1 [overflow-wrap:anywhere]">{children}</dd>
    </div>
  );
}

/** A section of the panel: a small title over its content, separated by space, not boxes. */
function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="space-y-2">
      <h3 className="text-foreground text-xs font-medium">{title}</h3>
      {children}
    </section>
  );
}

function EventPanel({ projectId, eventId }: { projectId: string; eventId: string }) {
  const t = useTranslations('workspaceEvents');
  const locale = useLocale();
  const query = useWorkspaceEvent(projectId, eventId);
  const detail = query.data;
  const notFound = query.error instanceof ApiError && query.error.status === 404;

  return (
    <>
      <SplitSheetHeader closeLabel={t('close')}>
        {detail ? (
          <>
            <SplitSheetTitle className="font-mono">{detail.event.type}</SplitSheetTitle>
            <SplitSheetDescription>
              <time dateTime={detail.event.time}>{absolute(detail.event.time, locale)}</time>
            </SplitSheetDescription>
          </>
        ) : (
          <SplitSheetTitle>{query.isLoading ? <Skeleton className="h-4 w-40" /> : t('detailTitle')}</SplitSheetTitle>
        )}
      </SplitSheetHeader>
      <SplitSheetBody className="space-y-6">
        {query.isLoading ? (
          <div className="space-y-2" aria-busy>
            {Array.from({ length: 5 }).map((_, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: fixed-length placeholder
              <Skeleton key={i} className="h-4 rounded-sm" />
            ))}
          </div>
        ) : !detail ? (
          <ErrorState
            size="sm"
            title={notFound ? t('detailNotFound') : t('detailError')}
            action={
              notFound ? undefined : (
                <Button variant="outline" size="sm" onClick={() => query.refetch()}>
                  {t('tryAgain')}
                </Button>
              )
            }
          />
        ) : (
          <EventBody projectId={projectId} detail={detail} />
        )}
      </SplitSheetBody>
    </>
  );
}

function EventBody({ projectId, detail }: { projectId: string; detail: WorkspaceEventDetail }) {
  const t = useTranslations('workspaceEvents');
  const locale = useLocale();
  const viewerId = useUiViewerId();
  const stateLabel = useStateLabel();
  const { event } = detail;
  const producer = eventProducer(event, viewerId);
  const actor = producer.kind === 'you' ? t('you') : producer.kind === 'person' ? t('member') : producer.label;
  const stateLine = {
    handled: t('stateHandledLine'),
    pending: t('statePendingLine'),
    failed: t('stateFailedLine'),
    skipped: t('stateSkippedLine'),
    ignored: t('stateIgnoredLine'),
  }[detail.handled];

  const copyId = async () => {
    if (await copyToClipboard(event.id)) successToast(t('copied'));
    else errorToast(t('copyFailed'));
  };

  return (
    <>
      <section className="space-y-1">
        <p className="text-foreground text-sm">{stateLabel(detail.handled)}</p>
        <p className="text-muted-foreground text-xs text-pretty">{stateLine}</p>
      </section>

      <dl className="space-y-2">
        <Fact label={t('factSubject')}>
          {event.subject ? <span className="font-mono">{event.subject}</span> : t('none')}
        </Fact>
        <Fact label={t('factSource')}>
          <span className="font-mono">{event.source}</span>
        </Fact>
        <Fact label={t('factActor')}>{actor}</Fact>
        <Fact label={t('factTime')}>
          <time dateTime={event.time}>{absolute(event.time, locale)}</time>
        </Fact>
        {event.session_id ? (
          <Fact label={t('factSession')}>
            <Link href={projectSessionHref(projectId, event.session_id)} className="text-foreground font-mono hover:underline">
              {event.session_id}
            </Link>
          </Fact>
        ) : null}
        <Fact label={t('factId')}>
          <Hint label={t('copyId')} side="top">
            <button
              type="button"
              onClick={copyId}
              className="hover:text-foreground focus-visible:ring-ring inline-flex cursor-pointer items-center gap-1.5 rounded-sm text-left font-mono outline-none focus-visible:ring-2"
            >
              {event.id}
              <Copy className="size-3 shrink-0" />
            </button>
          </Hint>
        </Fact>
      </dl>

      {event.subject ? <ClaimBlock projectId={projectId} event={event} /> : null}

      <Section title={t('runsTitle')}>
        {detail.handlers.length === 0 ? (
          <p className="text-muted-foreground text-xs">{t('noRuns')}</p>
        ) : (
          <HandlerRuns projectId={projectId} detail={detail} />
        )}
      </Section>

      {detail.sessions.length > 0 ? (
        <Section title={t('sessionsTitle')}>
          <ul className="space-y-1">
            {detail.sessions.map((session) => (
              <li key={session.session_id} className="flex items-baseline gap-3 text-xs">
                <Link
                  href={projectSessionHref(projectId, session.session_id)}
                  className="text-foreground min-w-0 truncate font-mono hover:underline"
                >
                  {session.session_id}
                </Link>
                <span className="text-muted-foreground shrink-0">{session.agent}</span>
                <time dateTime={session.created_at} className="text-muted-foreground ml-auto shrink-0 tabular-nums">
                  {relativeTime(session.created_at, locale)}
                </time>
              </li>
            ))}
          </ul>
        </Section>
      ) : null}

      {detail.causes.length > 0 ? (
        <Section title={t('causesTitle')}>
          <EventLinks projectId={projectId} events={detail.causes} />
        </Section>
      ) : null}
      {detail.effects.length > 0 ? (
        <Section title={t('effectsTitle')}>
          <EventLinks projectId={projectId} events={detail.effects} />
        </Section>
      ) : null}

      <Section title={t('dataTitle')}>
        <pre className="bg-muted text-foreground overflow-auto rounded-md px-3.5 py-3 font-mono text-xs leading-normal whitespace-pre">
          {formatEventData(event.data)}
        </pre>
      </Section>
    </>
  );
}

/** Links to other events of the chain: type, then subject. */
function EventLinks({ projectId, events }: { projectId: string; events: readonly WorkspaceEvent[] }) {
  const locale = useLocale();
  return (
    <ul className="space-y-1">
      {events.map((event) => {
        const href = workspaceEventHref(projectId, event.id);
        const label = (
          <>
            <span className="text-foreground shrink-0 font-mono">{event.type}</span>
            {event.subject ? <span className="text-muted-foreground min-w-0 truncate font-mono">{event.subject}</span> : null}
          </>
        );
        return (
          <li key={event.id} className="flex items-baseline gap-3 text-xs">
            {href ? (
              <Link href={href} className="flex min-w-0 items-baseline gap-2 hover:underline">
                {label}
              </Link>
            ) : (
              <span className="flex min-w-0 items-baseline gap-2">{label}</span>
            )}
            <time dateTime={event.time} className="text-muted-foreground ml-auto shrink-0 tabular-nums">
              {relativeTime(event.time, locale)}
            </time>
          </li>
        );
      })}
    </ul>
  );
}

function HandlerRuns({ projectId, detail }: { projectId: string; detail: WorkspaceEventDetail }) {
  const t = useTranslations('workspaceEvents');
  const locale = useLocale();
  const queryClient = useQueryClient();
  const canFire = useTriggerControls(projectId).canFire;
  const { replay } = useWorkspaceTriggers(projectId);
  // Trigger names: kortix.yaml slugs and runtime ids, both in the unified list.
  const names = new Map((useUnifiedTriggers(projectId).data?.triggers ?? []).map((trigger) => [trigger.id, trigger.name] as const));
  const runLabel: Record<WorkspaceEventHandlerRun['status'], string> = {
    queued: t('runQueued'),
    running: t('runRunning'),
    fired: t('runFired'),
    skipped: t('runSkipped'),
    failed: t('runFailed'),
  };
  const retry = (run: WorkspaceEventHandlerRun) =>
    replay.mutate(
      { slug: run.trigger, runId: run.run_id },
      {
        onSuccess: () => {
          successToast(t('retried'));
          void queryClient.invalidateQueries({ queryKey: workspaceEventsKey(projectId) });
        },
        onError: (error) => errorToast(t('retryFailed'), { description: error.message }),
      },
    );

  return (
    <ul className="divide-border divide-y">
      {detail.handlers.map((run) => {
        // A trigger deleted since the run reads as its id, with no link and no retry: neither would land.
        const exists = names.has(run.trigger);
        const triggerHref = exists ? uiRoutes().admin(projectId, `triggers?id=${encodeURIComponent(run.trigger)}&tab=runs`) : null;
        const canRetry = run.status === 'failed' && canFire && exists;
        const pending = replay.isPending && replay.variables?.runId === run.run_id;
        return (
          <li key={run.run_id} className="space-y-1.5 py-2.5 first:pt-0">
            <div className="flex items-center gap-2.5 text-xs">
              <span aria-hidden className={cn('size-2 shrink-0 rounded-full', RUN_DOT[run.status])} />
              <span className="text-foreground shrink-0">{runLabel[run.status]}</span>
              {triggerHref ? (
                <Link href={triggerHref} className="text-muted-foreground min-w-0 truncate hover:underline">
                  {names.get(run.trigger) ?? run.trigger}
                </Link>
              ) : (
                <span className="text-muted-foreground min-w-0 truncate">{names.get(run.trigger) ?? run.trigger}</span>
              )}
              <span className="text-muted-foreground ml-auto shrink-0 tabular-nums">
                {run.attempts > 1 ? `${t('attempts', { count: run.attempts })} ` : ''}
                <time dateTime={run.at}>{relativeTime(run.at, locale)}</time>
              </span>
            </div>
            {run.reason ? (
              <p className="text-muted-foreground pl-4 text-xs text-pretty [overflow-wrap:anywhere]">{run.reason}</p>
            ) : null}
            {canRetry || run.session_id ? (
              <div className="flex gap-1 pl-4">
                {canRetry ? (
                  <Button
                    variant="outline"
                    size="xs"
                    className="gap-1.5 text-xs"
                    disabled={replay.isPending}
                    aria-busy={pending || undefined}
                    onClick={() => retry(run)}
                  >
                    {pending ? <Loading className="size-3 shrink-0" /> : <ArrowCounterClockwiseIcon className="size-3 shrink-0" />}
                    {t('retryRun')}
                  </Button>
                ) : null}
                {run.session_id ? (
                  <Button variant="ghost" size="xs" className="text-muted-foreground gap-1.5 text-xs" asChild>
                    <Link href={projectSessionHref(projectId, run.session_id)}>
                      <ArrowSquareOutIcon className="size-3 shrink-0" />
                      {t('openSession')}
                    </Link>
                  </Button>
                ) : null}
              </div>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

/**
 * The claim on the event's subject: who holds it, and Claim or Release. The
 * newest `work.claimed` / `work.released` on the subject decides.
 */
function ClaimBlock({ projectId, event }: { projectId: string; event: WorkspaceEvent }) {
  const t = useTranslations('workspaceEvents');
  const viewerId = useUiViewerId();
  const canFire = useTriggerControls(projectId).canFire;
  const subject = event.subject!;
  const claims = useWorkspaceEvents(projectId, { types: ['work.claimed', 'work.released'], subject }, { limit: 1, live: true });
  const emit = useEmitWorkspaceEvents(projectId);
  const claim = claimOf(claims.data?.pages[0]?.events ?? []);
  const mine = claim.claimed && viewerId ? claim.source === `person:${viewerId}` : false;
  const holder = claim.claimed
    ? mine
      ? t('you')
      : (() => {
          const producer = eventProducer({ source: claim.source, actor: claim.actor }, viewerId);
          return producer.kind === 'person' ? t('member') : producer.label;
        })()
    : null;
  const act = (type: 'work.claimed' | 'work.released') =>
    emit.mutate(
      { type, subject, caused_by: event.id },
      {
        onSuccess: () => successToast(type === 'work.claimed' ? t('claimed') : t('released')),
        onError: (error) =>
          errorToast(type === 'work.claimed' ? t('claimFailed') : t('releaseFailed'), { description: error.message }),
      },
    );

  return (
    <Section title={t('claimTitle')}>
      {claims.isLoading ? (
        <Skeleton className="h-4 w-48 rounded-sm" />
      ) : (
        <div className="flex flex-col items-start gap-2">
          <p className="text-muted-foreground text-xs text-pretty">
            {t.rich(!claim.claimed ? 'unclaimed' : mine ? 'claimedByYou' : 'claimedBy', {
              who: holder ?? '',
              subject,
              code: (chunks) => <code className="text-foreground font-mono">{chunks}</code>,
            })}
          </p>
          {canFire ? (
            <Button
              variant="outline"
              size="xs"
              className="text-xs"
              disabled={emit.isPending}
              aria-busy={emit.isPending || undefined}
              onClick={() => act(claim.claimed ? 'work.released' : 'work.claimed')}
            >
              {claim.claimed ? t('releaseSubject') : t('claimSubject')}
            </Button>
          ) : null}
        </div>
      )}
    </Section>
  );
}
