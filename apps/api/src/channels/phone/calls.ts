import { config } from '../../config';
import { emitIntegrationEvent } from '../../integrations/event-inbox';
import { logger } from '../../lib/logger';
import { signChannelState } from '../core/signed-state';
import { assertPhoneSpendAllowed } from './billing';
import { closePhoneMedia } from './media';
import { isPhoneSenderAllowed, normalizeE164, type PhoneNumberAccount, telnyxAccountFor } from './numbers';
import { phoneCallEndedEvent, recordPhoneEvent } from './events';
import type { PhoneEventOwner } from './owner';
import { phoneEvent, PHONE_VOICEMAIL_EVENT } from './session';
import { recordChannelFailure } from '../core/delivery-health';
import { destinationRefusal } from './format';
import { appendToPhoneCall, counterpartReachedNumber, countOutbound, insertPhoneCall, type PhoneCallRow, updatePhoneCall } from './store';
import type { PhoneCallVoice } from './voice';
import { dialTelnyx, phoneWebhookUrl, telnyxCallAction, TelnyxApiError, telnyxStreamParams } from './telnyx-api';

/**
 * Calls on Telnyx Call Control. One `phone_calls` row per call leg, keyed by
 * its call control id. What a call does is its mode:
 *
 *   agent      the session's own agent talks: the call's audio is bridged to
 *              the voice relay in the session's sandbox (`@kortix/voice`)
 *   stream     the agent's own code takes the call: its audio is relayed to a
 *              WebSocket server the agent runs in its sandbox (`media.ts`),
 *              placed by the agent or, on a number set to `stream`, a caller's
 *   forward    an inbound call is transferred to another number
 *   voicemail  an inbound call hears a greeting and leaves a recording, whose
 *              transcript reaches the agent as a message
 *   plain      an outbound call the agent drives with commands (say, play,
 *              send_dtmf, transfer, hang up)
 *   socket     the call's audio waits for a client: the agent, or any client
 *              it hands the URL to, connects to the call's `audio_url`
 *              ({@link phoneAudioUrl}) and speaks the `stream` format
 *
 * Every call has its row before Telnyx reports on it, and the row decides
 * whose call an event is (`owner.ts`). `client_state` rides along on every
 * event; it is unsigned, so it is only a hint that must agree with the row.
 */

export type PhoneCallMode = 'agent' | 'stream' | 'forward' | 'voicemail' | 'plain' | 'socket';

/** What Telnyx carries through every event of a call, base64 JSON. */
export interface PhoneClientState {
  p: string;
  c: string;
  m: PhoneCallMode;
  /** The session that placed or holds the call. */
  s?: string;
  /** stream mode: the sandbox port and path of the agent's WebSocket server. */
  sp?: number;
  sh?: string;
  /** voicemail: the greeting finished, recording started. */
  r?: 1;
  /** agent: this call's own voice settings, over the number's. Only in the media token, never in `client_state`. */
  v?: PhoneCallVoice;
}

export function encodeClientState(state: PhoneClientState): string {
  return Buffer.from(JSON.stringify(state)).toString('base64');
}

export function decodeClientState(value: unknown): PhoneClientState | null {
  if (typeof value !== 'string' || !value) return null;
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64').toString('utf8')) as PhoneClientState;
    return typeof parsed.p === 'string' && typeof parsed.c === 'string' && typeof parsed.m === 'string' ? parsed : null;
  } catch {
    return null;
  }
}

/** The public origin Telnyx reaches this API at (`KORTIX_URL`: the tunnel locally). */
function publicApiOrigin(): string {
  return (config.KORTIX_URL || `http://localhost:${config.PORT}`).replace(/\/+$/, '');
}

/** The media WebSocket URL Telnyx opens for a call: this API, with a signed token naming the call. */
export function phoneMediaUrl(state: PhoneClientState): string {
  const token = signChannelState('phone-media', { ...state }, 6 * 60 * 60 * 1000);
  return `${publicApiOrigin().replace(/^http/, 'ws')}/v1/phone/media?token=${encodeURIComponent(token)}`;
}

/**
 * How long a call's `audio_url` admits a new client. Short on purpose: the URL
 * is a credential and lands in the session's transcript (a tool result), so a
 * copy read later is stale. A connected client stays past it, and `get_call`
 * mints a fresh URL while the call lives.
 */
const AUDIO_TOKEN_TTL_MS = 5 * 60 * 1000;

/**
 * The WebSocket URL a client connects to for a socket-mode call's live audio:
 * this API, with a token bound to the call's project, number and call id.
 */
export function phoneAudioUrl(call: Pick<PhoneCallRow, 'callId' | 'projectId' | 'connectionId'>): string {
  const token = signChannelState('phone-audio', { p: call.projectId, c: call.connectionId, k: call.callId }, AUDIO_TOKEN_TTL_MS);
  return `${publicApiOrigin().replace(/^http/, 'ws')}/v1/phone/calls/${call.callId}/audio?token=${encodeURIComponent(token)}`;
}

const DEFAULT_GREETING = 'Hi, you have reached the voicemail of this number. Please leave a message after the tone.';

export class PhoneCallRefusal extends Error {
  constructor(
    message: string,
    readonly status: 402 | 422 | 429 = 422,
  ) {
    super(message);
  }
}

/** Texts and calls one number sends per hour. A looping or misused agent stops here, before spam complaints reach the carrier account. */
export const OUTBOUND_PER_HOUR = { text: 60, call: 20 } as const;

/**
 * Why the number may not reach `to` now, or null, in this order: a number no
 * Kortix number ever reaches (outside the US and Canada, pay-per-call), the
 * hourly send limit, "replies only" (only people who texted or called it
 * first), and credits for a number Kortix bought (a workspace's own Telnyx
 * account bills there). Texts, calls and transfers all ask this.
 */
export async function outboundRefusal(
  account: PhoneNumberAccount,
  to: string,
  kind: 'text' | 'call',
): Promise<{ status: 402 | 422 | 429; message: string } | null> {
  const never = destinationRefusal(to);
  if (never) return { status: 422, message: never };
  const limit = OUTBOUND_PER_HOUR[kind];
  if ((await countOutbound(kind, account.phoneNumber, new Date(Date.now() - 60 * 60_000))) >= limit) {
    await recordChannelFailure({
      projectId: account.projectId,
      platform: 'phone',
      workspaceId: account.phoneNumber,
      code: 'phone_outbound_rate_limited',
      message: `${account.phoneNumber} reached its limit of ${limit} ${kind === 'text' ? 'texts' : 'calls'} an hour. It sends again as the hour rolls on.`,
    });
    return { status: 429, message: `${account.phoneNumber} sent ${limit} ${kind === 'text' ? 'texts' : 'calls'} in the last hour, its limit. Try again later.` };
  }
  if (account.outbound === 'replies_only' && !(await counterpartReachedNumber(account.projectId, account.phoneNumber, to))) {
    return {
      status: 422,
      message: `${to} has not texted or called ${account.phoneNumber}, and this number only answers people who reached it first. A workspace admin can allow first contact on the number (outbound: any).`,
    };
  }
  const broke = account.managed ? await assertPhoneSpendAllowed(account.projectId) : null;
  return broke ? { status: 402, message: broke } : null;
}

/**
 * Place a call from the number. `replies_only` numbers call only people who
 * texted or called them first. An agent or stream call needs the session it
 * talks from. A socket call needs none: its audio goes to whoever connects to
 * its `audio_url`.
 */
export async function placePhoneCall(input: {
  account: PhoneNumberAccount;
  to: string;
  mode: 'agent' | 'stream' | 'plain' | 'socket';
  sessionId: string | null;
  streamPort?: number;
  streamPath?: string;
  detectMachine?: boolean;
  timeoutSecs?: number;
  /** agent: this call's voice settings, over the number's. */
  voice?: PhoneCallVoice | null;
}): Promise<PhoneCallRow> {
  const to = normalizeE164(input.to);
  if (!to) throw new PhoneCallRefusal('`to` is not a phone number: use E.164, like +14155550123');
  const { account } = input;
  if ((input.mode === 'agent' || input.mode === 'stream') && !input.sessionId) {
    throw new PhoneCallRefusal(`a ${input.mode} call talks from a session: place it from inside a session`);
  }
  const refusal = await outboundRefusal(account, to, 'call');
  if (refusal) throw new PhoneCallRefusal(refusal.message, refusal.status);
  const state: PhoneClientState = {
    p: account.projectId,
    c: account.connectionId,
    m: input.mode,
    ...(input.sessionId ? { s: input.sessionId } : {}),
    ...(input.mode === 'stream' ? { sp: input.streamPort ?? 8090, sh: input.streamPath ?? '/' } : {}),
  };
  const leg = await dialTelnyx(await telnyxAccountFor(account), {
    from: account.phoneNumber,
    to,
    clientState: encodeClientState(state),
    ...(input.mode === 'plain' ? {} : { streamUrl: phoneMediaUrl(input.mode === 'agent' && input.voice ? { ...state, v: input.voice } : state) }),
    detectMachine: input.detectMachine,
    timeoutSecs: input.timeoutSecs,
  });
  return insertPhoneCall({
    projectId: account.projectId,
    connectionId: account.connectionId,
    number: account.phoneNumber,
    counterpart: to,
    direction: 'outbound',
    mode: input.mode,
    status: 'ringing',
    callControlId: leg.call_control_id,
    callSessionId: leg.call_session_id,
    callLegId: leg.call_leg_id,
    sessionId: input.sessionId,
  });
}

/**
 * One Telnyx call event (`call.*`) of `owner`'s number, after the webhook
 * verified it. Every write goes to `owner.call`, the row the event resolved to;
 * the call's mode is the row's. `client_state` only says how far a voicemail got.
 */
export async function handlePhoneCallEvent(owner: PhoneEventOwner, eventType: string, payload: Record<string, any>, occurredAt: string): Promise<void> {
  const { account, call } = owner;
  if (!call) {
    if (eventType === 'call.initiated') await answerIncomingCall(account, payload);
    return;
  }
  const cc = call.callControlId;
  switch (eventType) {
    case 'call.answered': {
      const answered = await updatePhoneCall(cc, { status: 'answered', answeredAt: new Date(occurredAt) });
      if (answered && (answered.mode === 'forward' || answered.mode === 'voicemail')) await afterInboundAnswer(account, answered);
      return;
    }
    case 'call.speak.ended':
      // The voicemail greeting finished: record the message, with a transcript.
      if (call.mode === 'voicemail' && !decodeClientState(payload.client_state)?.r) {
        await telnyxCallAction(await telnyxAccountFor(account), cc, 'record_start', {
          format: 'mp3',
          channels: 'single',
          play_beep: true,
          max_length: 180,
          timeout_secs: 8,
          transcription: true,
          transcription_engine: 'B',
          client_state: encodeClientState({ ...callState(call), r: 1 }),
        }).catch((err) => logger.warn('[phone] voicemail record_start failed', { cc, error: String(err) }));
      }
      return;
    case 'call.machine.detection.ended':
    case 'call.machine.premium.detection.ended': {
      const result = String(payload.result ?? '');
      await updatePhoneCall(cc, { answeredBy: result.startsWith('human') ? 'human' : result.startsWith('machine') ? 'machine' : 'not_sure' });
      return;
    }
    case 'call.dtmf.received':
      await appendToPhoneCall(cc, 'transcript', { who: 'caller', text: `[pressed ${String(payload.digit ?? '').slice(0, 1)}]`, at: occurredAt });
      return;
    case 'call.recording.saved':
      await appendToPhoneCall(cc, 'recordings', {
        id: String(payload.recording_id ?? ''),
        duration_ms: typeof payload.recording_duration_millis === 'number' ? payload.recording_duration_millis : null,
        at: occurredAt,
      });
      return;
    case 'call.recording.transcription.saved': {
      // Telnyx names the audio channel first ("Channel 0: …"): the words are what follow.
      const text = String(payload.transcription_text ?? '').replace(/^\s*Channel \d+:\s*/i, '').trim().slice(0, 8000);
      // A recording holds both sides of the call: its transcript is the recording's, not one speaker's.
      if (text) await appendToPhoneCall(cc, 'transcript', { who: call.mode === 'voicemail' ? 'caller' : 'recording', text, at: occurredAt });
      if (call.mode === 'voicemail') {
        await emitIntegrationEvent(
          phoneEvent(
            call.projectId,
            PHONE_VOICEMAIL_EVENT,
            {
              number: call.number,
              from: call.counterpart,
              message_id: `voicemail-${call.callId}`,
              text,
              media: [],
              voicemail: {
                duration_ms: typeof payload.recording_duration_millis === 'number' ? payload.recording_duration_millis : null,
                recording_id: typeof payload.recording_id === 'string' ? payload.recording_id : null,
                call_id: call.callId,
              },
            },
            occurredAt,
          ),
        );
      }
      return;
    }
    case 'call.hangup': {
      const ended = await updatePhoneCall(cc, {
        status: 'ended',
        endedAt: new Date(occurredAt),
        hangupCause: String(payload.hangup_cause ?? '').slice(0, 64) || null,
      });
      closePhoneMedia(cc, 'call ended');
      if (ended) await recordPhoneEvent(ended.projectId, phoneCallEndedEvent(ended));
      return;
    }
    case 'call.cost': {
      const amount = Number(payload.total_cost ?? payload.cost?.amount ?? payload.amount);
      // The cost shown on the row; billing charges Telnyx's detail records (billing.ts).
      if (Number.isFinite(amount)) await updatePhoneCall(cc, { costUsd: amount });
      return;
    }
    default:
      return;
  }
}

/** An incoming call while the workspace's phone channel is off. */
export async function rejectIncomingCall(account: PhoneNumberAccount, payload: Record<string, any>): Promise<void> {
  await telnyxCallAction(await telnyxAccountFor(account), String(payload.call_control_id ?? ''), 'reject', { cause: 'CALL_REJECTED' }).catch(() => undefined);
}

function callState(call: PhoneCallRow): PhoneClientState {
  return { p: call.projectId, c: call.connectionId, m: call.mode as PhoneCallMode };
}

/** An incoming call to `account`'s number: what its number says it does. */
async function answerIncomingCall(account: PhoneNumberAccount, payload: Record<string, any>): Promise<void> {
  const cc = String(payload.call_control_id ?? '');
  if (!cc) return;
  const from = normalizeE164(payload.from) ?? String(payload.from ?? 'unknown').slice(0, 20);
  if (!isPhoneSenderAllowed(from, account.senderPolicy) || account.inboundCalls === 'reject') {
    await rejectIncomingCall(account, payload);
    return;
  }
  const { projectId, phoneNumber: number } = account;
  const mode: PhoneCallMode = account.inboundCalls;
  const call = await insertPhoneCall({
    projectId,
    connectionId: account.connectionId,
    number,
    counterpart: from,
    direction: 'inbound',
    mode,
    status: 'ringing',
    callControlId: cc,
    callSessionId: typeof payload.call_session_id === 'string' ? payload.call_session_id : null,
    callLegId: typeof payload.call_leg_id === 'string' ? payload.call_leg_id : null,
    sessionId: null,
  });
  const live = mode === 'agent' || mode === 'stream' || mode === 'socket';
  const state: PhoneClientState = { ...callState(call), ...(mode === 'stream' ? { sp: account.streamPort, sh: account.streamPath } : {}) };
  const answer = {
    client_state: encodeClientState(state),
    ...(phoneWebhookUrl() ? { webhook_url: phoneWebhookUrl(), webhook_url_method: 'POST' } : {}),
    ...(live ? telnyxStreamParams(phoneMediaUrl(state)) : {}),
  };
  if (live) {
    // The conversation's session hears that a call started; the media bridge
    // waits for that session and connects the call to its voice, or to its
    // own server, retrying while that server starts.
    await emitIntegrationEvent(
      phoneEvent(projectId, 'phone.call.incoming', {
        number,
        from,
        message_id: `call-${cc}`,
        text: `Incoming phone call from ${from}.`,
        media: [],
        call:
          mode === 'stream'
            ? { call_control_id: cc, call_id: call.callId, mode, port: account.streamPort, path: account.streamPath }
            : mode === 'socket'
              ? { call_control_id: cc, call_id: call.callId, mode }
              : { call_control_id: cc, call_id: call.callId, mode },
      }),
    );
  }
  await telnyxCallAction(await telnyxAccountFor(account), cc, 'answer', answer).catch((err) => {
    logger.warn('[phone] answer failed', { cc, error: err instanceof TelnyxApiError ? err.message : String(err) });
  });
}

/** A forwarded call is transferred; a voicemail call (or a forward with nowhere to go) hears the greeting. */
async function afterInboundAnswer(account: PhoneNumberAccount, call: PhoneCallRow): Promise<void> {
  const telnyx = await telnyxAccountFor(account);
  if (call.mode === 'forward' && account.forwardTo) {
    await telnyxCallAction(telnyx, call.callControlId, 'transfer', { to: account.forwardTo, from: account.phoneNumber }).catch((err) =>
      logger.warn('[phone] forward failed', { error: String(err) }),
    );
    return;
  }
  if (call.mode === 'forward') await updatePhoneCall(call.callControlId, { mode: 'voicemail' });
  await telnyxCallAction(telnyx, call.callControlId, 'speak', {
    payload: account.greeting ?? DEFAULT_GREETING,
    voice: 'female',
    language: 'en-US',
    client_state: encodeClientState({ ...callState(call), m: 'voicemail' }),
  }).catch((err) => logger.warn('[phone] voicemail greeting failed', { error: String(err) }));
}
