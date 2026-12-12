import { afterAll, expect, mock } from 'bun:test';
import { projectSessions, projectSpaces, sessionSandboxes } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { config } from '../config';
import { db } from '../shared/db';
import { installOperationExecutor } from '../shared/in-process-caller';
import { createLocalGitUpstream } from './helpers/local-git-upstream';

// Only final provider dispatch is synthetic; no computer or first turn starts.
const dispatches: Array<{ sessionId: string; projectId: string; userId: string }> = [];
const environments: Array<Promise<unknown>> = [];
const sandbox = await import('../platform/services/session-sandbox');
mock.module('../platform/services/session-sandbox', () => ({ ...sandbox,
  provisionSessionSandbox: async (input: Parameters<typeof sandbox.provisionSessionSandbox>[0]) => {
    if (input.initialTurn) throw new Error('No model turn may run');
    if (input.extraEnvVars) environments.push(Promise.resolve(input.extraEnvVars));
    dispatches.push({ sessionId: input.sandboxId, projectId: input.projectId, userId: input.userId });
  },
}));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');
// Observe the authentic approved HTTP response; held previews redact identities.
// eslint-disable-next-line kortix-api/layers -- Forward the approved call unchanged to the assembled app.
const { app } = await import('../app');
let replayResponse: Response | null = null;
installOperationExecutor(async (request, env) => {
  const response = await app.fetch(request, env);
  replayResponse = response.clone();
  return response;
});
const upstream = createLocalGitUpstream('matrix-chat-thread-create', { 'kortix.yaml': 'kortix_version: 3\nbuiltin_agents: { my_kortix: true }\nagents: {}\n' });
const original = { KORTIX_URL: config.KORTIX_URL, KORTIX_BILLING_INTERNAL_ENABLED: config.KORTIX_BILLING_INTERNAL_ENABLED,
  PLATINUM_API_URL: config.PLATINUM_API_URL, PLATINUM_API_KEY: config.PLATINUM_API_KEY,
  KORTIX_WORKSPACE_VOLUMES: config.KORTIX_WORKSPACE_VOLUMES, POSTHOG_PROJECT_KEY: config.POSTHOG_PROJECT_KEY };
Object.assign(config, { KORTIX_URL: 'https://thread-matrix.invalid', KORTIX_BILLING_INTERNAL_ENABLED: false,
  PLATINUM_API_URL: 'http://127.0.0.1:1', PLATINUM_API_KEY: 'synthetic-thread-capability',
  KORTIX_WORKSPACE_VOLUMES: 'off', POSTHOG_PROJECT_KEY: '' });
afterAll(() => { Object.assign(config, original); upstream.remove(); });

registerAuthorizationMatrix('chat-threads-create', {
  'chat.threads.create': async cell => {
    const operation = 'chat.threads.create';
    if (cell.sessionId) await db.update(projectSessions).set({ visibility: 'private' }).where(eq(projectSessions.sessionId, cell.sessionId));
    const rows = () => db.select().from(projectSessions).where(eq(projectSessions.projectId, cell.projectId)).orderBy(projectSessions.sessionId);
    const spaces = () => db.select().from(projectSpaces).where(eq(projectSpaces.projectId, cell.projectId)).orderBy(projectSpaces.spaceId);
    const boxes = () => db.select().from(sessionSandboxes).where(eq(sessionSandboxes.projectId, cell.projectId));
    const localDispatches = () => dispatches.filter(item => item.projectId === cell.projectId);
    const before = await rows();
    const spacesBefore = await spaces();
    const boxesBefore = await boxes();
    const text = 'Distinct synthetic thread\nSecond line is retained exactly.';
    const response = await cell.request(operation, { body: { text } });
    let allowed = false;
    let responseId: string | null = null;
    if (cell.sessionCaller && cell.policy === 'deny') {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
    } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
      const id = await cell.approvalId(response, operation);
      expect(await rows()).toEqual(before);
      expect(await spaces()).toEqual(spacesBefore);
      expect(localDispatches()).toEqual([]);
      expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
      if (cell.role !== 'none') {
        replayResponse = null;
        await cell.runHeldCall(id);
        allowed = cell.decision === 'approve';
        const held = await cell.held(id);
        expect(held).toMatchObject({ state: allowed ? 'ok' : 'cancelled' });
        if (allowed) {
          if (!replayResponse) throw new Error('Missing authentic approved response');
          const replay: Response = replayResponse;
          expect(replay.status).toBe(201);
          const output = await replay.json();
          expect(output).toEqual({ session_id: expect.any(String) });
          responseId = output.session_id;
        }
        await cell.runHeldCall(id);
      }
    } else {
      allowed = cell.sessionCaller && cell.role !== 'none';
      expect(response.status, await response.clone().text()).toBe(allowed ? 201 : 403);
      const output = await response.json();
      if (allowed) {
        expect(output).toEqual({ session_id: expect.any(String) });
        responseId = output.session_id;
      } else if (!cell.sessionCaller && (cell.role !== 'none' || cell.caller === 'service-account')) expect(output).toEqual({ error: 'Only a session starts a thread in a person’s chat' });
      else expect(output.message ?? output.error).toBe('You do not have access to this workspace');
    }
    await Promise.all(environments);
    const after = await rows();
    const created = after.filter(row => !before.some(prior => prior.sessionId === row.sessionId));
    expect(created).toHaveLength(allowed ? 1 : 0);
    expect(await boxes()).toEqual(boxesBefore);
    expect(localDispatches()).toHaveLength(allowed ? 1 : 0);
    if (allowed) {
      const row = created[0];
      if (!row) throw new Error('Successful thread create has no session row');
      if (!responseId) throw new Error('Successful thread response has no identity');
      expect(row.sessionId).toBe(responseId);
      expect(row.sessionId).not.toBe(cell.sessionId);
      expect(row).toMatchObject({ accountId: cell.accountId, projectId: cell.projectId, createdBy: cell.userId,
        agentName: 'mykortix', visibility: 'private', parentSessionId: null,
        metadata: { chat_root_text: text, name: 'Distinct synthetic thread' } });
      expect(await spaces()).toContainEqual(expect.objectContaining({ spaceId: row.spaceId, kind: 'dm',
        dmUserId: cell.userId, dmAgentName: 'mykortix' }));
      expect(localDispatches()).toEqual([{ sessionId: row.sessionId, projectId: cell.projectId, userId: cell.userId }]);
    } else {
      expect(after).toEqual(before);
      expect(await spaces()).toEqual(spacesBefore);
    }
  },
}, { repoUrl: upstream.repoUrl, metadata: { experimental: { chat: true, channels: true }, custom_llm_providers: [{ id: 'fixture-only',
  name: 'Synthetic catalog', base_url: 'http://127.0.0.1:1/v1', models: [{ id: 'never-run', name: 'Never run' }] }] } });
