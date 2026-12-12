import { describe, expect, test } from 'bun:test';
import { installOperationExecutor, signCaller, verifyCaller } from '../../shared/in-process-caller';
import type { CatalogOperation } from '../../shared/operation-registry';
import { MAX_EVENT_TEXT, MAX_STREAM_TEXT, STREAM_WINDOW_MS, operationInputSchema, operationRequest, operationTool } from './kortix';
import { ToolInputError, type AgentToolContext } from './tool';

const secretsSet: CatalogOperation = {
  operation: { id: 'secrets.set', action: 'project.secret.write', exposure: 'agent', method: 'POST', summary: 'Set a secret', tags: [] },
  method: 'POST',
  path: '/v1/workspaces/:workspaceId/secrets',
  parameters: [
    { name: 'workspaceId', in: 'path', required: true, schema: { type: 'string' } },
    { name: 'dry_run', in: 'query', required: false, schema: { type: 'boolean' } },
  ],
  body: { type: 'object', properties: { name: { type: 'string' } } },
  bodyRequired: true,
};

describe('the kortix connector tool input', () => {
  test('path and query parameters are properties; the JSON body is `body`', () => {
    expect(operationInputSchema(secretsSet)).toEqual({
      type: 'object',
      properties: {
        workspaceId: { type: 'string' },
        dry_run: { type: 'boolean' },
        body: { type: 'object', properties: { name: { type: 'string' } }, description: 'The JSON request body.' },
      },
      required: ['workspaceId', 'body'],
      additionalProperties: false,
    });
  });

  test('a call becomes the route request: path filled and encoded, query set, body as JSON', async () => {
    const r = operationRequest(secretsSet, { workspaceId: 'w 1', dry_run: true, body: { name: 'K' } });
    expect(r.method).toBe('POST');
    expect(new URL(r.url).pathname).toBe('/v1/workspaces/w%201/secrets');
    expect(new URL(r.url).searchParams.get('dry_run')).toBe('true');
    expect(r.headers.get('content-type')).toBe('application/json');
    expect(await r.json()).toEqual({ name: 'K' });
  });

  test('a missing required input or an unknown argument is a tool error naming it', () => {
    expect(() => operationRequest(secretsSet, { body: {} })).toThrow('secrets.set needs "workspaceId".');
    expect(() => operationRequest(secretsSet, { workspaceId: 'w' })).toThrow('secrets.set needs "body".');
    expect(() => operationRequest(secretsSet, { workspaceId: 'w', body: {}, name: 'K' })).toThrow('takes no "name"');
  });

  test('a path value never moves the request to another route', () => {
    for (const workspaceId of ['..', '.', '', 'a/b', 'a\\b', '../../usage']) {
      expect(() => operationRequest(secretsSet, { workspaceId, body: {} })).toThrow('is not a valid workspaceId');
    }
    // An encoded dot segment stays one literal segment.
    expect(new URL(operationRequest(secretsSet, { workspaceId: '%2e%2e', body: {} }).url).pathname).toBe('/v1/workspaces/%252e%252e/secrets');
  });
});

describe('the signed caller header', () => {
  const caller = { tokenId: '0b6f7a9e-1111-4222-8333-944455556666', sessionId: 'b1c2d3e4-1111-4222-8333-944455556666' };

  test('round-trips; no session or approval reads back as null', () => {
    expect(verifyCaller(signCaller(caller, 1_000), 2_000)).toEqual({ ...caller, approvedExecutionId: null });
    expect(verifyCaller(signCaller({ tokenId: caller.tokenId, sessionId: null }, 1_000), 2_000)).toEqual({ tokenId: caller.tokenId, sessionId: null, approvedExecutionId: null });
    const approved = { ...caller, approvedExecutionId: 'e1e2e3e4-1111-4222-8333-944455556666' };
    expect(verifyCaller(signCaller(approved, 1_000), 2_000)).toEqual(approved);
  });

  test('a changed token, a forged signature, two joined headers or an expired one is refused', () => {
    const signed = signCaller(caller, 1_000);
    const [, session, approved, expiry, mac] = signed.split('.');
    expect(verifyCaller(`ffffffff-1111-4222-8333-944455556666.${session}.${approved}.${expiry}.${mac}`, 2_000)).toBeNull();
    // An approval cannot be added to a signed caller.
    expect(verifyCaller(`${caller.tokenId}.${session}.0b6f7a9e-0000-4000-8000-000000000000.${expiry}.${mac}`, 2_000)).toBeNull();
    expect(verifyCaller(`${signed.slice(0, -2)}xx`, 2_000)).toBeNull();
    expect(verifyCaller(`${signed}, ${signed}`, 2_000)).toBeNull();
    expect(verifyCaller(signed, 1_000 + 6 * 60_000)).toBeNull();
    expect(verifyCaller('', 2_000)).toBeNull();
  });
});

describe('a text/event-stream answer', () => {
  const eventsStream: CatalogOperation = {
    operation: { id: 'events.stream', action: 'project.trigger.read', exposure: 'agent', method: 'GET', summary: 'Tail the workspace event log', tags: [] },
    method: 'GET',
    path: '/v1/workspaces/:workspaceId/events/stream',
    parameters: [{ name: 'workspaceId', in: 'path', required: true, schema: { type: 'string' } }],
    body: null,
    bodyRequired: false,
  };
  const encoder = new TextEncoder();
  const sse = (body: ReadableStream<Uint8Array>) => new Response(body, { headers: { 'content-type': 'text/event-stream' } });
  /** The connector's clock: a wait ends only when the test ends it. */
  function run(answer: Response) {
    installOperationExecutor(async () => answer);
    const waits: number[] = [];
    let elapse = () => {};
    const window = new Promise<void>((resolve) => { elapse = resolve; });
    const ctx: AgentToolContext<never> = {
      state: {
        projectId: 'w1', connectorId: 'c1', connectionId: 'n1', service: 'kortix',
        get data(): never { throw new Error('the kortix connector keeps no account data'); },
      },
      update: async () => { throw new Error('the kortix connector keeps no account data'); },
      now: () => 0,
      sleep: (ms) => { waits.push(ms); return window; },
      inProcessCaller: { tokenId: '0b6f7a9e-1111-4222-8333-944455556666', sessionId: null },
    };
    return { result: operationTool(eventsStream).run({ workspaceId: 'w1' }, ctx), waits, elapse };
  }

  test('a live tail answers what arrived in the window, then is cancelled', async () => {
    let cancelled = false;
    let call: ReturnType<typeof run> | undefined;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(': tail after 7.0\n\n'));
        controller.enqueue(encoder.encode('id: 7.1\ndata: {"type":"a"}\n\n'));
        // A frame cut by the window: its id is not a cursor yet.
        controller.enqueue(encoder.encode('id: 7.2\nda'));
      },
      // The connector read every queued byte: the window ends now, the stream stays open.
      pull: () => call?.elapse(),
      cancel: () => { cancelled = true; },
    });
    call = run(sse(body));
    expect(await call.result).toEqual({
      status: 200,
      data: ': tail after 7.0\n\nid: 7.1\ndata: {"type":"a"}\n\n',
      stream: { complete: false, last_event_id: '7.1', note: expect.stringContaining(`first ${STREAM_WINDOW_MS / 1000} s`) },
    });
    expect(call.waits).toEqual([STREAM_WINDOW_MS]);
    expect(cancelled).toBe(true);
  });

  test('a stream that ends in the window answers its whole text, as any other body', async () => {
    const text = 'data: {"type":"phase"}\n\ndata: {"type":"done"}\n\n';
    const call = run(sse(new ReadableStream({ start(controller) { controller.enqueue(encoder.encode(text)); controller.close(); } })));
    expect(await call.result).toEqual({ status: 200, data: text });
  });

  test('a tail that sends more than the cap answers whole frames up to the cap, then is cancelled', async () => {
    let cancelled = false;
    let n = 0;
    const call = run(sse(new ReadableStream<Uint8Array>({
      pull: (controller) => controller.enqueue(encoder.encode(`id: 9.${n}\ndata: {"n":${n++},"pad":"${'x'.repeat(1_000)}"}\n\n`)),
      cancel: () => { cancelled = true; },
    })));
    const { status, data, stream } = (await call.result) as { status: number; data: string; stream: { complete: boolean; last_event_id: string } };
    expect([status, stream.complete]).toEqual([200, false]);
    expect(data.length).toBeLessThanOrEqual(MAX_STREAM_TEXT);
    // Whole frames only: the last one kept is the cursor to read on from.
    const frames = data.split('\n\n');
    expect(frames.pop()).toBe('');
    expect(frames.at(-1)).toStartWith(`id: ${stream.last_event_id}\ndata: {"n":${frames.length - 1},`);
    expect(cancelled).toBe(true);
  });

  test('a first event larger than the cap is answered whole, so its id moves the cursor on', async () => {
    let cancelled = false;
    // A legal event: its data is within the event log's 256 KiB, its frame past the cap.
    const big = `id: 9.1\ndata: {"pad":"${'x'.repeat(256_100)}"}\n\n`;
    const call = run(sse(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(': tail after 9.0\n\n'));
        controller.enqueue(encoder.encode(big));
        controller.enqueue(encoder.encode('id: 9.2\ndata: {"next":true}\n\n'));
      },
      cancel: () => { cancelled = true; },
    })));
    expect(big.length).toBeGreaterThan(MAX_STREAM_TEXT);
    expect(await call.result).toEqual({
      status: 200,
      data: `: tail after 9.0\n\n${big}`,
      stream: { complete: false, last_event_id: '9.1', note: expect.any(String) },
    });
    expect(cancelled).toBe(true);
  });

  /** An event frame of exactly `size` characters. */
  const eventFrame = (id: string, size: number) => {
    const head = `id: ${id}\ndata: "`;
    return `${head}${'x'.repeat(size - head.length - 3)}"\n\n`;
  };

  test('an event of exactly MAX_EVENT_TEXT is answered whole, also when its end arrives in the next chunk', async () => {
    const frame = eventFrame('9.1', MAX_EVENT_TEXT);
    const call = run(sse(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(frame.slice(0, -1)));
        controller.enqueue(encoder.encode('\n'));
        controller.enqueue(encoder.encode('id: 9.2\ndata: {}\n\n'));
      },
    })));
    expect(await call.result).toEqual({
      status: 200,
      data: frame,
      stream: { complete: false, last_event_id: '9.1', note: expect.any(String) },
    });
  });

  const oversized = eventFrame('9.1', MAX_EVENT_TEXT + 1);
  test.each([
    ['arrives unended, chunk by chunk', ['id: 9.1\ndata: "', ...Array.from({ length: 17 }, () => 'x'.repeat(65_536))]],
    ['arrives whole in one chunk', [oversized]],
    ['arrives whole across chunks', [oversized.slice(0, 300_000), oversized.slice(300_000, 900_000), oversized.slice(900_000)]],
  ])('an event larger than any call answers is a tool error, and the tail is cancelled: it %s', async (_, chunks) => {
    let cancelled = false;
    const call = run(sse(new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        controller.enqueue(encoder.encode('id: 9.2\ndata: {}\n\n'));
      },
      cancel: () => { cancelled = true; },
    })));
    const error = await call.result.then(() => null, (cause: unknown) => cause);
    expect(error).toBeInstanceOf(ToolInputError);
    expect(String(error)).toContain(`more than ${MAX_EVENT_TEXT} characters`);
    expect(cancelled).toBe(true);
  });
});
