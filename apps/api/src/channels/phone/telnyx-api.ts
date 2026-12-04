/**
 * Telnyx, the phone channel's carrier: numbers (search, order, release),
 * text messages (SMS/MMS), Call Control commands, detail records and the
 * webhook signature.
 *
 * Every call names the Telnyx account it acts on (`TelnyxAccount`):
 *   - managed: Kortix's account (`TELNYX_API_KEY`), the one Kortix bills
 *     workspaces for. Each environment has its own messaging profile and Call
 *     Control app, so a number's events reach the environment that bought it.
 *     On self-host the operator's own key is the managed account, and Kortix
 *     bills nothing.
 *   - a workspace's own (BYOK): its key and the profile and app Kortix set up
 *     in its account (`provisionTelnyxAccount`), stored encrypted on the
 *     number's account. Telnyx bills that workspace directly.
 *
 * Every request carries a timeout; a refusal is a `TelnyxApiError` with
 * Telnyx's own reason.
 */
import { config } from '../../config';
import { ed25519SignatureValid } from './signature';

const TELNYX_REQUEST_TIMEOUT_MS = 15_000;

export class TelnyxApiError extends Error {
  readonly status: number | null;
  readonly code: string | null;
  readonly path: string;

  constructor(input: { message: string; status: number | null; code: string | null; path: string }) {
    super(input.message);
    this.name = 'TelnyxApiError';
    this.status = input.status;
    this.code = input.code;
    this.path = input.path;
  }
}

/**
 * Where Telnyx reports a call's and a message's events: this API. Passed on
 * every dial, answer and send, so an event never goes to the URL Telnyx cached
 * for the app before a local tunnel moved (it kept the old one for minutes).
 */
export function phoneWebhookUrl(): string | undefined {
  return config.KORTIX_URL ? `${config.KORTIX_URL.replace(/\/+$/, '')}/v1/webhooks/phone/telnyx` : undefined;
}

/** One Telnyx account and the profile and app Kortix uses in it. */
export interface TelnyxAccount {
  apiKey: string;
  messagingProfileId: string;
  callControlAppId: string;
  /** The account's Ed25519 webhook key (base64). */
  publicKey: string | null;
}

/** What `provisionTelnyxAccount` found or made at boot, for a server configured with a key only (self-host). */
let provisionedManaged: Omit<TelnyxAccount, 'apiKey'> | null = null;

/** Kortix's own account (or a self-host operator's), or null when the server has no carrier. */
export function managedTelnyxAccount(): TelnyxAccount | null {
  const apiKey = config.TELNYX_API_KEY;
  if (!apiKey) return null;
  const messagingProfileId = config.TELNYX_MESSAGING_PROFILE_ID || provisionedManaged?.messagingProfileId;
  const callControlAppId = config.TELNYX_CALL_CONTROL_APP_ID || provisionedManaged?.callControlAppId;
  if (!messagingProfileId || !callControlAppId) return null;
  return { apiKey, messagingProfileId, callControlAppId, publicKey: config.TELNYX_PUBLIC_KEY || provisionedManaged?.publicKey || null };
}

/** Whether this server can add numbers on its own account. */
export function telnyxConfigured(): boolean {
  return managedTelnyxAccount() !== null;
}

export function requireManaged(): TelnyxAccount {
  const account = managedTelnyxAccount();
  if (!account) throw new TelnyxApiError({ message: 'Telnyx is not configured on this server', status: null, code: null, path: '' });
  return account;
}

/** Telnyx's readable reason for a refused request, or null. */
export function telnyxRefusal(err: unknown): string | null {
  return err instanceof TelnyxApiError ? err.message : null;
}

type Query = Record<string, string | number | boolean | string[] | undefined>;

function queryString(query: Query | undefined): string {
  if (!query) return '';
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) for (const v of value) params.append(`${key}[]`, v);
    else params.set(key, String(value));
  }
  const s = params.toString();
  return s ? `?${s}` : '';
}

async function telnyxRequest<T>(
  apiKey: string,
  path: string,
  init: { method?: string; body?: unknown; query?: Query } = {},
): Promise<T> {
  const url = `${config.TELNYX_API_URL.replace(/\/+$/, '')}${path}${queryString(init.query)}`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), TELNYX_REQUEST_TIMEOUT_MS);
  let res: Response;
  let text: string;
  try {
    res = await fetch(url, {
      method: init.method ?? 'GET',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json',
        ...(init.body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: controller.signal,
    });
    // Inside the timeout: a body that never finishes must not hold the caller.
    text = await res.text();
  } catch (err) {
    const timedOut = controller.signal.aborted;
    throw new TelnyxApiError({
      message: timedOut ? 'Telnyx request timed out' : err instanceof Error ? err.message : 'Telnyx request failed',
      status: timedOut ? 504 : null,
      code: null,
      path,
    });
  } finally {
    clearTimeout(timeout);
  }
  let data: any = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  if (!res.ok) {
    const first = Array.isArray(data?.errors) ? data.errors[0] : null;
    const reason = [first?.title, first?.detail].filter((s) => typeof s === 'string' && s).join(': ');
    throw new TelnyxApiError({
      message: reason || `Telnyx answered ${res.status}`,
      status: res.status,
      code: typeof first?.code === 'string' ? first.code : null,
      path,
    });
  }
  return data as T;
}

// ── Numbers ────────────────────────────────────────────────────────────────

export interface TelnyxAvailableNumber {
  phone_number: string;
  region: string | null;
  features: string[];
  upfront_cost: number | null;
  monthly_cost: number | null;
}

export async function searchTelnyxNumbers(account: TelnyxAccount, input: {
  country: string;
  type: 'local' | 'toll_free';
  areaCode?: string;
  contains?: string;
  limit?: number;
}): Promise<TelnyxAvailableNumber[]> {
  // Telnyx answers a search with no match as an error; for a caller it is an empty list.
  const r = await telnyxRequest<{ data: any[] }>(account.apiKey, '/available_phone_numbers', {
    query: {
      'filter[country_code]': input.country.toUpperCase(),
      'filter[phone_number_type]': input.type,
      'filter[national_destination_code]': input.areaCode,
      'filter[phone_number][contains]': input.contains,
      'filter[limit]': input.limit ?? 10,
      // Every number Kortix sells texts and calls.
      'filter[features]': ['sms', 'voice'],
    },
  }).catch((err: unknown) => {
    if (err instanceof TelnyxApiError && /no numbers found/i.test(err.message)) return { data: [] };
    throw err;
  });
  return (r.data ?? []).map((n) => ({
    phone_number: n.phone_number,
    region: (n.region_information ?? []).map((r: { region_name?: string }) => r.region_name).filter(Boolean).slice(0, 2).join(', ') || null,
    features: (n.features ?? []).map((f: { name: string }) => f.name),
    upfront_cost: n.cost_information?.upfront_cost != null ? Number(n.cost_information.upfront_cost) : null,
    monthly_cost: n.cost_information?.monthly_cost != null ? Number(n.cost_information.monthly_cost) : null,
  }));
}

export interface TelnyxNumber {
  id: string;
  phone_number: string;
  status: string;
}

/**
 * Order one number onto the account's profile and app and wait until it is
 * active (an order settles in seconds). `reference` tags it with its owner.
 */
export async function orderTelnyxNumber(account: TelnyxAccount, input: { phoneNumber: string; reference: string }): Promise<TelnyxNumber> {
  const order = await telnyxRequest<{ data: { id: string; status: string } }>(account.apiKey, '/number_orders', {
    method: 'POST',
    body: {
      phone_numbers: [{ phone_number: input.phoneNumber }],
      messaging_profile_id: account.messagingProfileId,
      connection_id: account.callControlAppId,
      customer_reference: input.reference,
    },
  });
  let status = order.data.status;
  for (let attempt = 0; status === 'pending' && attempt < 20; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    status = (await telnyxRequest<{ data: { status: string } }>(account.apiKey, `/number_orders/${encodeURIComponent(order.data.id)}`)).data.status;
  }
  if (status !== 'success') {
    throw new TelnyxApiError({ message: `the number order ended ${status}`, status: 409, code: null, path: '/number_orders' });
  }
  const number = await findTelnyxNumber(account, input.phoneNumber);
  if (!number) throw new TelnyxApiError({ message: 'the ordered number is not on the account', status: 409, code: null, path: '/phone_numbers' });
  return number;
}

export async function findTelnyxNumber(account: Pick<TelnyxAccount, 'apiKey'>, phoneNumber: string): Promise<TelnyxNumber | null> {
  const r = await telnyxRequest<{ data: TelnyxNumber[] }>(account.apiKey, '/phone_numbers', {
    query: { 'filter[phone_number]': phoneNumber },
  });
  return r.data?.[0] ?? null;
}

/** The account's own numbers that text and call, for a workspace that brings its key. */
export async function listTelnyxAccountNumbers(account: Pick<TelnyxAccount, 'apiKey'>): Promise<Array<{ id: string; phone_number: string; connection_id: string | null; messaging_profile_id: string | null }>> {
  const r = await telnyxRequest<{ data: Array<Record<string, any>> }>(account.apiKey, '/phone_numbers', { query: { 'page[size]': 250 } });
  return (r.data ?? []).map((n) => ({
    id: String(n.id),
    phone_number: String(n.phone_number),
    connection_id: typeof n.connection_id === 'string' && n.connection_id ? n.connection_id : null,
    messaging_profile_id: typeof n.messaging_profile_id === 'string' && n.messaging_profile_id ? n.messaging_profile_id : null,
  }));
}

/** Route an existing number of the account to Kortix: its texts to the profile, its calls to the app. */
export async function attachTelnyxNumber(account: TelnyxAccount, numberId: string): Promise<void> {
  await telnyxRequest(account.apiKey, `/phone_numbers/${encodeURIComponent(numberId)}/messaging`, {
    method: 'PATCH',
    body: { messaging_profile_id: account.messagingProfileId },
  });
  await telnyxRequest(account.apiKey, `/phone_numbers/${encodeURIComponent(numberId)}`, {
    method: 'PATCH',
    body: { connection_id: account.callControlAppId },
  });
}

/** Unroute a number Kortix did not buy: it stays in its account, with no profile and no app. */
export async function detachTelnyxNumber(account: Pick<TelnyxAccount, 'apiKey'>, numberId: string): Promise<void> {
  // An empty string clears the profile: Telnyx answers 200 to `null` and keeps it (measured 2026-12-03), so the
  // number's texts went on reaching Kortix after it was removed.
  await telnyxRequest(account.apiKey, `/phone_numbers/${encodeURIComponent(numberId)}/messaging`, {
    method: 'PATCH',
    body: { messaging_profile_id: '' },
  }).catch(() => undefined);
  await telnyxRequest(account.apiKey, `/phone_numbers/${encodeURIComponent(numberId)}`, { method: 'PATCH', body: { connection_id: null } }).catch(() => undefined);
}

/** Release the number back to Telnyx. A number already gone is not an error. */
export async function releaseTelnyxNumber(account: Pick<TelnyxAccount, 'apiKey'>, id: string): Promise<void> {
  // Telnyx refuses a release (400) in a number's first seconds after purchase, and accepts it a little later
  // (measured 2026-12-03): retry a refusal for about 20 s before giving up.
  for (const wait of [0, 3_000, 6_000, 10_000]) {
    if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
    try {
      await telnyxRequest(account.apiKey, `/phone_numbers/${encodeURIComponent(id)}`, { method: 'DELETE' });
      return;
    } catch (err) {
      if (err instanceof TelnyxApiError && err.status === 404) return;
      if (!(err instanceof TelnyxApiError) || err.status !== 400 || wait === 10_000) throw err;
    }
  }
}

/**
 * Attach a number to a 10DLC campaign, so US carriers deliver its texts.
 * A number is attached once; attaching it again is not an error.
 */
export async function assignTelnyxNumberToCampaign(account: Pick<TelnyxAccount, 'apiKey'>, phoneNumber: string, campaignId: string): Promise<void> {
  try {
    await telnyxRequest(account.apiKey, '/10dlc/phone_number_campaigns', { method: 'POST', body: { phoneNumber, campaignId } });
  } catch (err) {
    if (err instanceof TelnyxApiError && err.status === 409) return;
    throw err;
  }
}

// ── Messages ───────────────────────────────────────────────────────────────

export interface TelnyxCost {
  amount: number;
  currency: string;
}

export interface TelnyxMessage {
  id: string;
  direction: 'inbound' | 'outbound';
  type: string;
  from: string;
  to: string[];
  text: string;
  media: Array<{ url: string; content_type: string | null; size: number | null }>;
  status: string | null;
  parts: number | null;
  cost: TelnyxCost | null;
  errors: string[];
  /** Telnyx's error codes, e.g. `40010`: the number is not on an approved 10DLC campaign. */
  errorCodes: string[];
  sent_at: string | null;
  received_at: string | null;
}

/** A Telnyx message object (REST or webhook payload) in Kortix's shape. */
export function telnyxMessage(m: any): TelnyxMessage {
  const to = Array.isArray(m?.to) ? m.to.map((t: any) => (typeof t === 'string' ? t : t?.phone_number)).filter(Boolean) : [];
  const amount = m?.cost?.amount;
  return {
    id: String(m?.id ?? ''),
    direction: m?.direction === 'inbound' ? 'inbound' : 'outbound',
    type: String(m?.type ?? 'SMS'),
    from: typeof m?.from === 'string' ? m.from : String(m?.from?.phone_number ?? ''),
    to,
    text: typeof m?.text === 'string' ? m.text : '',
    media: (Array.isArray(m?.media) ? m.media : []).map((x: any) => ({
      url: String(x?.url ?? ''),
      content_type: typeof x?.content_type === 'string' ? x.content_type : null,
      size: typeof x?.size === 'number' ? x.size : null,
    })),
    status: Array.isArray(m?.to) && typeof m.to[0]?.status === 'string' ? m.to[0].status : null,
    parts: typeof m?.parts === 'number' ? m.parts : null,
    cost: amount != null && amount !== '' ? { amount: Number(amount), currency: String(m.cost.currency ?? 'USD') } : null,
    errors: (Array.isArray(m?.errors) ? m.errors : []).map((e: any) => [e?.title, e?.detail].filter(Boolean).join(': ')),
    errorCodes: (Array.isArray(m?.errors) ? m.errors : []).map((e: any) => String(e?.code ?? '')).filter(Boolean),
    sent_at: typeof m?.sent_at === 'string' ? m.sent_at : null,
    received_at: typeof m?.received_at === 'string' ? m.received_at : null,
  };
}

export async function sendTelnyxMessage(account: Pick<TelnyxAccount, 'apiKey'>, input: {
  from: string;
  to: string;
  text?: string;
  mediaUrls?: string[];
}): Promise<TelnyxMessage> {
  const r = await telnyxRequest<{ data: unknown }>(account.apiKey, '/messages', {
    method: 'POST',
    body: {
      from: input.from,
      to: input.to,
      ...(input.text ? { text: input.text } : {}),
      ...(input.mediaUrls?.length ? { media_urls: input.mediaUrls, type: 'MMS' } : {}),
      ...(phoneWebhookUrl() ? { webhook_url: phoneWebhookUrl() } : {}),
    },
  });
  return telnyxMessage(r.data);
}

export async function getTelnyxMessage(account: Pick<TelnyxAccount, 'apiKey'>, id: string): Promise<TelnyxMessage> {
  const r = await telnyxRequest<{ data: unknown }>(account.apiKey, `/messages/${encodeURIComponent(id)}`);
  return telnyxMessage(r.data);
}

// ── Calls (Call Control) ───────────────────────────────────────────────────

export interface TelnyxCallLeg {
  call_control_id: string;
  call_leg_id: string;
  call_session_id: string;
}

/** The media stream Telnyx opens to `url`: both directions, L16 at 16 kHz. */
export function telnyxStreamParams(url: string) {
  return {
    stream_url: url,
    // Both tracks, each media event marked `inbound` (the caller) or `outbound`; media.ts keeps the caller's.
    // Verified live on 2026-12-02 and 2026-12-03 (an agent call that heard and answered the caller).
    stream_track: 'both_tracks',
    stream_bidirectional_mode: 'rtp',
    stream_bidirectional_codec: 'L16',
    stream_bidirectional_sampling_rate: 16000,
    stream_codec: 'L16',
  };
}

/** The longest call Kortix places: a call that is never hung up cannot run up a bill forever. */
const MAX_CALL_SECS = 2 * 60 * 60;

export async function dialTelnyx(account: TelnyxAccount, input: {
  from: string;
  to: string;
  /** Opaque state Telnyx returns on every event of the call (base64). */
  clientState: string;
  streamUrl?: string;
  /** Answering-machine detection: tell a person from voicemail. */
  detectMachine?: boolean;
  timeoutSecs?: number;
}): Promise<TelnyxCallLeg> {
  const r = await telnyxRequest<{ data: TelnyxCallLeg }>(account.apiKey, '/calls', {
    method: 'POST',
    body: {
      connection_id: account.callControlAppId,
      from: input.from,
      to: input.to,
      client_state: input.clientState,
      timeout_secs: input.timeoutSecs ?? 30,
      time_limit_secs: MAX_CALL_SECS,
      ...(phoneWebhookUrl() ? { webhook_url: phoneWebhookUrl(), webhook_url_method: 'POST' } : {}),
      ...(input.detectMachine ? { answering_machine_detection: 'detect' } : {}),
      ...(input.streamUrl ? telnyxStreamParams(input.streamUrl) : {}),
    },
  });
  return r.data;
}

/** One Call Control command on a live call leg (`answer`, `hangup`, `send_dtmf`, …). */
export async function telnyxCallAction(
  account: Pick<TelnyxAccount, 'apiKey'>,
  callControlId: string,
  action: string,
  body: Record<string, unknown> = {},
): Promise<void> {
  await telnyxRequest(account.apiKey, `/calls/${encodeURIComponent(callControlId)}/actions/${action}`, { method: 'POST', body });
}

/** A short-lived URL of a call recording's audio. */
export async function getTelnyxRecording(
  account: Pick<TelnyxAccount, 'apiKey'>,
  id: string,
): Promise<{ id: string; url: string | null; duration_ms: number | null; status: string }> {
  const r = await telnyxRequest<{ data: any }>(account.apiKey, `/recordings/${encodeURIComponent(id)}`);
  return {
    id: r.data.id,
    url: r.data.download_urls?.mp3 ?? r.data.download_urls?.wav ?? null,
    duration_ms: typeof r.data.duration_millis === 'number' ? r.data.duration_millis : null,
    status: String(r.data.status ?? ''),
  };
}

// ── Detail records: what Telnyx billed ─────────────────────────────────────

/** The record types phone usage is billed under. */
export const TELNYX_BILLED_RECORD_TYPES = ['messaging', 'call-control', 'media-streaming', 'speech-to-text', 'recording'] as const;
export type TelnyxBilledRecordType = (typeof TELNYX_BILLED_RECORD_TYPES)[number];

export interface TelnyxDetailRecord {
  id: string;
  recordType: TelnyxBilledRecordType;
  /** USD, the most precise figure Telnyx gives (`cost5d` before `cost`). */
  cost: number;
  occurredAt: string;
  /** What ties the record to one of our rows. */
  messageId: string | null;
  callLegId: string | null;
  callSessionId: string | null;
  callControlId: string | null;
}

function detailRecord(recordType: TelnyxBilledRecordType, r: Record<string, any>): TelnyxDetailRecord {
  const cost = Number(r.cost5d ?? r.cost ?? 0);
  return {
    id: String(r.id),
    recordType,
    cost: Number.isFinite(cost) ? cost : 0,
    occurredAt: String(r.finished_at ?? r.end_time ?? r.completed_at ?? r.updated_at ?? r.created_at ?? new Date().toISOString()),
    messageId: recordType === 'messaging' ? String(r.id) : null,
    callLegId: typeof r.call_leg_id === 'string' ? r.call_leg_id : typeof r.telnyx_leg_id === 'string' ? r.telnyx_leg_id : recordType === 'call-control' || recordType === 'recording' ? String(r.id) : null,
    callSessionId: typeof r.call_session_id === 'string' ? r.call_session_id : typeof r.telnyx_session_id === 'string' ? r.telnyx_session_id : null,
    callControlId: typeof r.call_control_id === 'string' ? r.call_control_id : null,
  };
}

/** One record type's records of the last two UTC days on Kortix's account, every page. */
export async function listTelnyxDetailRecords(recordType: TelnyxBilledRecordType): Promise<TelnyxDetailRecord[]> {
  const account = managedTelnyxAccount();
  if (!account) return [];
  const out: TelnyxDetailRecord[] = [];
  for (const range of ['yesterday', 'today']) {
    for (let page = 1; page <= 200; page++) {
      const r = await telnyxRequest<{ data: Array<Record<string, any>>; meta?: { total_pages?: number } }>(account.apiKey, '/detail_records', {
        query: { 'filter[record_type]': recordType, 'filter[date_range]': range, 'page[number]': page, 'page[size]': 50 },
      });
      for (const row of r.data ?? []) out.push(detailRecord(recordType, row));
      if (!r.meta?.total_pages || page >= r.meta.total_pages) break;
    }
  }
  return out;
}

// ── Provisioning: the profile and app Kortix uses in an account ────────────

/**
 * Find or make, in the account of `apiKey`, the messaging profile, outbound
 * voice profile and Call Control app named `name`, pointed at `webhookUrl`,
 * and read the account's webhook key. Idempotent: a second run finds what the
 * first made and only corrects a webhook URL that moved. Serves a workspace
 * that brings its own key and a self-hosted server configured with a key only.
 */
export async function provisionTelnyxAccount(apiKey: string, name: string, webhookUrl: string): Promise<TelnyxAccount> {
  const named = <T extends { name?: string; application_name?: string }>(rows: T[]) =>
    rows.find((r) => (r.name ?? r.application_name) === name) ?? null;

  const profiles = await telnyxRequest<{ data: Array<{ id: string; name: string; webhook_url: string | null }> }>(apiKey, '/messaging_profiles', {
    query: { 'page[size]': 250 },
  });
  let profile = named(profiles.data ?? []);
  if (!profile) {
    profile = (
      await telnyxRequest<{ data: { id: string; name: string; webhook_url: string | null } }>(apiKey, '/messaging_profiles', {
        method: 'POST',
        body: { name, enabled: true, webhook_url: webhookUrl, webhook_api_version: '2', whitelisted_destinations: ['US', 'CA'] },
      })
    ).data;
  } else if (profile.webhook_url !== webhookUrl) {
    await telnyxRequest(apiKey, `/messaging_profiles/${encodeURIComponent(profile.id)}`, { method: 'PATCH', body: { webhook_url: webhookUrl } });
  }

  const voiceProfiles = await telnyxRequest<{ data: Array<{ id: string; name: string }> }>(apiKey, '/outbound_voice_profiles', { query: { 'page[size]': 250 } });
  let voice = named(voiceProfiles.data ?? []);
  if (!voice) {
    voice = (
      await telnyxRequest<{ data: { id: string; name: string } }>(apiKey, '/outbound_voice_profiles', {
        method: 'POST',
        body: { name, traffic_type: 'conversational', service_plan: 'global', whitelisted_destinations: ['US', 'CA'] },
      })
    ).data;
  }

  const apps = await telnyxRequest<{
    data: Array<{ id: string; application_name: string; webhook_event_url: string | null; call_cost_in_webhooks?: boolean }>;
  }>(apiKey, '/call_control_applications', { query: { 'page[size]': 250 } });
  let app = named(apps.data ?? []);
  // `call_cost_in_webhooks`: each call reports its cost, shown on the call's row.
  if (!app) {
    app = (
      await telnyxRequest<{ data: { id: string; application_name: string; webhook_event_url: string | null } }>(apiKey, '/call_control_applications', {
        method: 'POST',
        body: {
          application_name: name,
          webhook_event_url: webhookUrl,
          webhook_api_version: '2',
          webhook_timeout_secs: 10,
          anchorsite_override: 'Latency',
          call_cost_in_webhooks: true,
          outbound: { outbound_voice_profile_id: voice.id },
        },
      })
    ).data;
  } else if (app.webhook_event_url !== webhookUrl || app.call_cost_in_webhooks !== true) {
    await telnyxRequest(apiKey, `/call_control_applications/${encodeURIComponent(app.id)}`, {
      method: 'PATCH',
      body: { webhook_event_url: webhookUrl, call_cost_in_webhooks: true },
    });
  }

  const key = await telnyxRequest<{ data: { public: string } }>(apiKey, '/public_key');
  return { apiKey, messagingProfileId: profile.id, callControlAppId: app.id, publicKey: key.data.public ?? null };
}

/**
 * At boot: point this server's account at `<origin>/v1/webhooks/phone/telnyx`.
 * With profile ids in the environment (Kortix's deployments), only their
 * webhook URLs are corrected: a local tunnel moves on every start, a deployed
 * one never does. With a key only (self-host), the server finds or makes its
 * own profile and app (`kortix-<host>`) and reads the webhook key.
 */
export async function ensureManagedTelnyxAccount(origin: string): Promise<string[]> {
  const apiKey = config.TELNYX_API_KEY;
  if (!apiKey) return [];
  const url = `${origin.replace(/\/+$/, '')}/v1/webhooks/phone/telnyx`;
  if (!config.TELNYX_MESSAGING_PROFILE_ID || !config.TELNYX_CALL_CONTROL_APP_ID) {
    const host = new URL(origin).hostname.replace(/[^a-z0-9.-]/gi, '').slice(0, 60) || 'self-host';
    const account = await provisionTelnyxAccount(apiKey, `kortix-${host}`, url);
    provisionedManaged = { messagingProfileId: account.messagingProfileId, callControlAppId: account.callControlAppId, publicKey: account.publicKey };
    return ['provisioned'];
  }
  const changed = await pointTelnyxWebhooks(
    { apiKey, messagingProfileId: config.TELNYX_MESSAGING_PROFILE_ID, callControlAppId: config.TELNYX_CALL_CONTROL_APP_ID },
    url,
  );
  if (!config.TELNYX_PUBLIC_KEY) {
    const key = await telnyxRequest<{ data: { public: string } }>(apiKey, '/public_key');
    provisionedManaged = { messagingProfileId: config.TELNYX_MESSAGING_PROFILE_ID, callControlAppId: config.TELNYX_CALL_CONTROL_APP_ID, publicKey: key.data.public };
  }
  return changed;
}

/**
 * Point an account's messaging profile and Call Control app at `url`, with
 * call costs in the call events. Telnyx sends an inbound text or call only
 * to the URL set there, so a stale one loses them with no error anywhere.
 * Returns what changed.
 */
export async function pointTelnyxWebhooks(
  account: Pick<TelnyxAccount, 'apiKey' | 'messagingProfileId' | 'callControlAppId'>,
  url: string,
): Promise<string[]> {
  const { apiKey } = account;
  const changed: string[] = [];
  const profilePath = `/messaging_profiles/${encodeURIComponent(account.messagingProfileId)}`;
  const profile = await telnyxRequest<{ data: { webhook_url: string | null } }>(apiKey, profilePath);
  if (profile.data.webhook_url !== url) {
    await telnyxRequest(apiKey, profilePath, { method: 'PATCH', body: { webhook_url: url } });
    changed.push('messaging_profile');
  }
  const appPath = `/call_control_applications/${encodeURIComponent(account.callControlAppId)}`;
  const app = await telnyxRequest<{ data: { webhook_event_url: string | null; call_cost_in_webhooks?: boolean } }>(apiKey, appPath);
  if (app.data.webhook_event_url !== url || app.data.call_cost_in_webhooks !== true) {
    await telnyxRequest(apiKey, appPath, { method: 'PATCH', body: { webhook_event_url: url, call_cost_in_webhooks: true } });
    changed.push('call_control_application');
  }
  return changed;
}

/** Whether `apiKey` opens a Telnyx account: a workspace's key is checked before anything is set up with it. */
export async function telnyxKeyWorks(apiKey: string): Promise<boolean> {
  try {
    await telnyxRequest(apiKey, '/balance');
    return true;
  } catch (err) {
    if (err instanceof TelnyxApiError && (err.status === 401 || err.status === 403)) return false;
    throw err;
  }
}

// ── Webhook signature ──────────────────────────────────────────────────────

/** Telnyx's signature with `keyB64`, by default Kortix's own account's key. */
export function telnyxSignatureValid(
  rawBody: string,
  signature: string,
  timestamp: string,
  keyB64: string | null | undefined = managedTelnyxAccount()?.publicKey,
  nowMs: number = Date.now(),
): boolean {
  return ed25519SignatureValid(rawBody, signature, timestamp, keyB64, nowMs);
}
