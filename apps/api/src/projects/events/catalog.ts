/**
 * Every event type a workspace can listen to, grouped by what emits it: Kortix
 * itself, each channel the workspace connected, each App connector. Each entry
 * is a `ConnectorEventType`, the one shape every connector declares its events
 * in, so a trigger picker lists them all the same way
 * (`GET /workspaces/:id/events/catalog`).
 */
import { connectors } from '@kortix/db';
import { and, eq, inArray } from 'drizzle-orm';
import type { ConnectorEventType } from '../../connectors/connector-events';
import { PHONE_EVENTS } from '../../connectors/channels';
import { db } from '../../shared/db';

export interface EventCatalogSource {
  /** `kortix`: Kortix's own events. `channel`: a connected channel. `app`: an App connector. */
  kind: 'kortix' | 'channel' | 'app';
  /** The connector's slug; null for Kortix's own. */
  connector: string | null;
  title: string;
  events: ConnectorEventType[];
}

const field = (type: ConnectorEventType['data'][string]['type'], description: string) => ({ type, description });

/** The events Kortix itself records, most used first. A schedule's, a webhook's and a manual run's come from their own triggers. */
export const KORTIX_EVENTS: readonly ConnectorEventType[] = [
  {
    type: 'change_request.merged', title: 'Change request merged', subject: 'cr:<number>',
    description: 'A change request of the workspace merged.',
    data: {
      cr_id: field('string', 'The change request id.'), number: field('number', 'Its number.'), title: field('string', 'Its title.'),
      base_ref: field('string', 'The branch it merged into.'), head_ref: field('string', 'The branch it came from.'), merge_commit_sha: field('string', 'The merge commit.'),
    },
  },
  {
    type: 'session.turn.completed', title: 'Session turn finished', subject: '<session id>', recorded: 'when_listened',
    description: 'A session finished a turn.', data: {},
  },
  {
    type: 'session.turn.failed', title: 'Session turn failed', subject: '<session id>', recorded: 'when_listened',
    description: 'A session turn failed.', data: {},
  },
  {
    type: 'session.message.received', title: 'Session message', subject: '<session id>', recorded: 'when_listened',
    description: 'A person or an agent sent a session a message.', data: { text: field('string', 'The message.') },
  },
  {
    type: 'session.created', title: 'Session started', subject: '<session id>', recorded: 'when_listened',
    description: 'A session started.', data: {},
  },
  {
    type: 'goal.verdict', title: 'Goal judged', subject: 'goal:<id>',
    description: 'A goal was judged.',
    data: { goal_id: field('string', 'The goal.'), title: field('string', 'Its title.'), to_state: field('string', 'Its new state: done, failed…'), message: field('string', 'Why.') },
  },
  {
    type: 'goal.blocked', title: 'Goal blocked', subject: 'goal:<id>',
    description: 'A goal is blocked and waits on someone.',
    data: { goal_id: field('string', 'The goal.'), title: field('string', 'Its title.'), message: field('string', 'What it waits on.') },
  },
  {
    type: 'goal.unblocked', title: 'Goal unblocked', subject: 'goal:<id>',
    description: 'A blocked goal can continue.', data: { goal_id: field('string', 'The goal.'), title: field('string', 'Its title.') },
  },
  {
    type: 'handler.failed', title: 'Trigger run failed', subject: 'trigger:<slug>',
    description: 'A trigger run failed for good, caused by its event.', data: { error: field('string', 'The last error.') },
  },
  {
    type: 'work.claimed', title: 'Work claimed', subject: '<subject>',
    description: 'Someone claimed a subject: other agent triggers hold off it.', data: { note: field('string', 'What they do.'), ttl_seconds: field('number', 'How long the claim holds.') },
  },
  {
    type: 'work.released', title: 'Work released', subject: '<subject>',
    description: 'A claim on a subject ended.', data: {},
  },
];

const CHANNEL_TITLES: Record<string, string> = { slack: 'Slack', teams: 'Microsoft Teams', telegram: 'Telegram', discord: 'Discord', email: 'Email', phone: 'Phone' };

/** The events a channel records. Phone declares its own; the others record each message the bot admits. */
export function channelEvents(platform: string): ConnectorEventType[] {
  if (platform === 'phone') return [...PHONE_EVENTS];
  const name = CHANNEL_TITLES[platform] ?? platform;
  return [{
    type: `${platform}.message.received`,
    title: `${name} message`,
    description: `A ${name} message the bot admitted.`,
    subject: `${platform}:<workspace>:<thread>`,
    data: {
      text: field('string', 'The message.'), sender: field('string', 'Who wrote it.'), where: field('string', 'Where it was written.'),
      thread_id: field('string', 'The thread or conversation.'), message_id: field('string', "The platform's message id."),
    },
  }];
}

export async function workspaceEventCatalog(projectId: string): Promise<EventCatalogSource[]> {
  const rows = await db
    .select({ slug: connectors.slug, name: connectors.name, providerType: connectors.providerType, config: connectors.config, events: connectors.events })
    .from(connectors)
    .where(and(eq(connectors.projectId, projectId), eq(connectors.enabled, true), inArray(connectors.providerType, ['channel', 'app'])))
    .orderBy(connectors.slug);
  const sources: EventCatalogSource[] = [{ kind: 'kortix', connector: null, title: 'Kortix', events: [...KORTIX_EVENTS] }];
  for (const row of rows) {
    if (row.providerType === 'channel') {
      const platform = String((row.config as { platform?: unknown }).platform ?? '');
      sources.push({ kind: 'channel', connector: row.slug, title: CHANNEL_TITLES[platform] ?? row.name, events: channelEvents(platform) });
    } else {
      const events = (row.events as unknown as ConnectorEventType[] | null) ?? [];
      if (events.length > 0) sources.push({ kind: 'app', connector: row.slug, title: row.name, events });
    }
  }
  return sources;
}
