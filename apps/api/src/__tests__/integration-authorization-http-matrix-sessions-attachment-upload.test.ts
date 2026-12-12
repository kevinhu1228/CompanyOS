import { afterAll, expect, mock } from 'bun:test';
import { connectorCalls, connectorHeldCalls, projectSessions, sessionLifecycleCommands } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { fakeSessionStorage } from './helpers/fake-session-storage';

// Only Storage is synthetic. Authentication, policy decisions and durable state use the real app and migrated DB.
const bucket = fakeSessionStorage();
const supabase = await import('../shared/supabase');
mock.module('../shared/supabase', () => ({ ...supabase, getSupabase: () => ({ storage: bucket.storage }) }));
afterAll(() => mock.restore());
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');

registerAuthorizationMatrix('session-attachment-approval', {
  'sessions.attachments.create': async cell => {
    const operation = 'sessions.attachments.create';
    const sessionId = cell.sessionId ?? crypto.randomUUID();
    if (!cell.sessionId) {
      await db.insert(projectSessions).values({ sessionId, accountId: cell.accountId, projectId: cell.projectId,
        branchName: sessionId, createdBy: cell.userId, agentName: 'mykortix', status: 'stopped', visibility: 'project' });
    }
    const attachmentId = crypto.randomUUID();
    const bytes = 'Synthetic attachment bytes\u0000\u00e9';
    const form = new FormData();
    form.set('attachment_id', attachmentId);
    form.set('file', new File([bytes], 'synthetic.txt', { type: 'text/plain' }));
    const state = async () => ({
      held: await db.select().from(connectorHeldCalls).where(eq(connectorHeldCalls.projectId, cell.projectId)),
      lifecycle: await db.select().from(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.projectId, cell.projectId)),
      pending: (await db.select().from(connectorCalls).where(eq(connectorCalls.projectId, cell.projectId)))
        .filter(row => row.status === 'pending_approval'),
      uploads: [...bucket.uploads],
      objects: [...bucket.objects.keys()],
    });
    const before = await state();
    expect((await cell.request(operation, { params: { sessionId }, rawBody: form, credential: '' })).status).toBe(401);
    const response = await cell.request(operation, { params: { sessionId }, rawBody: form });
    const auditRows = await db.select().from(connectorCalls).where(eq(connectorCalls.projectId, cell.projectId));
    expect(JSON.stringify(auditRows)).not.toContain('Synthetic attachment bytes');
    expect(JSON.stringify(auditRows)).not.toContain('synthetic.txt');
    if (cell.sessionCaller && cell.policy !== 'allow') {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ operation,
        code: cell.policy === 'deny' ? 'policy_block' : 'approval_replay_unsupported' });
      // The connector adapter cannot carry File either; neither entry point may hold a misleading approval.
      const connector = await cell.request('connectors.call', { body: {
        connector: 'kortix', action: operation, args: { workspaceId: cell.projectId, sessionId },
      } });
      expect(connector.status).toBe(403);
      expect(await connector.json()).toMatchObject(cell.caller === 'my-kortix' && cell.role === 'none'
        ? { code: 'workspace_access_denied' }
        : { reason: cell.policy === 'deny' ? 'policy_block' : 'approval_replay_unsupported' });
      expect(await state()).toEqual(before);
    } else if (cell.role !== 'none' || cell.caller === 'service-account') {
      expect(response.status).toBe(201);
      expect(await response.json()).toMatchObject({ attachment_id: attachmentId, filename: 'synthetic.txt',
        mime: 'text/plain', size: new TextEncoder().encode(bytes).length,
        url: `kortix-attachment://${cell.projectId}/${sessionId}/${attachmentId}` });
      const key = `${cell.projectId}/${sessionId}/${attachmentId}`;
      expect(bucket.uploads).toEqual([...before.uploads, key]);
      expect([...bucket.objects.keys()]).toEqual([...before.objects, key]);
      const saved = bucket.objects.get(key);
      expect(saved?.type.split(';')[0]).toBe('text/plain');
      expect(await saved?.text()).toBe(bytes);
      const after = await state();
      expect(after.held).toEqual(before.held);
      expect(after.lifecycle).toEqual(before.lifecycle);
    } else {
      expect(response.status).toBe(403);
      expect(await state()).toEqual(before);
    }
  },
});
