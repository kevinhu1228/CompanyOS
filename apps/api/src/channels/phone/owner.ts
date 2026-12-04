import { decodeClientState } from './calls';
import { loadPhoneNumberAccount, loadPhoneNumberAccountForNumber, normalizeE164, type PhoneNumberAccount, resolveProjectForPhoneNumber, telnyxAccountFor } from './numbers';
import { loadPhoneCallByControlId, type PhoneCallRow } from './store';
import { managedTelnyxAccount, telnyxMessage } from './telnyx-api';

/**
 * The one answer to "whose is this Telnyx event": the number it is about, from
 * Kortix's own records, never from what the event claims about itself.
 *
 *   message.received          the number texted (`to`)
 *   message.sent / finalized  the number that sent it (`from`)
 *   call.initiated, incoming  the number called (`to`)
 *   any other call event      the call's row (`call_control_id`); a call
 *                             Kortix never placed or answered has no owner
 *
 * `client_state` is unsigned: an event whose `client_state` names another
 * number than its call's row has no owner. The webhook then checks the event
 * against the signing key of the owner's Telnyx account (`signingKey`) and
 * hands the owner to every handler, so no handler looks a number or a call up
 * again from the payload.
 */
export interface PhoneEventOwner {
  account: PhoneNumberAccount;
  /** The call's row: set for every call event except an incoming call's first. */
  call: PhoneCallRow | null;
}

export async function phoneEventOwner(eventType: string, payload: Record<string, any>): Promise<PhoneEventOwner | null> {
  if (eventType.startsWith('message.')) {
    const m = telnyxMessage(payload);
    const account = await accountForNumber(eventType === 'message.received' ? m.to[0] : m.from);
    return account ? { account, call: null } : null;
  }
  if (!eventType.startsWith('call.')) return null;
  if (eventType === 'call.initiated' && payload.direction === 'incoming') {
    const account = await accountForNumber(payload.to);
    return account ? { account, call: null } : null;
  }
  const call = await loadPhoneCallByControlId(String(payload.call_control_id ?? ''));
  if (!call) return null;
  const state = decodeClientState(payload.client_state);
  if (state && (state.p !== call.projectId || state.c !== call.connectionId)) return null;
  const account = await loadPhoneNumberAccount(call.projectId, call.connectionId);
  return account ? { account, call } : null;
}

/** The Ed25519 key that signs the owner's events: Kortix's account, or the workspace's own. */
export async function signingKey(owner: PhoneEventOwner): Promise<string | null> {
  if (owner.account.managed) return managedTelnyxAccount()?.publicKey ?? null;
  return (await telnyxAccountFor(owner.account).catch(() => null))?.publicKey ?? null;
}

async function accountForNumber(value: unknown): Promise<PhoneNumberAccount | null> {
  const number = normalizeE164(value);
  const projectId = number ? await resolveProjectForPhoneNumber(number) : null;
  return projectId ? loadPhoneNumberAccountForNumber(projectId, number!) : null;
}
