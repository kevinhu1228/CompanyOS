import { expect, mock } from 'bun:test';
import { accountMembers, projectSessions, projectTriggerExecutions, projectTriggerRuntime, roleAssignments, serviceAccounts, sessionLifecycleCommands } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { invalidateIamCacheForUser } from '../iam/cache-invalidation';
import type { AuthorizationMatrixCell } from './helpers/authorization-http-matrix';
import { insertIntoView } from './helpers/compat-views';
// eslint-disable-next-line kortix-api/projects-surface -- Give positive callers the same agent grant required by normal prompting.
import { grantBotToWorkspace } from '../projects/lib/agent-bots/grants';
// eslint-disable-next-line kortix-api/projects-surface -- Seed a stopped session through its named status transition.
import { transitionSession } from '../projects/session-lifecycle/status-transitions';

// Only runtime delivery is inert: HTTP auth, policy, approvals, events and queue writes are real.
// eslint-disable-next-line kortix-api/projects-surface -- Never start a runtime from this local authorization regression.
mock.module('../projects/session-lifecycle/drain', () => ({ drainSessionLifecycleQueue: async () => ({ claimed: 0, succeeded: 0, failed: 0, queued: 0, released: 0 }) }));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');
// eslint-disable-next-line kortix-api/projects-surface -- Seed a valid future reminder; execute it only through the registered HTTP operation.
const { insertSessionReminder, reminderSpec } = await import('../projects/lib/session-reminders');

const machineRefusal = { code: 'reminder_machine_unsupported', error: 'Standalone machine credentials cannot create or run session loops. Use a person or a session-bound agent credential.' };

async function run(cell: AuthorizationMatrixCell) {
  // Automation requires an account owner independently of this caller's role.
  await insertIntoView(db, accountMembers, { accountId: cell.accountId, userId: crypto.randomUUID(), accountRole: 'owner' });
  const machine = cell.caller === 'service-account'
    ? (await db.select({ id: serviceAccounts.serviceAccountId }).from(serviceAccounts).where(eq(serviceAccounts.accountId, cell.accountId)))[0]?.id
    : null;
  if (cell.caller === 'service-account' && !machine) throw new Error('Missing synthetic machine');
  const sessionId = cell.sessionId ?? crypto.randomUUID();
  const owner = machine ?? cell.userId;
  const agentName = cell.sessionCaller && cell.caller !== 'my-kortix' ? 'fixture-agent' : 'mykortix';
  await grantBotToWorkspace({ accountId: cell.accountId, projectId: cell.projectId, slug: agentName, grantedBy: cell.userId });
  if (!cell.sessionId) await db.insert(projectSessions).values({ sessionId, accountId: cell.accountId, projectId: cell.projectId,
    branchName: sessionId, createdBy: owner, agentName, status: 'stopped', visibility: 'project' });
  else {
    await db.update(projectSessions).set({ agentName }).where(eq(projectSessions.sessionId, sessionId));
    expect(await transitionSession('stop', sessionId)).toBe(true);
  }
  const id = `reminder.${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const now = new Date();
  const firstFireAt = new Date(now.getTime() + 86_400_000);
  // Deliberately keep a different human author on an agent's reminder: manual
  // agent runs must not bind that person's identity to the queued turn.
  const spec = reminderSpec({ id, sessionId, agent: agentName, now, promptAuthorUserId: cell.sessionCaller ? crypto.randomUUID() : null,
    draft: { prompt: 'Synthetic manual reminder', name: 'Local reminder', everySeconds: null, cron: null, timezone: 'UTC', firstFireAt } });
  await insertSessionReminder({ projectId: cell.projectId, spec, createdBy: owner, now, firstFireAt });
  const rows = () => db.select().from(projectTriggerRuntime).where(and(eq(projectTriggerRuntime.projectId, cell.projectId), eq(projectTriggerRuntime.slug, id)));
  const commands = () => db.select().from(sessionLifecycleCommands).where(and(eq(sessionLifecycleCommands.sessionId, sessionId), eq(sessionLifecycleCommands.source, 'trigger:reminder')));
  const runs = () => db.select().from(projectTriggerExecutions).where(and(eq(projectTriggerExecutions.projectId, cell.projectId), eq(projectTriggerExecutions.slug, id)));
  const before = await rows();
  const response = await cell.request('sessions.reminders.run', { params: { sessionId, reminderId: id } });
  let queued = false;
  if (machine) {
    expect(response.status, await response.clone().text()).toBe(403);
    expect(await response.json()).toMatchObject(machineRefusal);
    // The alternate adapter must give the same refusal, without creating an event or run.
    const alternate = await cell.request('triggers.runtime.run', { params: { id } });
    expect(alternate.status).toBe(403);
    expect(await alternate.json()).toMatchObject(machineRefusal);
    for (const [operation, body] of [
      ['sessions.reminders.create', { prompt: 'Synthetic deferred prompt', in: '1h' }],
      ['triggers.runtime.create', { prompt: 'Synthetic deferred prompt', source: { type: 'schedule', in: '1h' }, target: { session_id: sessionId } }],
    ] as const) {
      const created = await cell.request(operation, { params: operation === 'sessions.reminders.create' ? { sessionId } : {}, body });
      expect(created.status).toBe(403);
      expect(await created.json()).toMatchObject(machineRefusal);
    }
    expect(await db.select().from(projectTriggerRuntime).where(eq(projectTriggerRuntime.projectId, cell.projectId))).toEqual(before);
    expect(await db.select().from(accountMembers).where(and(eq(accountMembers.accountId, cell.accountId), eq(accountMembers.userId, machine)))).toHaveLength(0);
    // Creator authority cannot replace a revoked machine role.
    await db.delete(roleAssignments).where(and(eq(roleAssignments.accountId, cell.accountId), eq(roleAssignments.principalType, 'service_account'), eq(roleAssignments.principalId, machine)));
    invalidateIamCacheForUser(machine);
    const revoked = await cell.request('sessions.reminders.run', { params: { sessionId, reminderId: id } });
    expect(revoked.status).toBe(403);
    expect(await revoked.json()).toMatchObject({ code: 'workspace_access_denied' });
  } else if (cell.sessionCaller && cell.policy === 'deny') {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'policy_block', operation: 'sessions.reminders.run' });
  } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
    const execution = await cell.approvalId(response, 'sessions.reminders.run');
    expect(await rows()).toEqual(before);
    expect(await runs()).toHaveLength(0);
    expect(await commands()).toHaveLength(0);
    expect((await cell.resolve(execution, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
    if (cell.role !== 'none') {
      await cell.runHeldCall(execution);
      queued = cell.decision === 'approve';
      expect(await cell.held(execution)).toMatchObject(queued
        ? { state: 'ok', outcome: { output_preview: expect.stringContaining('"status":202') } }
        : { state: 'cancelled' });
    }
  } else {
    queued = cell.role !== 'none';
    expect(response.status, await response.clone().text()).toBe(queued ? 202 : 403);
    if (queued) expect(await response.json()).toMatchObject({ id, session_id: sessionId });
  }
  const stored = await commands();
  expect(stored).toHaveLength(queued ? 1 : 0);
  expect(await runs()).toHaveLength(queued ? 1 : 0);
  if (queued) {
    expect(stored[0]).toMatchObject({ actorUserId: cell.userId, status: 'queued', commandType: 'continue_session' });
    expect(stored[0]?.payload.text).toContain('Synthetic manual reminder');
    expect(stored[0]?.payload.bindTurnIdentity).toBe(cell.sessionCaller ? undefined : true);
    expect((await runs())[0]).toMatchObject({ status: 'succeeded', sessionId, source: 'manual' });
    expect((await rows())[0]).toMatchObject({ enabled: true, nextFireAt: firstFireAt, lastStatus: 'fired' });
  } else expect(await rows()).toEqual(before);
  expect((await db.select().from(projectSessions).where(eq(projectSessions.sessionId, sessionId)))[0]?.status).toBe('stopped');
}

registerAuthorizationMatrix('sessions-reminder-run', { 'sessions.reminders.run': run }, { metadata: { experimental: { reminders: true } } });
