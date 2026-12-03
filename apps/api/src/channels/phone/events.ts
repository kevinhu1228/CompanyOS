/**
 * Phone facts in the workspace event log, beside the inbound ones the
 * conversation core records (`phone.message.received`, `phone.call.incoming`,
 * `phone.voicemail.received`): a call that ended and a text the carrier did
 * not deliver. Triggers react to them like to any event (`on: { event:
 * "phone.call.ended" }`). They follow the channel conventions: the subject is
 * the conversation (`phone:<number>:<counterpart>`), only its readers see it,
 * and a Telnyx retry returns the stored event.
 */
import type { EventInput } from '../../events/envelope';
import { logger } from '../../lib/logger';
import type { PhoneCallRow } from './store';

const conversation = (number: string, counterpart: string) => ({
  source: `phone:${number}`,
  subject: `phone:${number}:${counterpart}`,
  audience: [`thread:phone:${number}:${counterpart}`],
});

export function phoneCallEndedEvent(call: PhoneCallRow): EventInput {
  const seconds = call.answeredAt && call.endedAt ? Math.round((call.endedAt.getTime() - call.answeredAt.getTime()) / 1000) : null;
  return {
    type: 'phone.call.ended',
    ...conversation(call.number, call.counterpart),
    time: call.endedAt ?? undefined,
    data: {
      call_id: call.callId,
      number: call.number,
      counterpart: call.counterpart,
      direction: call.direction,
      mode: call.mode,
      answered: call.answeredAt !== null,
      duration_secs: seconds,
      hangup_cause: call.hangupCause,
      answered_by: call.answeredBy,
      transcript: call.transcript,
      recordings: call.recordings.map((r) => r.id),
    },
    actor: { type: 'external', id: call.counterpart },
    sessionId: call.sessionId,
    dedupKey: `phone:call-ended:${call.callId}`,
  };
}

export function phoneMessageFailedEvent(input: { number: string; to: string; providerMessageId: string; error: string; codes: string[] }): EventInput {
  return {
    type: 'phone.message.failed',
    ...conversation(input.number, input.to),
    data: { number: input.number, to: input.to, message_id: input.providerMessageId, error: input.error, codes: input.codes },
    actor: { type: 'system' },
    dedupKey: `phone:message-failed:${input.providerMessageId}`,
  };
}

/** Record it; a failed write is logged and never fails the webhook (the call or the text already happened). */
export async function recordPhoneEvent(projectId: string, event: EventInput): Promise<void> {
  try {
    // Loaded on use: the projects surface is a large module graph (channel-event.ts does the same).
    const { produceWorkspaceEvent } = await import('../../projects/surface');
    await produceWorkspaceEvent(projectId, event);
  } catch (err) {
    logger.warn('[phone] event not recorded', { type: event.type, error: err instanceof Error ? err.message : String(err) });
  }
}
