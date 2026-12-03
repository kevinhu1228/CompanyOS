'use client';

/**
 * The emitter's health, at the top of a trigger's detail: is the thing that
 * fires it alive? One line, from data the client already has. A schedule
 * names its next run; a webhook its last call (or "never called"); a
 * connector its sign-in and its last event; an event trigger the last event
 * that matched it, with a link to it in the Events tab.
 */

import type { ProjectTrigger, WorkspaceEvent } from '@kortix/sdk';
import { useWorkspaceEvents } from '@kortix/sdk/react';
import { AppWindowIcon, BroadcastIcon, ClockIcon, PlugIcon, WebhooksLogoIcon } from '@phosphor-icons/react';

import type { ReactNode } from 'react';

import { useLocale, useTranslations } from '../../../i18n';
import { relativeTime } from '../../../internal/lib/relative-time';
import { UiLink as Link } from '../../../providers/ui-provider';
import { workspaceEventHref, workspaceEventsOfTypesHref } from '../events/events-href';
import { EventCheckTimes } from './event-check-times';
import { type EventAppIndex, describeEventStatus, eventAppName } from './event-trigger-copy';
import { describeNextRun } from './schedule-copy';
import { type EventOrigin, legacyEventOf, typesOrigin } from './when-field-logic';
import { useOriginLabel } from './when-field';

/** The emitter's glyph, by its origin. */
function OriginGlyph({ origin }: { origin: EventOrigin }) {
  const className = 'text-muted-foreground size-4 shrink-0';
  if (origin === 'clock') return <ClockIcon className={className} />;
  if (origin === 'webhook') return <WebhooksLogoIcon className={className} />;
  if (origin === 'connector') return <PlugIcon className={className} />;
  if (origin === 'app') return <AppWindowIcon className={className} />;
  return <BroadcastIcon className={className} />;
}

/** The event types a trigger listens to in the log, for the last-match read. Empty for a schedule, a webhook or a connector. */
function listenedTypes(trigger: ProjectTrigger): string[] {
  if (trigger.type === 'log') return trigger.log?.types ?? [];
  const legacy = legacyEventOf(trigger);
  return legacy ? [legacy.types] : [];
}

/** The newer of two instants, either of which may be missing. */
function latest(a: string | null | undefined, b: string | null | undefined): string | null {
  if (!a) return b ?? null;
  if (!b) return a;
  return Date.parse(a) >= Date.parse(b) ? a : b;
}

export function EmitterHealth({
  projectId,
  trigger,
  apps,
  projectPaused = false,
}: {
  projectId: string;
  trigger: ProjectTrigger;
  apps: EventAppIndex;
  projectPaused?: boolean;
}) {
  const t = useTranslations('triggerComposer');
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const locale = useLocale();
  const originLabel = useOriginLabel([...apps.values()]);
  const types = listenedTypes(trigger);
  const subject = trigger.type === 'log' ? (trigger.log?.subject ?? '') : '';
  const source = trigger.type === 'log' ? (trigger.log?.source ?? '') : '';
  // The last event that fired it: a webhook call (`webhook.received`, subject = the trigger), or a match of its types.
  const webhook = trigger.type === 'webhook';
  const lastQuery = useWorkspaceEvents(
    projectId,
    webhook
      ? { types: ['webhook.received'], subject: trigger.slug }
      : {
          types,
          // The list API reads one exact subject or source; a glob is left to the trigger.
          subject: subject && !subject.includes('*') ? subject : null,
          sources: source && !source.includes('*') ? [source] : undefined,
        },
    { limit: 1, enabled: webhook || types.length > 0 },
  );
  const last: WorkspaceEvent | null = lastQuery.data?.pages[0]?.events[0] ?? null;
  const ago = (iso: string) => relativeTime(iso, locale, undefined, { style: 'long' });
  const eventLink = (event: WorkspaceEvent | null, fallback: string | null) => {
    const href = event ? workspaceEventHref(projectId, event.id) : fallback;
    return href ? (
      <Link href={href} className="text-foreground underline-offset-4 hover:underline">
        {event ? t('healthOpenEvent') : t('healthOpenEvents')}
      </Link>
    ) : null;
  };

  let origin: EventOrigin;
  let label: string;
  const facts: string[] = [];
  let action: ReactNode = null;
  if (trigger.type === 'cron') {
    origin = 'clock';
    label = originLabel('clock', null);
    const paused = projectPaused || !trigger.enabled || Boolean(trigger.auto_paused_at);
    facts.push(paused ? t('healthPaused') : (describeNextRun(trigger) ?? t('healthNoNextRun')));
  } else if (webhook) {
    origin = 'webhook';
    label = originLabel('webhook', null);
    const at = latest(last?.time, trigger.last_fired_at);
    facts.push(at ? t('healthLastCall', { when: ago(at) }) : t('healthNeverCalled'));
    action = last ? eventLink(last, null) : null;
  } else if (trigger.type === 'event' && trigger.event) {
    origin = 'connector';
    label = eventAppName(trigger.event, apps);
    const status = trigger.event.status;
    if (status === 'active') {
      const account = trigger.event.account ?? trigger.event.connected_as ?? null;
      if (account) facts.push(t('healthSignedInAs', { account }));
    } else {
      facts.push(describeEventStatus(trigger.event, tI18nComplete, apps).label);
    }
    facts.push(
      trigger.event.last_event_at ? t('healthLastEvent', { when: ago(trigger.event.last_event_at) }) : t('healthNoEvent'),
    );
  } else {
    const of = typesOrigin(types);
    origin = of.origin;
    label = originLabel(of.origin, of.slug);
    facts.push(last ? t('healthLastMatch', { when: ago(last.time) }) : t('healthNoMatch'));
    action = lastQuery.isLoading ? null : eventLink(last, workspaceEventsOfTypesHref(projectId, types));
  }

  return (
    <section aria-label={t('healthLabel')} className="space-y-1">
      <p className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs">
        <OriginGlyph origin={origin} />
        <span className="text-foreground">{label}</span>
        <span className="text-muted-foreground">{facts.join(' · ')}</span>
        {action}
      </p>
      <EventCheckTimes trigger={trigger} />
    </section>
  );
}
