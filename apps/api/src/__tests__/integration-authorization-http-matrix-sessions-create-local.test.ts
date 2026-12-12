import { afterAll, expect, mock } from 'bun:test';
import { projectSessions, serviceAccounts, sessionSandboxes } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { config } from '../config';
import { db } from '../shared/db';
import { upsertResourceGrant } from '../iam/resource-grants';
import { createLocalGitUpstream } from './helpers/local-git-upstream';

// Only final provider dispatch is synthetic; admission, session writes, auth,
// agent grants, local Git and held-call execution use the real implementation.
const dispatches: Array<{ sessionId: string; projectId: string; userId: string; agentName?: string }> = [];
const environments: Array<Promise<unknown>> = [];
const sandbox = await import('../platform/services/session-sandbox');
mock.module('../platform/services/session-sandbox', () => ({ ...sandbox,
  provisionSessionSandbox: async (input: Parameters<typeof sandbox.provisionSessionSandbox>[0]) => {
    if (input.initialTurn) throw new Error('No model turn may run');
    if (input.extraEnvVars) environments.push(Promise.resolve(input.extraEnvVars));
    dispatches.push({ sessionId: input.sandboxId, projectId: input.projectId, userId: input.userId, agentName: input.agentName });
  },
}));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');
const upstream = createLocalGitUpstream('matrix-session-create-local', {
  'kortix.yaml': 'kortix_version: 3\ndefault_agent: local-target\nagents:\n  local-target:\n    description: Synthetic create target\n    prompt: Local fixture only\n',
});
const original = { KORTIX_URL: config.KORTIX_URL, KORTIX_BILLING_INTERNAL_ENABLED: config.KORTIX_BILLING_INTERNAL_ENABLED,
  PLATINUM_API_URL: config.PLATINUM_API_URL, PLATINUM_API_KEY: config.PLATINUM_API_KEY,
  KORTIX_WORKSPACE_VOLUMES: config.KORTIX_WORKSPACE_VOLUMES, POSTHOG_PROJECT_KEY: config.POSTHOG_PROJECT_KEY };
Object.assign(config, { KORTIX_URL: 'https://session-matrix.invalid', KORTIX_BILLING_INTERNAL_ENABLED: false,
  PLATINUM_API_URL: 'http://127.0.0.1:1', PLATINUM_API_KEY: 'synthetic-create-capability',
  KORTIX_WORKSPACE_VOLUMES: 'off', POSTHOG_PROJECT_KEY: '' });
afterAll(() => { Object.assign(config, original); upstream.remove(); });

registerAuthorizationMatrix('sessions-create-local', {
  'sessions.create': async cell => {
    const operation = 'sessions.create';
    let owner = cell.userId;
    if (cell.caller === 'service-account') {
      const [service] = await db.select().from(serviceAccounts).where(and(eq(serviceAccounts.accountId, cell.accountId), eq(serviceAccounts.name, 'fixture-service')));
      if (!service) throw new Error('Missing independent service account');
      owner = service.serviceAccountId;
    }
    if (cell.role !== 'none') await upsertResourceGrant({ accountId: cell.accountId, projectId: cell.projectId, resourceType: 'agent',
      resourceId: 'local-target', principalType: 'member', principalId: cell.userId, grantedBy: cell.userId });
    const rows = () => db.select().from(projectSessions).where(eq(projectSessions.projectId, cell.projectId)).orderBy(projectSessions.sessionId);
    const boxes = () => db.select().from(sessionSandboxes).where(eq(sessionSandboxes.projectId, cell.projectId));
    const localDispatches = () => dispatches.filter(item => item.projectId === cell.projectId);
    const before = await rows();
    const boxesBefore = await boxes();
    const body = { agent_name: 'local-target', metadata: { synthetic: true, fixture_label: 'Distinct local create' } };
    const response = await cell.request(operation, { body });
    let allowed = false;
    if (cell.sessionCaller && cell.policy === 'deny') {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
    } else if (cell.caller === 'cron') {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'agent_boundary', operation });
      expect(await rows()).toEqual(before);
      expect(localDispatches()).toEqual([]);
      if (cell.role !== 'none') {
        const control = await cell.request(operation, { body, credential: cell.person });
        expect(control.status, await control.clone().text()).toBe(201);
        allowed = true;
      }
    } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
      const id = await cell.approvalId(response, operation);
      expect(await rows()).toEqual(before);
      expect(await boxes()).toEqual(boxesBefore);
      expect(localDispatches()).toEqual([]);
      expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
      if (cell.role !== 'none') {
        await cell.runHeldCall(id);
        allowed = cell.decision === 'approve';
        const held = await cell.held(id);
        expect(held).toMatchObject({ state: allowed ? 'ok' : 'cancelled' });
        if (allowed) expect(JSON.parse(String(held?.outcome?.output_preview))).toMatchObject({ status: 201 });
        await cell.runHeldCall(id);
      }
    } else {
      allowed = cell.role !== 'none' || cell.caller === 'service-account';
      expect(response.status, await response.clone().text()).toBe(allowed ? 201 : 403);
      if (allowed) expect(await response.json()).toMatchObject({ project_id: cell.projectId, agent_name: 'local-target' });
      else {
        const output = await response.json();
        expect(output.message ?? output.error).toBe('You do not have access to this workspace');
      }
    }
    await Promise.all(environments);
    const after = await rows();
    const created = after.filter(row => !before.some(prior => prior.sessionId === row.sessionId));
    expect(created).toHaveLength(allowed ? 1 : 0);
    expect(await boxes()).toEqual(boxesBefore);
    expect(localDispatches()).toHaveLength(allowed ? 1 : 0);
    if (allowed) {
      const row = created[0];
      if (!row) throw new Error('Successful create has no session row');
      expect(row.sessionId).not.toBe(cell.sessionId);
      expect(row).toMatchObject({ accountId: cell.accountId, projectId: cell.projectId, createdBy: owner,
        agentName: 'local-target', metadata: body.metadata });
      expect(localDispatches()).toEqual([{ sessionId: row.sessionId, projectId: cell.projectId, userId: owner, agentName: 'local-target' }]);
    } else expect(after).toEqual(before);
  },
}, { repoUrl: upstream.repoUrl, metadata: { custom_llm_providers: [{ id: 'fixture-only', name: 'Synthetic catalog',
  base_url: 'http://127.0.0.1:1/v1', models: [{ id: 'never-run', name: 'Never run' }] }] } });
