import { projectSessions } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { logger } from '../../lib/logger';
import { featureDisabledBody } from '../../feature-flags/gate';
import { resolvePreviewWsUpstream } from '../../sandbox-proxy/forward/ws-upstream';
import { db } from '../../shared/db';
import { replicaPrivateHost } from '../../shared/replica-host';
import { verifyChannelState } from '../core/signed-state';
import { findChatThread } from '../core/threads';
import { appendToPhoneCall, loadPhoneCall, loadPhoneCallByControlId, type PhoneCallRow, updatePhoneCall } from './store';
import { loadPhoneNumberAccount, telnyxAccountForConnection } from './numbers';
import { phoneVoiceRelayQuery, readPhoneCallVoice } from './voice';
import { telnyxCallAction } from './telnyx-api';
import { fromTelnyx, resample, toTelnyx } from './audio';
import type { PhoneClientState } from './calls';
import { phoneChannelOnForProject } from './session';

/**
 * The live audio of a call. Telnyx opens one WebSocket per call to
 * `/v1/phone/media?token=…` (a signed `PhoneClientState`), and this replica
 * opens the other leg itself, so both legs of a call live in one process:
 *
 *   agent   → the session's voice relay in its sandbox (port 6902,
 *             `/stream?session=<id>`, `@kortix/voice`): the session's own
 *             agent hears the caller and talks back.
 *   stream  → a WebSocket server the agent runs in its sandbox
 *             (`sp`/`sh` of the state). Kortix's format, below.
 *   socket  → nothing is dialed: a client connects to the call's `audio_url`
 *             (`/v1/phone/calls/<call_id>/audio?token=…`, `phoneAudioUrl`)
 *             and becomes the far leg. Kortix's format, below. Audio before a
 *             client connects is dropped; a client that leaves may reconnect
 *             while the call lives; one client at a time.
 *
 * A socket call's two legs may land on different API replicas (the load
 * balancer picks one for Telnyx and one for the client). The replica that
 * holds Telnyx's stream writes its private address to the call row
 * (`media_host`); a client on another replica is proxied there over the
 * private network, marked with {@link PHONE_AUDIO_HOP_HEADER}. One process
 * (local, self-host) has no address and attaches every client in place.
 *
 * Telnyx sends and takes L16 at 16 kHz, base64 in JSON `media` events. The
 * relay and the agent's server take raw PCM16 little-endian frames.
 *
 * The stream format a `stream` call's server speaks:
 *   → text  {"type":"start","call_id","direction","number","counterpart","rate":16000,"encoding":"pcm_s16le"}
 *   → bin   caller audio, PCM16LE mono 16 kHz
 *   → text  {"type":"dtmf","digit":"5"} · {"type":"stop"}
 *   ← bin   audio to play to the caller, PCM16LE mono 16 kHz
 *   ← text  {"type":"clear"} (drop queued audio) · {"type":"hangup"} ·
 *           {"type":"dtmf","digits":"123#"} · {"type":"transcript","who":"agent"|"caller","text":"…"}
 */

const TELNYX_RATE = 16_000;
const VOICE_RELAY_PORT = 6902;
/** How long an inbound agent call waits for its conversation's session and box. */
const SESSION_WAIT_MS = 90_000;

export interface PhoneMediaWsData {
  type: 'phone-media';
  state: PhoneClientState;
  callControlId?: string;
  upstream?: PhoneUpstream;
  upstreamReady?: boolean;
  /** The relay's rates, from its `ready` message. */
  inRate?: number;
  outRate?: number;
  closed?: boolean;
}

interface PhoneMediaSocket {
  data: PhoneMediaWsData;
  send: (data: string) => void;
  close: (code?: number, reason?: string) => void;
}

/** The far leg of a call's audio: a socket Kortix dialed (agent, stream) or a client attached to the call's `audio_url` (socket). */
interface PhoneUpstream {
  readonly readyState: number;
  send(data: string | Uint8Array<ArrayBuffer>): void;
  close(code?: number, reason?: string): void;
}

/** Open media sockets by call control id, so a hangup event closes its bridge. */
// replica-local: a socket lives in the replica Telnyx connected to; a hangup on another replica ends the call and Telnyx closes this socket.
const live = new Map<string, PhoneMediaSocket>();

/** Upgrade Telnyx's media WebSocket. The token names the call; anything else is refused. */
export function upgradePhoneMediaWs(req: Request, url: URL, server: { upgrade: (req: Request, opts: { data: PhoneMediaWsData }) => boolean }): Response | undefined {
  const state = verifyChannelState('phone-media', url.searchParams.get('token')) as (PhoneClientState & Record<string, unknown>) | null;
  if (!state || typeof state.p !== 'string' || typeof state.c !== 'string') {
    logger.warn('[phone-media] upgrade refused: bad token');
    return new Response('unauthorized', { status: 401 });
  }
  const data: PhoneMediaWsData = { type: 'phone-media', state: { p: state.p, c: state.c, m: state.m, s: state.s, sp: state.sp, sh: state.sh } };
  const voice = readPhoneCallVoice(state.v);
  if (voice) data.state.v = voice;
  return server.upgrade(req, { data }) ? undefined : new Response('websocket only', { status: 426 });
}

export function closePhoneMedia(callControlId: string, reason: string): void {
  const ws = live.get(callControlId);
  if (!ws) return;
  live.delete(callControlId);
  ws.data.closed = true;
  stopSocketClient(ws);
  try {
    ws.data.upstream?.close(1000, reason);
  } catch {}
  try {
    ws.close(1000, reason);
  } catch {}
}

/** A socket call's client hears `stop` before its socket closes. */
function stopSocketClient(ws: PhoneMediaSocket): void {
  if (ws.data.state.m !== 'socket' || ws.data.upstream?.readyState !== WebSocket.OPEN) return;
  try {
    ws.data.upstream.send(JSON.stringify({ type: 'stop' }));
  } catch {}
}

export const phoneMediaWsHandlers = {
  open(ws: PhoneMediaSocket) {
    // The call is named by Telnyx's `start` event.
    logger.info('[phone-media] socket open', { mode: ws.data.state.m });
  },

  message(ws: PhoneMediaSocket, message: string | Buffer) {
    let event: any;
    try {
      event = JSON.parse(typeof message === 'string' ? message : message.toString('utf8'));
    } catch {
      return;
    }
    switch (event?.event) {
      case 'start': {
        const cc = String(event.start?.call_control_id ?? '');
        if (!cc) return;
        void (async () => {
          if (!(await streamIsTokens(ws, cc))) {
            logger.warn('[phone-media] stream refused: not a live call of the token\'s number, or the phone channel is off', { cc });
            ws.data.closed = true;
            ws.close(1008, 'not this call');
            return;
          }
          ws.data.callControlId = cc;
          live.set(cc, ws);
          logger.info('[phone-media] stream started', { cc, mode: ws.data.state.m, format: event.start?.media_format });
          if (ws.data.state.m === 'socket') return void (await holdForClient(cc));
          await connectUpstream(ws);
        })().catch((err) => {
          logger.warn('[phone-media] upstream failed', { cc, error: err instanceof Error ? err.message : String(err) });
          void command(ws, 'speak', {
            payload: 'Sorry, the agent cannot take this call right now. Please try again later.',
            voice: 'female',
            language: 'en-US',
          }).catch(() => undefined);
          setTimeout(() => void command(ws, 'hangup').catch(() => undefined), 6_000);
        });
        return;
      }
      case 'media': {
        // Only the caller's side reaches the agent.
        if (event.media?.track && event.media.track !== 'inbound') return;
        const up = ws.data.upstream;
        if (!up || !ws.data.upstreamReady || up.readyState !== WebSocket.OPEN) return;
        const pcm = fromTelnyx(Buffer.from(String(event.media?.payload ?? ''), 'base64'));
        const out = resample(pcm, TELNYX_RATE, ws.data.inRate ?? TELNYX_RATE);
        up.send(new Uint8Array(out.buffer as ArrayBuffer, out.byteOffset, out.byteLength));
        return;
      }
      case 'dtmf': {
        const digit = String(event.dtmf?.digit ?? '');
        if ((ws.data.state.m === 'stream' || ws.data.state.m === 'socket') && ws.data.upstream?.readyState === WebSocket.OPEN) {
          ws.data.upstream.send(JSON.stringify({ type: 'dtmf', digit }));
        }
        return;
      }
      case 'stop':
        closePhoneMedia(ws.data.callControlId ?? '', 'stream stopped');
        return;
      default:
        return;
    }
  },

  close(ws: PhoneMediaSocket) {
    if (ws.data.callControlId) live.delete(ws.data.callControlId);
    stopSocketClient(ws);
    try {
      ws.data.upstream?.close(1000, 'call ended');
    } catch {}
  },
};

/**
 * Whether the stream Telnyx opened is a call of the number its token names,
 * in a workspace whose phone channel is on. A token seen once (a workspace's
 * own Telnyx account shows its calls' stream URLs) never joins another call.
 * An outbound call's row is written right after the dial returns, which a
 * stream can beat: wait up to 3 s for it.
 */
async function streamIsTokens(ws: PhoneMediaSocket, cc: string): Promise<boolean> {
  let call = await loadPhoneCallByControlId(cc);
  for (let i = 0; !call && i < 6; i++) {
    await new Promise((r) => setTimeout(r, 500));
    call = await loadPhoneCallByControlId(cc);
  }
  if (!call || call.status === 'ended' || call.projectId !== ws.data.state.p || call.connectionId !== ws.data.state.c) return false;
  return phoneChannelOnForProject(call.projectId);
}

/** The session the call talks from: the placing session, else the conversation's (an inbound call). */
async function callSession(ws: PhoneMediaSocket): Promise<string> {
  if (ws.data.state.s) return ws.data.state.s;
  const cc = ws.data.callControlId!;
  const deadline = Date.now() + SESSION_WAIT_MS;
  while (Date.now() < deadline) {
    const call = await loadPhoneCallByControlId(cc);
    if (!call || call.status === 'ended') throw new Error('the call ended');
    if (call.sessionId) return call.sessionId;
    const thread = await findChatThread({ platform: 'phone', workspaceId: call.number, threadId: call.counterpart }, call.projectId);
    if (thread) {
      await updatePhoneCall(cc, { sessionId: thread.sessionId });
      return thread.sessionId;
    }
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  throw new Error('no session took the call in time');
}

async function connectUpstream(ws: PhoneMediaSocket): Promise<void> {
  const cc = ws.data.callControlId!;
  const sessionId = await callSession(ws);
  const [session] = await db
    .select({ createdBy: projectSessions.createdBy })
    .from(projectSessions)
    .where(eq(projectSessions.sessionId, sessionId))
    .limit(1);
  if (!session) throw new Error('the call session is gone');
  const agent = ws.data.state.m !== 'stream';
  const port = agent ? VOICE_RELAY_PORT : (ws.data.state.sp ?? 8090);
  const path = agent ? '/stream' : (ws.data.state.sh ?? '/');
  // The box may still be starting (an inbound call's new session), and a stream's server may not run yet (the
  // session hears of the call and starts it): resolve and open again every 2 s until a socket opens.
  // Read before the socket opens: from open to the handlers below nothing may wait, or the relay's first
  // message (`ready`, sent on open) arrives with no handler and the caller's audio is never forwarded.
  const call = await loadPhoneCallByControlId(cc);
  // An agent call's voice: the call's own settings (place_call), then its number's, then the relay's defaults.
  const voiceQuery = agent ? phoneVoiceRelayQuery((await loadPhoneNumberAccount(ws.data.state.p, ws.data.state.c).catch(() => null))?.voice ?? null, ws.data.state.v ?? null) : '';
  const deadline = Date.now() + SESSION_WAIT_MS;
  let socket: WebSocket | null = null;
  let early: MessageEvent[] = [];
  let failure = 'the call ended';
  while (!socket && Date.now() < deadline && !ws.data.closed) {
    const upstream = await resolvePreviewWsUpstream({
      sandboxId: sessionId,
      upstreamPort: port,
      userId: session.createdBy ?? '',
      remainingPath: path,
      // `placed`: the session's agent placed this call from its own turn, which the hang-up must not stop.
      queryString: agent ? `?session=${encodeURIComponent(sessionId)}${ws.data.state.s ? '&placed=1' : ''}${voiceQuery}` : '',
      callerSessionId: sessionId,
      boundCredentialSessionId: sessionId,
      wakeRequested: true,
    });
    if (upstream.ok) {
      const opened = await openSocket(upstream.url, upstream.headers).catch((err: Error) => ((failure = err.message), null));
      if (opened) ({ socket, early } = opened);
    } else {
      failure = `${upstream.status} ${upstream.message}`;
      // 404/502/503: the box is not up yet. The call's own message is what wakes it (an inbound call's session).
      if (![404, 502, 503].includes(upstream.status)) break;
    }
    if (!socket) await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
  if (!socket) throw new Error(failure);
  if (ws.data.closed) return void socket.close(1000, 'call ended');
  logger.info('[phone-media] upstream open', { cc, sessionId, port });
  ws.data.upstream = socket;
  // The relay speaks first (`ready`); a stream's server hears `start`.
  if (!agent) {
    ws.data.upstreamReady = true;
    socket.send(startMessage(call));
  }
  socket.onmessage = (msg) => fromUpstream(ws, msg.data as string | ArrayBuffer);
  socket.onerror = (e) => logger.warn('[phone-media] upstream error', { cc, error: String((e as ErrorEvent).message ?? e) });
  socket.onclose = (e) => {
    logger.info('[phone-media] upstream closed', { cc, code: e.code, reason: e.reason });
    if (!ws.data.closed) void command(ws, 'hangup').catch(() => undefined);
  };
  // What the server sent before these handlers existed (`ready`), in order.
  for (const msg of early) socket.onmessage(msg);
}

/**
 * One message from the far leg: binary audio plays to the caller, text is a
 * control message of the stream format (or the voice relay's).
 */
function fromUpstream(ws: PhoneMediaSocket, data: string | ArrayBuffer | Uint8Array): void {
  const cc = ws.data.callControlId!;
  if (typeof data !== 'string') {
    const pcm = pcm16(data);
    const at16k = resample(pcm, ws.data.outRate ?? TELNYX_RATE, TELNYX_RATE);
    ws.send(JSON.stringify({ event: 'media', media: { payload: Buffer.from(toTelnyx(at16k)).toString('base64') } }));
    return;
  }
  let m: any;
  try {
    m = JSON.parse(data);
  } catch {
    return;
  }
  // A socket call's client takes Telnyx's rate; only a dialed server announces its own.
  if (m.type === 'ready' && ws.data.state.m !== 'socket') {
    ws.data.inRate = Number(m.inRate) || TELNYX_RATE;
    ws.data.outRate = Number(m.outRate) || TELNYX_RATE;
    ws.data.upstreamReady = true;
    logger.info('[phone-media] relay ready', { cc, inRate: ws.data.inRate, outRate: ws.data.outRate });
    return;
  }
  if (m.type === 'clear') {
    ws.send(JSON.stringify({ event: 'clear' }));
    return;
  }
  if (m.type === 'text' && typeof m.text === 'string' && m.text.trim()) {
    void appendToPhoneCall(cc, 'transcript', { who: m.role === 'user' ? 'caller' : 'agent', text: m.text.trim().slice(0, 4000), at: new Date().toISOString() });
    return;
  }
  if (m.type === 'transcript' && typeof m.text === 'string') {
    void appendToPhoneCall(cc, 'transcript', { who: m.who === 'caller' ? 'caller' : 'agent', text: m.text.slice(0, 4000), at: new Date().toISOString() });
    return;
  }
  if (m.type === 'dtmf' && typeof m.digits === 'string') {
    void command(ws, 'send_dtmf', { digits: m.digits.slice(0, 64) }).catch(() => undefined);
    return;
  }
  if (m.type === 'hangup' || m.type === 'closed') {
    void command(ws, 'hangup').catch(() => undefined);
  }
}

/** PCM16 samples of a binary frame; an odd trailing byte is dropped. */
function pcm16(data: ArrayBuffer | Uint8Array): Int16Array {
  if (data instanceof ArrayBuffer) return new Int16Array(data, 0, data.byteLength >> 1);
  const copy = new Uint8Array(data.byteLength & ~1);
  copy.set(data.subarray(0, copy.byteLength));
  return new Int16Array(copy.buffer);
}

/** The stream format's first message: which call the audio is. */
function startMessage(call: PhoneCallRow | null): string {
  return JSON.stringify({
    type: 'start',
    call_id: call?.callId,
    direction: call?.direction,
    number: call?.number,
    counterpart: call?.counterpart,
    rate: TELNYX_RATE,
    encoding: 'pcm_s16le',
  });
}

// ── socket mode: a client connects to the call's audio_url ───────────────────

/** Marks a client socket that one replica opened to another for a call it does not hold. */
export const PHONE_AUDIO_HOP_HEADER = 'x-kortix-phone-audio-hop';
const AUDIO_PATH = /^\/v1\/phone\/calls\/([0-9a-f-]{36})\/audio$/;
/** How often a waiting client looks for the call's stream: Telnyx opens it only once the callee answers. */
const CLIENT_POLL_MS = 500;

export interface PhoneAudioWsData {
  type: 'phone-audio';
  token: string;
  callId: string;
  callControlId: string;
  /** Opened by another replica over the private network: attach here, never proxy again. */
  hop: boolean;
  /** The call's bridge, once this client is its far leg. */
  bridge?: PhoneMediaSocket;
  /** The socket to the replica that holds the call, when that is another replica. */
  peer?: WebSocket;
  closed?: boolean;
}

interface PhoneAudioSocket extends PhoneUpstream {
  data: PhoneAudioWsData;
}

export function isPhoneAudioPath(pathname: string): boolean {
  return AUDIO_PATH.test(pathname);
}

const refuse = (status: number, error: string) => Response.json({ error }, { status });

/**
 * Upgrade a client of a socket call's `audio_url`. The token names the
 * project, number and call; the call must be that number's live socket call,
 * in a workspace whose phone channel is on.
 */
export async function upgradePhoneAudioWs(
  req: Request,
  url: URL,
  server: { upgrade: (req: Request, opts: { data: PhoneAudioWsData }) => boolean },
): Promise<Response | undefined> {
  const callId = AUDIO_PATH.exec(url.pathname)?.[1] ?? '';
  const token = url.searchParams.get('token') ?? '';
  const claims = verifyChannelState('phone-audio', token) as Record<string, unknown> | null;
  if (!claims || claims.k !== callId || typeof claims.p !== 'string' || typeof claims.c !== 'string') {
    return refuse(401, 'this audio_url is not valid for this call, or it expired: get_call returns a new one while the call lives');
  }
  const call = await loadPhoneCall(claims.p, callId);
  if (!call || call.connectionId !== claims.c || call.mode !== 'socket') return refuse(404, 'no such socket call on this number');
  if (call.status === 'ended') return refuse(410, 'the call has ended');
  if (!(await phoneChannelOnForProject(call.projectId))) return Response.json(featureDisabledBody('phone_channel'), { status: 403 });
  const data: PhoneAudioWsData = {
    type: 'phone-audio',
    token,
    callId,
    callControlId: call.callControlId,
    hop: req.headers.get(PHONE_AUDIO_HOP_HEADER) === '1',
  };
  return server.upgrade(req, { data }) ? undefined : new Response('websocket only', { status: 426 });
}

export const phoneAudioWsHandlers = {
  open(ws: PhoneAudioSocket) {
    void attachClient(ws).catch((err) => {
      logger.warn('[phone-audio] attach failed', { callId: ws.data.callId, error: err instanceof Error ? err.message : String(err) });
      if (!ws.data.closed) ws.close(1011, 'the call audio is unavailable');
    });
  },

  message(ws: PhoneAudioSocket, message: string | Buffer) {
    const { peer, bridge } = ws.data;
    if (peer) {
      if (peer.readyState === WebSocket.OPEN) peer.send(typeof message === 'string' ? message : new Uint8Array(message));
      return;
    }
    // Before the client is attached (the callee has not answered yet), what it sends is dropped.
    if (bridge && bridge.data.upstream === ws) fromUpstream(bridge, message);
  },

  close(ws: PhoneAudioSocket) {
    ws.data.closed = true;
    try {
      ws.data.peer?.close(1000, 'client left');
    } catch {}
    const bridge = ws.data.bridge;
    if (bridge?.data.upstream !== ws) return;
    // The call goes on; another client may connect while it lives.
    bridge.data.upstream = undefined;
    bridge.data.upstreamReady = false;
    logger.info('[phone-audio] client left', { cc: ws.data.callControlId });
  },
};

/** A socket call's stream is up on this replica: record where, so a client on another replica finds it. */
async function holdForClient(cc: string): Promise<void> {
  const host = await replicaPrivateHost();
  if (host) await updatePhoneCall(cc, { mediaHost: host });
}

/** Wait for the call's stream, then attach the client here, or proxy it to the replica that holds the stream. */
async function attachClient(ws: PhoneAudioSocket): Promise<void> {
  const self = await replicaPrivateHost();
  while (!ws.data.closed) {
    const bridge = live.get(ws.data.callControlId);
    if (bridge) return attachToBridge(ws, bridge);
    const call = await loadPhoneCallByControlId(ws.data.callControlId);
    if (!call || call.status === 'ended') return ws.close(1000, 'call ended');
    if (!ws.data.hop && call.mediaHost && call.mediaHost !== self) return proxyToReplica(ws, call.mediaHost);
    await new Promise((resolve) => setTimeout(resolve, CLIENT_POLL_MS));
  }
}

async function attachToBridge(ws: PhoneAudioSocket, bridge: PhoneMediaSocket): Promise<void> {
  const call = await loadPhoneCallByControlId(ws.data.callControlId);
  if (ws.data.closed) return;
  if (bridge.data.closed || !call || call.status === 'ended') return ws.close(1000, 'call ended');
  const held = bridge.data.upstream;
  if (held && held !== ws && held.readyState === WebSocket.OPEN) return ws.close(4409, "another client holds this call's audio");
  ws.data.bridge = bridge;
  ws.send(startMessage(call));
  bridge.data.upstream = ws;
  bridge.data.upstreamReady = true;
  logger.info('[phone-audio] client attached', { cc: ws.data.callControlId, hop: ws.data.hop });
}

/** Pipe the client to the replica that holds the call's stream, over the private network. */
async function proxyToReplica(ws: PhoneAudioSocket, host: string): Promise<void> {
  const target = `ws://${host}/v1/phone/calls/${ws.data.callId}/audio?token=${encodeURIComponent(ws.data.token)}`;
  const opened = await openSocket(target, { [PHONE_AUDIO_HOP_HEADER]: '1' }).catch((err: Error) => {
    logger.warn('[phone-audio] the replica that holds the call is unreachable', { cc: ws.data.callControlId, host, error: err.message });
    return null;
  });
  if (ws.data.closed) return void opened?.socket.close(1000, 'client left');
  if (!opened) return ws.close(1011, 'the server that holds this call is unreachable: connect again');
  const { socket, early } = opened;
  ws.data.peer = socket;
  socket.onmessage = (msg) => void ws.send(typeof msg.data === 'string' ? msg.data : new Uint8Array(msg.data as ArrayBuffer));
  socket.onerror = (e) => logger.warn('[phone-audio] peer error', { cc: ws.data.callControlId, error: String((e as ErrorEvent).message ?? e) });
  socket.onclose = (e) => {
    // The holding replica's reason (4409, call ended) reaches the client; a code a server may not send becomes 1011.
    if (!ws.data.closed) ws.close(e.code === 1000 || (e.code >= 3000 && e.code <= 4999) ? e.code : 1011, e.reason);
  };
  for (const msg of early) socket.onmessage(msg);
  logger.info('[phone-audio] client proxied to the replica that holds the call', { cc: ws.data.callControlId, host });
}

/**
 * A WebSocket to `url` once it is open, with the messages that arrived before
 * the caller's handler: a warm voice relay sends `ready` in the same tick as
 * the open, and a message with no handler is gone (dev, 2026-12-03: the agent
 * talked and never heard the caller). Refused, or no answer in 10 s, rejects.
 */
function openSocket(url: string, headers: Record<string, string>): Promise<{ socket: WebSocket; early: MessageEvent[] }> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, { headers } as unknown as string[]);
    socket.binaryType = 'arraybuffer';
    const early: MessageEvent[] = [];
    socket.onmessage = (msg) => void early.push(msg);
    const timer = setTimeout(() => (socket.close(), reject(new Error('the server did not answer in 10 s'))), 10_000);
    socket.onopen = () => (clearTimeout(timer), resolve({ socket, early }));
    socket.onerror = () => (clearTimeout(timer), reject(new Error('the server refused the connection')));
  });
}

/** A Call Control command on the call of this socket, through its number's Telnyx account. */
async function command(ws: PhoneMediaSocket, action: string, body: Record<string, unknown> = {}): Promise<void> {
  const cc = ws.data.callControlId;
  if (!cc) return;
  const telnyx = await telnyxAccountForConnection(ws.data.state.p, ws.data.state.c);
  await telnyxCallAction(telnyx, cc, action, body);
}
