/**
 * Integration test (real PostgreSQL): who an adoption event counts for. A
 * person's own request is `person`; a session's own token is `agent` for the
 * person who started that session, `automation` when a trigger or a channel did;
 * an API key, a service account or an OAuth app sends nothing.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import type { Context } from 'hono';

import { removeSeeded, seedProject, seedSession, type SeededProject } from '../__tests__/helpers/integration-fixtures';
import { db } from '../shared/db';
import { eventActorOf } from './actor-event';

let project: SeededProject;
let memberSession: string;
let triggerSession: string;
const person = crypto.randomUUID();

/** The request fields eventActorOf reads: the auth middleware sets them. */
function request(vars: Record<string, string | undefined>): Context {
  return { get: (key: string) => vars[key] } as unknown as Context;
}

beforeAll(async () => {
  project = await seedProject('actor-event');
  memberSession = await seedSession(project, person);
  await db.execute(sql`UPDATE kortix.project_sessions SET initiator_type = 'member' WHERE session_id = ${memberSession}`);
  triggerSession = await seedSession(project, person);
  await db.execute(sql`UPDATE kortix.project_sessions SET initiator_type = 'trigger' WHERE session_id = ${triggerSession}`);
});

afterAll(async () => {
  await db.execute(sql`DELETE FROM kortix.project_sessions WHERE project_id = ${project.project_id}`);
  await removeSeeded([project]);
});

test('a browser sign-in or a personal CLI token is the person', async () => {
  expect(await eventActorOf(request({ authType: 'supabase' }), project.project_id, person)).toEqual({ actor: 'person', userId: person });
  expect(await eventActorOf(request({ authType: 'pat' }), project.project_id, person)).toEqual({ actor: 'person', userId: person });
});

test('a session token is the agent of the person who started the session', async () => {
  const token = request({ authType: 'pat', sessionId: memberSession });
  // The token's own user does not matter: the session's starter does.
  expect(await eventActorOf(token, project.project_id, crypto.randomUUID())).toEqual({ actor: 'agent', userId: person });
});

test('a session a trigger started is automation, counted for the account', async () => {
  const token = request({ authType: 'pat', sessionId: triggerSession });
  expect(await eventActorOf(token, project.project_id, person)).toEqual({ actor: 'automation', userId: null });
  // A session of another workspace is no person's session here.
  const elsewhere = request({ authType: 'pat', sessionId: memberSession });
  expect(await eventActorOf(elsewhere, crypto.randomUUID(), person)).toEqual({ actor: 'automation', userId: null });
});

test('an API key, a service account or an OAuth app sends nothing', async () => {
  for (const authType of ['apiKey', 'service_account', 'oauth']) {
    expect(await eventActorOf(request({ authType }), project.project_id, person)).toBeNull();
  }
});
