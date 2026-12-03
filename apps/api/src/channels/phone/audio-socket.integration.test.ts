// A socket-mode call hands its live audio to whoever connects to its
// audio_url, against a real PostgreSQL and real WebSockets. The audio_url
// admits only its own call, of its own number, while the call lives and the
// workspace's phone channel is on. Audio flows both ways in the stream format,
// one client at a time, a client may reconnect, and a client that lands on
// another API replica than Telnyx's stream is proxied to the replica that holds
// it (a second process here). Telnyx is a fake HTTP server; no test reaches the
// carrier.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { resolve } from 'node:path';
import { connectorConnections, connectors, phoneCalls, phoneMessages, projects } from '@kortix/db';
import { eq } from 'drizzle-orm';

const confirmed = Boolean(
  process.env.TEST_DATABASE_URL &&
    process.env.KORTIX_TEST_DB_CONFIRM === 'I_UNDERSTAND_THIS_DELETES_TEST_DATA' &&
    process.env.INTERNAL_KORTIX_ENV !== 'prod',
);
const withDb = confirmed ? describe : describe.skip;

/** The fake carrier: every request it got, and a new call leg for each dial. */
const carrier: Array<{ path: string; body: Record<string, unknown> }> = [];
const fakeTelnyx = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(req) {
    const path = new URL(req.url).pathname;
    const body = ((await req.json().catch(() => ({}))) ?? {}) as Record<string, unknown>;
    carrier.push({ path, body });
    if (path === '/v2/calls') return Response.json({ data: { call_control_id: `v3:cc-${crypto.randomUUID()}`, call_session_id: 'cs', call_leg_id: 'cl' } });
    return Response.json({ data: {} });
  },
});

Object.assign(process.env, {
  KORTIX_URL: 'https://api.example.test',
  TELNYX_API_URL: `http://127.0.0.1:${fakeTelnyx.port}/v2`,
  TELNYX_API_KEY: 'KEY_phone_audio_test',
  TELNYX_MESSAGING_PROFILE_ID: 'mp-kortix',
  TELNYX_CALL_CONTROL_APP_ID: 'cc-kortix',
});

const { db } = await import('../../shared/db');
const fixtures = await import('../../__tests__/helpers/integration-fixtures');
const { insertPhoneNumberAccount, reservePhoneNumber } = await import('./numbers');
const { phoneAudioUrl } = await import('./calls');
const { isPhoneAudioPath, phoneAudioWsHandlers, phoneMediaWsHandlers, upgradePhoneAudioWs } = await import('./media');
const { dispatchPhoneAction, mintPhoneActionToken } = await import('./actions');

const NUMBER = '+14155550160';
const CALLER = '+14155550198';
const seeded: Array<{ account_id: string; project_id: string }> = [];
let owner: { projectId: string; connectionId: string };

/** Replica A: the test process's API, serving only the audio route. */
const replicaA = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  fetch(req, server) {
    const url = new URL(req.url);
    return isPhoneAudioPath(url.pathname) ? upgradePhoneAudioWs(req, url, server as never) : new Response('not found', { status: 404 });
  },
  websocket: {
    open: (ws) => phoneAudioWsHandlers.open(ws as never),
    message: (ws, message) => phoneAudioWsHandlers.message(ws as never, message as string | Buffer),
    close: (ws) => phoneAudioWsHandlers.close(ws as never),
  },
});

async function addSocketCall(status = 'answered') {
  const callControlId = `v3:cc-${crypto.randomUUID()}`;
  const [row] = await db
    .insert(phoneCalls)
    .values({ projectId: owner.projectId, connectionId: owner.connectionId, number: NUMBER, counterpart: CALLER, direction: 'inbound', mode: 'socket', status, callControlId })
    .returning();
  return row!;
}

/** The URL path and token of a call's audio_url, on replica A. */
function onReplicaA(audioUrl: string): string {
  const url = new URL(audioUrl);
  return `ws://127.0.0.1:${replicaA.port}${url.pathname}${url.search}`;
}

/** What `upgradePhoneAudioWs` answers for `audioUrl` at `path`: the status, or 101 when it upgraded. */
async function upgradeStatus(audioUrl: string, path = new URL(audioUrl).pathname): Promise<{ status: number; body?: Record<string, unknown> }> {
  const url = new URL(`https://api.example.test${path}${new URL(audioUrl).search}`);
  const res = await upgradePhoneAudioWs(new Request(url, { headers: { upgrade: 'websocket' } }), url, { upgrade: () => true });
  return res ? { status: res.status, body: (await res.json()) as Record<string, unknown> } : { status: 101 };
}

/** A fake Telnyx media socket that streamed the call `cc` to this process. */
async function telnyxStream(cc: string) {
  const sent: Array<Record<string, any>> = [];
  const ws = {
    data: { type: 'phone-media' as const, state: { p: owner.projectId, c: owner.connectionId, m: 'socket' as const } } as Record<string, any>,
    send: (data: string) => void sent.push(JSON.parse(data)),
    close: () => undefined,
  };
  phoneMediaWsHandlers.message(ws as never, JSON.stringify({ event: 'start', start: { call_control_id: cc } }));
  await until(() => ws.data.callControlId === cc);
  return {
    sent,
    event: (event: Record<string, unknown>) => phoneMediaWsHandlers.message(ws as never, JSON.stringify(event)),
    media: (bytes: Uint8Array) => phoneMediaWsHandlers.message(ws as never, JSON.stringify({ event: 'media', media: { track: 'inbound', payload: Buffer.from(bytes).toString('base64') } })),
  };
}

/** A real WebSocket client and everything it received. */
function client(url: string) {
  const socket = new WebSocket(url);
  socket.binaryType = 'arraybuffer';
  const received: Array<string | Uint8Array> = [];
  socket.onmessage = (msg) => void received.push(typeof msg.data === 'string' ? msg.data : new Uint8Array(msg.data as ArrayBuffer));
  const closed = new Promise<{ code: number; reason: string }>((resolveClose) => {
    socket.onclose = (e) => resolveClose({ code: e.code, reason: e.reason });
  });
  const opened = new Promise<void>((resolveOpen) => (socket.onopen = () => resolveOpen()));
  return {
    socket,
    received,
    opened,
    closed,
    texts: () => received.filter((m): m is string => typeof m === 'string').map((m) => JSON.parse(m) as Record<string, unknown>),
    binary: () => received.filter((m): m is Uint8Array => typeof m !== 'string'),
  };
}

async function until(check: () => boolean | Promise<boolean>, ms = 8_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}

const pcm = (n: number) => Uint8Array.from({ length: 640 }, (_, i) => (i * n) % 256);

beforeAll(async () => {
  if (!confirmed) return;
  const project = await fixtures.seedProject(`phone-audio-${crypto.randomUUID().slice(0, 6)}`, { metadata: { experimental: { phone_channel: true } } });
  seeded.push(project);
  const [connector] = await db
    .insert(connectors)
    .values({ accountId: project.account_id, projectId: project.project_id, slug: 'kortix_phone', name: 'Phone', providerType: 'channel', config: { platform: 'phone' } })
    .returning({ connectorId: connectors.connectorId });
  await reservePhoneNumber({ projectId: project.project_id, phoneNumber: NUMBER, agentName: null });
  const account = await insertPhoneNumberAccount({
    accountId: project.account_id,
    projectId: project.project_id,
    connectorId: connector!.connectorId,
    ownerType: 'project',
    ownerId: null,
    label: NUMBER,
    phoneNumber: NUMBER,
    numberId: `num-${NUMBER}`,
    country: 'US',
    numberType: 'local',
    agentName: null,
    ownAccount: null,
    createdByKortix: true,
    createdBy: null,
  });
  owner = { projectId: project.project_id, connectionId: account.connectionId };
  // The caller texted first: a "replies only" number may call them.
  await db.insert(phoneMessages).values({
    projectId: owner.projectId,
    connectionId: owner.connectionId,
    number: NUMBER,
    counterpart: CALLER,
    direction: 'inbound',
    providerMessageId: `msg-${crypto.randomUUID()}`,
    status: 'received',
  });
});

afterAll(async () => {
  replicaA.stop(true);
  fakeTelnyx.stop(true);
  if (!confirmed) return;
  for (const { project_id } of seeded) {
    await db.delete(phoneCalls).where(eq(phoneCalls.projectId, project_id));
    await db.delete(phoneMessages).where(eq(phoneMessages.projectId, project_id));
    await db.delete(connectorConnections).where(eq(connectorConnections.projectId, project_id));
    await db.delete(connectors).where(eq(connectors.projectId, project_id));
  }
  await fixtures.removeSeeded(seeded);
});

withDb('audio_url: it admits only its own live call while the phone channel is on', () => {
  test("a call's audio_url upgrades for that call, and its token does not open another call", async () => {
    const a = await addSocketCall();
    const b = await addSocketCall();
    expect(await upgradeStatus(phoneAudioUrl(a))).toEqual({ status: 101 });
    const crossed = await upgradeStatus(phoneAudioUrl(a), `/v1/phone/calls/${b.callId}/audio`);
    expect(crossed.status).toBe(401);
    expect(await upgradeStatus(`${phoneAudioUrl(b).split('?')[0]}?token=forged`)).toMatchObject({ status: 401 });
  });

  test('an ended call refuses with 410', async () => {
    const ended = await addSocketCall('ended');
    expect(await upgradeStatus(phoneAudioUrl(ended))).toEqual({ status: 410, body: { error: 'the call has ended' } });
  });

  test('the phone channel off refuses with 403; on again, the URL upgrades', async () => {
    const call = await addSocketCall();
    await db.update(projects).set({ metadata: { experimental: { phone_channel: false } } }).where(eq(projects.projectId, owner.projectId));
    try {
      expect(await upgradeStatus(phoneAudioUrl(call))).toMatchObject({ status: 403, body: { code: 'feature_disabled', feature: 'phone_channel' } });
    } finally {
      await db.update(projects).set({ metadata: { experimental: { phone_channel: true } } }).where(eq(projects.projectId, owner.projectId));
    }
    expect(await upgradeStatus(phoneAudioUrl(call))).toEqual({ status: 101 });
  });
});

withDb('one replica: the client is the far leg of the call', () => {
  test('a client that connects before the stream waits, then audio flows both ways in the stream format', async () => {
    const call = await addSocketCall();
    const c = client(onReplicaA(phoneAudioUrl(call)));
    await c.opened;
    await new Promise((r) => setTimeout(r, 200));
    expect(c.received).toEqual([]);

    const telnyx = await telnyxStream(call.callControlId);
    await until(() => c.texts().length > 0);
    expect(c.texts()[0]).toEqual({
      type: 'start',
      call_id: call.callId,
      direction: 'inbound',
      number: NUMBER,
      counterpart: CALLER,
      rate: 16000,
      encoding: 'pcm_s16le',
    });

    // Client → caller: binary PCM16LE becomes a Telnyx `media` event with the same bytes.
    c.socket.send(pcm(3));
    await until(() => telnyx.sent.some((e) => e.event === 'media'));
    expect(telnyx.sent.find((e) => e.event === 'media')).toEqual({ event: 'media', media: { payload: Buffer.from(pcm(3)).toString('base64') } });

    // Caller → client: a Telnyx `media` frame arrives as binary, the same bytes.
    telnyx.media(pcm(5));
    await until(() => c.binary().length > 0);
    expect(c.binary()[0]).toEqual(pcm(5));

    // Control messages both ways.
    telnyx.event({ event: 'dtmf', dtmf: { digit: '5' } });
    await until(() => c.texts().some((m) => m.type === 'dtmf'));
    expect(c.texts().find((m) => m.type === 'dtmf')).toEqual({ type: 'dtmf', digit: '5' });
    c.socket.send(JSON.stringify({ type: 'clear' }));
    await until(() => telnyx.sent.some((e) => e.event === 'clear'));
    c.socket.send(JSON.stringify({ type: 'dtmf', digits: '12#' }));
    await until(() => carrier.some((r) => r.path.endsWith('/actions/send_dtmf')));
    expect(carrier.find((r) => r.path.endsWith('/actions/send_dtmf'))).toEqual({
      path: `/v2/calls/${encodeURIComponent(call.callControlId)}/actions/send_dtmf`,
      body: { digits: '12#' },
    });

    // The call ends: the client hears `stop`, then its socket closes.
    telnyx.event({ event: 'stop' });
    const closed = await c.closed;
    expect(c.texts().at(-1)).toEqual({ type: 'stop' });
    expect(closed.code).toBe(1000);
  });

  test('one client at a time; a client that leaves does not end the call, and the next one attaches', async () => {
    const call = await addSocketCall();
    const telnyx = await telnyxStream(call.callControlId);
    const first = client(onReplicaA(phoneAudioUrl(call)));
    await until(() => first.texts().some((m) => m.type === 'start'));

    const second = client(onReplicaA(phoneAudioUrl(call)));
    expect(await second.closed).toEqual({ code: 4409, reason: "another client holds this call's audio" });

    first.socket.close(1000);
    await first.closed;
    await new Promise((r) => setTimeout(r, 100));
    expect(carrier.some((r) => r.path === `/v2/calls/${encodeURIComponent(call.callControlId)}/actions/hangup`)).toBe(false);
    // Audio while no client is attached is dropped, not queued.
    telnyx.media(pcm(7));

    const again = client(onReplicaA(phoneAudioUrl(call)));
    await until(() => again.texts().some((m) => m.type === 'start'));
    telnyx.media(pcm(9));
    await until(() => again.binary().length > 0);
    expect(again.binary()).toEqual([pcm(9)]);

    // The client hangs up the call.
    again.socket.send(JSON.stringify({ type: 'hangup' }));
    await until(() => carrier.some((r) => r.path === `/v2/calls/${encodeURIComponent(call.callControlId)}/actions/hangup`));
    again.socket.close();
  });
});

withDb('place_call and get_call hand the agent the audio_url', () => {
  const act = async (method: string, path: string, body?: Record<string, unknown>) => {
    const token = mintPhoneActionToken({ p: owner.projectId, c: owner.connectionId, s: null });
    const res = await dispatchPhoneAction(
      new Request(`https://phone.kortix.internal/${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
      }),
    );
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };

  test('a socket call dials Telnyx with a media stream to Kortix and returns its audio_url; an ended call has none', async () => {
    const placed = await act('POST', 'calls', { to: CALLER, mode: 'socket' });
    expect(placed.status).toBe(200);
    const audioUrl = String(placed.body.audio_url);
    expect([placed.body.mode, placed.body.status]).toEqual(['socket', 'ringing']);
    expect(audioUrl).toStartWith(`wss://api.example.test/v1/phone/calls/${placed.body.call_id}/audio?token=`);
    const dial = carrier.filter((r) => r.path === '/v2/calls').at(-1)!;
    expect(dial.body).toMatchObject({ to: CALLER, from: NUMBER, stream_url: expect.stringMatching(/^wss:\/\/api\.example\.test\/v1\/phone\/media\?token=/) });
    expect(await upgradeStatus(audioUrl)).toEqual({ status: 101 });

    const live = await act('GET', `calls/${placed.body.call_id}`);
    expect(live.body.audio_url).toEqual(expect.stringContaining(`/v1/phone/calls/${placed.body.call_id}/audio?token=`));

    await db.update(phoneCalls).set({ status: 'ended' }).where(eq(phoneCalls.callId, placed.body.call_id));
    const ended = await act('GET', `calls/${placed.body.call_id}`);
    expect(ended.body).not.toHaveProperty('audio_url');
  });

  test('an unknown mode is refused', async () => {
    expect(await act('POST', 'calls', { to: CALLER, mode: 'radio' })).toEqual({ status: 400, body: { error: '`mode` is agent, stream, socket or plain' } });
  });
});

withDb('two replicas: a client on another replica than the stream is proxied to it', () => {
  test('a replica that cannot reach the one holding the stream closes the client with 1011, to connect again', async () => {
    const call = await addSocketCall();
    await db.update(phoneCalls).set({ mediaHost: '127.0.0.1:1' }).where(eq(phoneCalls.callId, call.callId));
    const c = client(onReplicaA(phoneAudioUrl(call)));
    expect(await c.closed).toEqual({ code: 1011, reason: 'the server that holds this call is unreachable: connect again' });
  });

  test('replica B holds the stream and records its address; a client on replica A hears and speaks through B', async () => {
    const call = await addSocketCall();
    const port = 20_000 + Math.floor(Math.random() * 20_000);
    const helpers = resolve(import.meta.dir, '../../__tests__/helpers');
    const replicaB = Bun.spawn(['bun', 'phone-audio-replica.ts', owner.projectId, owner.connectionId, call.callControlId], {
      // This test's own environment (the suite database, API_KEY_SECRET, the fake carrier). The helpers
      // directory has no .env, so Bun loads none on top of it.
      cwd: helpers,
      env: { ...process.env, PORT: String(port), ECS_CONTAINER_METADATA_URI_V4: `http://127.0.0.1:${port}/ecs-meta` },
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'inherit',
    });
    const fromB: Array<Record<string, any>> = [];
    void (async () => {
      let buffered = '';
      for await (const chunk of replicaB.stdout) {
        buffered += new TextDecoder().decode(chunk);
        const lines = buffered.split('\n');
        buffered = lines.pop() ?? '';
        for (const line of lines.filter((l) => l.startsWith('{'))) fromB.push(JSON.parse(line));
      }
    })();
    try {
      // B wrote its private address (from the ECS metadata) to the call row.
      await until(async () => {
        const [row] = await db.select({ mediaHost: phoneCalls.mediaHost }).from(phoneCalls).where(eq(phoneCalls.callId, call.callId));
        return row?.mediaHost === `127.0.0.1:${port}`;
      }, 20_000);

      const c = client(onReplicaA(phoneAudioUrl(call)));
      await until(() => c.texts().some((m) => m.type === 'start'));
      expect(c.texts()[0]).toMatchObject({ type: 'start', call_id: call.callId, rate: 16000, encoding: 'pcm_s16le' });

      c.socket.send(pcm(11));
      await until(() => fromB.some((e) => e.telnyx?.event === 'media'));
      expect(fromB.find((e) => e.telnyx?.event === 'media')!.telnyx).toEqual({ event: 'media', media: { payload: Buffer.from(pcm(11)).toString('base64') } });

      replicaB.stdin.write(`${JSON.stringify({ media: Buffer.from(pcm(13)).toString('base64') })}\n`);
      replicaB.stdin.flush();
      await until(() => c.binary().length > 0);
      expect(c.binary()[0]).toEqual(pcm(13));
      c.socket.close();
    } finally {
      replicaB.kill();
    }
  }, 30_000);
});
