/**
 * Integration test (real local PostgreSQL): which queued turns mark a session
 * as reached by a person other than its creator (`continueSession`,
 * projects/lib/on-behalf-of.ts, drives/session-reach.ts). A marked session
 * never mounts its creator's personal folders again.
 *
 * Marks:
 * - a person's turn (`bindTurnIdentity`) for anyone but the creator: another
 *   member, an admin through oversight, a Bot chat participant;
 * - a turn no person starts: a trigger fire (`trigger:webhook`), an email;
 * - a peer message for another person, or from a session another person
 *   reaches.
 * Marks nothing:
 * - the creator's own turn;
 * - a platform notice with fixed text (`system:connector-connected`,
 *   `system:cr-merged`, `system:goal`) and the session agent's own reminder
 *   (`trigger:reminder`);
 * - a peer message for the creator from a session no other person reaches.
 *
 * `openSession` (the /start path) fails, so no box is reached: the mark lands
 * before the wake.
 */
import { beforeAll, describe, expect, mock, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import * as realShared from '../projects/session-open';
import * as realTitle from '../projects/session-title-generate';
import { db } from '../shared/db';
import { seedProject, type SeededProject } from './helpers/integration-fixtures';

mock.module('../projects/session-open', () => ({
  ...realShared,
  openSession: async () => ({ stage: 'failed', sandbox: null, runtime_session_id: null }),
}));
mock.module('../projects/session-title-generate', () => ({ ...realTitle, generateSessionTitleFromFirstPrompt: async () => undefined }));

const { continueSession } = await import('../projects/session-lifecycle/continue-session');
type Command = Parameters<typeof continueSession>[0];

type Row = Record<string, unknown>;
const rows = (result: unknown) => ((result as { rows?: Row[] }).rows ?? result) as Row[];

let project: SeededProject;
const creator = crypto.randomUUID();
const other = crypto.randomUUID();

/** A private session of `creator`, parked, with a stopped box. */
async function privateSession(visibility: 'private' | 'project' = 'private'): Promise<string> {
  const sessionId = crypto.randomUUID();
  await db.execute(sql`
    insert into kortix.project_sessions
      (session_id, account_id, project_id, branch_name, agent_name, status, created_by, origin, visibility, metadata)
    values
      (${sessionId}, ${project.account_id}::uuid, ${project.project_id}::uuid, ${sessionId},
       'default', 'stopped'::kortix.project_session_status, ${creator}::uuid, 'user', ${visibility}, '{}'::jsonb)`);
  await db.execute(sql`
    insert into kortix.session_sandboxes
      (sandbox_id, session_id, account_id, project_id, external_id, provider, status, metadata)
    values
      (${sessionId}::uuid, ${sessionId}, ${project.account_id}::uuid, ${project.project_id}::uuid,
       ${`sbx_reach_${sessionId.slice(0, 8)}`}, 'daytona', 'stopped', '{}'::jsonb)`);
  return sessionId;
}

async function marked(sessionId: string): Promise<boolean> {
  const [row] = rows(await db.execute(sql`select reached_by_others_at is not null as marked from kortix.project_sessions where session_id = ${sessionId}`));
  return row!.marked as boolean;
}

/** Delivers one turn into a new private session of `creator`; answers whether the session is marked after it. */
async function deliver(command: Omit<Command, 'sessionId' | 'projectId' | 'text'>): Promise<boolean> {
  const sessionId = await privateSession();
  await continueSession({ sessionId, projectId: project.project_id, text: 'hello', ...command } as Command);
  // A person's bind runs alongside the wake: give it up to 2 s to land. Every other mark lands before the wake.
  for (let i = 0; command.bindTurnIdentity && i < 200 && !(await marked(sessionId)); i++) await Bun.sleep(10);
  return marked(sessionId);
}

beforeAll(async () => {
  project = await seedProject('session-turn-reach');
});
// The runner drops this file's database after the run (tests/bin/db-suites.ts): no cleanup.

describe('a turn for a person other than the creator marks the session', () => {
  test("another member's or an admin's prompt (bindTurnIdentity)", async () => {
    expect(await deliver({ source: 'ui', userId: other, bindTurnIdentity: true })).toBe(true);
  });

  test('a Bot chat participant (source bot, bindTurnIdentity)', async () => {
    expect(await deliver({ source: 'bot', userId: other, bindTurnIdentity: true })).toBe(true);
  });

  test('a trigger fire and an email: no person starts them', async () => {
    // The delivery's actor (the trigger's runner, the address's owner) is not the person the turn runs for.
    expect(await deliver({ source: 'trigger:webhook', userId: creator })).toBe(true);
    expect(await deliver({ source: 'email', userId: creator })).toBe(true);
  });

  test('a peer message for another person', async () => {
    expect(await deliver({ source: 'system:peer-message', userId: other, authorSessionId: await privateSession() })).toBe(true);
  });

  test('a peer message for the creator, from a session another person reaches', async () => {
    expect(await deliver({ source: 'system:peer-message', userId: creator, authorSessionId: await privateSession('project') })).toBe(true);
  });
});

describe('negative control: these turns mark nothing', () => {
  test("the creator's own prompt", async () => {
    expect(await deliver({ source: 'ui', userId: creator, bindTurnIdentity: true })).toBe(false);
  });

  test('a platform notice with fixed text, and the session agent\'s own reminder', async () => {
    for (const source of ['system:connector-connected', 'system:cr-merged', 'system:goal', 'trigger:reminder'] as const) {
      expect({ source, marked: await deliver({ source, userId: creator }) }).toEqual({ source, marked: false });
    }
  });

  test('a peer message for the creator from a private session no other person reaches', async () => {
    expect(await deliver({ source: 'system:peer-message', userId: creator, authorSessionId: await privateSession() })).toBe(false);
  });
});
