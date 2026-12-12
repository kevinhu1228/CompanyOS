/**
 * Session reminders: scheduled prompts into one session (`lib/session-reminders.ts`).
 *
 * A reminder is a prompt sent later, so every route here takes the prompt route's
 * gates: `session` project access, `project.session.start`, per-agent run
 * authorization, and a visible, undeleted session. An agent session credential
 * may manage reminders on its OWN session only.
 */
import { fireTriggerNow } from '../lib/trigger-fire-now';
import type { Context } from 'hono';
import type { AppEnv } from '../../types';
import { createRoute, z } from '@hono/zod-openapi';
import { requireFeatureFlag } from '../../feature-flags/gate';
import { PROJECT_ACTIONS } from '../../iam';
import { isHumanCaller } from '../../connectors/share';
import { isBorrowedSessionPrincipal, isProjectSessionPrincipal } from '../../iam/agent-scope';
import { auth, errors, json, lenientBody } from '../../openapi';
import { readJsonObject } from '../../shared/http-body';
import { isUuid } from '../../shared/validate';
import { assertProjectCapability, loadProjectForUser, loadVisibleSession, loadVisibleSessionsForList } from '../lib/access';
import { resolveAndAuthorizeAgent } from '../lib/agent-access';
import { projectsApp } from '../lib/app';
import { callerKortixSessionId } from '../../middleware/caller-session';
import { getRequestOnBehalfOf } from '../../middleware/on-behalf-of';
import { triggerWatcherOf, upsertTriggerWatcher } from '../lib/trigger-watchers';
import { logger } from '../../lib/logger';
import type { GitTriggerSpec } from '../triggers';
import { goalHeartbeatEditRefusal } from '../goals/admission';
import { serializeSession } from '../lib/serializers';
import { sessionIsTombstoned } from '../lib/access';
import {
  REMINDER_MAX_ACTIVE_PER_SESSION,
  countActiveSessionReminders,
  deleteSessionReminder,
  getSessionReminder,
  insertSessionReminderWithinCaps,
  listProjectReminders,
  listSessionReminders,
  reminderSpec,
  newReminderId,
  parseReminderDraft,
  serializeSessionReminder,
  setSessionReminderEnabled,
  setTriggerPauseExempt,
} from '../lib/session-reminders';
import { readSchedulingFacts, rowSchedulingState, triggerSchedulingState } from '../lib/http-trigger-scheduling';
import { pauseExemptRefusal } from '../lib/trigger-scheduling-state';
import { workspaceIdParam } from '../../shared/route-params';

const ReminderSchema = z.record(z.string(), z.any());
const sessionParams = z.object({ workspaceId: z.string(), sessionId: z.string() });
const reminderParams = sessionParams.extend({ reminderId: z.string() });

/**
 * Resolve the caller's right to schedule prompts into this session, or an error
 * response. `sessionId` overrides the path's: `/triggers/runtime/:id` names a
 * session-target trigger, not its session.
 */
export async function authorizeReminderSession(c: Context<AppEnv>, sessionIdOverride?: string) {
  const projectId = workspaceIdParam(c) ?? '';
  const sessionId = sessionIdOverride ?? c.req.param('sessionId') ?? '';
  if (!isUuid(sessionId)) return { response: c.json({ error: 'Invalid session id' }, 400) };
  const loaded = await loadProjectForUser(c, projectId, 'session');
  if (!loaded) return { response: c.json({ error: 'Not found' }, 404) };
  const disabled = requireFeatureFlag(c, loaded.row.metadata, 'reminders');
  if (disabled) return { response: disabled };
  const agentCaller = isProjectSessionPrincipal(c);
  if (isBorrowedSessionPrincipal(c) && callerKortixSessionId(c) !== sessionId) {
    return {
      response: c.json({ error: 'An agent session can manage loops on its own session only' }, 403),
    };
  }
  await assertProjectCapability(
    c,
    loaded.userId,
    loaded.row.accountId,
    projectId,
    PROJECT_ACTIONS.PROJECT_SESSION_START,
  );
  const binding = callerKortixSessionId(c);
  const visible = await loadVisibleSession(loaded, sessionId, binding, binding);
  if (!visible) return { response: c.json({ error: 'Not found' }, 404) };
  const metadata = (visible.row.metadata ?? {}) as Record<string, unknown>;
  if (typeof metadata.deletedAt === 'string') {
    return { response: c.json({ error: 'Session is deleted' }, 409) };
  }
  return { response: null, projectId, sessionId, loaded, visible, agentCaller } as const;
}

type LoadedProject = NonNullable<Awaited<ReturnType<typeof loadProjectForUser>>>;
type ReminderAccess = Extract<Awaited<ReturnType<typeof authorizeReminderSession>>, { response: null }>;

/** A standalone machine has no human deferred-prompt identity or bound agent turn. */
function reminderWriterRefusal(c: Context<AppEnv>, access: ReminderAccess) {
  const binding = callerKortixSessionId(c);
  if ((access.agentCaller && binding !== null) || isHumanCaller({ credentialKind: access.loaded.actor.credential.kind, boundSessionId: binding })) return null;
  return c.json({
    code: 'reminder_machine_unsupported',
    error: 'Standalone machine credentials cannot create or run session loops. Use a person or a session-bound agent credential.',
  }, 403);
}

/**
 * Every loop (session-target trigger) on a session the caller can open, with
 * that session's name. Visibility runs through `loadVisibleSessionsForList`: one
 * batched read for every distinct session (KRTX-532), so the list can never show
 * a row whose session the caller could not open, and never saturates the
 * per-task pool doing it (the old per-session fan-out measured 64 statements on
 * one request against the 5-connection pool).
 */
export async function listVisibleProjectReminders(c: Context<AppEnv>, loaded: LoadedProject) {
  const binding = callerKortixSessionId(c);
  const all = await listProjectReminders(loaded.row.projectId);
  const sessionIds = [...new Set(all.map((row) => row.sessionId as string))];
  const names = new Map<string, string | null>();
  const visible = await loadVisibleSessionsForList(loaded, sessionIds, binding, binding);
  for (const [sessionId, access] of visible) {
    if (sessionIsTombstoned(access.row)) continue;
    names.set(sessionId, serializeSession(access.row, { viewerId: loaded.userId }).name ?? null);
  }
  return { rows: all.filter((row) => names.has(row.sessionId as string)), names };
}

/** Store a session-target trigger (a loop, or any other source) within the caps, and follow it. */
export async function createSessionTrigger(
  c: Context<AppEnv>,
  access: ReminderAccess,
  spec: GitTriggerSpec,
  firstFireAt: Date | null,
  now: Date,
) {
  const { projectId, sessionId, loaded } = access;
  const refusal = reminderWriterRefusal(c, access);
  if (refusal) return refusal;
  // Fast refusal; the locked insert below is the authoritative cap.
  if ((await countActiveSessionReminders(projectId, sessionId)) >= REMINDER_MAX_ACTIVE_PER_SESSION) {
    return c.json(
      { error: `This session already has ${REMINDER_MAX_ACTIVE_PER_SESSION} active loops. Stop one first.` },
      409,
    );
  }
  const inserted = await insertSessionReminderWithinCaps({ projectId, spec, createdBy: loaded.userId, firstFireAt, now });
  if ('error' in inserted) return c.json({ error: inserted.error }, 409);
  // The person who set the reminder hears when it fails (KRTX-1742); an
  // agent's reminder goes to the person the agent acts for.
  const watcher = triggerWatcherOf({
    authType: c.get('authType'),
    userId: c.get('userId'),
    sessionId: c.get('sessionId'),
    onBehalfOfUserId: getRequestOnBehalfOf(c),
  });
  // Best-effort: the reminder is already stored, so a failed write must not
  // fail the route (a retry would set a second reminder).
  if (watcher) {
    await upsertTriggerWatcher({ accountId: loaded.row.accountId, projectId, slug: spec.slug, userId: watcher })
      .catch((err) => logger.warn('[trigger-watchers] reminder follow failed', { projectId, slug: spec.slug, error: err instanceof Error ? err.message : String(err) }));
  }
  return { row: inserted.row };
}

/** 403 when a session credential touches a goal's heartbeat: the API alone manages it (G05). */
async function goalHeartbeatGuard(c: Context<AppEnv>, access: ReminderAccess, reminderId: string) {
  const refusal = await goalHeartbeatEditRefusal(access.projectId, reminderId, access.agentCaller);
  return refusal ? c.json({ error: refusal, code: 'goal_heartbeat' }, 403) : null;
}

type RuntimeRow = NonNullable<Awaited<ReturnType<typeof getSessionReminder>>>;

/** A loop as a response: the row plus whether it fires on its own now (`scheduling`). */
export async function reminderWithScheduling(c: Context<AppEnv>, access: ReminderAccess, row: RuntimeRow) {
  return { ...serializeSessionReminder(row), scheduling: await triggerSchedulingState(c, access.loaded, row, 'session') };
}

/** The refusal an agent's credential gets for `pause_exempt`: only a person lifts a pause, even for one trigger. */
export const AGENT_PAUSE_EXEMPT_REFUSAL = {
  error: 'Only a person can let a trigger run while triggers are paused. Tell the person; they can resume triggers or let this one run.',
  code: 'pause_exempt_person_only',
} as const;

/** The 409 bodies of a refused exemption (`setTriggerPauseExempt`). */
const PAUSE_EXEMPT_CONFLICT = {
  pause_exempt_not_paused: 'Triggers are not paused, so this one already runs on its own.',
  pause_exempt_workspace_closed: 'This workspace is closed, so none of its triggers run.',
  pause_exempt_row_inactive: 'This trigger is paused by itself. Resume it first.',
} as const;

/**
 * Let one runtime row fire while triggers are paused (`pause_exempt: true`),
 * or take that back. The caller already passed the row's own gate. Setting it
 * also takes the right that lifts each pause in effect; only a schedule can
 * have it. Answers with the row serialized by `serialize`.
 */
export async function pauseExemptResponse(
  c: Context<AppEnv>,
  loaded: LoadedProject,
  row: RuntimeRow,
  exempt: boolean,
  target: 'session' | 'agent',
  serialize: (row: RuntimeRow) => Record<string, unknown>,
) {
  if (isProjectSessionPrincipal(c)) return c.json(AGENT_PAUSE_EXEMPT_REFUSAL, 403);
  if (exempt && row.triggerType !== 'cron') {
    return c.json({ error: 'Only a schedule can run while triggers are paused. Resume triggers for this one to fire.', code: 'pause_exempt_schedule_only' }, 409);
  }
  const facts = await readSchedulingFacts(c, loaded);
  if (target === 'agent' && !facts.mayUpdateProjectTriggers) {
    return c.json({ error: 'You need project.trigger.update to change this trigger.', code: 'forbidden' }, 403);
  }
  // The switches are read again under lock in the write: a pause turned on since must be liftable too.
  const written = await setTriggerPauseExempt(row, exempt, loaded.userId, new Date(), (switches) => pauseExemptRefusal({ ...facts, ...switches }));
  if (!written.ok) {
    if (written.code === 'pause_exempt_forbidden') return c.json({ error: written.message, code: written.code }, 403);
    return c.json({ error: PAUSE_EXEMPT_CONFLICT[written.code], code: written.code }, 409);
  }
  logger.info('[triggers] pause exemption changed', { projectId: row.projectId, slug: row.slug, exempt, userId: loaded.userId });
  const after = exempt ? { ...facts, ...written.switches } : facts;
  return c.json({ ...serialize(written.row), scheduling: rowSchedulingState(after, written.row, target) }, 200);
}

/** Pause or resume one session-target trigger. */
export async function setReminderEnabledResponse(c: Context<AppEnv>, access: ReminderAccess, reminderId: string, enabled: boolean) {
  const row = await getSessionReminder(access.projectId, access.sessionId, reminderId);
  if (!row) return c.json({ error: 'Loop not found' }, 404);
  const guarded = await goalHeartbeatGuard(c, access, row.slug);
  if (guarded) return guarded;
  if (
    enabled &&
    !row.enabled &&
    (await countActiveSessionReminders(access.projectId, access.sessionId)) >= REMINDER_MAX_ACTIVE_PER_SESSION
  ) {
    return c.json(
      { error: `This session already has ${REMINDER_MAX_ACTIVE_PER_SESSION} active loops. Stop one first.` },
      409,
    );
  }
  const updated = await setSessionReminderEnabled(row, enabled, new Date());
  return c.json(await reminderWithScheduling(c, access, updated), 200);
}

/** `pause_exempt` on one session-target trigger: the loop's gate, then `pauseExemptResponse`. */
export async function setReminderPauseExemptResponse(c: Context<AppEnv>, access: ReminderAccess, reminderId: string, exempt: boolean) {
  const row = await getSessionReminder(access.projectId, access.sessionId, reminderId);
  if (!row) return c.json({ error: 'Loop not found' }, 404);
  const guarded = await goalHeartbeatGuard(c, access, row.slug);
  if (guarded) return guarded;
  return pauseExemptResponse(c, access.loaded, row, exempt, 'session', serializeSessionReminder);
}

/**
 * The PATCH body of a runtime row: `enabled` (pause/resume it) or
 * `pause_exempt` (let it run while triggers are paused), exactly one.
 */
export function runtimePatchBody(body: Record<string, unknown>): { enabled: boolean } | { pause_exempt: boolean } | { error: string } {
  const hasEnabled = typeof body.enabled === 'boolean';
  const hasExempt = typeof body.pause_exempt === 'boolean';
  if (hasEnabled && hasExempt) return { error: 'Send enabled or pause_exempt, not both' };
  if (hasExempt) return { pause_exempt: body.pause_exempt as boolean };
  if (hasEnabled) return { enabled: body.enabled as boolean };
  return { error: 'enabled (boolean) or pause_exempt (boolean) is required' };
}

/**
 * Fire one session-target trigger once now — the Retry of a failed run.
 * The schedule does not move. A person's run is their prompt, so it acts as them.
 */
export async function runReminderResponse(c: Context<AppEnv>, access: ReminderAccess, reminderId: string) {
  const { projectId, loaded, visible, agentCaller } = access;
  const row = await getSessionReminder(projectId, access.sessionId, reminderId);
  if (!row) return c.json({ error: 'Loop not found' }, 404);
  const guarded = await goalHeartbeatGuard(c, access, row.slug);
  if (guarded) return guarded;
  const refusal = reminderWriterRefusal(c, access);
  if (refusal) return refusal;
  await resolveAndAuthorizeAgent(c, loaded, projectId, null, visible.row.agentName, undefined, visible.row.spaceId);
  const spec = row.scheduleSpec as unknown as GitTriggerSpec;
  const now = new Date();
  const fired = await fireTriggerNow({
    projectId,
    // An agent running a loop is the agent's own work: the turn never takes on
    // the person who wrote the loop (it would re-bind the session to them).
    spec: { ...spec, reminder: { ...spec.reminder!, promptAuthorUserId: agentCaller ? undefined : loaded.userId } },
    payload: {},
    source: 'manual',
    // The caller is the event's author (their credential), never the loop's target session.
    actor: agentCaller && callerKortixSessionId(c) ? { type: 'session', id: callerKortixSessionId(c)! } : { type: 'person', id: loaded.userId },
    now,
  });
  const result = fired.result?.result;
  // `fired`: the session had failed, so a successor session started with
  // the reminder (fireReminderSuccessor). `queued`: the prompt waits for
  // delivery, which sets the final status — `failed` again, or cleared.
  if (!result || (result.status !== 'queued' && result.status !== 'fired')) {
    return c.json({ error: result?.error ?? result?.reason ?? fired.result?.reason ?? 'The loop could not run' }, 409);
  }
  const updated = await getSessionReminder(projectId, result.sessionId ?? access.sessionId, row.slug);
  return c.json(serializeSessionReminder(updated ?? row), 202);
}

export async function deleteReminderResponse(c: Context<AppEnv>, access: ReminderAccess, reminderId: string) {
  const row = await getSessionReminder(access.projectId, access.sessionId, reminderId);
  if (!row) return c.json({ error: 'Loop not found' }, 404);
  const guarded = await goalHeartbeatGuard(c, access, row.slug);
  if (guarded) return guarded;
  await deleteSessionReminder(access.projectId, row.slug);
  return c.json({ ok: true }, 200);
}

export function registerSessionRemindersRoutes(): void {
  // GET /v1/projects/:projectId/reminders
  //
  // Every reminder on a session the caller can open, for the project Reminders
  // page. Visibility runs through `loadVisibleSessionsForList`: one batched
  // read for every distinct session (KRTX-532), so the list can never show a
  // reminder whose session the caller could not open — and never saturates the
  // per-task pool doing it.
  // Pause/resume/remove go through the session-scoped routes below.

  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/reminders',
      operationId: 'reminders.list',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_SESSION_READ,
      'x-kortix-exposure': 'agent',
      tags: ['sessions'],
      summary: 'List the loops of a project',
      ...auth,
      request: { params: z.object({ workspaceId: z.string() }) },
      responses: {
        200: json(z.object({ reminders: z.array(ReminderSchema) }), 'Loops on sessions the caller can open'),
        ...errors(403, 404),
      },
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      const loaded = await loadProjectForUser(c, projectId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      const disabled = requireFeatureFlag(c, loaded.row.metadata, 'reminders');
      if (disabled) return disabled;
      await assertProjectCapability(
        c,
        loaded.userId,
        loaded.row.accountId,
        projectId,
        PROJECT_ACTIONS.PROJECT_SESSION_READ,
      );
      const { rows, names } = await listVisibleProjectReminders(c, loaded);
      return c.json({
        reminders: rows.map((row) => ({ ...serializeSessionReminder(row), session_name: names.get(row.sessionId as string) })),
      });
    },
  );

  // GET /v1/projects/:projectId/sessions/:sessionId/reminders

  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/sessions/{sessionId}/reminders',
      operationId: 'sessions.reminders.list',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_SESSION_START,
      'x-kortix-exposure': 'agent',
      tags: ['sessions'],
      summary: 'List the loops of a session',
      ...auth,
      request: { params: sessionParams },
      responses: {
        200: json(z.object({ reminders: z.array(ReminderSchema) }), 'Loops on this session'),
        ...errors(400, 403, 404, 409),
      },
    }),
    async (c) => {
      const access = await authorizeReminderSession(c);
      if (access.response) return access.response;
      const rows = await listSessionReminders(access.projectId, access.sessionId);
      return c.json({ reminders: rows.map(serializeSessionReminder) });
    },
  );

  // POST /v1/projects/:projectId/sessions/:sessionId/reminders

  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/sessions/{sessionId}/reminders',
      operationId: 'sessions.reminders.create',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_SESSION_START,
      'x-kortix-exposure': 'agent',
      tags: ['sessions'],
      summary: 'Create a loop on a session',
      ...auth,
      request: {
        params: sessionParams,
        body: { content: { 'application/json': { schema: lenientBody({
            prompt: z.string().openapi({ description: 'Text the session receives when the loop fires.' }),
            name: z.string().optional().openapi({ description: 'Loop name.' }),
            at: z.string().optional().openapi({ description: 'ISO-8601 instant for a one-off loop. Give exactly one of at, in, every, cron.' }),
            in: z.string().optional().openapi({ description: 'Delay such as 30m, 24h, 2d.' }),
            every: z.string().optional().openapi({ description: 'Repeat interval such as 1h. Minimum applies.' }),
            cron: z.string().optional().openapi({ description: 'Cron expression for a repeating loop.' }),
            timezone: z.string().optional().openapi({ description: 'IANA timezone for cron. Default UTC.' }),
          }) } } },
      },
      responses: {
        201: json(ReminderSchema, 'The created loop'),
        ...errors(400, 403, 404, 409),
      },
    }),
    async (c) => {
      const body = await readJsonObject(c);
      const access = await authorizeReminderSession(c);
      if (access.response) return access.response;
      const { projectId, sessionId, loaded, visible, agentCaller } = access;

      const now = new Date();
      const draft = parseReminderDraft(body, now);
      if ('error' in draft) return c.json({ error: draft.error }, 400);

      // Each fire re-prompts the session's own agent, so the caller must be
      // allowed to run it now, as with a prompt.
      await resolveAndAuthorizeAgent(c, loaded, projectId, null, visible.row.agentName, undefined, visible.row.spaceId);

      const spec = reminderSpec({
        id: newReminderId(),
        sessionId,
        agent: visible.row.agentName ?? 'default',
        draft,
        now,
        // A person's reminder is their deferred prompt: the fire acts as them.
        promptAuthorUserId: agentCaller ? null : loaded.userId,
      });
      const inserted = await createSessionTrigger(c, access, spec, draft.firstFireAt, now);
      if (!('row' in inserted)) return inserted;
      return c.json(await reminderWithScheduling(c, access, inserted.row), 201);
    },
  );

  // GET /v1/projects/:projectId/sessions/:sessionId/reminders/:reminderId

  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/sessions/{sessionId}/reminders/{reminderId}',
      operationId: 'sessions.reminders.get',
      'x-kortix-action': 'project.session.read',
      'x-kortix-exposure': 'agent',
      tags: ['sessions'],
      summary: 'Read one loop',
      description: 'The loop, with `scheduling`: whether it fires on its own while the workspace pauses triggers, and what the caller may do about it.',
      ...auth,
      request: { params: reminderParams },
      responses: {
        200: json(ReminderSchema, 'The loop, with `scheduling`'),
        ...errors(400, 403, 404, 409),
      },
    }),
    async (c) => {
      const access = await authorizeReminderSession(c);
      if (access.response) return access.response;
      const row = await getSessionReminder(access.projectId, access.sessionId, c.req.param('reminderId'));
      if (!row) return c.json({ error: 'Loop not found' }, 404);
      return c.json(await reminderWithScheduling(c, access, row), 200);
    },
  );

  // PATCH /v1/projects/:projectId/sessions/:sessionId/reminders/:reminderId  { enabled } | { pause_exempt }

  projectsApp.openapi(
    createRoute({
      method: 'patch',
      path: '/{workspaceId}/sessions/{sessionId}/reminders/{reminderId}',
      operationId: 'sessions.reminders.update',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_SESSION_START,
      'x-kortix-exposure': 'agent',
      tags: ['sessions'],
      summary: 'Pause or resume a loop, or let it run while triggers are paused',
      description:
        'Send exactly one of `enabled` and `pause_exempt`. `pause_exempt: true` lets this loop fire while the workspace pauses every trigger ' +
        '("Run just this one"), until the loop is removed or a pause is turned on again. Setting it takes the right that lifts each pause in effect: account.write for ' +
        "the account's Pause all triggers, project.trigger.update for the project's. An agent's session credential gets 403. " +
        'Setting it gets 409 `pause_exempt_not_paused` when no pause is on, `pause_exempt_row_inactive` when the loop is stopped or auto-paused, ' +
        'and `pause_exempt_workspace_closed` when the workspace is closed.',
      ...auth,
      request: {
        params: reminderParams,
        body: { content: { 'application/json': { schema: lenientBody({
            enabled: z.boolean().optional().openapi({ description: 'true resumes the loop; false pauses it.' }),
            pause_exempt: z.boolean().optional().openapi({ description: 'true lets the loop fire while triggers are paused; false takes that back.' }),
          }) } } },
      },
      responses: {
        200: json(ReminderSchema, 'The updated loop, with `scheduling`'),
        ...errors(400, 403, 404, 409),
      },
    }),
    async (c) => {
      const body = runtimePatchBody(await readJsonObject(c));
      if ('error' in body) return c.json({ error: body.error }, 400);
      const access = await authorizeReminderSession(c);
      if (access.response) return access.response;
      if ('pause_exempt' in body) return setReminderPauseExemptResponse(c, access, c.req.param('reminderId'), body.pause_exempt);
      return setReminderEnabledResponse(c, access, c.req.param('reminderId'), body.enabled);
    },
  );

  // POST /v1/projects/:projectId/sessions/:sessionId/reminders/:reminderId/run
  //
  // Fire the reminder once now — the Retry of a failed run. The schedule does
  // not move. A person's run is their prompt, so it acts as them.

  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/sessions/{sessionId}/reminders/{reminderId}/run',
      operationId: 'sessions.reminders.run',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_SESSION_START,
      'x-kortix-exposure': 'agent',
      tags: ['sessions'],
      summary: 'Run a loop now',
      ...auth,
      request: { params: reminderParams },
      responses: {
        202: json(ReminderSchema, 'The loop, with its prompt queued for the session'),
        ...errors(400, 403, 404, 409),
      },
    }),
    async (c) => {
      const access = await authorizeReminderSession(c);
      if (access.response) return access.response;
      return runReminderResponse(c, access, c.req.param('reminderId'));
    },
  );

  // DELETE /v1/projects/:projectId/sessions/:sessionId/reminders/:reminderId

  projectsApp.openapi(
    createRoute({
      method: 'delete',
      path: '/{workspaceId}/sessions/{sessionId}/reminders/{reminderId}',
      operationId: 'sessions.reminders.delete',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_SESSION_START,
      'x-kortix-exposure': 'agent',
      tags: ['sessions'],
      summary: 'Delete a loop',
      ...auth,
      request: { params: reminderParams },
      responses: {
        200: json(z.object({ ok: z.boolean() }), 'Loop deleted'),
        ...errors(400, 403, 404, 409),
      },
    }),
    async (c) => {
      const access = await authorizeReminderSession(c);
      if (access.response) return access.response;
      return deleteReminderResponse(c, access, c.req.param('reminderId'));
    },
  );
}
