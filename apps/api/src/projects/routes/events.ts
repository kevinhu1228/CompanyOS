/**
 * The workspace event log over HTTP (projects/events/).
 *
 *   GET  /{ws}/events                 a page of the log: newest first, or a tail with `after`
 *   GET  /{ws}/events/types           the types seen in the last 30 days, with counts
 *   GET  /{ws}/events/stream          a live tail (text/event-stream) from `after`
 *   GET  /{ws}/events/{eventId}       one event, its causes, its effects, the sessions it started
 *   POST /{ws}/events                 emit custom events (one, or `{ events: [...] }`)
 *
 * Reading takes `project.trigger.read`: the log is what triggers react to.
 * Emitting takes `project.trigger.fire`: an event can fire every trigger that
 * names its type. An agent session's credential reads and emits as itself.
 */
import type { Context } from 'hono';
import { workspaceEventCatalog } from '../events/catalog';
import { createRoute, z } from '@hono/zod-openapi';
import type { AppEnv } from '../../types';
import { PROJECT_ACTIONS } from '../../iam';
import { assertAgentScope, isProjectSessionPrincipal } from '../../iam/agent-scope';
import { callerKortixSessionId } from '../../middleware/caller-session';
import { auth, errors, json, lenientBody } from '../../openapi';
import { readJsonObject } from '../../shared/http-body';
import { bodyLimit } from 'hono/body-limit';
import { EVENT_DATA_MAX_BYTES, EVENT_EMIT_MAX_BATCH } from '../../events/envelope';
import { isUuid } from '../../shared/validate';
import { workspaceIdParam } from '../../shared/route-params';
import { onWorkspaceEvent } from '../../shared/pg-broadcast';
import { eventTypeCounts, headCursor, isEventCursor, listEvents, type EventQuery } from '../../events/log';
import { assertProjectCapability, loadProjectForUser } from '../lib/access';
import { projectsApp } from '../lib/app';
import { emitEvents, eventDetail, handledSummaries, type EventEmitter } from '../events/service';
import { publicEvent, visibleEvents, type EventReader } from '../events/visibility';
import { waitForRoom } from '../events/tail';
import type { RunAuthorizer } from '../events/emit';
import { assertMayRunAgent } from '../lib/http-agent-access';
import { handlerAgentName, handlerAppProblem } from '../lib/handler-agent';
import { projectCapabilityAllowed } from '../lib/http-project-access';
import type { WorkspaceEvent } from '../../events/envelope';

const EventSchema = z.object({
  id: z.string(),
  position: z.number().openapi({ description: 'For display: unique and rising, with gaps.' }),
  cursor: z.string().openapi({ description: 'Resume after this event with `after=<cursor>`. Opaque.' }),
  handled: z.enum(['handled', 'pending', 'failed', 'skipped', 'ignored']).optional().openapi({ description: 'What happened to it, from its handler runs (list and tail).' }),
  handlers: z.number().optional().openapi({ description: 'How many handler runs it queued (list and tail).' }),
  type: z.string(),
  source: z.string(),
  subject: z.string().nullable(),
  time: z.string(),
  recorded_at: z.string(),
  data: z.record(z.string(), z.unknown()),
  actor: z.object({ type: z.string(), id: z.string().nullable() }).nullable(),
  session_id: z.string().nullable(),
  caused_by: z.string().nullable(),
  root_id: z.string(),
  depth: z.number(),
});

const listQuery = z.object({
  after: z.string().optional().openapi({ description: "Events after this cursor (an event's `cursor`, or `head_cursor`), oldest first: a tail that never misses a late commit." }),
  before: z.string().optional().openapi({ description: "Events before this cursor (an event's `cursor`), newest first." }),
  limit: z.string().optional().openapi({ description: 'At most this many events (1–500, default 50).' }),
  type: z.string().optional().openapi({ description: 'Type globs, comma-separated: `slack.*,*.message.received`.' }),
  source: z.string().optional().openapi({ description: 'Source globs, comma-separated: `app:shop,session:*`.' }),
  subject: z.string().optional().openapi({ description: 'One subject: a thread, a session, a goal.' }),
  session_id: z.string().optional().openapi({ description: 'Events about or from this session.' }),
  root: z.string().optional().openapi({ description: 'Every event of the chain that starts at this event id.' }),
  handled: z.enum(['handled', 'pending', 'failed', 'skipped', 'ignored']).optional().openapi({ description: 'Only events in this state.' }),
});

type Loaded = NonNullable<Awaited<ReturnType<typeof loadProjectForUser>>>;

/** The project, the flag and the capability, or the error response. */
async function authorize(c: Context<AppEnv>, action: string): Promise<{ loaded: Loaded } | { response: Response }> {
  const projectId = workspaceIdParam(c) ?? '';
  const loaded = await loadProjectForUser(c, projectId, 'read');
  if (!loaded) return { response: c.json({ error: 'Not found' }, 404) };
  assertAgentScope(c, action);
  await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, action);
  return { loaded };
}

/** The caller's direct grant; session, thread and run grants are decided per reader (visibility.ts). */
function readerAudiences(_c: Context<AppEnv>, loaded: Loaded): string[] {
  return [`user:${loaded.userId}`];
}

/**
 * The emitter's right to start a matched handler's agent, as a manual fire
 * checks it (`project.trigger.fire`). A `default` agent resolves the way a
 * session start resolves it; each name is checked once per request.
 */
function emitterRunAuthorizer(c: Context<AppEnv>, loaded: Loaded): RunAuthorizer {
  const names = new Map<string, Promise<string>>();
  const verdicts = new Map<string, Promise<string | null>>();
  return async (spec) => {
    // An App target runs code: the emitter must be allowed to use that App.
    if (spec.target?.app) {
      const app = spec.target.app;
      let verdict = verdicts.get(`app:${app}`);
      if (!verdict) verdicts.set(`app:${app}`, (verdict = handlerAppProblem(c, loaded, app).then((problem) => (problem ? `the emitter may not use App "${app}", so it does not run through this handler` : null))));
      return verdict;
    }
    // A pinned handler prompts its pinned session, whose own agent runs.
    const key = `${spec.agent}|${spec.sessionMode === 'pinned' ? spec.pinnedSessionId : ''}`;
    let name = names.get(key);
    if (!name) names.set(key, (name = handlerAgentName(loaded.row, spec)));
    const agent = await name;
    let verdict = verdicts.get(agent);
    if (!verdict) {
      verdict = assertMayRunAgent(c, loaded.row.accountId, loaded.row.projectId, agent, PROJECT_ACTIONS.PROJECT_TRIGGER_FIRE)
        .then(() => null)
        .catch(() => `the emitter may not run the ${agent} agent, so it cannot start it through this handler`);
      verdicts.set(agent, verdict);
    }
    return verdict;
  };
}


const HANDLED_STATES = ['handled', 'pending', 'failed', 'skipped', 'ignored'] as const;

/** A full batch at the data cap, plus room for each envelope: the emit body is refused past it before anything parses it. */
const EMIT_BODY_MAX_BYTES = EVENT_EMIT_MAX_BATCH * (EVENT_DATA_MAX_BYTES + 4 * 1024);
const EMIT_BODY_LIMIT = bodyLimit({
  maxSize: EMIT_BODY_MAX_BYTES,
  onError: (c) => c.json({ error: `the request body is over ${Math.floor(EMIT_BODY_MAX_BYTES / 1024 / 1024)} MiB`, code: 'payload_too_large' }, 413),
});

/** Who reads: the person, and the session credential they call with. */
function readerOf(c: Context<AppEnv>, loaded: Loaded): EventReader {
  return { loaded, binding: callerKortixSessionId(c) };
}

function csv(value: string | undefined): string[] | undefined {
  const list = value?.split(',').map((part) => part.trim()).filter(Boolean);
  return list && list.length > 0 ? list.slice(0, 20) : undefined;
}


function parseListQuery(c: Context<AppEnv>, loaded: Loaded): EventQuery | { error: string } {
  const q = c.req.query();
  const after = q.after || null;
  const before = q.before || null;
  if (after && !isEventCursor(after)) return { error: "after must be an event's cursor" };
  if (before && !isEventCursor(before)) return { error: "before must be an event's cursor" };
  if (q.root !== undefined && !isUuid(q.root)) return { error: 'root must be an event id' };
  const handled = q.handled || null;
  if (handled && !HANDLED_STATES.includes(handled as never)) return { error: `handled must be one of ${HANDLED_STATES.join(', ')}` };
  return {
    after,
    before,
    limit: q.limit ? Number(q.limit) || 50 : 50,
    types: csv(q.type),
    sources: csv(q.source),
    subject: q.subject || null,
    sessionId: q.session_id || null,
    rootId: q.root || null,
    handled: handled as EventQuery['handled'],
    audiences: readerAudiences(c, loaded),
  };
}

const STREAM_POLL_MS = 5_000;
const STREAM_HEARTBEAT_MS = 15_000;
/** Bytes a tail may hold for a client that does not read; past it the tail waits. */
const STREAM_HIGH_WATER_BYTES = 1024 * 1024;
/** A client that reads nothing for this long is closed; it resumes from its last `id:` with `after`. */
const STREAM_STALL_MS = 30_000;
/** Open tails one API process serves per workspace and per person; past either, 429 `too_many_tails`. */
export const TAILS_PER_WORKSPACE = 32;
export const TAILS_PER_PERSON = 8;
// replica-local: each API process caps the tails it serves itself.
const openTails = new Map<string, number>();

/** Take a tail slot for the workspace and the person, or null when either is full. Release it exactly once. */
export function takeTailSlot(projectId: string, userId: string): (() => void) | null {
  const keys = [`w:${projectId}`, `p:${projectId}:${userId}`];
  if ((openTails.get(keys[0]!) ?? 0) >= TAILS_PER_WORKSPACE || (openTails.get(keys[1]!) ?? 0) >= TAILS_PER_PERSON) return null;
  for (const key of keys) openTails.set(key, (openTails.get(key) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    for (const key of keys) {
      const left = (openTails.get(key) ?? 1) - 1;
      if (left > 0) openTails.set(key, left);
      else openTails.delete(key);
    }
  };
}

/**
 * A live tail: `data: <event json>` frames from `after`, a comment heartbeat
 * every 15 s, only the events this reader may read. Backpressure: the tail
 * writes only while the client reads (at most STREAM_HIGH_WATER_BYTES queued),
 * and closes a client that stalls for STREAM_STALL_MS. One process serves at
 * most TAILS_PER_WORKSPACE tails of a workspace and TAILS_PER_PERSON of a person.
 */
function tailResponse(c: Context<AppEnv>, reader: EventReader, query: EventQuery): Response {
  const projectId = reader.loaded.row.projectId;
  const release = takeTailSlot(projectId, reader.loaded.userId);
  if (!release) {
    return c.json({ error: 'Too many live event tails are open for this workspace or person; close one, or page with after=', code: 'too_many_tails' }, 429);
  }
  const encoder = new TextEncoder();
  let cursor = query.after!;
  let closed = false;
  let wake: (() => void) | null = null;
  const unsubscribe = onWorkspaceEvent((changed) => {
    if (changed === projectId) wake?.();
  });
  const signal = c.req.raw.signal;
  return new Response(
    new ReadableStream<Uint8Array>(
      {
        async start(controller) {
          const close = () => {
            if (closed) return;
            closed = true;
            unsubscribe();
            release();
            wake?.();
            try {
              controller.close();
            } catch {
              // Already closed by the client.
            }
          };
          signal.addEventListener('abort', close, { once: true });
          const room = () => waitForRoom({ desiredSize: () => controller.desiredSize, closed: () => closed, stallMs: STREAM_STALL_MS });
          let lastWrite = Date.now();
          controller.enqueue(encoder.encode(`: tail after ${cursor}\n\n`));
          while (!closed) {
            const page = await listEvents(projectId, { ...query, after: cursor, before: null, limit: 200 }).catch(() => []);
            const visible = await visibleEvents(reader, page).catch(() => []);
            const summaries = await handledSummaries(reader.loaded.row.projectId, visible.map((event) => event.id)).catch(() => new Map());
            const events = visible.map((event) => ({ ...event, ...summaries.get(event.id) }));
            for (const event of events) {
              if (!(await room())) {
                close();
                break;
              }
              controller.enqueue(encoder.encode(`id: ${event.cursor}\ndata: ${JSON.stringify(publicEvent(event))}\n\n`));
              lastWrite = Date.now();
            }
            if (closed) break;
            // Hidden events move the cursor too: the next page starts after them.
            if (page.length > 0) cursor = page[page.length - 1]!.cursor;
            if (page.length === 200) continue;
            if (Date.now() - lastWrite >= STREAM_HEARTBEAT_MS && (controller.desiredSize ?? 1) > 0) {
              controller.enqueue(encoder.encode(': heartbeat\n\n'));
              lastWrite = Date.now();
            }
            await new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, STREAM_POLL_MS);
              wake = () => {
                clearTimeout(timer);
                resolve();
              };
            });
            wake = null;
          }
        },
        cancel() {
          closed = true;
          unsubscribe();
          release();
          wake?.();
        },
      },
      new ByteLengthQueuingStrategy({ highWaterMark: STREAM_HIGH_WATER_BYTES }),
    ),
    { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' } },
  );
}

export function registerEventsRoutes(): void {
  // Before the route's body validation reads the body (POST only: a list or a tail has none).
  projectsApp.on('POST', '/:workspaceId/events', EMIT_BODY_LIMIT);
  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/events',
      tags: ['events'],
      summary: 'Read the workspace event log',
      description:
        'Every occurrence in the workspace, in order: messages, webhooks, schedules, connector and App events, sessions, and custom events. ' +
        "Newest first by default; with `after` (an event's `cursor`, or `head_cursor`), oldest first from there: a tail that never misses a late commit. `position` is for display.",
      ...auth,
      request: { params: z.object({ workspaceId: z.string() }), query: listQuery },
      responses: {
        200: json(z.object({ events: z.array(EventSchema), head_cursor: z.string() }), 'A page of the log, and where a tail that starts now begins'),
        ...errors(400, 403, 404),
      },
    }),
    async (c) => {
      const auth = await authorize(c, PROJECT_ACTIONS.PROJECT_TRIGGER_READ);
      if ('response' in auth) return auth.response as never;
      const query = parseListQuery(c, auth.loaded);
      if ('error' in query) return c.json({ error: query.error }, 400);
      const projectId = auth.loaded.row.projectId;
      const [page, head_cursor] = await Promise.all([listEvents(projectId, query), headCursor()]);
      // A page can hold fewer than `limit` events: the ones this reader may not read are left out.
      const visible = await visibleEvents(readerOf(c, auth.loaded), page);
      const summaries = await handledSummaries(projectId, visible.map((event) => event.id));
      const events = visible.map((event) => ({ ...publicEvent(event), ...summaries.get(event.id) }));
      return c.json({ events, head_cursor }, 200);
    },
  );

  // Before `/events/{eventId}`: `catalog` is no event id.
  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/events/catalog',
      tags: ['events'],
      summary: 'Every event type the workspace can listen to',
      description:
        'Grouped by what emits it: Kortix itself, each channel the workspace connected, and each App connector. Each type ' +
        'comes with a title, a description, its subject pattern and the data fields a trigger prompt reads as ' +
        '`{{ event.data.<field> }}`. `recorded: when_listened` types are recorded only while a trigger names them.',
      ...auth,
      request: { params: z.object({ workspaceId: z.string() }) },
      responses: {
        200: json(z.object({ sources: z.array(z.object({
          kind: z.enum(['kortix', 'channel', 'app']),
          connector: z.string().nullable(),
          title: z.string(),
          events: z.array(z.object({
            type: z.string(), title: z.string(), description: z.string(), subject: z.string(),
            data: z.record(z.string(), z.object({ type: z.string(), description: z.string() })),
            recorded: z.enum(['always', 'when_listened']).optional(),
          })),
        })) }), 'Event types by source'),
        ...errors(403, 404),
      },
    }),
    async (c) => {
      const auth = await authorize(c, PROJECT_ACTIONS.PROJECT_TRIGGER_READ);
      if ('response' in auth) return auth.response as never;
      return c.json({ sources: await workspaceEventCatalog(auth.loaded.row.projectId) }, 200);
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/events/types',
      tags: ['events'],
      summary: 'The event types of the workspace',
      description: 'Every type recorded in the last `days` days (default 30, at most 90), with its count and when it was last seen, most frequent first.',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string() }),
        query: z.object({ days: z.string().optional(), prefix: z.string().optional() }),
      },
      responses: {
        200: json(z.object({ types: z.array(z.object({ type: z.string(), count: z.number(), last_at: z.string() })) }), 'Types with counts'),
        ...errors(403, 404),
      },
    }),
    async (c) => {
      const auth = await authorize(c, PROJECT_ACTIONS.PROJECT_TRIGGER_READ);
      if ('response' in auth) return auth.response as never;
      const days = Math.min(Math.max(Number(c.req.query('days')) || 30, 1), 90);
      // The route asks project.trigger.read: the reader holds that capability. A `runs` event reads only for
      // who may open one of its runs, which a count cannot ask per event: those types are left out.
      const held = ['perm:project.trigger.read'];
      if (await projectCapabilityAllowed(c, auth.loaded.userId, auth.loaded.row.accountId, auth.loaded.row.projectId, PROJECT_ACTIONS.PROJECT_GITOPS_READ)) held.push('perm:project.gitops.read');
      const types = await eventTypeCounts(auth.loaded.row.projectId, new Date(Date.now() - days * 86_400_000), c.req.query('prefix') || undefined, [...readerAudiences(c, auth.loaded), ...held]);
      return c.json({ types }, 200);
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/events/stream',
      tags: ['events'],
      summary: 'Tail the workspace event log',
      description:
        'A text/event-stream of events after `after` (default: the current head), with the same filters as the list. ' +
        "Each frame is `id: <the event's cursor>` and `data: <event json>`; reconnect with `after=<last id>`. A comment line every 15 s keeps the connection open.",
      ...auth,
      request: { params: z.object({ workspaceId: z.string() }), query: listQuery },
      responses: {
        200: { description: 'The live tail', content: { 'text/event-stream': { schema: z.any() } } },
        ...errors(400, 403, 404),
      },
    }),
    async (c) => {
      const auth = await authorize(c, PROJECT_ACTIONS.PROJECT_TRIGGER_READ);
      if ('response' in auth) return auth.response as never;
      const query = parseListQuery(c, auth.loaded);
      if ('error' in query) return c.json({ error: query.error }, 400);
      const projectId = auth.loaded.row.projectId;
      // A browser's EventSource reconnects with Last-Event-ID: the cursor of the last frame it read.
      const lastEventId = c.req.header('last-event-id');
      const after = query.after ?? (lastEventId && isEventCursor(lastEventId) ? lastEventId : await headCursor());
      return tailResponse(c, readerOf(c, auth.loaded), { ...query, after }) as never;
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/events/{eventId}',
      tags: ['events'],
      summary: 'One event and its place in the graph',
      description:
        'The event, the chain of events that caused it (nearest first), the events it caused, the sessions it started, and what happened to it: ' +
        '`handled` (a handler run fired), `pending`, `failed`, `skipped` (every run was held) or `ignored` (no handler names it), with each handler run.',
      ...auth,
      request: { params: z.object({ workspaceId: z.string(), eventId: z.string() }) },
      responses: {
        200: json(
          z.object({
            event: EventSchema,
            causes: z.array(EventSchema),
            effects: z.array(EventSchema),
            sessions: z.array(z.object({ session_id: z.string(), agent: z.string(), trigger_slug: z.string().nullable(), created_at: z.string() })),
            handled: z.enum(['handled', 'pending', 'failed', 'skipped', 'ignored']),
            handlers: z.array(
              z.object({
                run_id: z.string(),
                trigger: z.string(),
                source: z.string(),
                status: z.enum(['queued', 'running', 'fired', 'skipped', 'failed']),
                reason: z.string().nullable(),
                session_id: z.string().nullable(),
                attempts: z.number(),
                at: z.string(),
              }),
            ),
          }),
          'The event with its causes, effects, sessions and handler runs',
        ),
        ...errors(400, 403, 404),
      },
    }),
    async (c) => {
      const auth = await authorize(c, PROJECT_ACTIONS.PROJECT_TRIGGER_READ);
      if ('response' in auth) return auth.response as never;
      const eventId = c.req.param('eventId');
      if (!isUuid(eventId)) return c.json({ error: 'Invalid event id' }, 400);
      const detail = await eventDetail(readerOf(c, auth.loaded), eventId, readerAudiences(c, auth.loaded));
      if (!detail) return c.json({ error: 'Not found' }, 404);
      return c.json(detail, 200);
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/events',
      tags: ['events'],
      summary: 'Emit custom events',
      description:
        'Record one event (`{ type, subject?, data?, time?, id?, caused_by? }`) or up to 100 (`{ events: [...] }`). ' +
        'A type is lower case `<domain>.<object>.<verb>`, outside the domains Kortix emits (`session`, `slack`, `email`, `app`, …). ' +
        '`id` is your own id: a retry with the same id returns the stored event. Every trigger with `on: { event }` that names the type fires, ' +
        'except one whose agent the caller may not run (a skipped run says so). A workspace records at most 100,000 custom events and 256 MiB of their data per UTC day (429 `event_quota`).',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string() }),
        body: {
          content: {
            'application/json': {
              schema: lenientBody({
                type: z.string().optional(),
                subject: z.string().optional(),
                data: z.record(z.string(), z.unknown()).optional(),
                time: z.string().optional(),
                id: z.string().optional(),
                caused_by: z.string().optional(),
                events: z.array(z.record(z.string(), z.unknown())).optional(),
              }),
            },
          },
        },
      },
      responses: {
        201: json(
          z.object({
            events: z.array(z.object({ id: z.string(), position: z.number(), type: z.string(), depth: z.number(), deduped: z.boolean(), handlers: z.number() })),
          }),
          'The recorded events; `deduped` when the id named a stored event; `handlers`: the handler runs queued',
        ),
        ...errors(400, 403, 404, 413, 429),
      },
    }),
    async (c) => {
      const auth = await authorize(c, PROJECT_ACTIONS.PROJECT_TRIGGER_FIRE);
      if ('response' in auth) return auth.response as never;
      const body = await readJsonObject(c);
      const session = isProjectSessionPrincipal(c) ? callerKortixSessionId(c) : null;
      const emitter: EventEmitter = session
        ? { source: `session:${session}`, actorType: 'session', actorId: session, sessionId: session }
        : { source: `person:${auth.loaded.userId}`, actorType: 'person', actorId: auth.loaded.userId, sessionId: null };
      const result = await emitEvents(auth.loaded.row.projectId, emitter, body, emitterRunAuthorizer(c, auth.loaded), readerOf(c, auth.loaded));
      if (!result.ok) return c.json({ error: result.error, code: result.code }, result.status);
      return c.json({ events: result.events.map(({ id, position, type, depth, deduped, handlers }) => ({ id, position, type, depth, deduped, handlers })) }, 201);
    },
  );
}
