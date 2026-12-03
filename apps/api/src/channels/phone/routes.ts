import { createRoute, z } from '@hono/zod-openapi';
import { errors, json, makeOpenApiApp } from '../../openapi';
import { emitIntegrationEvent } from '../../integrations/event-inbox';
import { logger } from '../../lib/logger';
import { bindIntegrationPrincipal } from '../../shared/audit-scope';
import { handlePhoneCallEvent, rejectIncomingCall } from './calls';
import { isPhoneSenderAllowed, normalizeE164, type PhoneNumberAccount, resolveProjectForPhoneNumber } from './numbers';
import { phoneMessageFailedEvent, recordPhoneEvent } from './events';
import { phoneEventOwner, signingKey } from './owner';
import { phoneChannelOnForProject, phoneEvent, PHONE_MESSAGE_EVENT } from './session';
import { countInboundPhoneMessages, storePhoneMessage, updatePhoneMessage } from './store';
import { recordChannelFailure } from '../core/delivery-health';
import { telnyxMessage, telnyxSignatureValid } from './telnyx-api';

export const phoneWebhookApp = makeOpenApiApp();

/** Texts per hour from one person that start agent turns. */
const TEXTS_PER_HOUR = 30;
/** The same, when the other side is a Kortix number: an agent. */
const AGENT_PEER_TEXTS_PER_HOUR = 10;

type WebhookResult = { ok: true; ignored?: true; duplicate?: true };

/** Telnyx's code for a text US carriers refused: the number is on no approved 10DLC campaign yet. */
const UNREGISTERED_10DLC = '40010';
const UNREGISTERED_TEXT =
  'US carriers did not deliver this text: the number is not on an approved US texting registration (10DLC) yet. Calls work; texts to US phones go through once the registration is approved.';
const IGNORED: WebhookResult = { ok: true, ignored: true };

/**
 * Telnyx's webhook for every number: messages (`message.*`) and calls
 * (`call.*`). Each environment's messaging profile and Call Control app, and
 * each workspace's own Telnyx account, point here.
 *
 * Every event is about one number, decided from Kortix's records
 * (`owner.ts`), and counts only when the Telnyx account that holds that number
 * signed it. The `phone_channel` flag of the number's workspace applies here,
 * once: off, an incoming call is rejected and every other event is ignored.
 */
export function registerPhoneWebhookRoutes(): void {
  phoneWebhookApp.openapi(
    createRoute({
      method: 'post',
      path: '/telnyx',
      tags: ['channels'],
      summary: 'Telnyx message and call webhook (Ed25519 signature verified)',
      request: { body: { content: { 'application/json': { schema: z.any() } } } },
      responses: {
        200: json(
          z.object({
            ok: z.boolean(),
            ignored: z.boolean().optional().describe("True when the event needs nothing from this API: a number or call this environment does not hold, the channel off, or an event Kortix does not use."),
            duplicate: z.boolean().optional().describe('True when this message was already stored: a Telnyx retry.'),
          }),
          'Accepted',
        ),
        ...errors(400, 401, 500),
      },
    }),
    async (c) => {
      const rawBody = await c.req.text();
      let body: any;
      try {
        body = JSON.parse(rawBody);
      } catch {
        return c.json({ error: 'Invalid JSON' }, 400);
      }
      const eventType = String(body?.data?.event_type ?? '');
      const payload = body?.data?.payload;
      const occurredAt = String(body?.data?.occurred_at ?? new Date().toISOString());
      if (!eventType || !payload || typeof payload !== 'object') return c.json({ error: 'Missing data.event_type or data.payload' }, 400);

      // An event about no number or call of this environment changes nothing.
      const owner = await phoneEventOwner(eventType, payload);
      if (!owner) return c.json(IGNORED);
      const signature = c.req.header('telnyx-signature-ed25519') ?? '';
      const timestamp = c.req.header('telnyx-timestamp') ?? '';
      if (!telnyxSignatureValid(rawBody, signature, timestamp, await signingKey(owner))) {
        logger.warn('[phone-webhook] signature verification failed', { eventType, managed: owner.account.managed });
        return c.json({ error: 'Invalid signature' }, 401);
      }

      try {
        const { account } = owner;
        if (!(await phoneChannelOnForProject(account.projectId))) {
          if (eventType === 'call.initiated' && !owner.call) await rejectIncomingCall(account, payload);
          return c.json(IGNORED);
        }
        bindIntegrationPrincipal('telnyx', { projectId: account.projectId });
        if (eventType.startsWith('call.')) {
          await handlePhoneCallEvent(owner, eventType, payload, occurredAt);
          return c.json({ ok: true });
        }
        if (eventType === 'message.received') return c.json(await receiveMessage(account, payload));
        if (eventType === 'message.sent' || eventType === 'message.finalized') {
          const m = telnyxMessage(payload);
          const unregistered = m.errorCodes.includes(UNREGISTERED_10DLC);
          // The cost shown on the row; billing charges Telnyx's detail record (billing.ts).
          const row = await updatePhoneMessage(account.phoneNumber, m.id, {
            status: m.status ?? undefined,
            error: unregistered ? UNREGISTERED_TEXT : m.errors.length ? m.errors.join('; ').slice(0, 500) : null,
            parts: m.parts,
            costUsd: m.cost?.amount ?? null,
          });
          if (row && m.status && /failed|undeliverable/.test(m.status)) {
            await recordPhoneEvent(
              account.projectId,
              phoneMessageFailedEvent({ number: account.phoneNumber, to: row.counterpart, providerMessageId: m.id, error: row.error ?? m.status, codes: m.errorCodes }),
            );
          }
          if (row && unregistered) {
            await recordChannelFailure({ projectId: account.projectId, platform: 'phone', workspaceId: account.phoneNumber, code: 'phone_texting_unregistered', message: UNREGISTERED_TEXT });
          }
          return c.json(row ? { ok: true } : IGNORED);
        }
        return c.json(IGNORED);
      } catch (error) {
        // Telnyx retries a 5xx: the event is handled again.
        logger.error('[phone-webhook] event failed', { eventType, error: error instanceof Error ? error.message : String(error) });
        return c.json({ error: 'handling failed' }, 500);
      }
    },
  );
}

/** A text to `account`'s number: stored and handed to the conversation's session. */
async function receiveMessage(account: PhoneNumberAccount, payload: Record<string, unknown>): Promise<WebhookResult> {
  const m = telnyxMessage(payload);
  const from = normalizeE164(m.from);
  if (!from || !m.id) return IGNORED;
  const { projectId, phoneNumber: number } = account;

  // Stored whoever sent it: Telnyx bills a received text either way, and billing.ts charges its record.
  const { inserted } = await storePhoneMessage({
    projectId,
    connectionId: account.connectionId,
    number,
    counterpart: from,
    direction: 'inbound',
    providerMessageId: m.id,
    text: m.text,
    media: m.media,
    status: 'received',
    parts: m.parts,
    sessionId: null,
    costUsd: m.cost?.amount ?? null,
  });
  if (!inserted) return { ok: true, duplicate: true };
  // STOP, HELP and START are the carrier's: Telnyx answers and blocks them itself.
  if (/^\s*(stop|stopall|unsubscribe|cancel|end|quit|help|info|start)\s*$/i.test(m.text)) return IGNORED;
  if (!isPhoneSenderAllowed(from, account.senderPolicy)) return IGNORED;
  // Two agents texting each other never stop on their own: past the cap, a
  // conversation's texts are stored but start no agent turn for the hour.
  const cap = (await resolveProjectForPhoneNumber(from)) ? AGENT_PEER_TEXTS_PER_HOUR : TEXTS_PER_HOUR;
  if ((await countInboundPhoneMessages(projectId, number, from, new Date(Date.now() - 60 * 60_000))) > cap) {
    await recordChannelFailure({
      projectId,
      platform: 'phone',
      workspaceId: number,
      code: 'phone_conversation_rate_limited',
      message: `${from} sent more than ${cap} texts in an hour: the agent reads them again after the hour. Its texts are kept.`,
    });
    return IGNORED;
  }
  await emitIntegrationEvent(
    phoneEvent(projectId, PHONE_MESSAGE_EVENT, { number, from, message_id: m.id, text: m.text, media: m.media }, m.received_at ?? undefined),
  );
  return { ok: true };
}
