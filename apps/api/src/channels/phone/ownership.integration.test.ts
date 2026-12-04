// One workspace never acts on another workspace's number, and one number's
// agent never acts on another number's calls, against a real PostgreSQL.
// Every entry point is covered: the Telnyx webhook (each event counts only when
// the account holding its number signed it, and the call's row, not its
// unsigned client_state, says whose call it is), the call audio stream, the
// agent's actions, and the workspace's `phone_channel` flag on all three.
// Telnyx is faked with generated Ed25519 keys; no test reaches the carrier.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { generateKeyPairSync, sign } from 'node:crypto';
import { chatChannelBindings, chatInstalls, connectorConnections, connectors, phoneCalls, phoneMessages, projects } from '@kortix/db';
import { and, eq } from 'drizzle-orm';

const confirmed = Boolean(
  process.env.TEST_DATABASE_URL &&
    process.env.KORTIX_TEST_DB_CONFIRM === 'I_UNDERSTAND_THIS_DELETES_TEST_DATA' &&
    process.env.INTERNAL_KORTIX_ENV !== 'prod',
);
const withDb = confirmed ? describe : describe.skip;

function keyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(12).toString('base64');
  return { raw, sign: (ts: string, body: string) => sign(null, Buffer.from(`${ts}|${body}`), privateKey).toString('base64') };
}
const kortixKey = keyPair();
const ownKey = keyPair();

Object.assign(process.env, {
  KORTIX_URL: 'http://127.0.0.1:1',
  TELNYX_API_URL: 'http://127.0.0.1:1',
  TELNYX_API_KEY: 'KEY_phone_ownership_test',
  TELNYX_MESSAGING_PROFILE_ID: 'mp-kortix',
  TELNYX_CALL_CONTROL_APP_ID: 'cc-kortix',
  TELNYX_PUBLIC_KEY: kortixKey.raw,
});

const { db } = await import('../../shared/db');
const fixtures = await import('../../__tests__/helpers/integration-fixtures');
const { insertPhoneNumberAccount, reservePhoneNumber } = await import('./numbers');
const { phoneWebhookApp, registerPhoneWebhookRoutes } = await import('./routes');
const { encodeClientState } = await import('./calls');
const { phoneMediaWsHandlers } = await import('./media');
const { dispatchPhoneAction, mintPhoneActionToken } = await import('./actions');
registerPhoneWebhookRoutes();

const PHONE_ON = { experimental: { phone_channel: true } };
const KORTIX_NUMBER = '+14155550140';
const SECOND_NUMBER = '+14155550141';
const OWN_NUMBER = '+14155550150';
const CALLER = '+14155550199';
const seeded: Array<{ account_id: string; project_id: string }> = [];

interface Number_ {
  projectId: string;
  connectionId: string;
}
let kortix: Number_;
let second: Number_;
let own: Number_;
let kortixCall: { callId: string; callControlId: string };
let secondCall: { callId: string; callControlId: string };
const SENT_ID = `msg-${crypto.randomUUID()}`;

async function seedWorkspace(): Promise<{ projectId: string; accountId: string; connectorId: string }> {
  const project = await fixtures.seedProject(`phone-own-${crypto.randomUUID().slice(0, 6)}`, { metadata: PHONE_ON });
  seeded.push(project);
  const [connector] = await db
    .insert(connectors)
    .values({ accountId: project.account_id, projectId: project.project_id, slug: 'kortix_phone', name: 'Phone', providerType: 'channel', config: { platform: 'phone' } })
    .returning({ connectorId: connectors.connectorId });
  return { projectId: project.project_id, accountId: project.account_id, connectorId: connector!.connectorId };
}

async function addNumber(
  ws: { projectId: string; accountId: string; connectorId: string },
  phoneNumber: string,
  ownAccount: Parameters<typeof insertPhoneNumberAccount>[0]['ownAccount'],
): Promise<Number_> {
  await reservePhoneNumber({ projectId: ws.projectId, phoneNumber, agentName: null });
  const account = await insertPhoneNumberAccount({
    accountId: ws.accountId,
    projectId: ws.projectId,
    connectorId: ws.connectorId,
    ownerType: 'project',
    ownerId: null,
    label: phoneNumber,
    phoneNumber,
    numberId: `num-${phoneNumber}`,
    country: 'US',
    numberType: 'local',
    agentName: null,
    ownAccount,
    createdByKortix: ownAccount === null,
    createdBy: null,
  });
  return { projectId: ws.projectId, connectionId: account.connectionId };
}

async function addCall(n: Number_, number: string, recordingIds: string[] = []) {
  const callControlId = `v3:cc-${crypto.randomUUID()}`;
  const recordings = recordingIds.map((id) => ({ id, duration_ms: null, at: new Date().toISOString() }));
  const [row] = await db
    .insert(phoneCalls)
    .values({ projectId: n.projectId, connectionId: n.connectionId, number, counterpart: CALLER, direction: 'inbound', mode: 'plain', status: 'answered', callControlId, recordings })
    .returning({ callId: phoneCalls.callId });
  return { callId: row!.callId, callControlId };
}

async function setPhoneChannel(projectId: string, on: boolean) {
  await db.update(projects).set({ metadata: { experimental: { phone_channel: on } } }).where(eq(projects.projectId, projectId));
}

/** POST an event to the webhook, signed with `key`. */
async function deliver(key: ReturnType<typeof keyPair>, eventType: string, payload: Record<string, unknown>) {
  const body = JSON.stringify({ data: { event_type: eventType, occurred_at: new Date().toISOString(), payload } });
  const ts = String(Math.floor(Date.now() / 1000));
  const res = await phoneWebhookApp.request('/telnyx', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'telnyx-timestamp': ts, 'telnyx-signature-ed25519': key.sign(ts, body) },
    body,
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

const text = (from: string, to: string, id = `msg-${crypto.randomUUID()}`) => ({ id, from: { phone_number: from }, to: [{ phone_number: to }], text: 'hi', direction: 'inbound' });

/** Run an agent action as a session that holds `n`'s number, the way the connector gateway does. */
async function act(n: Number_, method: string, path: string, body?: Record<string, unknown>) {
  const token = mintPhoneActionToken({ p: n.projectId, c: n.connectionId, s: null });
  const res = await dispatchPhoneAction(
    new Request(`https://phone.kortix.internal/${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    }),
  );
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

/** Open a media stream with `n`'s token for call `cc`: the close code, or null when it stayed open. */
async function streamCloseCode(n: Number_, cc: string): Promise<number | null> {
  const closed: number[] = [];
  const ws = {
    data: { type: 'phone-media' as const, state: { p: n.projectId, c: n.connectionId, m: 'plain' as const } },
    send: () => undefined,
    close: (code?: number) => void closed.push(code ?? 0),
  };
  phoneMediaWsHandlers.message(ws as never, JSON.stringify({ event: 'start', start: { call_control_id: cc } }));
  for (let i = 0; i < 50 && !closed.length; i++) await new Promise((r) => setTimeout(r, 20));
  return closed[0] ?? null;
}

async function callState(cc: string) {
  const [row] = await db.select({ status: phoneCalls.status, transcript: phoneCalls.transcript }).from(phoneCalls).where(eq(phoneCalls.callControlId, cc));
  return row!;
}

beforeAll(async () => {
  if (!confirmed) return;
  const a = await seedWorkspace();
  kortix = await addNumber(a, KORTIX_NUMBER, null);
  second = await addNumber(a, SECOND_NUMBER, null);
  const b = await seedWorkspace();
  own = await addNumber(b, OWN_NUMBER, { apiKey: 'KEY_own', messagingProfileId: 'mp-own', callControlAppId: 'cc-own', publicKey: ownKey.raw });
  kortixCall = await addCall(kortix, KORTIX_NUMBER);
  secondCall = await addCall(second, SECOND_NUMBER, ['rec-second']);
  await db.insert(phoneMessages).values({
    projectId: kortix.projectId,
    connectionId: kortix.connectionId,
    number: KORTIX_NUMBER,
    counterpart: CALLER,
    direction: 'outbound',
    providerMessageId: SENT_ID,
    status: 'sent',
  });
});

afterAll(async () => {
  if (!confirmed) return;
  for (const { project_id } of seeded) {
    await db.delete(phoneCalls).where(eq(phoneCalls.projectId, project_id));
    await db.delete(phoneMessages).where(eq(phoneMessages.projectId, project_id));
    await db.delete(chatChannelBindings).where(and(eq(chatChannelBindings.platform, 'phone'), eq(chatChannelBindings.projectId, project_id)));
    await db.delete(chatInstalls).where(and(eq(chatInstalls.platform, 'phone'), eq(chatInstalls.projectId, project_id)));
    await db.delete(connectorConnections).where(eq(connectorConnections.projectId, project_id));
    await db.delete(connectors).where(eq(connectors.projectId, project_id));
  }
  await fixtures.removeSeeded(seeded);
});

withDb('webhook: an event counts only when the account holding its number signed it', () => {
  test("a text to a Kortix number needs Kortix's key, even when it claims to come from the forger's own number", async () => {
    expect((await deliver(ownKey, 'message.received', text(OWN_NUMBER, KORTIX_NUMBER))).status).toBe(401);
    expect(await deliver(kortixKey, 'message.received', text(CALLER, KORTIX_NUMBER))).toEqual({ status: 200, body: { ok: true } });
  });

  test("a text to a number of a workspace's own Telnyx account needs that account's key", async () => {
    expect((await deliver(kortixKey, 'message.received', text(CALLER, OWN_NUMBER))).status).toBe(401);
    expect(await deliver(ownKey, 'message.received', text(CALLER, OWN_NUMBER))).toEqual({ status: 200, body: { ok: true } });
  });

  test("an event about another workspace's call is refused, with that call's client_state or none", async () => {
    const state = encodeClientState({ p: kortix.projectId, c: kortix.connectionId, m: 'plain' });
    const cc = kortixCall.callControlId;
    expect((await deliver(ownKey, 'call.hangup', { call_control_id: cc, client_state: state, from: OWN_NUMBER })).status).toBe(401);
    expect((await deliver(ownKey, 'call.hangup', { call_control_id: cc, from: OWN_NUMBER })).status).toBe(401);
    expect((await deliver(ownKey, 'call.initiated', { direction: 'incoming', to: KORTIX_NUMBER, from: OWN_NUMBER, call_control_id: 'v3:x' })).status).toBe(401);
    expect((await callState(cc)).status).toBe('answered');
  });

  test("a client_state naming the forger's own number does not make another workspace's call its own", async () => {
    const forged = encodeClientState({ p: own.projectId, c: own.connectionId, m: 'voicemail' });
    const cc = kortixCall.callControlId;
    const hangup = await deliver(ownKey, 'call.hangup', { call_control_id: cc, client_state: forged });
    const words = await deliver(ownKey, 'call.recording.transcription.saved', { call_control_id: cc, client_state: forged, transcription_text: 'forged' });
    expect([hangup, words]).toEqual([
      { status: 200, body: { ok: true, ignored: true } },
      { status: 200, body: { ok: true, ignored: true } },
    ]);
    expect(await callState(cc)).toEqual({ status: 'answered', transcript: [] });
  });

  test("a delivery report from the forger's number does not touch another number's text", async () => {
    await deliver(ownKey, 'message.finalized', { id: SENT_ID, from: { phone_number: OWN_NUMBER }, to: [{ phone_number: CALLER, status: 'delivery_failed' }] });
    const [row] = await db.select({ status: phoneMessages.status }).from(phoneMessages).where(eq(phoneMessages.providerMessageId, SENT_ID));
    expect(row!.status).toBe('sent');
  });
});

withDb("call audio: a stream joins only a live call of its token's number", () => {
  test("a token of one workspace cannot join another workspace's call", async () => {
    expect(await streamCloseCode(own, kortixCall.callControlId)).toBe(1008);
  });

  test("a token of one number cannot join the same workspace's other number's call", async () => {
    expect(await streamCloseCode(kortix, secondCall.callControlId)).toBe(1008);
  });
});

withDb("agent actions: everything is about the session's one number", () => {
  test("another number's calls and recordings do not exist for this number's agent", async () => {
    expect((await act(kortix, 'GET', `calls/${secondCall.callId}`)).status).toBe(404);
    expect((await act(kortix, 'POST', `calls/${secondCall.callId}/hangup`)).status).toBe(404);
    expect((await act(kortix, 'GET', 'recordings/rec-second')).status).toBe(404);
    // Its own number's recording is found (fetching it from Telnyx then fails: no carrier here).
    expect((await act(second, 'GET', 'recordings/rec-second')).status).not.toBe(404);
  });

  test('bridging pulls in only another call of the same number', async () => {
    const res = await act(kortix, 'POST', `calls/${kortixCall.callId}/bridge`, { other_call_id: secondCall.callId });
    expect(res).toEqual({ status: 404, body: { error: '`other_call_id` is not another live call of this number' } });
  });

  test("the workspace's other numbers are not listed to an agent", async () => {
    expect((await act(kortix, 'GET', 'numbers')).status).toBe(404);
    expect((await act(kortix, 'GET', 'number')).body.phone_number).toBe(KORTIX_NUMBER);
  });

  test('a "replies only" number transfers a call only to someone who reached it first', async () => {
    const res = await act(kortix, 'POST', `calls/${kortixCall.callId}/transfer`, { to: '+14155550123' });
    expect(res.status).toBe(422);
    expect(String(res.body.error)).toContain('only answers people who reached it first');
  });

  test('a pay-per-call number is never texted, called or transferred to', async () => {
    for (const [method, path, body] of [
      ['POST', 'messages', { to: '+19005550123', text: 'hi' }],
      ['POST', 'calls', { to: '+19005550123', mode: 'plain' }],
      ['POST', `calls/${kortixCall.callId}/transfer`, { to: '+19005550123' }],
    ] as const) {
      const res = await act(kortix, method, path, body);
      expect([res.status, String(res.body.error)]).toEqual([422, expect.stringContaining('pay-per-call')]);
    }
  });

  test('a number sends at most 60 texts an hour', async () => {
    await db.insert(phoneMessages).values(
      Array.from({ length: 60 }, () => ({
        projectId: second.projectId,
        connectionId: second.connectionId,
        number: SECOND_NUMBER,
        counterpart: CALLER,
        direction: 'outbound' as const,
        providerMessageId: `msg-${crypto.randomUUID()}`,
        status: 'delivered',
      })),
    );
    const res = await act(second, 'POST', 'messages', { to: CALLER, text: 'one more' });
    expect([res.status, String(res.body.error)]).toEqual([429, expect.stringContaining('60 texts in the last hour')]);
  });

  test('a token the connector gateway did not sign reaches nothing', async () => {
    const res = await dispatchPhoneAction(new Request('https://phone.kortix.internal/number', { headers: { authorization: 'Bearer forged' } }));
    expect(res.status).toBe(401);
  });
});

withDb('the phone_channel flag off: every entry point stops', () => {
  test("a number's call voice saves field by field, shows to its agent, and a per-call voice is refused off agent calls", async () => {
    const { loadPhoneNumberAccount, updatePhoneNumberAccount } = await import('./numbers');
    const { parsePhoneCallVoice } = await import('./voice');
    const patch = (raw: unknown) => {
      const parsed = parsePhoneCallVoice(raw);
      if ('error' in parsed) throw new Error(parsed.error);
      return parsed.voice;
    };
    const account = (await loadPhoneNumberAccount(second.projectId, second.connectionId))!;
    await updatePhoneNumberAccount(account, { voice: patch({ language: 'de', voice: 'Ashley', name: 'Ava', greeting: 'Danke für Ihren Anruf.' }) });
    const changed = await updatePhoneNumberAccount((await loadPhoneNumberAccount(second.projectId, second.connectionId))!, { voice: patch({ greeting: null, style: 'Kurz.' }) });
    expect(changed?.voice).toEqual({ language: 'de', voice: 'Ashley', name: 'Ava', style: 'Kurz.' });
    expect((await act(second, 'GET', 'number')).body.voice).toEqual({ language: 'de', voice: 'Ashley', name: 'Ava', style: 'Kurz.' });
    const refused = await act(second, 'POST', 'calls', { to: CALLER, mode: 'plain', voice: { voice: 'Dennis' } });
    expect(refused.status).toBe(400);
    const cleared = await updatePhoneNumberAccount(changed!, { voice: null });
    expect(cleared?.voice).toBeNull();
  });

  test('texts are ignored, actions answer 403, streams are refused; on again, actions work', async () => {
    await setPhoneChannel(kortix.projectId, false);
    try {
      const id = `msg-${crypto.randomUUID()}`;
      expect(await deliver(kortixKey, 'message.received', text(CALLER, KORTIX_NUMBER, id))).toEqual({ status: 200, body: { ok: true, ignored: true } });
      expect(await db.select().from(phoneMessages).where(eq(phoneMessages.providerMessageId, id))).toEqual([]);
      expect(await act(kortix, 'GET', 'number')).toEqual({ status: 403, body: expect.objectContaining({ code: 'feature_disabled', feature: 'phone_channel' }) });
      expect(await streamCloseCode(kortix, kortixCall.callControlId)).toBe(1008);
    } finally {
      await setPhoneChannel(kortix.projectId, true);
    }
    expect((await act(kortix, 'GET', 'number')).status).toBe(200);
  });
});
