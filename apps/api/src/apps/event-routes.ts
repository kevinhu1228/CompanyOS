/**
 * The routes an App calls with its own `KORTIX_APP_TOKEN`:
 *   POST   /v1/projects/:projectId/apps/:appId/events        emit events that fire `type: app` triggers (./events.ts)
 *   POST   /v1/projects/:projectId/apps/:appId/runs          ask to be called later: runAfter / runAt (../projects/lib/app-runs.ts)
 *   DELETE /v1/projects/:projectId/apps/:appId/runs/:runId   cancel a pending run
 *
 * Authenticated by the App's own `KORTIX_APP_TOKEN`, never a user credential,
 * so it is mounted BEFORE projectsApp, whose `/*` supabaseAuth would 401 it
 * (app.ts).
 */
import { createRoute, z } from '@hono/zod-openapi';
import { ConnectorEventsRefusal, connectorAccountForApp, ingestConnectorEvents, listenedConnectorEvents, parseConnectorEventsBody } from '../connectors/app-connector-events';
import type { Context, TypedResponse } from 'hono';
import { auth, errors, json, makeOpenApiApp } from '../openapi';
import { cancelAppRun, ingestAppEvents, insertAppRun, parseAppEventsBody } from '../projects/surface';
import { scheduleDelaySeconds } from './events';
import { EventQuotaError } from '../events/log';
import { bearerToken } from '../shared/bearer-token';
import { readJsonObject } from '../shared/http-body';
import { appEventTokenMatches } from './events';
import { scopedApp } from './route-access';
import { appEventRateLimited } from '../middleware/rate-limit';

export const appEventsApp = makeOpenApiApp();

const AppEvent = z.object({
  name: z.string().openapi({ description: 'Event name, such as reply.received. Filter on it with `event.name`.' }),
  data: z.record(z.string(), z.any()).optional().openapi({ description: 'Event data. The prompt reads it as {{ event.data.<field> }}.' }),
  id: z.string().optional().openapi({ description: 'Your id for the event. The same id fires a trigger once.' }),
});

const RunRequest = z.object({
  run_after: z.union([z.string(), z.number()]).optional().openapi({ description: 'Delay: a duration such as 30s, 10m, 2h, 7d, or seconds. Send this or run_at.' }),
  run_at: z.string().optional().openapi({ description: 'ISO-8601 instant, at most 366 days ahead. Send this or run_after.' }),
  path: z.string().optional().openapi({ description: 'Path Kortix calls on the App. Default /.' }),
  method: z.enum(['POST', 'GET']).optional().openapi({ description: 'Default POST.' }),
  payload: z.record(z.string(), z.any()).optional().openapi({ description: 'JSON body of a POST call, at most 64 KiB.' }),
});
const MAX_RUN_AHEAD_MS = 366 * 86_400_000;

const TOKEN_ERROR = { error: 'Send the App token: Authorization: Bearer $KORTIX_APP_TOKEN', code: 'app_token_invalid' } as const;
const rateLimitBody = (retryAfterSeconds: number) => ({
  error: 'This App sent too many requests this minute. Send events in batches ({ "events": [...] }, at most 50) and retry shortly.',
  code: 'rate_limit_exceeded',
  retry_after_seconds: retryAfterSeconds,
});

/**
 * The refusals the App-token gate answers itself, typed exactly what `c.json`
 * returns (the routes declare these codes' envelopes with `errors(…)`, and
 * `{ error: string }` fits the all-optional `ErrorEnvelope`): the missing App
 * token (401), the per-App rate limit (429) and the App's existence (404). A
 * route whose declared responses lack one of these statuses fails the API
 * compiler.
 */
type EventGateRefusal = Response &
  (
    | TypedResponse<typeof TOKEN_ERROR, 401, 'json'>
    | TypedResponse<ReturnType<typeof rateLimitBody>, 429, 'json'>
    | TypedResponse<{ error: string }, 404, 'json'>
  );

/**
 * The App behind the request, or the response to answer: the App's own token
 * (401), its per-App rate limit (429), then its existence (404), in that
 * order. The body gets the App's slug and its answer becomes the route's.
 */
async function authorizeEventApp<T>(c: Context, projectId: string, appId: string, body: (app: { slug: string }) => Promise<T>): Promise<T | EventGateRefusal> {
  const token = bearerToken(c.req.header('authorization'));
  if (!token || !appEventTokenMatches(appId, token)) return c.json(TOKEN_ERROR, 401);
  const app = await scopedApp(projectId, appId);
  const limited = appEventRateLimited(c, projectId, appId);
  if (limited) return c.json(rateLimitBody(limited.retryAfterSeconds), 429);
  if (!app) return c.json({ error: 'Not found' }, 404);
  return body(app);
}

export function registerAppEventRoutes(): void {
  appEventsApp.openapi(
    createRoute({
      method: 'post', path: '/{workspaceId}/apps/{appId}/events', tags: ['apps'],
      summary: 'Emit App events',
      description:
        'Fires every enabled `type: app` trigger that names this App. Send one event, or `{ "events": [...] }` (at most 50). ' +
        'Authenticate with `Authorization: Bearer $KORTIX_APP_TOKEN`; every App machine has it, with `KORTIX_APP_EVENTS_URL`. ' +
        '`triggers` is how many enabled triggers name the App. With 0, the events are kept in the App\'s event log as ' +
        '`unmatched` (`GET` the same path), and `hint` says how to add a trigger. `{"name":"kortix.heartbeat"}` says the App ' +
        'is alive (for `expect_event_within`): never stored, never fires; other `kortix.` names are reserved. At most 120 ' +
        'requests a minute per App. App events count against the workspace\'s daily event quota (429 `event_quota`).',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string().uuid(), appId: z.string().uuid() }),
        body: { content: { 'application/json': { schema: AppEvent.or(z.object({ events: z.array(AppEvent) })) } } },
      },
      responses: {
        202: json(
          z.object({
            triggers: z.number(),
            accepted: z.number(),
            deduped: z.number(),
            suppressed: z.number(),
            unmatched: z.number().openapi({ description: 'Events no enabled trigger listens to.' }),
            heartbeats: z.number().optional().openapi({ description: '`kortix.heartbeat` events: they tell expect_event_within the App is alive, and are never stored.' }),
            hint: z.string().optional().openapi({ description: 'What to do about unmatched events.' }),
          }),
          'Events appended',
        ),
        ...errors(400, 401, 404, 429),
      },
    }),
    async (c) => {
      const { workspaceId: projectId, appId } = c.req.valid('param');
      return authorizeEventApp(c, projectId, appId, async (app) => {
        const events = parseAppEventsBody(await readJsonObject(c));
        if ('error' in events) return c.json({ error: events.error }, 400);
        try {
          return c.json(await ingestAppEvents({ projectId, appId, appSlug: app.slug, events }), 202);
        } catch (error) {
          if (error instanceof EventQuotaError) return c.json({ error: error.message, code: 'event_quota' }, 429);
          throw error;
        }
      });
    },
  );

  appEventsApp.openapi(
    createRoute({
      method: 'get', path: '/{workspaceId}/apps/{appId}/connector-account', tags: ['apps'],
      summary: 'The account an App connector polls with',
      description:
        "For an App that serves a connector: the connector's default shared account and its credential, for this one poll. " +
        'Do not store it; ask again on the next poll. `connector` names the connector when the App serves several. ' +
        'Authenticate with `Authorization: Bearer $KORTIX_APP_TOKEN`. 404 when the connector has no default shared account.',
      ...auth,
      request: { params: z.object({ workspaceId: z.string().uuid(), appId: z.string().uuid() }), query: z.object({ connector: z.string().optional() }) },
      responses: {
        200: json(z.object({ connector: z.string(), label: z.string(), credential: z.string().nullable() }), 'The account'),
        ...errors(400, 401, 404, 429),
      },
    }),
    async (c) => {
      const { workspaceId: projectId, appId } = c.req.valid('param');
      return authorizeEventApp(c, projectId, appId, async (app) => {
        try {
          const account = await connectorAccountForApp(projectId, app.slug, c.req.query('connector') || null);
          return account ? c.json(account, 200) : c.json({ error: 'The connector has no default shared account: connect one' }, 404);
        } catch (error) {
          if (error instanceof ConnectorEventsRefusal) return c.json({ error: error.message }, 400);
          throw error;
        }
      });
    },
  );

  appEventsApp.openapi(
    createRoute({
      method: 'get', path: '/{workspaceId}/apps/{appId}/connector-subscriptions', tags: ['apps'],
      summary: 'The connector events anyone listens to',
      description:
        'For an App that serves a connector: per connector, the declared event types at least one enabled Event trigger names. ' +
        'Watch only these. Authenticate with `Authorization: Bearer $KORTIX_APP_TOKEN`.',
      ...auth,
      request: { params: z.object({ workspaceId: z.string().uuid(), appId: z.string().uuid() }) },
      responses: {
        200: json(z.object({ connectors: z.array(z.object({ connector: z.string(), types: z.array(z.string()) })) }), 'Listened types'),
        ...errors(401, 404, 429),
      },
    }),
    async (c) => {
      const { workspaceId: projectId, appId } = c.req.valid('param');
      return authorizeEventApp(c, projectId, appId, async (app) =>
        c.json({ connectors: await listenedConnectorEvents(projectId, app.slug) }, 200));
    },
  );

  appEventsApp.openapi(
    createRoute({
      method: 'post', path: '/{workspaceId}/apps/{appId}/connector-events', tags: ['apps'],
      summary: 'Emit events as an App connector',
      description:
        'For an App that serves a connector (`connectors: - slug: <name>, provider: app, app: <app>`): each event lands in the ' +
        'workspace event log as `connector.<slug>.<type>`, and every Event trigger on that type reacts. `type` must be one the ' +
        'App declares in `GET /kortix/connector`. Send one event or `{ "events": [...] }` (at most 50); name `connector` when the ' +
        'App serves several. `id` deduplicates (30 days). Authenticate with `Authorization: Bearer $KORTIX_APP_TOKEN`. The events ' +
        'read under the App\'s access policy and count against the workspace\'s daily event quota (429 `event_quota`).',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string().uuid(), appId: z.string().uuid() }),
        body: { content: { 'application/json': { schema: z.record(z.string(), z.any()) } } },
      },
      responses: {
        202: json(
          z.object({
            connector: z.string(),
            accepted: z.number(),
            deduped: z.number(),
            runs: z.number().openapi({ description: 'Trigger runs the events queued.' }),
          }),
          'Events recorded',
        ),
        ...errors(400, 401, 404, 429),
      },
    }),
    async (c) => {
      const { workspaceId: projectId, appId } = c.req.valid('param');
      return authorizeEventApp(c, projectId, appId, async (app) => {
        const parsed = parseConnectorEventsBody(await readJsonObject(c));
        if ('error' in parsed) return c.json({ error: parsed.error }, 400);
        try {
          return c.json(await ingestConnectorEvents({ projectId, appId, appSlug: app.slug, connector: parsed.connector, events: parsed.events }), 202);
        } catch (error) {
          if (error instanceof ConnectorEventsRefusal) return c.json({ error: error.message, code: 'connector_event_refused' }, 400);
          if (error instanceof EventQuotaError) return c.json({ error: error.message, code: 'event_quota' }, 429);
          throw error;
        }
      });
    },
  );

  appEventsApp.openapi(
    createRoute({
      method: 'post', path: '/{workspaceId}/apps/{appId}/runs', tags: ['apps'], summary: 'Ask Kortix to call the App later',
      description:
        'Kortix calls `method path` on this App once, after `run_after` or at `run_at`, waking it first. The call goes through ' +
        'the trigger engine: a failed call (no answer, 429 or 5xx) is retried. At most 1000 pending runs per App. Authenticate with `$KORTIX_APP_TOKEN`.',
      ...auth,
      request: { params: z.object({ workspaceId: z.string().uuid(), appId: z.string().uuid() }), body: { content: { 'application/json': { schema: RunRequest } } } },
      responses: { 201: json(z.object({ run_id: z.string(), run_at: z.string() }), 'Scheduled'), ...errors(400, 401, 404, 409, 429) },
    }),
    async (c) => {
      const { workspaceId: projectId, appId } = c.req.valid('param');
      return authorizeEventApp(c, projectId, appId, async (app) => {
        const body = RunRequest.safeParse(await readJsonObject(c));
        if (!body.success) return c.json({ error: body.error.issues[0]?.message ?? 'invalid body' }, 400);
        const { run_after, run_at, path = '/', method = 'POST', payload = {} } = body.data;
        if ((run_after === undefined) === (run_at === undefined)) return c.json({ error: 'send exactly one of run_after or run_at' }, 400);
        const when = run_at !== undefined ? new Date(run_at) : new Date(Date.now() + scheduleDelaySeconds(run_after!) * 1000);
        if (Number.isNaN(when.getTime())) return c.json({ error: 'run_after is a duration such as 30s, 10m, 2h or 7d; run_at is an ISO-8601 instant' }, 400);
        if (when.getTime() - Date.now() > MAX_RUN_AHEAD_MS) return c.json({ error: 'a run is at most 366 days ahead' }, 400);
        if (!path.startsWith('/') || /[\r\n]/.test(path) || path.length > 2048) return c.json({ error: 'path must start with /' }, 400);
        if (JSON.stringify(payload).length > 64 * 1024) return c.json({ error: 'payload is at most 64 KiB' }, 400);
        const run = await insertAppRun({ projectId, app: app.slug, runAt: when, method, path, payload });
        if ('error' in run) return c.json({ error: run.error }, 409);
        return c.json({ run_id: run.runId, run_at: run.runAt.toISOString() }, 201);
      });
    },
  );

  appEventsApp.openapi(
    createRoute({
      method: 'delete', path: '/{workspaceId}/apps/{appId}/runs/{runId}', tags: ['apps'], summary: 'Cancel a pending App run',
      description: 'Cancels a run this App scheduled that has not fired. Authenticate with `$KORTIX_APP_TOKEN`.',
      ...auth,
      request: { params: z.object({ workspaceId: z.string().uuid(), appId: z.string().uuid(), runId: z.string() }) },
      responses: { 200: json(z.object({ cancelled: z.literal(true) }), 'Cancelled'), ...errors(401, 404, 429) },
    }),
    async (c) => {
      const { workspaceId: projectId, appId, runId } = c.req.valid('param');
      return authorizeEventApp(c, projectId, appId, async (app) => {
        if (!(await cancelAppRun(projectId, app.slug, runId))) return c.json({ error: 'Not found' }, 404);
        return c.json({ cancelled: true as const }, 200);
      });
    },
  );
}
