/**
 * Phone channel (Telnyx). Each phone number is an ACCOUNT of the project's
 * `kortix_phone` connector: search, buy, list, configure and release numbers
 * here. Default, sharing and listing also work through the standard
 * connection routes.
 *
 * Two ways to get a number, like the two ways to get an inbox:
 *   - managed: Kortix buys it on its own Telnyx account and charges the
 *     workspace's credits what Telnyx bills, 1:1 (`channels/phone/billing.ts`).
 *   - own key (`api_key`): Kortix sets up a messaging profile and a Call
 *     Control app in the workspace's own Telnyx account, then attaches a number
 *     that account owns or buys one there. Telnyx bills the workspace directly.
 */
import { createRoute, z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import { type ChannelDeliveryHealth, readChannelDeliveryHealth } from '../../channels/core/delivery-health';
import { assertPhoneSpendAllowed, chargePhoneNumberRent } from '../../channels/phone/billing';
import { destinationRefusal } from '../../channels/phone/format';
import { parsePhoneCallVoice } from '../../channels/phone/voice';
import {
  insertPhoneNumberAccount,
  listPhoneNumberAccounts,
  loadPhoneNumberAccount,
  normalizeE164,
  normalizePhoneSenderPolicy,
  type PhoneInboundCalls,
  type PhoneNumberAccount,
  type PhoneNumberPatch,
  phoneConnectorState,
  releasePhoneNumberClaim,
  phoneNumberHeldElsewhere,
  reservePhoneNumber,
  resolveProjectForPhoneNumber,
  revokePhoneNumberAccount,
  setPhoneRentState,
  telnyxAccountFor,
  updatePhoneNumberAccount,
} from '../../channels/phone/numbers';
import {
  assignTelnyxNumberToCampaign,
  attachTelnyxNumber,
  detachTelnyxNumber,
  findTelnyxNumber,
  managedTelnyxAccount,
  orderTelnyxNumber,
  phoneWebhookUrl,
  provisionTelnyxAccount,
  releaseTelnyxNumber,
  searchTelnyxNumbers,
  type TelnyxAccount,
  TelnyxApiError,
  telnyxConfigured,
  telnyxKeyWorks,
} from '../../channels/phone/telnyx-api';
import { config } from '../../config';
import { reconcileChannelConnectors } from '../../connectors/sync';
import { featureDisabledBody } from '../../feature-flags/gate';
import { resolveFeatureFlag } from '../../feature-flags/registry';
import { PROJECT_ACTIONS } from '../../iam';
import { logger } from '../../lib/logger';
import { auth, errors, json } from '../../openapi';
import { normalizeJsonObject } from '../../shared/json';
import { workspaceIdParam } from '../../shared/route-params';
import type { AppEnv } from '../../types';
import { loadProjectAgents } from '../agents';
import { assertProjectCapability, loadProjectForUser } from '../lib/access';
import { AnyObject, projectsApp } from '../lib/app';
import { rethrowDatabaseError } from '../../shared/database-errors';

type LoadedProject = NonNullable<Awaited<ReturnType<typeof loadProjectForUser>>>;

const INBOUND_CALLS: readonly PhoneInboundCalls[] = ['agent', 'stream', 'socket', 'forward', 'voicemail', 'reject'];
const RENT_PERIOD_MS = 30 * 24 * 60 * 60 * 1000;

export function registerChannelPhoneRoutes(): void {
  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/channels/phone/available',
      tags: ['channels'],
      summary: 'Search phone numbers that can be bought',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string() }),
        query: z.object({
          country: z.string().optional().openapi({ description: 'ISO country code. Default US.' }),
          type: z.enum(['local', 'toll_free']).optional(),
          area_code: z.string().optional(),
          contains: z.string().optional().openapi({ description: 'Digits the number contains.' }),
          limit: z.string().optional(),
        }),
      },
      responses: { 200: json(z.any(), 'OK'), ...errors(403, 404, 502, 503) },
    }),
    async (c: Context<AppEnv>) => {
      const gate = await phoneProject(c, { managed: true });
      if ('response' in gate) return gate.response as never;
      const q = c.req.query();
      try {
        const numbers = await searchTelnyxNumbers(managedTelnyxAccount()!, {
          country: (q.country || 'US').slice(0, 2),
          type: q.type === 'toll_free' ? 'toll_free' : 'local',
          areaCode: q.area_code?.replace(/\D/g, '') || undefined,
          contains: q.contains?.replace(/\D/g, '') || undefined,
          limit: Math.min(Number(q.limit) || 10, 50),
        });
        return c.json({
          // The carrier's price, which credits pay 1:1 (USD): shown before a person buys.
          numbers: numbers.map((n) => ({ phone_number: n.phone_number, region: n.region, features: n.features, monthly_cost: n.monthly_cost, upfront_cost: n.upfront_cost })),
        });
      } catch (err) {
        rethrowDatabaseError(err);
        return c.json(carrierError(err), 502);
      }
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/channels/phone/numbers',
      tags: ['channels'],
      summary: 'List the phone numbers (accounts of the phone connector)',
      ...auth,
      request: { params: z.object({ workspaceId: z.string() }) },
      responses: { 200: json(z.any(), 'OK'), ...errors(403, 404) },
    }),
    async (c: Context<AppEnv>) => {
      const projectId = workspaceIdParam(c) ?? '';
      const loaded = await loadProjectForUser(c, projectId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      // With the flag off the numbers stay listed (they still cost rent) so they can be removed.
      const enabled = phoneChannelOn(loaded.row.metadata);
      const [accounts, health] = await Promise.all([
        listPhoneNumberAccounts(projectId).then((all) => all.filter((a) => visibleTo(a, loaded.userId))),
        readChannelDeliveryHealth(projectId),
      ]);
      return c.json({
        numbers: accounts.map((a) => numberView(a, health.get(`phone:${a.phoneNumber}`))),
        enabled,
        available: telnyxConfigured(),
      });
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/channels/phone/numbers',
      tags: ['channels'],
      summary: 'Buy a phone number (a new account of the phone connector)',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string() }),
        body: { content: { 'application/json': { schema: AnyObject } } },
      },
      responses: { 201: json(z.any(), 'Created'), ...errors(400, 402, 403, 404, 409, 502, 503) },
    }),
    async (c: Context<AppEnv>) => {
      const added = await addPhoneNumber(c);
      if ('response' in added) return added.response as never;
      return c.json(numberView(added.account), 201);
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'patch',
      path: '/{workspaceId}/channels/phone/numbers/{connectionId}',
      tags: ['channels'],
      summary: 'Update a phone number: its agent, who reaches it, what a call does, how the agent sounds on a call, who it may contact first',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string(), connectionId: z.string() }),
        body: { content: { 'application/json': { schema: AnyObject } } },
      },
      responses: { 200: json(z.any(), 'OK'), ...errors(400, 403, 404) },
    }),
    async (c: Context<AppEnv>) => {
      const target = await manageableNumber(c, { removing: false });
      if ('response' in target) return target.response as never;
      let body: Record<string, unknown>;
      try {
        body = normalizeJsonObject(await c.req.json());
      } catch {
        return c.json({ error: 'Invalid JSON body' }, 400);
      }
      const patch = await parsePatch(target.loaded, body);
      if ('error' in patch) return c.json({ error: patch.error, code: patch.code }, 400);
      const updated = await updatePhoneNumberAccount(target.account, patch);
      if (!updated) return c.json({ error: 'Number not found', code: 'phone_number_not_found' }, 404);
      return c.json(numberView(updated));
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'delete',
      path: '/{workspaceId}/channels/phone/numbers/{connectionId}',
      tags: ['channels'],
      summary: 'Remove a phone number. One Kortix bought goes back to the carrier and cannot be recovered; one from the workspace\'s own Telnyx account stays there, unrouted',
      ...auth,
      request: { params: z.object({ workspaceId: z.string(), connectionId: z.string() }) },
      responses: { 200: json(z.object({ ok: z.boolean() }), 'Released'), ...errors(403, 404, 502) },
    }),
    async (c: Context<AppEnv>) => {
      const target = await manageableNumber(c, { removing: true });
      if ('response' in target) return target.response as never;
      try {
        const telnyx = await telnyxAccountFor(target.account);
        // A number Kortix bought goes back to the carrier; one the workspace attached stays in its account, unrouted.
        if (target.account.createdByKortix) await releaseTelnyxNumber(telnyx, target.account.numberId);
        else await detachTelnyxNumber(telnyx, target.account.numberId);
      } catch (err) {
        rethrowDatabaseError(err);
        return c.json({ ...carrierError(err), error: `The carrier could not release ${target.account.phoneNumber}. Try again; the number stays until it is released.` }, 502);
      }
      await revokePhoneNumberAccount(target.account);
      await reconcileChannelConnectors(target.account.projectId);
      return c.json({ ok: true });
    },
  );
}

/** A member of a project with the phone channel on; `managed`: on a server with its own carrier account. */
async function phoneProject(c: Context<AppEnv>, opts: { managed: boolean }): Promise<{ response: Response } | { loaded: LoadedProject }> {
  const projectId = workspaceIdParam(c) ?? '';
  const loaded = await loadProjectForUser(c, projectId, 'read');
  if (!loaded) return { response: c.json({ error: 'Not found' }, 404) };
  if (!phoneChannelOn(loaded.row.metadata)) return { response: c.json(featureDisabledBody('phone_channel'), 403) };
  if (opts.managed && !telnyxConfigured()) {
    return {
      response: c.json(
        { error: "This Kortix server has no phone carrier of its own: add a number with your own Telnyx API key (api_key).", code: 'phone_key_required' },
        400,
      ),
    };
  }
  return { loaded };
}

async function addPhoneNumber(c: Context<AppEnv>): Promise<{ response: Response } | { account: PhoneNumberAccount }> {
  let body: Record<string, unknown>;
  try {
    body = normalizeJsonObject(await c.req.json());
  } catch {
    return { response: c.json({ error: 'Invalid JSON body' }, 400) };
  }
  const ownKey = typeof body.api_key === 'string' && body.api_key.trim() ? body.api_key.trim() : null;
  const gate = await phoneProject(c, { managed: !ownKey });
  if ('response' in gate) return gate;
  const { loaded } = gate;
  const projectId = loaded.row.projectId;
  const share = body.share === 'me' ? 'me' : body.share === undefined || body.share === 'project' ? 'project' : null;
  if (!share) return { response: c.json({ error: 'share must be "me" or "project"', code: 'invalid_share' }, 400) };
  // A shared number, and any number Kortix buys (its rent is the workspace's credits), needs connector.write.
  // A member's own number on their own Telnyx account is billed to them.
  if (share === 'project' || !ownKey) {
    await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_CONNECTOR_WRITE);
  }
  const agent = await checkAgent(loaded, body.agent_name);
  if ('error' in agent) return { response: c.json(agent, 400) };
  if (!ownKey) {
    const refusal = await assertPhoneSpendAllowed(projectId);
    if (refusal) return { response: c.json({ error: refusal, code: 'insufficient_credits' }, 402) };
  }
  let requested = body.phone_number === undefined ? null : normalizeE164(body.phone_number);
  if (body.phone_number !== undefined && !requested) {
    return { response: c.json({ error: 'phone_number is not a phone number: use E.164', code: 'invalid_phone_number' }, 400) };
  }
  // A number belongs to one workspace: one that holds it already refuses it here, before any carrier change.
  if (requested && (await resolveProjectForPhoneNumber(requested))) {
    return { response: c.json({ error: `${requested} is already a number of a Kortix workspace`, code: 'phone_number_taken' }, 409) };
  }
  const country = (typeof body.country === 'string' ? body.country : 'US').toUpperCase().slice(0, 2);
  const numberType = body.type === 'toll_free' ? 'toll_free' : 'local';

  // The Telnyx account the number lives on: Kortix's, or the workspace's own, set up for Kortix.
  let telnyx: TelnyxAccount;
  if (ownKey) {
    try {
      if (!(await telnyxKeyWorks(ownKey))) return { response: c.json({ error: 'Telnyx refused this API key.', code: 'phone_key_invalid', provider: 'telnyx' }, 400) };
      const webhookUrl = phoneWebhookUrl() ?? `${new URL(c.req.url).origin}/v1/webhooks/phone/telnyx`;
      telnyx = await provisionTelnyxAccount(ownKey, `kortix-${projectId.slice(0, 8)}`, webhookUrl);
    } catch (err) {
      rethrowDatabaseError(err);
      return { response: c.json(carrierError(err), 502) };
    }
  } else {
    telnyx = managedTelnyxAccount()!;
  }

  let phoneNumber: string;
  let numberId: string;
  let createdByKortix = true;
  let monthlyCost = 0;
  let upfrontCost = 0;
  try {
    // A number the workspace's own account already holds is attached, not bought.
    const owned = ownKey && requested ? await findTelnyxNumber(telnyx, requested) : null;
    if (owned) {
      await attachTelnyxNumber(telnyx, owned.id);
      phoneNumber = owned.phone_number;
      numberId = owned.id;
      createdByKortix = false;
    } else {
      const found = await searchTelnyxNumbers(telnyx, {
        country,
        type: numberType,
        areaCode: typeof body.area_code === 'string' ? body.area_code.replace(/\D/g, '') || undefined : undefined,
        contains: requested ? requested.slice(-7) : undefined,
        limit: requested ? 20 : 10,
      });
      // No number named: the cheapest available one (monthly plus setup).
      const price = (n: (typeof found)[number]) => (n.monthly_cost ?? Number.POSITIVE_INFINITY) + (n.upfront_cost ?? 0);
      const pick = requested ? found.find((n) => n.phone_number === requested) : [...found].sort((a, b) => price(a) - price(b))[0];
      if (!pick) {
        return {
          response: c.json(
            { error: requested ? `${requested} is no longer available` : 'No number matches: try another area code or country', code: 'phone_number_unavailable' },
            409,
          ),
        };
      }
      phoneNumber = pick.phone_number;
      monthlyCost = pick.monthly_cost ?? 0;
      upfrontCost = pick.upfront_cost ?? 0;
      numberId = (await orderTelnyxNumber(telnyx, { phoneNumber, reference: `kortix:${projectId}` })).id;
    }
  } catch (err) {
    rethrowDatabaseError(err);
    return { response: c.json(carrierError(err), 502) };
  }
  const undo = async () => {
    if (createdByKortix) await releaseTelnyxNumber(telnyx, numberId).catch(() => undefined);
    else await detachTelnyxNumber(telnyx, numberId).catch(() => undefined);
  };

  await reservePhoneNumber({ projectId, phoneNumber, agentName: agent.agentName });
  // Two workspaces that raced past the check above: the later claim gives the number back.
  if (await phoneNumberHeldElsewhere(projectId, phoneNumber)) {
    await releasePhoneNumberClaim(projectId, phoneNumber);
    if (createdByKortix) await undo();
    return { response: c.json({ error: `${phoneNumber} is already a number of a Kortix workspace`, code: 'phone_number_taken' }, 409) };
  }
  let connector = await phoneConnectorState(projectId);
  if (!connector?.live) {
    // The first number materializes `kortix_phone` (its claim is what the materializer reads).
    await reconcileChannelConnectors(projectId);
    connector = await phoneConnectorState(projectId);
  }
  if (!connector?.live) {
    await releasePhoneNumberClaim(projectId, phoneNumber);
    await undo();
    return { response: c.json({ error: 'The phone connector could not be set up. Try again.', code: 'phone_connector_unavailable' }, 503) };
  }
  const account = await insertPhoneNumberAccount({
    accountId: loaded.row.accountId,
    projectId,
    connectorId: connector.connectorId,
    ownerType: share === 'me' ? 'member' : 'project',
    ownerId: share === 'me' ? loaded.userId : null,
    label: typeof body.label === 'string' ? body.label.trim() : null,
    phoneNumber,
    numberId,
    country,
    numberType,
    agentName: agent.agentName,
    ownAccount: ownKey ? telnyx : null,
    createdByKortix,
    createdBy: loaded.userId,
  }).catch(async (err) => {
    await releasePhoneNumberClaim(projectId, phoneNumber);
    await undo();
    throw err;
  });

  if (!ownKey) {
    // Setup and the first month now, then a month at each 30-day anniversary (worker/jobs/phone-usage.ts).
    await chargePhoneNumberRent({ projectId, connectionId: account.connectionId, phoneNumber, period: 0, amount: upfrontCost + monthlyCost }).catch((err) =>
      logger.warn('[phone] first rent charge failed; the sweep retries it', { error: String(err) }),
    );
    await setPhoneRentState(account.connectionId, { monthlyCost, period: 1, nextAt: new Date(Date.now() + RENT_PERIOD_MS).toISOString() });
    // US carriers deliver a local number's texts once it is on a 10DLC campaign.
    if (numberType === 'local' && country === 'US' && config.TELNYX_MESSAGING_CAMPAIGN_ID) {
      await assignTelnyxNumberToCampaign(telnyx, phoneNumber, config.TELNYX_MESSAGING_CAMPAIGN_ID).catch((err) =>
        logger.warn('[phone] 10DLC campaign assignment failed', { error: String(err) }),
      );
    }
  }
  return { account };
}

async function parsePatch(loaded: LoadedProject, body: Record<string, unknown>): Promise<PhoneNumberPatch | { error: string; code: string }> {
  const patch: PhoneNumberPatch = {};
  if (body.agent_name !== undefined) {
    const agent = await checkAgent(loaded, body.agent_name);
    if ('error' in agent) return agent;
    patch.agentName = agent.agentName;
  }
  if (body.sender_policy !== undefined) {
    const raw = body.sender_policy as Record<string, unknown> | null;
    patch.senderPolicy = normalizePhoneSenderPolicy({
      mode: raw?.mode === 'restricted' ? 'restricted' : 'allow_all',
      allowedNumbers: Array.isArray(raw?.allowed_numbers) ? (raw!.allowed_numbers as string[]) : [],
    });
  }
  if (body.inbound_calls !== undefined) {
    if (!INBOUND_CALLS.includes(body.inbound_calls as PhoneInboundCalls)) {
      return { error: 'inbound_calls is agent, stream, socket, forward, voicemail or reject', code: 'invalid_inbound_calls' };
    }
    patch.inboundCalls = body.inbound_calls as PhoneInboundCalls;
  }
  if (body.forward_to !== undefined) {
    if (body.forward_to === null || body.forward_to === '') patch.forwardTo = null;
    else {
      const to = normalizeE164(body.forward_to);
      if (!to) return { error: 'forward_to is not a phone number: use E.164', code: 'invalid_forward_to' };
      const never = destinationRefusal(to);
      if (never) return { error: never, code: 'invalid_forward_to' };
      patch.forwardTo = to;
    }
  }
  if (body.stream_port !== undefined) {
    const port = Number(body.stream_port);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) return { error: 'stream_port is a port from 1024 to 65535', code: 'invalid_stream_port' };
    patch.streamPort = port;
  }
  if (body.stream_path !== undefined) {
    const path = typeof body.stream_path === 'string' ? body.stream_path.trim() : '';
    if (!/^\/[\w./-]{0,200}$/.test(path)) return { error: 'stream_path is a path starting with /, like /call', code: 'invalid_stream_path' };
    patch.streamPath = path;
  }
  if (body.outbound !== undefined) {
    if (body.outbound !== 'replies_only' && body.outbound !== 'any') return { error: 'outbound is replies_only or any', code: 'invalid_outbound' };
    patch.outbound = body.outbound;
  }
  if (body.greeting !== undefined) patch.greeting = typeof body.greeting === 'string' && body.greeting.trim() ? body.greeting.trim().slice(0, 1000) : null;
  if (body.voice !== undefined) {
    const voice = parsePhoneCallVoice(body.voice);
    if ('error' in voice) return voice;
    patch.voice = voice.voice;
  }
  if (typeof body.label === 'string' && body.label.trim()) patch.label = body.label;
  return patch;
}

/** The number a PATCH/DELETE names, if the caller may manage it: a shared number needs `connector.write`. */
async function manageableNumber(
  c: Context<AppEnv>,
  opts: { removing: boolean },
): Promise<{ response: Response } | { loaded: LoadedProject; account: PhoneNumberAccount }> {
  const projectId = workspaceIdParam(c) ?? '';
  const loaded = await loadProjectForUser(c, projectId, 'read');
  if (!loaded) return { response: c.json({ error: 'Not found' }, 404) };
  // A number can always be given back: it costs rent while the workspace holds it.
  if (!opts.removing && !phoneChannelOn(loaded.row.metadata)) return { response: c.json(featureDisabledBody('phone_channel'), 403) };
  const account = await loadPhoneNumberAccount(projectId, c.req.param('connectionId') ?? '');
  if (!account || !visibleTo(account, loaded.userId)) {
    return { response: c.json({ error: 'Number not found', code: 'phone_number_not_found' }, 404) };
  }
  if (account.ownerType === 'project') {
    await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_CONNECTOR_WRITE);
  }
  return { loaded, account };
}

async function checkAgent(loaded: LoadedProject, requested: unknown): Promise<{ agentName: string | null } | { error: string; code: string }> {
  if (requested === null || requested === undefined) return { agentName: null };
  const agentName = typeof requested === 'string' && requested.trim() ? requested.trim() : null;
  if (!agentName) return { error: 'agent_name cannot be blank', code: 'invalid_agent' };
  const agents = await loadProjectAgents(loaded.row, { forceRefresh: true, rethrowReadErrors: true });
  if (!agents.specs.some((agent) => agent.enabled && agent.name === agentName)) {
    return { error: `Agent "${agentName}" is not declared or is disabled`, code: 'invalid_agent' };
  }
  return { agentName };
}

function visibleTo(account: PhoneNumberAccount, userId: string): boolean {
  return account.ownerType === 'project' || account.ownerId === userId;
}

function phoneChannelOn(metadata: unknown): boolean {
  return resolveFeatureFlag(metadata, 'phone_channel');
}

function carrierError(err: unknown) {
  return {
    error: err instanceof TelnyxApiError ? `The carrier refused: ${err.message}` : 'The carrier could not be reached. Try again.',
    code: 'phone_carrier_error',
    provider: 'telnyx',
    upstream_status: err instanceof TelnyxApiError ? err.status : null,
  };
}

function numberView(a: PhoneNumberAccount, delivery?: ChannelDeliveryHealth) {
  return {
    connection_id: a.connectionId,
    phone_number: a.phoneNumber,
    label: a.label,
    country: a.country,
    type: a.numberType,
    share: a.ownerType === 'member' ? 'me' : 'project',
    is_default: a.isDefault,
    agent_name: a.agentName,
    sender_policy: { mode: a.senderPolicy.mode, allowed_numbers: a.senderPolicy.allowedNumbers },
    inbound_calls: a.inboundCalls,
    forward_to: a.forwardTo,
    stream_port: a.streamPort,
    stream_path: a.streamPath,
    outbound: a.outbound,
    greeting: a.greeting,
    voice: a.voice,
    carrier_account: a.managed ? 'kortix' : 'own',
    created_at: a.createdAt,
    ...(delivery ? { delivery } : {}),
  };
}
