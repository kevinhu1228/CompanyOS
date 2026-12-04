/**
 * Runtime triggers (`lib/runtime-triggers.ts`): one list for kortix.yaml and
 * runtime triggers, and the writes for the runtime ones.
 *
 *   GET    /v1/projects/:projectId/triggers/all                 kortix.yaml + runtime, each marked `origin`
 *   POST   /v1/projects/:projectId/triggers/runtime             create a runtime trigger (source + target)
 *   GET    /v1/projects/:projectId/triggers/scheduling-state    both pause switches and the caller's rights
 *   GET    /v1/projects/:projectId/triggers/runtime/:id         one runtime trigger, with `scheduling`
 *   PATCH  /v1/projects/:projectId/triggers/runtime/:id         pause/resume it, or `pause_exempt`
 *   DELETE /v1/projects/:projectId/triggers/runtime/:id         delete a runtime trigger
 *   POST   /v1/projects/:projectId/triggers/runtime/:id/run     fire a runtime trigger once now
 *
 * No path here has the shape of a `/triggers/:slug…` route (a different
 * segment count or method), so a kortix.yaml slug named `all` or `runtime`
 * shadows nothing and needs no reservation
 * (`unit-trigger-activation-route.test.ts` checks this).
 *
 * A kortix.yaml trigger is changed through `/triggers/:slug` (a commit), a
 * runtime one here. A session-target trigger takes the loop gates
 * (`routes/session-reminders.ts`): who may prompt that session decides. An
 * agent-target one takes the trigger gates (`project.trigger.*`).
 */
import { fireTriggerNow } from '../lib/trigger-fire-now';
import { createRoute, z } from '@hono/zod-openapi';
import { WorkspaceSchedulingStateSchema } from '@kortix/api-contract';
import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { requireFeatureFlag } from '../../feature-flags/gate';
import { resolveFeatureFlag } from '../../feature-flags/registry';
import { PROJECT_ACTIONS } from '../../iam';
import { logger } from '../../lib/logger';
import { callerKortixSessionId } from '../../middleware/caller-session';
import { getRequestOnBehalfOf } from '../../middleware/on-behalf-of';
import { auth, errors, json, lenientBody } from '../../openapi';
import { readJsonObject } from '../../shared/http-body';
import type { AppEnv } from '../../types';
import { validateEventTrigger } from '../trigger-events/catalog';
import { reconcileEventSubscriptionsFromCatalog } from '../trigger-events/subscriptions';
import { initialTriggerScheduleSlot } from '../trigger-schedule';
import type { GitTriggerSpec } from '../triggers';
import { assertProjectCapability, loadProjectForUser } from '../lib/access';
import { readableCr } from '../lib/change-request-read';
import { resolveAndAuthorizeAgent } from '../lib/agent-access';
import { projectsApp } from '../lib/app';
import {
  triggerTargetOf,
  deleteRuntimeTrigger,
  insertRuntimeAgentTrigger,
  listRuntimeAgentTriggers,
  loadRuntimeTrigger,
  newRuntimeTriggerId,
  parseRuntimeTriggerBody,
  runtimeTriggerSpec,
  serializeDeclaredTrigger,
  serializeRuntimeTrigger,
} from '../lib/runtime-triggers';
import { authorizeHandlerAgent, handlerAppProblem } from '../lib/handler-agent';
import { setSessionReminderEnabled } from '../lib/session-reminders';
import { loadTriggersForResponse } from '../lib/trigger-draft';
import { deleteTriggerWatchers, triggerWatcherOf, upsertTriggerWatcher } from '../lib/trigger-watchers';
import { validateWebhookSecretConfiguration } from '../lib/webhook-secret-policy';
import {
  authorizeReminderSession,
  createSessionTrigger,
  deleteReminderResponse,
  listVisibleProjectReminders,
  pauseExemptResponse,
  reminderWithScheduling,
  runReminderResponse,
  runtimePatchBody,
  setReminderEnabledResponse,
  setReminderPauseExemptResponse,
} from './session-reminders';
import { triggerSchedulingState, workspaceSchedulingState } from '../lib/http-trigger-scheduling';
import { workspaceIdParam } from '../../shared/route-params';

const TriggerRowSchema = z.record(z.string(), z.any());
const idParams = z.object({ workspaceId: z.string(), id: z.string() });

/** True when the caller holds `action` on the project; a 403 reads as false, anything else throws. */
async function holds(c: Context<AppEnv>, loaded: NonNullable<Awaited<ReturnType<typeof loadProjectForUser>>>, action: string): Promise<boolean> {
  try {
    await assertProjectCapability(c, loaded.userId, loaded.row.accountId, loaded.row.projectId, action);
    return true;
  } catch (error) {
    if (error instanceof HTTPException && error.status === 403) return false;
    throw error;
  }
}

/** The source checks `POST /triggers` makes, for a runtime spec. Null when it may be stored. */
async function sourceProblem(c: Context<AppEnv>, loaded: NonNullable<Awaited<ReturnType<typeof loadProjectForUser>>>, spec: GitTriggerSpec) {
  const projectId = loaded.row.projectId;
  const metadata = loaded.row.metadata;
  if (spec.type === 'event') {
    const disabled = requireFeatureFlag(c, metadata, 'event_triggers');
    if (disabled) return disabled;
    const problem = spec.event ? await validateEventTrigger(projectId, spec.event) : 'event is required';
    if (problem) return c.json({ error: problem }, 400);
  }
  if (spec.type === 'app' && spec.app) {
    const problem = await handlerAppProblem(c, loaded, spec.app);
    if (problem) return c.json({ error: problem }, 400);
  }
  if (spec.type === 'webhook' && spec.secretEnv) {
    const problem = await validateWebhookSecretConfiguration({ projectId, secretEnv: spec.secretEnv });
    if (problem) return c.json(problem, 409);
  }
  if (spec.type === 'change_request' && spec.changeRequest?.crId) {
    // Only a request the caller may read, as GET reads it. One it may not read
    // (or no gitops.read at all) answers exactly as an unknown id.
    const cr = await readableCr(c, loaded, spec.changeRequest.crId).catch((error: unknown) => {
      if (error instanceof HTTPException && error.status === 403) return null;
      throw error;
    });
    if (!cr) return c.json({ error: `Change request "${spec.changeRequest.crId}" was not found in this project.` }, 400);
    // Store the canonical id: a `#12` or `12` the caller sent must match the merge's cr_id.
    spec.changeRequest = { ...spec.changeRequest, crId: cr.crId };
  }
  return null;
}

/** Follow an agent-target runtime trigger's alerts, as a trigger's creator does (KRTX-1742). Best-effort. */
async function followRuntimeTrigger(c: Context<AppEnv>, project: { accountId: string }, projectId: string, slug: string) {
  const userId = triggerWatcherOf({
    authType: c.get('authType'),
    userId: c.get('userId'),
    sessionId: c.get('sessionId'),
    onBehalfOfUserId: getRequestOnBehalfOf(c),
  });
  if (!userId) return;
  await upsertTriggerWatcher({ accountId: project.accountId, projectId, slug, userId }).catch((err) =>
    logger.warn('[trigger-watchers] runtime trigger follow failed', { projectId, slug, error: err instanceof Error ? err.message : String(err) }));
}

const NOT_RUNTIME = 'Runtime trigger not found. A kortix.yaml trigger changes through /triggers/{slug}.';

/** The runtime row `:id` names, and whether it targets a session. */
async function loadTarget(c: Context<AppEnv>) {
  const projectId = workspaceIdParam(c) ?? '';
  const loaded = await loadProjectForUser(c, projectId, 'read');
  if (!loaded) return { response: c.json({ error: 'Not found' }, 404) } as const;
  const row = await loadRuntimeTrigger(projectId, c.req.param('id') ?? '');
  if (!row) return { response: c.json({ error: NOT_RUNTIME }, 404) } as const;
  const spec = row.scheduleSpec as unknown as GitTriggerSpec;
  return { response: null, projectId, loaded, row, spec } as const;
}

export function registerRuntimeTriggersRoutes(): void {
  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/triggers/all',
      tags: ['triggers'],
      summary: 'List the kortix.yaml and runtime triggers of a project',
      description:
        'kortix.yaml triggers (`origin: declared`) and runtime triggers: loops and rows created through POST /triggers/runtime (`origin: runtime`). Each row has a `source` and a `target`. Rows the caller may not read are left out: declared and agent-target rows need project.trigger.read, session-target rows a session the caller can open.',
      ...auth,
      request: { params: z.object({ workspaceId: z.string() }) },
      responses: {
        200: json(
          z.object({
            triggers: z.array(TriggerRowSchema),
            triggers_paused: z.boolean(),
            account_automations_paused: z.boolean(),
            errors: z.array(z.any()),
          }),
          'Every trigger the caller can see',
        ),
        ...errors(404),
      },
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      const loaded = await loadProjectForUser(c, projectId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      const declared = (await holds(c, loaded, PROJECT_ACTIONS.PROJECT_TRIGGER_READ))
        ? await loadTriggersForResponse(projectId, loaded.row, { userId: loaded.userId, bound: callerKortixSessionId(c) })
        : null;
      const agentRows = declared ? await listRuntimeAgentTriggers(projectId) : [];
      const loops =
        resolveFeatureFlag(loaded.row.metadata, 'reminders') && (await holds(c, loaded, PROJECT_ACTIONS.PROJECT_SESSION_READ))
          ? await listVisibleProjectReminders(c, loaded)
          : { rows: [], names: new Map<string, string | null>() };
      return c.json(
        {
          triggers: [
            ...(declared?.triggers ?? []).map((trigger) => serializeDeclaredTrigger(projectId, trigger)),
            ...agentRows.map((row) => serializeRuntimeTrigger(row)),
            ...loops.rows.map((row) => serializeRuntimeTrigger(row, loops.names.get(row.sessionId as string))),
          ],
          triggers_paused: declared?.triggers_paused ?? false,
          account_automations_paused: declared?.account_automations_paused ?? false,
          errors: declared?.errors ?? [],
        },
        200,
      );
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/triggers/runtime',
      tags: ['triggers'],
      summary: 'Create a runtime trigger',
      description:
        'Stored in the database, not kortix.yaml: no commit. `target.session_id` wakes that session on every fire (a loop); `target.agent` starts a new session of that agent. A schedule into a session keeps the loop rules (every at least 5m, at/in for a first fire).',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string() }),
        body: { content: { 'application/json': { schema: lenientBody({
          prompt: z.string().openapi({ description: 'Prompt each fire sends. `{{ body.x }}`, `{{ change_request.number }}` render against the payload.' }),
          name: z.string().optional().openapi({ description: 'Label.' }),
          source: z.record(z.string(), z.any()).openapi({
            description:
              '{ type: "schedule", every | cron | at | in, timezone? } · { type: "webhook", secret_env } · { type: "event", connector, event, config?, account? } · { type: "log", event | events, source?, subject?, expect_event_within? } (any workspace event type or glob: App events are app.<slug>.<name>, a merge is change_request.merged; expect_event_within, 5m–30d, on the events of one App: no event for that long alerts its owner) · legacy, still accepted: { type: "app", app, expect_event_within? } · { type: "change_request", cr_id?, base? }',
          }),
          target: z.record(z.string(), z.any()).openapi({
            description:
              '{ session_id } wakes that session; { agent } starts a new session of that agent; { app, path?, method?, payload? } calls that App route with the event (deterministic code, no agent).',
          }),
        }) } } },
      },
      responses: {
        201: json(TriggerRowSchema, 'The created runtime trigger, with `scheduling`: whether it fires on its own while the workspace pauses triggers'),
        ...errors(400, 403, 404, 409),
      },
    }),
    async (c) => {
      const body = await readJsonObject(c);
      const projectId = workspaceIdParam(c);
      const now = new Date();
      const parsed = parseRuntimeTriggerBody(body, now);
      if ('error' in parsed) return c.json({ error: parsed.error }, 400);
      const id = newRuntimeTriggerId();

      if (parsed.target.kind === 'session') {
        const access = await authorizeReminderSession(c, parsed.target.session_id);
        if (access.response) return access.response;
        const { loaded, visible, agentCaller } = access;
        // Each fire prompts the session's own agent: the caller must be allowed to run it now.
        await resolveAndAuthorizeAgent(c, loaded, projectId, null, visible.row.agentName, undefined, visible.row.spaceId);
        const spec = runtimeTriggerSpec({
          id, body: parsed, agent: visible.row.agentName ?? 'default', now,
          // A person's runtime trigger is their deferred prompt: the fire acts as them.
          promptAuthorUserId: agentCaller ? null : loaded.userId,
        });
        if ('error' in spec) return c.json({ error: spec.error }, 400);
        const problem = await sourceProblem(c, loaded, spec);
        if (problem) return problem;
        const firstFireAt = parsed.reminderDraft?.firstFireAt ?? initialTriggerScheduleSlot(spec, now);
        const created = await createSessionTrigger(c, access, spec, firstFireAt, now);
        if (!('row' in created)) return created;
        if (spec.type === 'event') await reconcileEventSubscriptionsFromCatalog(projectId, loaded.row.accountId);
        return c.json({ ...serializeRuntimeTrigger(created.row), scheduling: await triggerSchedulingState(c, loaded, created.row, 'session') }, 201);
      }

      const loaded = await loadProjectForUser(c, projectId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_TRIGGER_CREATE);
      // A handler never runs wider than its creator: the agent it starts (`default` resolved)
      // must be one the caller may run now, and an App target must be an App of this workspace.
      if (parsed.target.kind === 'agent') {
        await authorizeHandlerAgent(c, loaded, parsed.target.agent, PROJECT_ACTIONS.PROJECT_TRIGGER_CREATE);
      }
      if (parsed.target.kind === 'app') {
        const missing = await handlerAppProblem(c, loaded, parsed.target.app);
        if (missing) return c.json({ error: missing }, 400);
      }
      const built = runtimeTriggerSpec({ id, body: parsed, agent: parsed.target.kind === 'agent' ? parsed.target.agent : 'default', now });
      if ('error' in built) return c.json({ error: built.error }, 400);
      // The session that built the handler, when an agent did: `kortix triggers ls` names it.
      const creatorSession = callerKortixSessionId(c);
      const spec: GitTriggerSpec = creatorSession ? { ...built, createdBySession: creatorSession } : built;
      const problem = await sourceProblem(c, loaded, spec);
      if (problem) return problem;
      const row = await insertRuntimeAgentTrigger({
        projectId,
        spec,
        createdBy: loaded.userId,
        // Jittered like a kortix.yaml cron (trigger-runtime-catalog.ts): the claim re-arms with the same key.
        firstFireAt: initialTriggerScheduleSlot(spec, now, { jitterKey: `${projectId}:${spec.slug}` }),
        now,
      });
      await followRuntimeTrigger(c, loaded.row, projectId, spec.slug);
      if (spec.type === 'event') await reconcileEventSubscriptionsFromCatalog(projectId, loaded.row.accountId);
      return c.json({ ...serializeRuntimeTrigger(row), scheduling: await triggerSchedulingState(c, loaded, row, 'agent') }, 201);
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/triggers/scheduling-state',
      tags: ['triggers'],
      summary: 'Whether triggers are paused, and what the caller may do',
      description:
        "Both switches that stop every automatic fire: the account's Pause all triggers (`account_paused`) and the project's own pause " +
        '(`project_paused`), with the rights of the caller to resume each (`can_resume_account`: account.write, `can_resume_project`: ' +
        'project.trigger.update) and to let one schedule run while paused (`can_exempt`). An agent\'s session credential reads every `can_*` as false.',
      ...auth,
      request: { params: z.object({ workspaceId: z.string() }) },
      responses: {
        200: json(WorkspaceSchedulingStateSchema, 'The scheduling state for the caller'),
        ...errors(404),
      },
    }),
    async (c) => {
      const loaded = await loadProjectForUser(c, workspaceIdParam(c), 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      return c.json(await workspaceSchedulingState(c, loaded), 200);
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/triggers/runtime/{id}',
      tags: ['triggers'],
      summary: 'Read one runtime trigger',
      description: 'The runtime trigger, with `scheduling`. A session-target one takes the loop gates; an agent-target one project.trigger.read.',
      ...auth,
      request: { params: idParams },
      responses: {
        200: json(TriggerRowSchema, 'The runtime trigger, with `scheduling`'),
        ...errors(400, 403, 404, 409),
      },
    }),
    async (c) => {
      const target = await loadTarget(c);
      if (target.response) return target.response;
      const { projectId, loaded, row, spec } = target;
      if (triggerTargetOf(spec).kind === 'session') {
        const access = await authorizeReminderSession(c, row.sessionId ?? '');
        if (access.response) return access.response;
        const { scheduling } = await reminderWithScheduling(c, access, row);
        return c.json({ ...serializeRuntimeTrigger(row), scheduling }, 200);
      }
      await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_TRIGGER_READ);
      return c.json({ ...serializeRuntimeTrigger(row), scheduling: await triggerSchedulingState(c, loaded, row, 'agent') }, 200);
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'patch',
      path: '/{workspaceId}/triggers/runtime/{id}',
      tags: ['triggers'],
      summary: 'Pause or resume a runtime trigger, or let it run while triggers are paused',
      description:
        'Send exactly one of `enabled` and `pause_exempt`. `pause_exempt: true` lets this schedule fire while the workspace pauses every trigger ' +
        '("Run just this one"), until it is removed or a pause is turned on again. Setting it takes the row\'s own update right plus the right that lifts each pause in effect: ' +
        "account.write for the account's Pause all triggers, project.trigger.update for the project's. An agent's session credential gets 403; " +
        'a source other than a schedule gets 409 `pause_exempt_schedule_only`. Setting it also gets 409 `pause_exempt_not_paused` when no pause is on, ' +
        '`pause_exempt_row_inactive` when the trigger is paused by itself or auto-paused, and `pause_exempt_workspace_closed` when the workspace is closed.',
      ...auth,
      request: {
        params: idParams,
        body: { content: { 'application/json': { schema: lenientBody({
          enabled: z.boolean().optional().openapi({ description: 'true resumes it; false pauses it.' }),
          pause_exempt: z.boolean().optional().openapi({ description: 'true lets it fire while triggers are paused; false takes that back.' }),
        }) } } },
      },
      responses: {
        200: json(TriggerRowSchema, 'The updated runtime trigger, with `scheduling`'),
        ...errors(400, 403, 404, 409),
      },
    }),
    async (c) => {
      const body = runtimePatchBody(await readJsonObject(c));
      if ('error' in body) return c.json({ error: body.error }, 400);
      const target = await loadTarget(c);
      if (target.response) return target.response;
      const { projectId, loaded, row, spec } = target;
      if (triggerTargetOf(spec).kind === 'session') {
        const access = await authorizeReminderSession(c, row.sessionId ?? '');
        if (access.response) return access.response;
        if ('pause_exempt' in body) return setReminderPauseExemptResponse(c, access, row.slug, body.pause_exempt);
        return setReminderEnabledResponse(c, access, row.slug, body.enabled);
      }
      if ('pause_exempt' in body) return pauseExemptResponse(c, loaded, row, body.pause_exempt, 'agent', (updated) => serializeRuntimeTrigger(updated));
      await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_TRIGGER_UPDATE);
      const updated = await setSessionReminderEnabled(row, body.enabled, new Date());
      if (spec.type === 'event') await reconcileEventSubscriptionsFromCatalog(projectId, loaded.row.accountId);
      return c.json({ ...serializeRuntimeTrigger(updated), scheduling: await triggerSchedulingState(c, loaded, updated, 'agent') }, 200);
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'delete',
      path: '/{workspaceId}/triggers/runtime/{id}',
      tags: ['triggers'],
      summary: 'Delete a runtime trigger',
      ...auth,
      request: { params: idParams },
      responses: {
        200: json(z.object({ ok: z.boolean() }), 'Deleted'),
        ...errors(400, 403, 404, 409),
      },
    }),
    async (c) => {
      const target = await loadTarget(c);
      if (target.response) return target.response;
      const { projectId, loaded, row, spec } = target;
      if (triggerTargetOf(spec).kind === 'session') {
        const access = await authorizeReminderSession(c, row.sessionId ?? '');
        if (access.response) return access.response;
        return deleteReminderResponse(c, access, row.slug);
      }
      await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_TRIGGER_DELETE);
      await deleteRuntimeTrigger(projectId, row.slug);
      await deleteTriggerWatchers({ projectId, slug: row.slug }).catch(() => {});
      if (spec.type === 'event') await reconcileEventSubscriptionsFromCatalog(projectId, loaded.row.accountId);
      return c.json({ ok: true }, 200);
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/triggers/runtime/{id}/run',
      tags: ['triggers'],
      summary: 'Run a runtime trigger now',
      description: 'One fire with an empty payload. The schedule does not move.',
      ...auth,
      request: { params: idParams },
      responses: {
        202: json(TriggerRowSchema, 'The runtime trigger after the fire'),
        ...errors(400, 403, 404, 409),
      },
    }),
    async (c) => {
      const target = await loadTarget(c);
      if (target.response) return target.response;
      const { projectId, loaded, row, spec } = target;
      if (triggerTargetOf(spec).kind === 'session') {
        const access = await authorizeReminderSession(c, row.sessionId ?? '');
        if (access.response) return access.response;
        return runReminderResponse(c, access, row.slug);
      }
      await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_TRIGGER_FIRE, { type: 'trigger', id: row.slug });
      if (spec.target?.app) {
        // Running a handler that calls an App: the caller must be allowed to use that App.
        const problem = await handlerAppProblem(c, loaded, spec.target.app);
        if (problem) return c.json({ error: problem }, 403);
      } else {
        await authorizeHandlerAgent(c, loaded, spec.agent, PROJECT_ACTIONS.PROJECT_TRIGGER_FIRE);
      }
      const now = new Date();
      const payload = { trigger: { slug: spec.slug, type: spec.type, kind: 'runtime' }, fired_at: now.toISOString() };
      const caller = callerKortixSessionId(c);
      const fired = await fireTriggerNow({
        projectId, spec, payload, source: 'manual', now,
        actor: caller ? { type: 'session', id: caller } : { type: 'person', id: loaded.userId },
        fire: { callerSessionId: caller },
      });
      const result = fired.result?.result;
      if (!result || (result.status !== 'queued' && result.status !== 'fired')) {
        return c.json({ error: result?.error ?? result?.reason ?? fired.result?.reason ?? 'The trigger could not run' }, 409);
      }
      const updated = await loadRuntimeTrigger(projectId, spec.slug);
      return c.json({ ...serializeRuntimeTrigger(updated ?? row), started_session_id: result.sessionId ?? null, event_id: fired.eventId }, 202);
    },
  );
}
