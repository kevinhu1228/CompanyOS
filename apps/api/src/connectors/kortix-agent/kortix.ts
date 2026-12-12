/**
 * The `kortix` connector: the Kortix API as a connector. Its tools are the
 * operations of the API that agents may reach (`x-kortix-exposure: agent`),
 * read from the routes at boot (`shared/operation-registry.ts`). A call runs
 * the route in this process as its caller (`shared/in-process-caller.ts`), so
 * the caller's IAM role decides in the handler, as for a direct API call; the
 * gateway already decided the call's rules, holds and approvals.
 *
 * Design: `.agents/skills/learnings/work/kortix-surface/README.md`.
 */
import { allOperations, type CatalogOperation } from '../../shared/operation-registry';
import { runInProcess } from '../../shared/in-process-caller';
import { DESTRUCTIVE, READ, WRITE, ToolInputError, type AgentTool } from './tool';

/** The host of an in-process request: never resolved, never leaves the process. */
const IN_PROCESS_ORIGIN = 'http://kortix.in-process';
/** The longest response body text a tool error repeats. */
const MAX_ERROR_TEXT = 2_000;
/** How long a call reads a `text/event-stream` answer: a live tail never ends by itself. */
export const STREAM_WINDOW_MS = 10_000;
/** The most stream text a call keeps of a run of frames. */
export const MAX_STREAM_TEXT = 256_000;
/**
 * The largest first event a call still answers whole when it alone passes
 * MAX_STREAM_TEXT: 4x the event log's 256 KiB data limit, so a legal event fits.
 */
export const MAX_EVENT_TEXT = 1_048_576;

/** The text through its last whole frame. */
const wholeFrames = (text: string) => /^[\s\S]*\n\n/.exec(text)?.[0] ?? '';

/**
 * What an open stream answers: its whole frames within MAX_STREAM_TEXT. When
 * those hold no event (`id:`) but an event started, the cap never cuts it: the
 * frames through that first event, whole, so its id is a cursor to read on
 * from; null while it still arrives. A first event that ends, or can only end,
 * past MAX_EVENT_TEXT is a tool error: no answer ever holds more.
 */
function openStreamText(text: string): string | null {
  const capped = wholeFrames(text.slice(0, MAX_STREAM_TEXT));
  const event = text.search(/^id:/m);
  if (event === -1 || /^id:/m.test(capped)) return capped;
  const end = text.indexOf('\n\n', event);
  // An unended event needs at least one more character (its last newline).
  if ((end === -1 ? text.length + 1 : end + 2) > MAX_EVENT_TEXT) {
    throw new ToolInputError(`The stream sent one event of more than ${MAX_EVENT_TEXT} characters, more than a call answers. Read it on the HTTP route (EventSource, \`kortix events tail\`).`);
  }
  return end === -1 ? null : text.slice(0, end + 2);
}

/**
 * Read an SSE body until it ends, STREAM_WINDOW_MS pass or MAX_STREAM_TEXT
 * arrive (MAX_EVENT_TEXT for a first event larger than that), then cancel it:
 * the route's cancel closes its tail.
 */
async function readStream(body: ReadableStream<Uint8Array>, sleep: (ms: number) => Promise<void>): Promise<{ text: string; complete: boolean }> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const window = sleep(STREAM_WINDOW_MS).then(() => null);
  let text = '';
  try {
    // Past MAX_STREAM_TEXT, read on only while the first event is unended (openStreamText bounds it).
    while (text.length < MAX_STREAM_TEXT || openStreamText(text) === null) {
      const chunk = await Promise.race([reader.read(), window]);
      if (!chunk) break;
      if (chunk.done) return { text: text + decoder.decode(), complete: true };
      text += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  // null: the window ended inside the first event, so no event is whole yet.
  return { text: openStreamText(text) ?? wholeFrames(text.slice(0, MAX_STREAM_TEXT)), complete: false };
}

/** The tool input: path and query parameters as properties, the JSON body as `body`. */
export function operationInputSchema(op: CatalogOperation): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  for (const p of op.parameters) {
    properties[p.name] = { ...p.schema, ...(p.description ? { description: p.description } : {}) };
    if (p.required) required.push(p.name);
  }
  if (op.body) {
    properties.body = { ...op.body, description: 'The JSON request body.' };
    if (op.bodyRequired) required.push('body');
  }
  return { type: 'object', properties, ...(required.length ? { required } : {}), additionalProperties: false };
}

/** The request an operation call makes: path parameters filled, query parameters set, the body as JSON. */
export function operationRequest(op: CatalogOperation, args: Record<string, unknown>): Request {
  let path = op.path;
  const query = new URLSearchParams();
  for (const p of op.parameters) {
    const value = args[p.name];
    if (value === undefined || value === null) {
      if (p.required) throw new ToolInputError(`${op.operation.id} needs "${p.name}".`);
      continue;
    }
    const text = typeof value === 'object' ? JSON.stringify(value) : String(value);
    if (p.in === 'path') {
      // A path value names one segment: it never moves the request to another route.
      if (text === '' || text === '.' || text === '..' || /[/\\]/.test(text)) {
        throw new ToolInputError(`${op.operation.id}: "${p.name}" is not a valid ${p.name}.`);
      }
      path = path.replace(new RegExp(`:${p.name}(\\{[^}]*\\})?(?=/|$)`), encodeURIComponent(text));
    } else query.set(p.name, text);
  }
  const known = new Set([...op.parameters.map((p) => p.name), 'body']);
  const unknown = Object.keys(args).filter((k) => !known.has(k));
  if (unknown.length) throw new ToolInputError(`${op.operation.id} takes no ${unknown.map((k) => `"${k}"`).join(', ')}. Describe it for its input.`);
  const hasBody = op.body !== null && args.body !== undefined;
  if (op.bodyRequired && !hasBody) throw new ToolInputError(`${op.operation.id} needs "body".`);
  const qs = query.toString();
  // The URL parser must leave the path as built: the request runs the route that was decided.
  if (new URL(`${IN_PROCESS_ORIGIN}${path}`).pathname !== path) {
    throw new ToolInputError(`${op.operation.id}: the parameters do not name one ${op.path} route.`);
  }
  return new Request(`${IN_PROCESS_ORIGIN}${path}${qs ? `?${qs}` : ''}`, {
    method: op.method,
    headers: hasBody ? { 'content-type': 'application/json' } : {},
    ...(hasBody ? { body: JSON.stringify(args.body) } : {}),
  });
}

export function operationTool(op: CatalogOperation): AgentTool<never> {
  const { operation } = op;
  const summary = operation.summary ?? operation.id;
  return {
    name: operation.id,
    title: summary,
    description: `${summary}. ${op.method} ${op.path}; needs ${operation.action === 'none' ? 'no IAM action' : `the IAM action ${operation.action}`}.`,
    inputSchema: operationInputSchema(op),
    annotations: op.method === 'GET' ? READ : op.method === 'DELETE' ? DESTRUCTIVE : WRITE,
    async run(args, ctx) {
      if (!ctx.inProcessCaller) {
        throw new ToolInputError('The kortix connector acts as its caller: call it with an account token (a session, the CLI, an API key).');
      }
      const response = await runInProcess(operationRequest(op, args), ctx.inProcessCaller);
      const { text, complete } =
        response.body && response.headers.get('content-type')?.startsWith('text/event-stream')
          ? await readStream(response.body, ctx.sleep)
          : { text: await response.text(), complete: true };
      if (!response.ok) throw new ToolInputError(`${operation.id} answered HTTP ${response.status}: ${text.slice(0, MAX_ERROR_TEXT)}`);
      if (!complete) {
        return {
          status: response.status,
          data: text,
          stream: {
            complete: false,
            last_event_id: [...text.matchAll(/^id: ?(.*)$/gm)].at(-1)?.[1] ?? null,
            note: `A live stream: this is what it sent in the first ${STREAM_WINDOW_MS / 1000} s, then the call closed it. Pass last_event_id as the operation's cursor to read on (null: no whole event arrived; call it again with the same cursor).`,
          },
        };
      }
      let data: unknown = text;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        // A non-JSON body stays text.
      }
      return { status: response.status, data };
    },
  };
}

// replica-local: built once from this process's route registry, on first use.
let tools: readonly AgentTool<never>[] | null = null;

/** Every `agent` operation as a tool, in id order. */
export function kortixOperationTools(): readonly AgentTool<never>[] {
  // Never cache the empty list of a registry app.ts has not installed yet:
  // it would hide every operation for the life of the process.
  if (!tools?.length) {
    tools = allOperations()
      .filter((op) => op.operation.exposure === 'agent')
      .sort((a, b) => a.operation.id.localeCompare(b.operation.id))
      .map(operationTool);
  }
  return tools;
}

/** The operation registry is installed (app.ts), so the `kortix` tool list is whole. */
export function kortixToolsReady(): boolean {
  return allOperations().length > 0;
}
