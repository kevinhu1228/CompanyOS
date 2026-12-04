/**
 * A second API replica for `channels/phone/audio-socket.integration.test.ts`:
 * its own process, so its live calls are not the test process's. It serves the
 * phone audio WebSocket route on `PORT`, answers the ECS container metadata
 * request itself (`ECS_CONTAINER_METADATA_URI_V4` points here), and holds one
 * socket call's Telnyx stream with a fake Telnyx socket.
 *
 *   argv: <project_id> <connection_id> <call_control_id>
 *   stdout: one JSON line per event: {"ready":true}, {"telnyx":<what the bridge sent Telnyx>}
 *   stdin:  one JSON line per Telnyx media frame: {"media":"<base64 L16>"}
 */
import { isPhoneAudioPath, phoneAudioWsHandlers, phoneMediaWsHandlers, upgradePhoneAudioWs } from '../../channels/phone/media';

const [projectId, connectionId, callControlId] = process.argv.slice(2) as [string, string, string];
const port = Number(process.env.PORT);

const out = (line: Record<string, unknown>) => void process.stdout.write(`${JSON.stringify(line)}\n`);

Bun.serve({
  hostname: '127.0.0.1',
  port,
  fetch(req, server) {
    const url = new URL(req.url);
    if (url.pathname === '/ecs-meta') return Response.json({ Networks: [{ IPv4Addresses: ['127.0.0.1'] }] });
    if (isPhoneAudioPath(url.pathname)) return upgradePhoneAudioWs(req, url, server as never);
    return new Response('not found', { status: 404 });
  },
  websocket: {
    open: (ws) => phoneAudioWsHandlers.open(ws as never),
    message: (ws, message) => phoneAudioWsHandlers.message(ws as never, message as string | Buffer),
    close: (ws) => phoneAudioWsHandlers.close(ws as never),
  },
});

const telnyx = {
  data: { type: 'phone-media' as const, state: { p: projectId, c: connectionId, m: 'socket' as const } },
  send: (data: string) => out({ telnyx: JSON.parse(data) }),
  close: () => undefined,
};
phoneMediaWsHandlers.message(telnyx as never, JSON.stringify({ event: 'start', start: { call_control_id: callControlId } }));
out({ ready: true });

async function readMedia(): Promise<void> {
  for await (const chunk of Bun.stdin.stream()) {
    for (const line of new TextDecoder().decode(chunk).split('\n').filter(Boolean)) {
      const { media } = JSON.parse(line) as { media: string };
      phoneMediaWsHandlers.message(telnyx as never, JSON.stringify({ event: 'media', media: { track: 'inbound', payload: media } }));
    }
  }
}
void readMedia();
