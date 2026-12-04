/**
 * Integration test (real Postgres, the real create route, Platinum faked at
 * `fetch`): a session born reachable carries the reach mark from its insert,
 * before any box boots (projects/lib/session-create.ts
 * `insertSessionAndBindings`, drives/session-reach.ts
 * `markSessionReachedAtCreate`), so it never mounts its creator's personal
 * folders, even after every share around it ends and its starter is gone.
 *
 * A fork (`fork_from_session_id`) of a session that is marked, shared, or
 * reached carries the mark too: its log holds that session's turns, other
 * people's instructions. A fork of the person's own private session does not.
 *
 * Each create goes through a session's own credential, as a turn spawns: a
 * personal token creates `backend` sessions, which are never personal. The
 * model catalog and the sandbox callback probe are stubbed: this local stack
 * has no model key and its API URL is loopback.
 */
import { afterAll, describe, expect, mock, test } from 'bun:test';
import * as realCatalog from '../llm-gateway/models/servable-catalog';
import * as realProbe from '../projects/lib/session-callback-probe';

mock.module('../llm-gateway/models/servable-catalog', () => ({ ...realCatalog, servableProjectCatalog: async () => ({ models: { 'kortix/probe': {} } }) }));
mock.module('../projects/lib/session-callback-probe', () => ({ ...realProbe, sandboxCallbackUnreachableReason: () => null, sandboxCallbackDeadTunnelReason: async () => null }));

const { eq, inArray } = await import('drizzle-orm');
const { projectSessions, sessionLogThreads, sessionLogs, sessionSandboxes } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { sessionFilesScopeFor, sessionVolumeMounts } = await import('../drives/service');
const { createAccountToken } = await import('../repositories/account-tokens');
const { cleanupFixtures, platinum } = await import('./helpers/config-import');
const { MERGE_GRANT, call, installFollowSuite, person, startSession } = await import('./helpers/project-folder-follow');
const { remintWorld } = await import('./helpers/project-folder-follow-remint');

installFollowSuite('project-folder-follow-sticky-create');
afterAll(cleanupFixtures);

type World = Awaited<ReturnType<typeof remintWorld>>;
type Person = Awaited<ReturnType<typeof person>>;

async function plansPersonalFolder(w: World, launcher: Person, sessionId: string): Promise<boolean> {
  const plan = await sessionVolumeMounts({ accountId: w.accountId, projectId: w.projectId, sessionId, bootingUserId: launcher.userId, agentName: 'helper' });
  return !!plan?.mounts.some((m) => m.role === 'me' || m.viaPerson);
}

async function rowOf(sessionId: string) {
  const [row] = await db
    .select({ visibility: projectSessions.visibility, origin: projectSessions.origin, parentSessionId: projectSessions.parentSessionId, reachedByOthersAt: projectSessions.reachedByOthersAt })
    .from(projectSessions)
    .where(eq(projectSessions.sessionId, sessionId));
  return row;
}

/** POST …/sessions as the holder of `key`; answers the new session id. */
async function create(w: World, key: string, body: Record<string, unknown>): Promise<string> {
  const res = await call(key, 'POST', `/v1/workspaces/${w.projectId}/sessions`, { agent_name: 'helper', ...body });
  const text = await res.text();
  expect({ status: res.status, text }).toMatchObject({ status: 201 });
  return JSON.parse(text).session_id as string;
}

const share = (w: World, by: Person, sessionId: string, mode: 'project' | 'private') =>
  call(by.key, 'PUT', `/v1/workspaces/${w.projectId}/sessions/${sessionId}/sharing`, { mode });

/** The session's own credential (what its turn spawns with), with `permissions` added. It is live while the session's box is: the box runs. */
async function sessionKey(w: World, launcher: Person, sessionId: string, permissions: readonly string[] = []): Promise<string> {
  const ext = `sbx-sticky-${sessionId.slice(0, 8)}`;
  await db.insert(sessionSandboxes).values({ sandboxId: sessionId, sessionId, accountId: w.accountId, projectId: w.projectId, provider: 'platinum', externalId: ext, status: 'active' });
  platinum.sandboxes.set(ext, new Map());
  const token = await createAccountToken({
    accountId: w.accountId,
    userId: launcher.userId,
    projectId: w.projectId,
    sessionId,
    name: `Session ${sessionId.slice(0, 8)}`,
    agentGrant: { ...MERGE_GRANT, permissions: [...MERGE_GRANT.permissions, 'workspace.session.start', 'workspace.agent.read', ...permissions] },
    onBehalfOfUserId: launcher.userId,
  });
  return token.secretKey;
}

describe('a session born reachable is marked at its insert', () => {
  test("S is shared; S's turn starts S2; S2's turn starts C (private, as S2 is); the share is withdrawn and S and S2 deleted: C stays not personal", async () => {
    const w = await remintWorld('sticky-create-chain');
    const launcher = await person(w, 'launcher', { projectRole: 'manager' });
    const s = await startSession(w, launcher);
    expect((await share(w, launcher, s.sessionId, 'project')).status).toBe(200);
    const s2 = await startSession(w, launcher);
    await db.update(projectSessions).set({ parentSessionId: s.sessionId }).where(eq(projectSessions.sessionId, s2.sessionId));
    const c = await create(w, await sessionKey(w, launcher, s2.sessionId), {});
    expect(await rowOf(c)).toMatchObject({ visibility: 'private', origin: 'user', parentSessionId: s2.sessionId, reachedByOthersAt: expect.any(Date) });
    expect((await share(w, launcher, s.sessionId, 'private')).status).toBe(200);
    await db.delete(projectSessions).where(inArray(projectSessions.sessionId, [s.sessionId, s2.sessionId]));
    expect(await plansPersonalFolder(w, launcher, c)).toBe(false);
    expect((await sessionFilesScopeFor(c, launcher.userId))?.scope).toBe('session');
  });

  test("S's turn spawns C with S's credential: C is created project-visible; S is made private and deleted, C made private: C stays not personal", async () => {
    const w = await remintWorld('sticky-create-spawn');
    const launcher = await person(w, 'launcher', { projectRole: 'manager' });
    const s = await startSession(w, launcher);
    expect((await share(w, launcher, s.sessionId, 'project')).status).toBe(200);
    const c = await create(w, await sessionKey(w, launcher, s.sessionId), {});
    expect(await rowOf(c)).toMatchObject({ visibility: 'project', origin: 'user', parentSessionId: s.sessionId, reachedByOthersAt: expect.any(Date) });
    expect((await share(w, launcher, s.sessionId, 'private')).status).toBe(200);
    await db.delete(projectSessions).where(eq(projectSessions.sessionId, s.sessionId));
    expect((await share(w, launcher, c, 'private')).status).toBe(200);
    expect((await rowOf(c))?.visibility).toBe('private');
    expect(await plansPersonalFolder(w, launcher, c)).toBe(false);
    expect((await sessionFilesScopeFor(c, launcher.userId))?.scope).toBe('session');
  });

  test("negative control: a private session no other person reached starts C: C is not marked and plans its creator's folder", async () => {
    const w = await remintWorld('sticky-create-own');
    const launcher = await person(w, 'launcher', { projectRole: 'manager' });
    const p = await startSession(w, launcher);
    const c = await create(w, await sessionKey(w, launcher, p.sessionId), {});
    expect(await rowOf(c)).toMatchObject({ visibility: 'private', origin: 'user', parentSessionId: p.sessionId, reachedByOthersAt: null });
    expect(await plansPersonalFolder(w, launcher, c)).toBe(true);
    expect((await sessionFilesScopeFor(c, launcher.userId))?.scope).toBe('person');
  });
});

describe("a fork of a reached session is reached", () => {
  /** A complete history for `sessionId`, so a fork can copy it (projects/session-log-fork.ts). */
  async function withHistory(w: World, sessionId: string): Promise<void> {
    await db.insert(sessionLogs).values({ sessionId, projectId: w.projectId, accountId: w.accountId, v: 1, harnessCurrent: 'pi', restoreGrade: 'native', journalSeenAt: new Date(), record: { session_id: sessionId, title: 'Synthetic conversation' } });
    await db.insert(sessionLogThreads).values({ sessionId, threadId: 'synthetic-root', v: 1, record: { thread_id: 'synthetic-root', parent_thread_id: null } });
  }

  /** The launcher forks `sourceId` from their own private session's credential; answers the fork's id. */
  async function fork(w: World, launcher: Person, sourceId: string): Promise<string> {
    const caller = await startSession(w, launcher);
    return create(w, await sessionKey(w, launcher, caller.sessionId, ['workspace.session.read']), { fork_from_session_id: sourceId });
  }

  test("a fork of a shared session, and of a session shared once and made private again, is marked and plans no personal folder", async () => {
    const w = await remintWorld('sticky-fork-reached');
    const launcher = await person(w, 'launcher', { projectRole: 'manager' });
    const shared = await startSession(w, launcher);
    const once = await startSession(w, launcher);
    for (const source of [shared, once]) {
      await withHistory(w, source.sessionId);
      expect((await share(w, launcher, source.sessionId, 'project')).status).toBe(200);
    }
    expect((await share(w, launcher, once.sessionId, 'private')).status).toBe(200);
    for (const source of [shared, once]) {
      const f = await fork(w, launcher, source.sessionId);
      expect(await rowOf(f)).toMatchObject({ origin: 'user', reachedByOthersAt: expect.any(Date) });
      await db.update(projectSessions).set({ visibility: 'private' }).where(eq(projectSessions.sessionId, f));
      expect(await plansPersonalFolder(w, launcher, f)).toBe(false);
    }
  });

  test("negative control: a fork of the person's own private session, no other person reached: not marked, plans their folder", async () => {
    const w = await remintWorld('sticky-fork-own');
    const launcher = await person(w, 'launcher', { projectRole: 'manager' });
    const own = await startSession(w, launcher);
    await withHistory(w, own.sessionId);
    const f = await fork(w, launcher, own.sessionId);
    expect(await rowOf(f)).toMatchObject({ visibility: 'private', origin: 'user', reachedByOthersAt: null });
    expect(await plansPersonalFolder(w, launcher, f)).toBe(true);
  });
});
