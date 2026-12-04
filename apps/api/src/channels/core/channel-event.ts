/**
 * An inbound channel message as a workspace event: `<platform>.message.received`,
 * written once the bot admits the sender (their Kortix identity, project
 * access, the conversation's join policy), just before the message is routed to
 * its session. A message the bot refuses is never an event, so it starts no
 * handler. Routing the thread to its session is the message's built-in
 * handler; any `on: { event }` trigger that names the type hears it too. The subject is the conversation, so a `keyed` trigger can follow a
 * thread with `session_key: "{{ event.subject }}"`. The message's own delivery
 * key is the event's source key: a transport retry returns the stored event.
 */
import type { ChannelEnvelope } from '@kortix/shared';
import type { EventInput } from '../../events/envelope';

export interface ChannelEventTarget {
  platform: string;
  /** The platform's workspace: a Slack team, a Teams tenant, a bot, an inbox. */
  workspaceId: string;
  threadId: string;
  projectId: string;
  messageId?: string;
  /** The event type when the inbound is not a plain message: `phone.call.incoming`, `phone.voicemail.received`. */
  eventType?: string;
}

export function channelMessageEvent(
  target: ChannelEventTarget,
  envelope: Pick<ChannelEnvelope, 'sender' | 'where' | 'text'>,
  key: string,
  extra: Record<string, unknown> = {},
  /** The Kortix person the bot admitted the sender as; null when the channel admits without one. */
  admittedUserId: string | null = null,
): EventInput {
  return {
    type: target.eventType ?? `${target.platform}.message.received`,
    source: `${target.platform}:${target.workspaceId}`,
    subject: `${target.platform}:${target.workspaceId}:${target.threadId}`,
    data: {
      text: envelope.text,
      sender: envelope.sender,
      where: envelope.where,
      platform: target.platform,
      workspace_id: target.workspaceId,
      thread_id: target.threadId,
      message_id: target.messageId ?? null,
      ...extra,
    },
    // The admitted person when the bot knows one: a handler sees who wrote it.
    actor: admittedUserId ? { type: 'person', id: admittedUserId } : { type: 'external', id: envelope.sender },
    // A message reads as the session its thread lands in: a direct message only
    // for its person, a private channel's only for its members (thread unknown: nobody).
    audience: [`thread:${target.platform}:${target.workspaceId}:${target.threadId}`],
    dedupKey: `channel:${key}`,
  };
}

/** Emit the message; the event id, or null when the write failed (the message still routes). */
export async function recordChannelMessage(
  target: ChannelEventTarget,
  envelope: Pick<ChannelEnvelope, 'sender' | 'where' | 'text'>,
  key: string,
  extra?: Record<string, unknown>,
  admittedUserId: string | null = null,
): Promise<string | null> {
  // Loaded on use: the projects surface is a large module graph every channel module would otherwise load.
  const { produceWorkspaceEvent } = await import('../../projects/surface');
  return produceWorkspaceEvent(target.projectId, channelMessageEvent(target, envelope, key, extra, admittedUserId));
}
