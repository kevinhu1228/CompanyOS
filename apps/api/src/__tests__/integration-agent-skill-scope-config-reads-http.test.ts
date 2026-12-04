/**
 * Integration test (the app over HTTP, real Postgres, a real local git
 * upstream): the routes that name an agent or a skill apply the agent and
 * skill scope the file routes apply (`hiddenResourcesForRequest`). The
 * workspace: `helpers/agent-skill-scope-workspace.ts`.
 * - `GET agents/:name/config` and `GET agents/:name/capabilities`: an agent
 *   outside the caller's scope answers as an undeclared one, and the declared
 *   list leaves it out.
 * - `GET capabilities`: a skill outside the caller's scope is not in the
 *   catalog, and its SKILL.md description is not served.
 * - `PUT agents/:name/config`, `PUT agents/:name/scope`,
 *   `POST secrets/:identifier/grant` and `PUT model-defaults` (an agent pin):
 *   an agent outside the caller's scope answers as an undeclared one, and
 *   nothing is written. `GET model-defaults` leaves its pin out, and
 *   `DELETE model-defaults` answers as for an agent with no pin and keeps it.
 * - An in-scope member and the owner see every agent and skill.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { accountModelPreferences } from '@kortix/db';
import { db } from '../shared/db';
import { NOTES_DESCRIPTION, PDF_DESCRIPTION, SECRET_IDENTIFIER, WRITER_PROMPT, scopedWorkspace, type ScopedWorkspace, type Who } from './helpers/agent-skill-scope-workspace';

let w: ScopedWorkspace;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-agent-skill-scope-config-reads-http');
  w = await scopedWorkspace('agent-skill-scope-config-reads');
});

afterAll(async () => {
  await w?.remove();
});

/** The answer for `name`, with the name replaced: a hidden agent must answer exactly as an unknown one. */
const neutral = (body: unknown, name: string) => JSON.parse(JSON.stringify(body).replaceAll(`"${name}"`, '"<name>"').replaceAll(`\\"${name}\\"`, '\\"<name>\\"'));
const projectSkills = (body: any) => (body.skills as Array<{ id: string; group: string; description: string | null }>).filter((s) => s.group === 'project');

describe('GET agents/:name/config', () => {
  test('a member scoped out of an agent gets the unknown-agent answer, and the declared list leaves it out', async () => {
    const hidden = await w.jsonAs('OUT', '/agents/writer/config');
    const unknown = await w.jsonAs('OUT', '/agents/ghost/config');
    expect(unknown.status).toBe(404);
    expect(unknown.body.code).toBe('agent_not_found');
    expect(unknown.body.error).not.toContain('writer');
    expect(hidden.status).toBe(404);
    expect(neutral(hidden.body, 'writer')).toEqual(neutral(unknown.body, 'ghost'));
    expect(JSON.stringify(hidden.body)).not.toContain('private');
  });

  test('an in-scope member and the owner get the agent and its prompt; an open agent stays readable to the scoped-out member', async () => {
    for (const who of ['IN', 'OWNER'] as const) {
      const res = await w.jsonAs(who, '/agents/writer/config');
      expect(res.status).toBe(200);
      expect(res.body.block.behavior.prompt).toBe(WRITER_PROMPT);
      const unknown = await w.jsonAs(who, '/agents/ghost/config');
      expect(unknown.body.error).toContain('writer');
    }
    const open = await w.jsonAs('OUT', '/agents/editor/config');
    expect(open.status).toBe(200);
    expect(open.body.block.behavior.prompt).toBe('You edit.\nCarefully.\n');
  });
});

describe('GET capabilities', () => {
  test('a member scoped out of a skill gets a catalog without it, on both catalog routes', async () => {
    const project = await w.jsonAs('OUT', '/capabilities');
    expect(project.status).toBe(200);
    expect(projectSkills(project.body)).toEqual([{ id: 'pdf', group: 'project', description: PDF_DESCRIPTION, feature_flag: null, available: true }] as any);
    expect(JSON.stringify(project.body)).not.toContain(NOTES_DESCRIPTION);
    const agent = await w.jsonAs('OUT', '/agents/editor/capabilities');
    expect(agent.status).toBe(200);
    expect(projectSkills(agent.body).map((s) => s.id)).toEqual(['pdf']);
  });

  test('a member scoped out of an agent gets the unknown-agent answer for its catalog', async () => {
    const hidden = await w.jsonAs('OUT', '/agents/writer/capabilities');
    const unknown = await w.jsonAs('OUT', '/agents/ghost/capabilities');
    expect(unknown.status).toBe(404);
    expect(unknown.body.error).not.toContain('writer');
    expect(hidden.status).toBe(404);
    expect(neutral(hidden.body, 'writer')).toEqual(neutral(unknown.body, 'ghost'));
  });

  test('an in-scope member and the owner get every skill and agent', async () => {
    for (const who of ['IN', 'OWNER'] as const) {
      const project = await w.jsonAs(who, '/capabilities');
      expect(projectSkills(project.body).map((s) => [s.id, s.description])).toEqual([['notes', NOTES_DESCRIPTION], ['pdf', PDF_DESCRIPTION]]);
      const agent = await w.jsonAs(who, '/agents/writer/capabilities');
      expect(agent.status).toBe(200);
      expect(projectSkills(agent.body).map((s) => s.id)).toEqual(['notes', 'pdf']);
    }
  });
});

describe('agent writes', () => {
  const put = (who: Who, path: string, body: unknown) => w.send(who, 'PUT', path, body);

  test('PUT agents/:name/config: an agent outside the caller\'s scope answers 404 agent_not_found, as on GET, and is not read or written', async () => {
    const hidden = await put('OUT', '/agents/writer/config', { behavior: { prompt: 'Overwritten.' } });
    expect(hidden.status).toBe(404);
    expect(hidden.body).toEqual((await w.jsonAs('OUT', '/agents/writer/config')).body);
    expect(JSON.stringify(hidden.body)).not.toContain('private');
    // In scope, the same request passes the gate and meets the next check (an unknown environment).
    const inScope = await put('IN', '/agents/writer/config', { environment: 'no-such-environment' });
    expect([inScope.status, inScope.body.code]).toEqual([400, 'invalid_config']);
    expect((await w.jsonAs('IN', '/agents/writer/config')).body.block.behavior.prompt).toBe(WRITER_PROMPT);
  });

  test('PUT agents/:name/scope: an agent outside the caller\'s scope answers as an undeclared one', async () => {
    const hidden = await put('OUT', '/agents/writer/scope', { connectors: 'all' });
    const unknown = await put('OUT', '/agents/ghost/scope', { connectors: 'all' });
    expect([unknown.status, unknown.body.code]).toEqual([404, 'agent_not_found']);
    expect(hidden.status).toBe(404);
    expect(neutral(hidden.body, 'writer')).toEqual(neutral(unknown.body, 'ghost'));
    // In scope, the request passes the gate and meets the next check (a policy set on a connector the agent is not granted).
    const inScope = await put('IN', '/agents/writer/scope', { connectors: [], policy_sets: { gmail: 'strict' } });
    expect([inScope.status, inScope.body.code]).toEqual([400, expect.any(String)]);
    expect(inScope.body.code).not.toBe('agent_not_found');
  });

  test('POST secrets/:identifier/grant: an agent outside the caller\'s scope answers 404 agent_not_found, as PUT scope does, and is not written', async () => {
    const grant = (who: Who, agent: string) => w.send(who, 'POST', `/secrets/${SECRET_IDENTIFIER}/grant`, { agent });
    const hidden = await grant('OUT', 'writer');
    expect(hidden.status).toBe(404);
    // The body PUT agents/:name/scope gives for an undeclared agent.
    expect(neutral(hidden.body, 'writer')).toEqual(neutral((await w.send('OUT', 'PUT', '/agents/ghost/scope', { connectors: 'all' })).body, 'ghost'));
    expect(JSON.stringify(hidden.body)).not.toContain('private');
    // An open agent passes the gate for the same member, and the in-scope member passes it for `writer`.
    expect((await grant('OUT', 'editor')).body.code).not.toBe('agent_not_found');
    expect((await grant('IN', 'writer')).body.code).not.toBe('agent_not_found');
  });
});

describe('agent model pins', () => {
  test('an agent outside the caller\'s scope: its pin is not listed, not set and not cleared', async () => {
    await db.insert(accountModelPreferences).values({ accountId: w.accountId, projectId: w.projectId, scope: 'agent', scopeKey: 'writer', model: 'pinned-model' });
    const pins = async (who: Who) => (await w.jsonAs(who, '/model-defaults')).body.agentDefaults;
    expect(await pins('OUT')).toEqual({});
    for (const who of ['IN', 'OWNER'] as const) expect(await pins(who)).toEqual({ writer: 'pinned-model' });

    const pin = (who: Who, agentName: string) => w.send(who, 'PUT', '/model-defaults', { scope: 'agent', agentName, model: 'another-model' });
    const hidden = await pin('OUT', 'writer');
    const unknown = await pin('OUT', 'ghost');
    expect([unknown.status, unknown.body.code]).toEqual([409, 'agent_not_found']);
    expect(hidden.status).toBe(409);
    expect(neutral(hidden.body, 'writer')).toEqual(neutral(unknown.body, 'ghost'));
    expect(JSON.stringify(hidden.body)).not.toContain('"writer"');
    // In scope, the request passes the gate and meets the next check (a model the account cannot use).
    const inScope = await pin('IN', 'writer');
    expect(inScope.body.code).not.toBe('agent_not_found');

    const clear = (who: Who, agentName: string) => w.send(who, 'DELETE', `/model-defaults?scope=agent&agentName=${agentName}`, undefined);
    const hiddenClear = await clear('OUT', 'writer');
    expect(hiddenClear).toEqual({ status: 200, body: { ok: true, scope: 'agent', agentName: 'writer' } });
    expect(await clear('OUT', 'ghost')).toEqual({ status: 200, body: { ok: true, scope: 'agent', agentName: 'ghost' } });
    expect(await pins('IN')).toEqual({ writer: 'pinned-model' });
    expect((await clear('IN', 'writer')).status).toBe(200);
    expect(await pins('OWNER')).toEqual({});
  });
});
