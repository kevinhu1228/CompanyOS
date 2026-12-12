import { expect, mock } from 'bun:test';
import { projectSessions, projectTriggerRuntime, serviceAccounts } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { upsertResourceGrant } from '../iam/resource-grants';
// eslint-disable-next-line kortix-api/projects-surface -- Only approval wake-up is inert; the future reminder is persisted, never fired.
mock.module('../projects/session-lifecycle/drain', () => ({ drainSessionLifecycleQueue: async () => ({ claimed: 0, succeeded: 0, failed: 0, queued: 0, released: 0 }) }));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');

registerAuthorizationMatrix('sessions-reminder-create', {
  'sessions.reminders.create': async cell => {
    const operation = 'sessions.reminders.create';
    const sessionId = cell.sessionId ?? crypto.randomUUID();
    let actor = cell.userId;
    if (cell.caller === 'service-account') {
      const [service] = await db.select().from(serviceAccounts).where(and(eq(serviceAccounts.accountId, cell.accountId), eq(serviceAccounts.name, 'fixture-service')));
      if (!service) throw new Error('Missing local service account');
      actor = service.serviceAccountId;
    }
    if (!cell.sessionId) await db.insert(projectSessions).values({ sessionId, accountId: cell.accountId, projectId: cell.projectId,
      branchName: sessionId, createdBy: actor, agentName: 'fixture-agent', status: 'stopped', visibility: 'project' });
    else await db.update(projectSessions).set({ agentName: 'fixture-agent' }).where(eq(projectSessions.sessionId, sessionId));
    if (cell.role !== 'none') await upsertResourceGrant({ accountId: cell.accountId, projectId: cell.projectId,
      resourceType: 'agent', resourceId: 'fixture-agent', principalType: 'member', principalId: cell.userId, grantedBy: cell.userId });
    const rows = () => db.select().from(projectTriggerRuntime).where(and(eq(projectTriggerRuntime.projectId, cell.projectId), eq(projectTriggerRuntime.sessionId, sessionId)));
    expect(await rows()).toEqual([]);
    const at = new Date(Date.now() + 86_400_000).toISOString();
    const response = await cell.request(operation, { params: { sessionId }, body: { prompt: 'Synthetic future task', name: 'Local future task', at } });
    let allowed = false;
    if (cell.caller === 'service-account') {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'reminder_machine_unsupported' });
    } else if (cell.sessionCaller && cell.policy === 'deny') {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
    } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
      const id = await cell.approvalId(response, operation);
      expect(await rows()).toEqual([]);
      expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
      if (cell.role !== 'none') {
        await cell.runHeldCall(id);
        allowed = cell.decision === 'approve';
        const held = await cell.held(id);
        expect(structuredClone(held)).toMatchObject(allowed ? { state: 'ok' } : { state: 'cancelled' });
        if (allowed) expect(JSON.parse(String(held?.outcome?.output_preview))).toMatchObject({ status: 201 });
      }
    } else {
      allowed = cell.role !== 'none';
      expect(response.status).toBe(allowed ? 201 : 403);
      const output = await response.json();
      if (allowed) expect(output).toMatchObject({ session_id: sessionId, name: 'Local future task', prompt: 'Synthetic future task',
        source_type: 'schedule', state: 'active', at, created_by: actor, last_fired_at: null, pause_exempt: false });
      else expect(output.message ?? output.error).toBe('You do not have access to this workspace');
    }
    const saved = await rows();
    expect(saved).toHaveLength(allowed ? 1 : 0);
    if (allowed) {
      expect(saved[0]).toMatchObject({ sessionId, enabled: true, ownerUserId: actor, nextFireAt: new Date(at), lastFiredAt: null,
        scheduleSpec: { type: 'cron', agent: 'fixture-agent', promptTemplate: 'Synthetic future task', runAt: at,
          pinnedSessionId: sessionId, reminder: { everySeconds: null } } });
      if (cell.sessionCaller) expect(saved[0]?.scheduleSpec?.reminder).not.toHaveProperty('promptAuthorUserId');
      else expect(saved[0]?.scheduleSpec?.reminder).toMatchObject({ promptAuthorUserId: actor });
    }
  },
}, { metadata: { experimental: { reminders: true } } });
