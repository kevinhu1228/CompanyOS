/**
 * KRTX-5366: a session with no person behind it (a trigger run) may start a
 * separate session of an agent its kortix.yaml grant names in an explicit
 * `subagents` list. `all`, `{ exclude }` and unnamed agents stay refused, and a
 * person-backed session is decided by the person alone, as before.
 *
 * Covers the chain manifest → AgentSpec → AgentGrant (the token row) → the
 * session-start gate `resolveAndAuthorizeAgentAs`. The gate's only database
 * read on the delegation path is the person's accessible fold, mocked here.
 */
import { describe, expect, mock, test } from 'bun:test';
import type { AgentGrant } from '@kortix/db';
import { HTTPException } from 'hono/http-exception';

const PERSON = '00000000-0000-4000-8000-000000000001';
const ACCOUNT = '00000000-0000-4000-8000-000000000002';
const PROJECT = '00000000-0000-4000-8000-000000000003';

/** The agents the person behind a person-backed session may run. */
let personMayRun: string[] = [];
const realAuthorize = await import('../iam/authorize');
mock.module('../iam/authorize', () => ({
  ...realAuthorize,
  filterAccessibleObjects: async (_actor: unknown, _project: string, _type: string, ids: string[]) =>
    ids.filter((id) => personMayRun.includes(id)),
  loadObjectGrants: async () => new Map<string, never>(),
}));

const { extractAgents, grantFromLoadedAgents } = await import('../projects/agents');
const { parseManifestString } = await import('../projects/triggers');
const { agentGrantDiffers } = await import('../projects/lib/secret-grant');
const { resolveAndAuthorizeAgentAs } = await import('../projects/lib/agent-access');
type Actor = import('../iam/actor').Actor;

function loaded(agentsBody: string) {
  const text = ['default_agent: picker', 'project:', '  name: test', 'agents:', agentsBody].join('\n');
  return extractAgents(parseManifestString(text, 'kortix.yaml'));
}

const manifest = loaded(`
  picker:
    subagents: [reviewer]
  broad:
    subagents: all
  excluder:
    subagents:
      exclude: [vault]
  quiet: {}
  reviewer:
    mode: subagent
    secrets: [REVIEW_TOKEN]
  vault:
    secrets: [VAULT_TOKEN]
`);

/** An agent-session actor carrying `agent`'s grant from the manifest above. */
function agentSession(agent: string, onBehalfOfUserId: string | null): Actor {
  return {
    userId: PERSON,
    accountId: ACCOUNT,
    ctx: {},
    credential: {
      kind: 'agent_session',
      tokenId: 'token-1',
      projectId: PROJECT,
      sessionId: 'session-1',
      agentGrant: grantFromLoadedAgents(agent, manifest),
      serviceAccountId: 'sa-1',
      activated: true,
      agentPrincipal: true,
      onBehalfOfUserId,
    },
  };
}

async function start(actor: Actor, target: string): Promise<{ agent: string | null } | { code: string; message: string }> {
  try {
    const r = await resolveAndAuthorizeAgentAs(actor, undefined, { row: { metadata: null }, userId: PERSON }, PROJECT, target);
    return { agent: r.agentName };
  } catch (err) {
    if (!(err instanceof HTTPException) || !err.res) throw err;
    expect(err.status).toBe(403);
    const body = JSON.parse(await err.res.text());
    return { code: body.code, message: body.message };
  }
}

describe('manifest → AgentGrant.subagents', () => {
  test('only an explicit list reaches the grant; all, exclude and omitted name no agent', () => {
    expect(grantFromLoadedAgents('picker', manifest)?.subagents).toEqual(['reviewer']);
    for (const agent of ['broad', 'excluder', 'quiet', 'vault']) {
      expect('subagents' in grantFromLoadedAgents(agent, manifest)!).toBe(false);
    }
  });

  test('the child keeps its own secrets: the grant of the named agent is its own', () => {
    expect(grantFromLoadedAgents('reviewer', manifest)?.env).toEqual(['REVIEW_TOKEN']);
    expect(grantFromLoadedAgents('picker', manifest)?.env).toEqual([]);
  });

  test('a changed list re-mints the session token, an equal one does not', () => {
    const before = grantFromLoadedAgents('picker', manifest)!;
    expect(agentGrantDiffers(before, { ...before, subagents: ['reviewer'] })).toBe(false);
    expect(agentGrantDiffers(before, { ...before, subagents: [] })).toBe(true);
    expect(agentGrantDiffers(before, { ...before, subagents: undefined })).toBe(true);
  });
});

describe('a trigger run (no person behind it) starting a separate session', () => {
  test('starts an agent its explicit subagents list names', async () => {
    expect(await start(agentSession('picker', null), 'reviewer')).toEqual({ agent: 'reviewer' });
  });

  test('still starts its own agent', async () => {
    expect(await start(agentSession('picker', null), 'picker')).toEqual({ agent: 'picker' });
  });

  test('an agent the list does not name → 403 agent_not_accessible naming the grant rule', async () => {
    const denied = await start(agentSession('picker', null), 'vault');
    expect(denied).toMatchObject({ code: 'agent_not_accessible' });
    expect((denied as { message: string }).message).toContain('agents.picker.subagents');
  });

  test('subagents: all, { exclude } or none still start only their own agent', async () => {
    for (const parent of ['broad', 'excluder', 'quiet']) {
      expect(await start(agentSession(parent, null), 'reviewer')).toMatchObject({ code: 'agent_not_accessible' });
    }
  });
});

describe('a person-backed agent session behaves as before', () => {
  test('the person decides: a listed subagent the person may not run is refused', async () => {
    personMayRun = [];
    expect(await start(agentSession('picker', PERSON), 'reviewer')).toMatchObject({ code: 'agent_not_accessible' });
  });

  test('an agent the person may run starts, listed or not', async () => {
    personMayRun = ['vault'];
    expect(await start(agentSession('picker', PERSON), 'vault')).toEqual({ agent: 'vault' });
    personMayRun = [];
  });
});
