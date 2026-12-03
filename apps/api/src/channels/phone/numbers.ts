import { chatChannelBindings, chatInstalls, connectionCredentials, connectorConnections, connectors } from '@kortix/db';
import { and, eq, isNull, ne, sql } from 'drizzle-orm';
import { db } from '../../shared/db';
import { logger } from '../../lib/logger';
import { revokeConnections } from '../../connectors/connection-status';
import { decryptChannelSecret, encryptChannelSecret } from '../core/install-secrets';
import { isPhoneSenderAllowed, normalizeE164, normalizePhoneSenderPolicy, type PhoneSenderPolicy } from './format';
import { mergePhoneCallVoice, type PhoneCallVoice, type PhoneCallVoicePatch, readPhoneCallVoice } from './voice';
import { assignTelnyxNumberToCampaign, managedTelnyxAccount, pointTelnyxWebhooks, type TelnyxAccount, TelnyxApiError } from './telnyx-api';

export { isPhoneSenderAllowed, normalizeE164, normalizePhoneSenderPolicy, type PhoneSenderPolicy };

/**
 * Phone numbers are ACCOUNTS of the project's one `kortix_phone` connector,
 * the way inboxes are accounts of `kortix_email`: one `connector_connections`
 * row per number, owned by a member ("only me") or by the project. The row's
 * metadata holds the number and how it behaves. A managed number lives on
 * Kortix's Telnyx account and holds no credential; a number of a workspace's
 * own Telnyx account (BYOK) holds that account, encrypted, as its credential:
 * its key, the profile and app Kortix set up there, and its webhook key.
 * `chat_installs` (platform
 * `phone`, workspace = the E.164 number) is the cross-project ownership gate
 * and the inbound lookup; `chat_channel_bindings` carries the number's agent.
 */
export const PHONE_CONNECTOR_SLUG = 'kortix_phone';

/**
 * What an inbound call does. `stream`: the call's audio goes to a WebSocket
 * server the agent runs in the caller's session (`streamPort`, `streamPath`).
 * `socket`: the call's audio waits for a client at the call's `audio_url`.
 */
export type PhoneInboundCalls = 'agent' | 'stream' | 'socket' | 'forward' | 'voicemail' | 'reject';
/** Who the agent may text and call first. `replies_only`: only people who texted or called the number. */
export type PhoneOutbound = 'replies_only' | 'any';


/** One number account of `kortix_phone`. */
export interface PhoneNumberAccount {
  connectionId: string;
  connectorId: string;
  projectId: string;
  /** E.164, `+14155550123`. */
  phoneNumber: string;
  /** Telnyx's id of the number. */
  numberId: string;
  country: string;
  numberType: 'local' | 'toll_free';
  label: string;
  ownerType: 'member' | 'project';
  ownerId: string | null;
  isDefault: boolean;
  agentName: string | null;
  senderPolicy: PhoneSenderPolicy;
  inboundCalls: PhoneInboundCalls;
  /** Where `forward` sends a call, E.164. */
  forwardTo: string | null;
  /** `stream`: the port and path of the agent's WebSocket server in its sandbox. */
  streamPort: number;
  streamPath: string;
  outbound: PhoneOutbound;
  /** What a voicemail greeting says; null uses the default. */
  greeting: string | null;
  /** How the agent sounds on this number's `agent` calls (`voice.ts`); null keeps the voice relay's defaults. */
  voice: PhoneCallVoice | null;
  /** On Kortix's Telnyx account (billed to the workspace's credits); false: the workspace's own account. */
  managed: boolean;
  /** Kortix bought the number: removing it releases it. Attached (BYOK): only unrouted. */
  createdByKortix: boolean;
  createdAt: string;
}

type ConnectionRow = typeof connectorConnections.$inferSelect;

const INBOUND_CALLS: readonly PhoneInboundCalls[] = ['agent', 'stream', 'socket', 'forward', 'voicemail', 'reject'];
/** The port a stream call reaches when the number names none. */
export const DEFAULT_STREAM_PORT = 8090;

function toAccount(row: ConnectionRow): PhoneNumberAccount | null {
  const meta = (row.metadata ?? {}) as Record<string, unknown>;
  const phoneNumber = typeof meta.phone_number === 'string' ? meta.phone_number : '';
  const numberId = typeof meta.number_id === 'string' ? meta.number_id : '';
  if (!phoneNumber || !numberId) return null;
  if (row.ownerType !== 'member' && row.ownerType !== 'project') return null;
  const str = (v: unknown) => (typeof v === 'string' && v ? v : null);
  return {
    connectionId: row.connectionId,
    connectorId: row.connectorId,
    projectId: row.projectId,
    phoneNumber,
    numberId,
    country: str(meta.country) ?? 'US',
    numberType: meta.number_type === 'toll_free' ? 'toll_free' : 'local',
    label: row.label,
    ownerType: row.ownerType,
    ownerId: row.ownerId,
    isDefault: row.isDefault,
    agentName: str(meta.agent_name),
    senderPolicy: normalizePhoneSenderPolicy((meta.sender_policy ?? null) as Partial<PhoneSenderPolicy> | null),
    inboundCalls: INBOUND_CALLS.includes(meta.inbound_calls as PhoneInboundCalls) ? (meta.inbound_calls as PhoneInboundCalls) : 'agent',
    forwardTo: str(meta.forward_to),
    streamPort: typeof meta.stream_port === 'number' ? meta.stream_port : DEFAULT_STREAM_PORT,
    streamPath: str(meta.stream_path) ?? '/',
    outbound: meta.outbound === 'any' ? 'any' : 'replies_only',
    greeting: str(meta.greeting),
    voice: readPhoneCallVoice(meta.voice),
    managed: meta.managed !== false,
    createdByKortix: meta.created_by_kortix !== false,
    createdAt: row.createdAt.toISOString(),
  };
}

/** The project's `kortix_phone` connector row and whether it is live, or null before it is materialized. */
export async function phoneConnectorState(projectId: string): Promise<{ connectorId: string; live: boolean } | null> {
  const [row] = await db
    .select({ connectorId: connectors.connectorId, enabled: connectors.enabled, status: connectors.status })
    .from(connectors)
    .where(and(eq(connectors.projectId, projectId), eq(connectors.slug, PHONE_CONNECTOR_SLUG)))
    .limit(1);
  return row ? { connectorId: row.connectorId, live: row.enabled && row.status === 'active' } : null;
}

/** Every active number of the project, default first, then oldest. */
export async function listPhoneNumberAccounts(projectId: string): Promise<PhoneNumberAccount[]> {
  const state = await phoneConnectorState(projectId);
  if (!state) return [];
  const rows = await db
    .select()
    .from(connectorConnections)
    .where(
      and(
        eq(connectorConnections.connectorId, state.connectorId),
        eq(connectorConnections.status, 'active'),
        sql`${connectorConnections.metadata} ? 'phone_number'`,
      ),
    );
  return rows
    .map(toAccount)
    .filter((a): a is PhoneNumberAccount => a !== null)
    .sort(
      (a, b) =>
        Number(b.isDefault) - Number(a.isDefault) ||
        Number(b.ownerType === 'project') - Number(a.ownerType === 'project') ||
        a.createdAt.localeCompare(b.createdAt),
    );
}

export async function loadPhoneNumberAccount(projectId: string, connectionId: string): Promise<PhoneNumberAccount | null> {
  return (await listPhoneNumberAccounts(projectId)).find((a) => a.connectionId === connectionId) ?? null;
}

export async function loadPhoneNumberAccountForNumber(projectId: string, phoneNumber: string): Promise<PhoneNumberAccount | null> {
  return (await listPhoneNumberAccounts(projectId)).find((a) => a.phoneNumber === phoneNumber) ?? null;
}

/** The project that holds `phoneNumber`, or null (another environment's number, or none). */
export async function resolveProjectForPhoneNumber(phoneNumber: string): Promise<string | null> {
  const [row] = await db
    .select({ projectId: chatInstalls.projectId })
    .from(chatInstalls)
    .where(and(eq(chatInstalls.platform, 'phone'), eq(chatInstalls.platformTeamId, phoneNumber)))
    .limit(1);
  return row?.projectId ?? null;
}

/** Whether a project other than `projectId` claims `phoneNumber`. */
export async function phoneNumberHeldElsewhere(projectId: string, phoneNumber: string): Promise<boolean> {
  const [row] = await db
    .select({ projectId: chatInstalls.projectId })
    .from(chatInstalls)
    .where(and(eq(chatInstalls.platform, 'phone'), eq(chatInstalls.platformTeamId, phoneNumber), ne(chatInstalls.projectId, projectId)))
    .limit(1);
  return Boolean(row);
}

/** Whether the project holds any number (the `kortix_phone` connector is materialized from this). */
export async function hasPhoneNumbers(projectId: string): Promise<boolean> {
  const [row] = await db
    .select({ projectId: chatInstalls.projectId })
    .from(chatInstalls)
    .where(and(eq(chatInstalls.platform, 'phone'), eq(chatInstalls.projectId, projectId)))
    .limit(1);
  return Boolean(row);
}

/** Claim the number for this project before its account exists, with the binding that carries its agent. */
export async function reservePhoneNumber(input: { projectId: string; phoneNumber: string; agentName: string | null }): Promise<void> {
  await db
    .insert(chatInstalls)
    .values({ platform: 'phone', platformTeamId: input.phoneNumber, projectId: input.projectId })
    .onConflictDoNothing({ target: [chatInstalls.platform, chatInstalls.platformTeamId, chatInstalls.projectId] });
  await db
    .insert(chatChannelBindings)
    .values({
      platform: 'phone',
      platformTeamId: input.phoneNumber,
      channelId: input.phoneNumber,
      projectId: input.projectId,
      channelName: input.phoneNumber,
      channelType: 'number',
      agentName: input.agentName,
    })
    .onConflictDoUpdate({
      target: [chatChannelBindings.platform, chatChannelBindings.platformTeamId, chatChannelBindings.channelId],
      set: { agentName: input.agentName, channelName: input.phoneNumber },
      // Never another workspace's binding: that number is not this project's to route.
      setWhere: eq(chatChannelBindings.projectId, input.projectId),
    });
}

/** Undo `reservePhoneNumber` for this project. */
export async function releasePhoneNumberClaim(projectId: string, phoneNumber: string): Promise<void> {
  await db
    .delete(chatChannelBindings)
    .where(
      and(eq(chatChannelBindings.platform, 'phone'), eq(chatChannelBindings.projectId, projectId), eq(chatChannelBindings.platformTeamId, phoneNumber)),
    );
  await db
    .delete(chatInstalls)
    .where(and(eq(chatInstalls.platform, 'phone'), eq(chatInstalls.projectId, projectId), eq(chatInstalls.platformTeamId, phoneNumber)));
}

/** Insert the number as an account of `kortix_phone`. The owner's first account becomes its default. */
export async function insertPhoneNumberAccount(input: {
  accountId: string;
  projectId: string;
  connectorId: string;
  ownerType: 'member' | 'project';
  ownerId: string | null;
  label?: string | null;
  phoneNumber: string;
  numberId: string;
  country: string;
  numberType: 'local' | 'toll_free';
  agentName: string | null;
  /** The workspace's own Telnyx account (BYOK), or null for Kortix's. */
  ownAccount: TelnyxAccount | null;
  createdByKortix: boolean;
  createdBy: string | null;
}): Promise<PhoneNumberAccount> {
  const row = await db.transaction(async (tx) => {
    await tx.select({ connectorId: connectors.connectorId }).from(connectors).where(eq(connectors.connectorId, input.connectorId)).for('update');
    const owner = and(
      eq(connectorConnections.connectorId, input.connectorId),
      eq(connectorConnections.ownerType, input.ownerType),
      input.ownerId === null ? isNull(connectorConnections.ownerId) : eq(connectorConnections.ownerId, input.ownerId),
    );
    // A revoked row keeps no default: its flag would collide with the new account's.
    await tx
      .update(connectorConnections)
      .set({ isDefault: false, updatedAt: new Date() })
      .where(and(owner, eq(connectorConnections.isDefault, true), ne(connectorConnections.status, 'active')));
    const rows = await tx.select().from(connectorConnections).where(owner);
    const hasDefault = rows.some((r) => r.isDefault && r.status === 'active');
    const taken = new Set(rows.map((r) => r.label.toLowerCase()));
    let label = (input.label || input.phoneNumber).trim().slice(0, 120);
    for (let n = 2; taken.has(label.toLowerCase()); n++) label = `${(input.label || input.phoneNumber).trim().slice(0, 110)} (${n})`;
    const [created] = await tx
      .insert(connectorConnections)
      .values({
        accountId: input.accountId,
        projectId: input.projectId,
        connectorId: input.connectorId,
        ownerType: input.ownerType,
        ownerId: input.ownerId,
        label,
        status: 'active',
        isDefault: !hasDefault,
        createdBy: input.createdBy,
        metadata: {
          phone_number: input.phoneNumber,
          number_id: input.numberId,
          country: input.country,
          number_type: input.numberType,
          agent_name: input.agentName,
          sender_policy: normalizePhoneSenderPolicy(null),
          inbound_calls: 'agent',
          forward_to: null,
          outbound: 'replies_only',
          greeting: null,
          managed: input.ownAccount === null,
          created_by_kortix: input.createdByKortix,
        },
      })
      .returning();
    if (input.ownAccount) {
      await tx.insert(connectionCredentials).values({
        connectorId: input.connectorId,
        connectionId: created!.connectionId,
        userId: null,
        kind: 'secret',
        valueEnc: encryptChannelSecret(input.projectId, JSON.stringify(input.ownAccount)),
        createdBy: input.createdBy,
      });
    }
    return created!;
  });
  return toAccount(row)!;
}

export interface PhoneNumberPatch {
  agentName?: string | null;
  senderPolicy?: PhoneSenderPolicy;
  inboundCalls?: PhoneInboundCalls;
  forwardTo?: string | null;
  streamPort?: number;
  streamPath?: string;
  outbound?: PhoneOutbound;
  greeting?: string | null;
  /** Changes to the call voice; null clears every field. */
  voice?: PhoneCallVoicePatch | null;
  label?: string;
}

/** Change how the number behaves: its agent, who reaches it, what a call does, who it may contact first. */
export async function updatePhoneNumberAccount(account: PhoneNumberAccount, patch: PhoneNumberPatch): Promise<PhoneNumberAccount | null> {
  const metadata: Record<string, unknown> = {};
  if (patch.agentName !== undefined) metadata.agent_name = patch.agentName;
  if (patch.senderPolicy) metadata.sender_policy = patch.senderPolicy;
  if (patch.inboundCalls) metadata.inbound_calls = patch.inboundCalls;
  if (patch.forwardTo !== undefined) metadata.forward_to = patch.forwardTo;
  if (patch.streamPort !== undefined) metadata.stream_port = patch.streamPort;
  if (patch.streamPath !== undefined) metadata.stream_path = patch.streamPath;
  if (patch.outbound) metadata.outbound = patch.outbound;
  if (patch.greeting !== undefined) metadata.greeting = patch.greeting;
  if (patch.voice !== undefined) metadata.voice = mergePhoneCallVoice(patch.voice === null ? null : account.voice, patch.voice);
  await db
    .update(connectorConnections)
    .set({
      metadata: sql`${connectorConnections.metadata} || ${JSON.stringify(metadata)}::jsonb`,
      ...(patch.label ? { label: patch.label.trim().slice(0, 120) } : {}),
      updatedAt: new Date(),
    })
    .where(eq(connectorConnections.connectionId, account.connectionId));
  if (patch.agentName !== undefined) {
    await db
      .update(chatChannelBindings)
      .set({ agentName: patch.agentName })
      .where(
        and(
          eq(chatChannelBindings.platform, 'phone'),
          eq(chatChannelBindings.projectId, account.projectId),
          eq(chatChannelBindings.platformTeamId, account.phoneNumber),
        ),
      );
  }
  return loadPhoneNumberAccount(account.projectId, account.connectionId);
}

/**
 * Remove the account. The row is revoked, not deleted (a session that used it
 * keeps its binding), and its label is freed. If it was the owner's default,
 * the next oldest active account of that owner takes over.
 */
export async function revokePhoneNumberAccount(account: PhoneNumberAccount): Promise<void> {
  await db.transaction(async (tx) => {
    await revokeConnections(
      eq(connectorConnections.connectionId, account.connectionId),
      {
        set: { isDefault: false, label: `${account.label} (removed ${account.connectionId.slice(0, 8)})`.slice(0, 200) },
        metadata: { revokedReason: 'number removed' },
      },
      tx,
    );
    await tx.delete(connectionCredentials).where(eq(connectionCredentials.connectionId, account.connectionId));
    if (!account.isDefault) return;
    const [next] = await tx
      .select({ connectionId: connectorConnections.connectionId })
      .from(connectorConnections)
      .where(
        and(
          eq(connectorConnections.connectorId, account.connectorId),
          eq(connectorConnections.ownerType, account.ownerType),
          account.ownerId === null ? isNull(connectorConnections.ownerId) : eq(connectorConnections.ownerId, account.ownerId),
          eq(connectorConnections.status, 'active'),
          ne(connectorConnections.connectionId, account.connectionId),
        ),
      )
      .orderBy(connectorConnections.createdAt)
      .limit(1);
    if (next) {
      await tx.update(connectorConnections).set({ isDefault: true, updatedAt: new Date() }).where(eq(connectorConnections.connectionId, next.connectionId));
    }
  });
  await releasePhoneNumberClaim(account.projectId, account.phoneNumber);
}

/** Where a number's monthly rent stands: what Telnyx bills a month, the next period to charge and when. */
export interface PhoneRentState {
  monthlyCost: number;
  period: number;
  nextAt: string;
}

export function phoneRentState(metadata: Record<string, unknown>): PhoneRentState | null {
  const rent = metadata.rent as Record<string, unknown> | undefined;
  if (!rent || typeof rent.monthly_cost !== 'number' || typeof rent.period !== 'number' || typeof rent.next_at !== 'string') return null;
  return { monthlyCost: rent.monthly_cost, period: rent.period, nextAt: rent.next_at };
}

export async function setPhoneRentState(connectionId: string, rent: PhoneRentState): Promise<void> {
  await db
    .update(connectorConnections)
    .set({
      metadata: sql`${connectorConnections.metadata} || ${JSON.stringify({ rent: { monthly_cost: rent.monthlyCost, period: rent.period, next_at: rent.nextAt } })}::jsonb`,
      updatedAt: new Date(),
    })
    .where(eq(connectorConnections.connectionId, connectionId));
}

/** Every active number account of every project: the rent sweep reads them. */
export async function listAllPhoneNumberRows(): Promise<Array<{ connectionId: string; projectId: string; metadata: Record<string, unknown> }>> {
  const rows = await db
    .select({ connectionId: connectorConnections.connectionId, projectId: connectorConnections.projectId, metadata: connectorConnections.metadata })
    .from(connectorConnections)
    .where(and(eq(connectorConnections.status, 'active'), sql`${connectorConnections.metadata} ? 'phone_number'`, sql`${connectorConnections.metadata} ? 'number_id'`));
  return rows.map((r) => ({ ...r, metadata: (r.metadata ?? {}) as Record<string, unknown> }));
}

/**
 * The Telnyx account a number acts through: Kortix's for a managed number,
 * the workspace's own (decrypted from the number's credential) for BYOK.
 */
export async function telnyxAccountFor(account: Pick<PhoneNumberAccount, 'managed' | 'connectionId' | 'projectId'>): Promise<TelnyxAccount> {
  if (account.managed) {
    const managed = managedTelnyxAccount();
    if (!managed) throw new TelnyxApiError({ message: 'this Kortix server has no phone carrier configured', status: 503, code: null, path: '' });
    return managed;
  }
  const [row] = await db
    .select({ valueEnc: connectionCredentials.valueEnc })
    .from(connectionCredentials)
    .where(eq(connectionCredentials.connectionId, account.connectionId))
    .limit(1);
  if (!row) throw new TelnyxApiError({ message: "the number's Telnyx key is missing: add the number again with the key", status: 409, code: null, path: '' });
  return JSON.parse(decryptChannelSecret(account.projectId, row.valueEnc)) as TelnyxAccount;
}

/**
 * Put every US local number Kortix bought on the account's 10DLC campaign,
 * which US carriers require before they deliver its texts. A number bought
 * while the campaign was still in review joins on a later pass; the first
 * refusal ends the pass (a campaign in review refuses every number). Each
 * number's `campaign_id` records where it joined. Returns how many joined.
 */
export async function joinTextingCampaign(campaignId: string): Promise<number> {
  const managed = managedTelnyxAccount();
  if (!managed) return 0;
  let joined = 0;
  for (const row of await listAllPhoneNumberRows()) {
    const meta = row.metadata;
    if (meta.managed === false || meta.campaign_id === campaignId || (meta.country ?? 'US') !== 'US' || meta.number_type === 'toll_free') continue;
    try {
      await assignTelnyxNumberToCampaign(managed, String(meta.phone_number), campaignId);
    } catch (err) {
      logger.info('[phone] texting campaign not joined yet', { error: err instanceof Error ? err.message : String(err) });
      break;
    }
    await db
      .update(connectorConnections)
      .set({ metadata: sql`${connectorConnections.metadata} || ${JSON.stringify({ campaign_id: campaignId })}::jsonb` })
      .where(eq(connectorConnections.connectionId, row.connectionId));
    joined++;
  }
  return joined;
}

/**
 * Point every workspace's own Telnyx account (BYOK) at this API, as start-up
 * does for Kortix's: its profile and app get their URL once, when a number is
 * added, and a moved API or an edited app would otherwise lose that number's
 * texts and calls without an error. One pass per account; a failure skips it.
 * Returns how many accounts changed.
 */
export async function pointOwnTelnyxAccounts(webhookUrl: string): Promise<number> {
  const seen = new Set<string>();
  let changed = 0;
  for (const row of await listAllPhoneNumberRows()) {
    if (row.metadata.managed !== false) continue;
    try {
      const own = await telnyxAccountFor({ managed: false, connectionId: row.connectionId, projectId: row.projectId });
      if (seen.has(own.callControlAppId)) continue;
      seen.add(own.callControlAppId);
      if ((await pointTelnyxWebhooks(own, webhookUrl)).length) changed++;
    } catch (err) {
      logger.warn('[phone] own Telnyx account not re-pointed', { connectionId: row.connectionId, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return changed;
}

/** The Telnyx account of a number's account, by its connection id. */
export async function telnyxAccountForConnection(projectId: string, connectionId: string): Promise<TelnyxAccount> {
  const account = await loadPhoneNumberAccount(projectId, connectionId);
  if (!account) throw new TelnyxApiError({ message: 'the phone number was removed', status: 404, code: null, path: '' });
  return telnyxAccountFor(account);
}
