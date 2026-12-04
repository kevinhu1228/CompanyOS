/**
 * The `channel` event source: messages the Kortix Slack app already receives
 * in public channels (`message.channels`) become app events of the project's
 * Slack channel connector (`kortix_slack`). Slack pushes them to the channel
 * webhook (channels/slack/dispatch.ts), which delivers each one through
 * `slackMessageDeliveries`. `subscribe` makes no vendor call: one instance per
 * project, and each trigger's `channel` picks its messages (`deliveryMatches`).
 * Private channels and DMs never fire: their content is readable only by the
 * people in them (connectors/slack-visibility.ts), and a trigger runs for none.
 */
import { connectorConnections } from '@kortix/db';
import { eq } from 'drizzle-orm';
import type { SlackEvent } from '../../channels/slack/types';
import { mentionsUser } from '../../channels/slack/util';
import { db } from '../../shared/db';
import { EventSignatureError, type EventDelivery, type EventSourceProvider, type EventTypeInfo } from './types';

export const CHANNEL_SOURCE_ID = 'channel';
export const SLACK_MESSAGE_EVENT = 'slack.message';

const SLACK_MESSAGE: EventTypeInfo = {
  type: SLACK_MESSAGE_EVENT,
  name: 'New Slack message',
  description:
    'A person posts a message or a thread reply in a public Slack channel the Kortix bot is a member of. Bot messages, edits, deletions, private channels and direct messages never fire.',
  app: 'slack',
  delivery: 'push',
  configSchema: {
    type: 'object',
    properties: {
      channel: {
        type: 'string',
        title: 'Channel ID',
        description: 'The Slack channel id (C…). Leave empty for every public channel the Kortix bot is in.',
      },
    },
  },
  payloadSchema: {
    type: 'object',
    properties: {
      channel: { type: 'string', description: 'Channel id.' },
      ts: { type: 'string', description: 'Message timestamp: its id in the channel.' },
      thread_ts: { type: 'string', description: "The thread's root ts. Equals ts for a top-level message, so a session_key of it groups a thread." },
      user: { type: 'string', description: 'Slack user id of the author.' },
      text: { type: 'string' },
      subtype: { type: ['string', 'null'], description: 'Null for a plain message; thread_broadcast, file_share or me_message (a /me post) otherwise.' },
      mentions_bot: { type: 'boolean', description: 'The text @-mentions the Kortix bot, whose chat path already answers it.' },
      permalink: { type: 'string' },
    },
  },
};

/** Message subtypes a person's new post carries. Edits, deletions, joins and bot posts are not new messages. */
const NEW_MESSAGE_SUBTYPES = new Set([undefined, 'thread_broadcast', 'file_share', 'me_message']);

const instanceId = (projectId: string) => `slack:${projectId}`;

/** The delivery of one Slack event, deduplicated by `<channel>:<ts>`. None for anything but a person's new message in a public channel. */
export function slackMessageDeliveries(projectId: string, event: SlackEvent, botUserId: string | null): EventDelivery[] {
  const { channel, ts, user } = event;
  if (event.type !== 'message' || !channel || !ts || !user) return [];
  if (event.channel_type !== 'channel') return [];
  if (event.bot_id || !NEW_MESSAGE_SUBTYPES.has(event.subtype)) return [];
  const threadTs = event.thread_ts ?? ts;
  const text = event.text ?? '';
  const permalink = `https://slack.com/archives/${channel}/p${ts.replace('.', '')}${
    threadTs === ts ? '' : `?thread_ts=${threadTs}&cid=${channel}`
  }`;
  const data = {
    channel,
    ts,
    thread_ts: threadTs,
    user,
    text,
    subtype: event.subtype ?? null,
    mentions_bot: botUserId !== null && mentionsUser(text, botUserId),
    permalink,
  };
  const occurredAt = new Date(Number(ts) * 1000).toISOString();
  return [{ externalId: instanceId(projectId), eventId: `${channel}:${ts}`, type: SLACK_MESSAGE_EVENT, occurredAt, data }];
}

export const channelEventSource: EventSourceProvider = {
  id: CHANNEL_SOURCE_ID,
  configured: () => true,
  // Slack's events reach the channel webhook, not the app-event ingress.
  ingressConfigured: () => false,

  async listEventTypes(app) {
    return app === 'slack' ? [SLACK_MESSAGE] : [];
  },

  async listApps() {
    return [{ app: 'slack', name: 'Slack', logo: null, eventCount: 1 }];
  },

  async subscribe({ connection, type }) {
    if (connection.app !== 'slack' || type !== SLACK_MESSAGE_EVENT) {
      throw new Error(`Unknown event ${type} for ${connection.connectorSlug}. Run kortix triggers events --connector ${connection.connectorSlug}.`);
    }
    const [row] = await db
      .select({ projectId: connectorConnections.projectId })
      .from(connectorConnections)
      .where(eq(connectorConnections.connectionId, connection.connectionId))
      .limit(1);
    if (!row) throw new Error(`The Slack account of ${connection.connectorSlug} is gone. Reconnect Slack.`);
    return { externalId: instanceId(row.projectId) };
  },

  deliveryMatches(config, data) {
    const channel = typeof config.channel === 'string' ? config.channel.trim() : '';
    return !channel || (typeof data === 'object' && data !== null && 'channel' in data && data.channel === channel);
  },

  // Nothing runs per instance: the rows are the subscription.
  async unsubscribe() {},

  async receive() {
    throw new EventSignatureError('Slack messages arrive through the Slack channel webhook');
  },
};
