/**
 * The fake Platinum of the config volume suites (`fake-config-volume.ts`),
 * served over HTTP for the local flow profile: `tests/src/core/local-stack.ts`
 * starts it beside the API it starts and points `PLATINUM_API_URL` at it, so
 * the config version flows (`tests/src/flows/config-changes.flow.ts`) run the
 * real routes against a config volume. Nothing else of Platinum is faked.
 *
 * It answers only calls about a config volume: `PUT /v1/volumes/kc-<…>` opens
 * (creates on first use) one by name, and every call about a volume it opened
 * is answered as the suites' fake answers it. Every other call (a sandbox, a
 * drive volume, a template) gets its connection closed with no answer: the API
 * sees a network failure, as it did from the unreachable address the profile
 * set before (`http://127.0.0.1:1`). State lives in memory for the process.
 *
 * `bun run src/__tests__/helpers/fake-platinum-server.ts <port>` from
 * `apps/api`; `GET /__fake/health` answers 200 once it listens.
 */
import { createServer } from 'node:http';
import { fakePlatinum } from './fake-config-volume';

/** Calls the fake records for a suite's assertions; a long-lived server keeps at most this many. */
const RECORDED_CALLS_MAX = 1_000;

const port = Number(process.argv[2]);
if (!Number.isInteger(port) || port <= 0) throw new Error('usage: fake-platinum-server.ts <port>');

const fake = fakePlatinum();
fake.opensByName = true;
// A commit that changes no byte answers `noop` with the head (the contract plan task P2.3 asks Platinum for).
fake.noopWhenUnchanged = true;

/** A long-lived process: the call records the suites read are dropped once they grow. */
function trimRecords(): void {
  for (const list of [fake.calls, fake.reads, fake.writes] as unknown[][]) {
    if (list.length > RECORDED_CALLS_MAX) list.splice(0, list.length);
  }
}

const server = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (chunk: Buffer) => chunks.push(chunk));
  req.on('end', () => {
    void (async () => {
      const url = `http://127.0.0.1:${port}${req.url ?? '/'}`;
      if (req.url === '/__fake/health') {
        res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
        return;
      }
      const method = (req.method ?? 'GET').toUpperCase();
      const body = method === 'GET' || method === 'HEAD' ? undefined : Buffer.concat(chunks);
      const answer = await fake.respond(new Request(url, { method, ...(body ? { body } : {}) })).catch(() => null);
      trimRecords();
      if (!answer) {
        // No answer: the caller sees the network failure an unreachable Platinum gives.
        req.socket.destroy();
        return;
      }
      const bytes = Buffer.from(await answer.arrayBuffer());
      res.writeHead(answer.status, Object.fromEntries(answer.headers.entries())).end(bytes);
    })();
  });
});

server.listen(port, '127.0.0.1');
