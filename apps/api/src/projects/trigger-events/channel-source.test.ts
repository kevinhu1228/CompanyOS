import { describe, expect, test } from 'bun:test';
import type { GitTriggerSpec } from '../trigger-types';
import { renderSessionKey } from '../lib/trigger-payload';
import { channelEventSource, slackMessageDeliveries, SLACK_MESSAGE_EVENT } from './channel-source';
import { eventConfigProblem } from './config-validation';
import { connectorEventApp } from './mcp-source';
import { eventPayload } from './payload';

const PROJECT = '00000000-0000-4000-a000-000000005405';
const BOT = 'UKORTIXBOT';
const message = (over: Record<string, unknown> = {}) => ({
  type: 'message',
  channel: 'C0TEST',
  channel_type: 'channel',
  user: 'UPERSON',
  text: 'The export page is blank',
  ts: '1764790000.000100',
  ...over,
});

describe('slackMessageDeliveries', () => {
  test("a person's top-level message: one delivery to the project's instance, deduped by channel:ts", () => {
    const deliveries = slackMessageDeliveries(PROJECT, message(), BOT);
    expect(deliveries.map((d) => [d.externalId, d.eventId])).toEqual([[`slack:${PROJECT}`, 'C0TEST:1764790000.000100']]);
    expect(deliveries[0]).toMatchObject({
      type: SLACK_MESSAGE_EVENT,
      occurredAt: '2025-12-03T19:26:40.000Z',
      data: {
        channel: 'C0TEST',
        ts: '1764790000.000100',
        thread_ts: '1764790000.000100',
        user: 'UPERSON',
        text: 'The export page is blank',
        subtype: null,
        mentions_bot: false,
        permalink: 'https://slack.com/archives/C0TEST/p1764790000000100',
      },
    });
  });

  test('a thread reply carries its root as thread_ts and a thread permalink', () => {
    const [delivery] = slackMessageDeliveries(PROJECT, message({ ts: '1764790100.000200', thread_ts: '1764790000.000100' }), BOT);
    expect(delivery?.data).toMatchObject({
      ts: '1764790100.000200',
      thread_ts: '1764790000.000100',
      permalink: 'https://slack.com/archives/C0TEST/p1764790100000200?thread_ts=1764790000.000100&cid=C0TEST',
    });
  });

  test('mentions_bot marks an @-mention of the Kortix bot, and only of it', () => {
    expect(slackMessageDeliveries(PROJECT, message({ text: `<@${BOT}> look` }), BOT)[0]?.data).toMatchObject({ mentions_bot: true });
    expect(slackMessageDeliveries(PROJECT, message({ text: '<@UOTHER> look' }), BOT)[0]?.data).toMatchObject({ mentions_bot: false });
    expect(slackMessageDeliveries(PROJECT, message({ text: `<@${BOT}> look` }), null)[0]?.data).toMatchObject({ mentions_bot: false });
  });

  test('a broadcast reply, a file share and a /me message are new messages', () => {
    expect(slackMessageDeliveries(PROJECT, message({ subtype: 'thread_broadcast' }), BOT)).toHaveLength(1);
    expect(slackMessageDeliveries(PROJECT, message({ subtype: 'file_share' }), BOT)).toHaveLength(1);
    expect(slackMessageDeliveries(PROJECT, message({ subtype: 'me_message', text: 'waves hello' }), BOT)[0]?.data).toMatchObject({
      subtype: 'me_message',
      text: 'waves hello',
    });
  });

  test('bot posts, edits, deletions, joins, private channels, direct messages and other event types never deliver', () => {
    const none = [
      message({ bot_id: 'BOTHER' }),
      message({ subtype: 'bot_message', bot_id: 'BOTHER', user: undefined }),
      message({ subtype: 'message_changed' }),
      message({ subtype: 'message_deleted' }),
      message({ subtype: 'channel_join' }),
      message({ channel_type: 'group' }),
      message({ channel_type: 'im' }),
      message({ channel_type: 'mpim' }),
      message({ type: 'app_mention' }),
      message({ user: undefined }),
      message({ ts: undefined }),
    ];
    for (const event of none) expect(slackMessageDeliveries(PROJECT, event, BOT)).toEqual([]);
  });

  test('session_key {{ event.data.thread_ts }} gives a reply the key of its root message', () => {
    const spec: GitTriggerSpec = {
      slug: 'triage',
      path: 'kortix.yaml#triggers.triage',
      name: 'triage',
      type: 'event',
      agent: 'default',
      model: null,
      enabled: true,
      promptTemplate: '{{ event.data.text }}',
      cron: null,
      runAt: null,
      timezone: 'UTC',
      secretEnv: null,
      event: { connector: 'kortix_slack', type: SLACK_MESSAGE_EVENT, config: {} },
      sessionMode: 'keyed',
      pinnedSessionId: null,
      sessionKey: '{{ event.data.thread_ts }}',
      filter: null,
    };
    const keyOf = (over: Record<string, unknown>) => {
      const [delivery] = slackMessageDeliveries(PROJECT, message(over), BOT);
      return renderSessionKey(spec, eventPayload({ spec, provider: 'channel', app: 'slack', eventId: delivery!.eventId, type: delivery!.type, occurredAt: delivery!.occurredAt, data: delivery!.data }));
    };
    const root = keyOf({});
    expect(root).toBe('1764790000.000100');
    expect(keyOf({ ts: '1764790100.000200', thread_ts: '1764790000.000100' })).toBe(root);
    expect(keyOf({ ts: '1764790200.000300' })).not.toBe(root);
  });
});

describe('the channel event source', () => {
  test('the Slack channel connector names the slack app; other channel platforms name theirs', () => {
    expect(connectorEventApp({ provider: 'channel', slug: 'kortix_slack', config: { platform: 'slack' } })).toBe('slack');
    expect(connectorEventApp({ provider: 'channel', slug: 'kortix_teams', config: { platform: 'teams' } })).toBe('teams');
    expect(connectorEventApp({ provider: 'channel', slug: 'odd', config: {} })).toBeNull();
  });

  test('slack lists slack.message with an optional string channel; other apps list nothing', async () => {
    const items = await channelEventSource.listEventTypes('slack');
    expect(items.map((t) => [t.type, t.delivery])).toEqual([[SLACK_MESSAGE_EVENT, 'push']]);
    expect(eventConfigProblem(items, 'kortix_slack', SLACK_MESSAGE_EVENT, {})).toBeNull();
    expect(eventConfigProblem(items, 'kortix_slack', SLACK_MESSAGE_EVENT, { channel: 'C0TEST' })).toBeNull();
    expect(eventConfigProblem(items, 'kortix_slack', SLACK_MESSAGE_EVENT, { channel: 7 })).toContain('channel must be string');
    expect(await channelEventSource.listEventTypes('teams')).toEqual([]);
  });

  test("a trigger's channel picks its messages; no channel takes every one", () => {
    const [delivery] = slackMessageDeliveries(PROJECT, message(), BOT);
    const matches = (config: Record<string, unknown>) => channelEventSource.deliveryMatches?.(config, delivery?.data);
    expect(matches({})).toBe(true);
    expect(matches({ channel: '' })).toBe(true);
    expect(matches({ channel: 'C0TEST' })).toBe(true);
    expect(matches({ channel: ' C0TEST ' })).toBe(true);
    expect(matches({ channel: 'C0OTHER' })).toBe(false);
  });
});
