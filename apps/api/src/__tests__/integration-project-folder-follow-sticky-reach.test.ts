/**
 * Integration test (real Postgres, the real routes, Platinum faked at
 * `fetch`): a session that a person other than its creator could reach at any
 * moment never mounts its creator's personal folders again
 * (drives/session-reach.ts, `project_sessions.reached_by_others_at`). Another
 * person's turn can leave code and files in its box and its workspace, and
 * they stay after the reach ends.
 *
 * - A share withdrawn (`PUT …/sessions/:id/sharing {mode:'private'}`): the
 *   shared session and the sessions it started plan no personal folder on
 *   resume, and the pass that brings a running box in line
 *   (`reconcileSessionDrives`) attaches none.
 * - A Space another person sees: the session moved out of it, the Space
 *   deleted, or a session filed into it deleted (the session it started),
 *   plans no personal folder.
 * - A shared starter deleted: the session it started stays not personal.
 * - A chain of starters longer than the walk (`STARTER_DEPTH`) fails closed:
 *   the session at its end is not personal, and a share or a Space filing of
 *   its root is not written (409 `SESSION_CHAIN_TOO_DEEP`).
 * - A narrowing write marks from the old row. A share or a Space filing that an
 *   API replica from before the mark wrote (a deploy) carries no mark: the
 *   share withdrawn, the Space made private, losing its member or deleted, or
 *   the session moved out of it, marks the session, and the session it
 *   started, before the reach ends.
 * - Negative control: a session no other person ever reached keeps its
 *   creator's folder.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { eq, sql } from 'drizzle-orm';

const { projectSessionGroupMembers, projectSessionGroups, projectSessions, projects, sessionSandboxes } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { enforceDriveMounts, reconcileSessionDrives, recordedDriveMounts, sessionFilesScopeFor, sessionVolumeMounts } = await import('../drives/service');
const { cleanupFixtures, platinum } = await import('./helpers/config-import');
const { MADE, call, installFollowSuite, person, runningBox, startSession, world } = await import('./helpers/project-folder-follow');

installFollowSuite('project-folder-follow-sticky-reach');
afterAll(cleanupFixtures);

type World = Awaited<ReturnType<typeof world>>;
type Person = Awaited<ReturnType<typeof person>>;

const ME = encodeURIComponent('/drives/me');

/** `sessionId` was started by `starterId` (the spawn tool's `metadata.spawned_by_session`). */
async function startedBy(sessionId: string, starterId: string): Promise<void> {
  await db.execute(sql`update kortix.project_sessions set metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('spawned_by_session', ${starterId}::text) where session_id = ${sessionId}`);
}

/** A running box for an existing session, its mounts brought in line as a boot plans them. */
async function bootBox(w: World, sessionId: string): Promise<{ sessionId: string; ext: string }> {
  const ext = `sbx-sticky-${sessionId.slice(0, 8)}`;
  await db.insert(sessionSandboxes).values({ sandboxId: sessionId, sessionId, accountId: w.accountId, projectId: w.projectId, provider: 'platinum', externalId: ext, status: 'active' });
  platinum.sandboxes.set(ext, new Map());
  await enforceDriveMounts({ sandboxIds: [sessionId] });
  return { sessionId, ext };
}

/** Whether the plan of a new or resumed box of the session names a folder of its person. */
async function plansPersonalFolder(w: World, launcher: Person, sessionId: string): Promise<boolean> {
  const plan = await sessionVolumeMounts({ accountId: w.accountId, projectId: w.projectId, sessionId, bootingUserId: launcher.userId, agentName: 'helper' });
  return !!plan?.mounts.some((m) => m.role === 'me' || m.viaPerson);
}

/** The folders the API recorded for the box that reached it through the session's person. */
async function recordedPersonal(sessionId: string) {
  const [row] = await db.select({ metadata: sessionSandboxes.metadata }).from(sessionSandboxes).where(eq(sessionSandboxes.sandboxId, sessionId));
  return recordedDriveMounts(row?.metadata).filter((m) => m.role === 'me' || m.viaPerson);
}

/** The session is not its person's own: no plan names their folder, Files reach it as the session, and the pass that brings its box in line attaches none. */
async function expectNotPersonal(w: World, launcher: Person, box: { sessionId: string; ext: string } | { sessionId: string }): Promise<void> {
  expect(await plansPersonalFolder(w, launcher, box.sessionId)).toBe(false);
  expect((await sessionFilesScopeFor(box.sessionId, launcher.userId))?.scope).toBe('session');
  if (!('ext' in box)) return;
  platinum.reset();
  await reconcileSessionDrives(box.sessionId);
  expect(platinum.requests.filter((r) => r.endsWith(`/volumes/${ME}`))).toEqual([]);
  expect(platinum.sandboxes.get(box.ext)?.has('/drives/me')).toBe(false);
  expect(await recordedPersonal(box.sessionId)).toEqual([]);
}

const share = (w: World, by: Person, sessionId: string, mode: 'project' | 'private') =>
  call(by.key, 'PUT', `/v1/workspaces/${w.projectId}/sessions/${sessionId}/sharing`, { mode });

async function spacesWorld(label: string) {
  const w = await world(label);
  await db
    .update(projects)
    .set({ metadata: { experimental: { config_volume: true, session_groups: true }, project_folder: MADE } })
    .where(eq(projects.projectId, w.projectId));
  return { w, launcher: await person(w, 'launcher', { projectRole: 'manager' }) };
}

/** A Space the whole project sees, created by `creator`. */
async function projectSpace(w: World, creator: Person): Promise<string> {
  const [group] = await db
    .insert(projectSessionGroups)
    .values({ accountId: w.accountId, projectId: w.projectId, name: `space-${crypto.randomUUID().slice(0, 8)}`, position: 0, visibility: 'project', createdBy: creator.userId })
    .returning({ groupId: projectSessionGroups.groupId });
  return group!.groupId;
}

describe('a share withdrawn: the shared session and the sessions it started stay not personal', () => {
  test("share S; S's turn starts C; withdraw the share: C's resume plan and its bring-in-line pass mount no personal folder, and neither does S's", async () => {
    const w = await world('sticky-strix');
    const launcher = await person(w, 'launcher', { projectRole: 'manager' });
    const s = await runningBox(w, launcher);
    expect(platinum.sandboxes.get(s.ext)?.has('/drives/me')).toBe(true);
    expect((await share(w, launcher, s.sessionId, 'project')).status).toBe(200);
    // S's turn starts C while S is shared: C's box boots with no personal folder.
    const c = await startSession(w, launcher);
    await startedBy(c.sessionId, s.sessionId);
    const cBox = await bootBox(w, c.sessionId);
    expect(platinum.sandboxes.get(cBox.ext)?.has('/drives/me')).toBe(false);
    expect((await share(w, launcher, s.sessionId, 'private')).status).toBe(200);
    await expectNotPersonal(w, launcher, cBox);
    await expectNotPersonal(w, launcher, s);
  });

  test('a starter shared by a writer that sets no mark (an API replica from before the mark, during a deploy): the session it started is not personal while the share lasts', async () => {
    const w = await world('sticky-unmarked-share');
    const launcher = await person(w, 'launcher', { projectRole: 'manager' });
    const s = await startSession(w, launcher);
    const c = await startSession(w, launcher);
    await startedBy(c.sessionId, s.sessionId);
    expect(await plansPersonalFolder(w, launcher, c.sessionId)).toBe(true);
    await db.update(projectSessions).set({ visibility: 'project' }).where(eq(projectSessions.sessionId, s.sessionId));
    await expectNotPersonal(w, launcher, c);
  });

  test('a session that started C before the share: share, withdraw, delete the starter; C stays not personal', async () => {
    const w = await world('sticky-starter-deleted');
    const launcher = await person(w, 'launcher', { projectRole: 'manager' });
    const s = await startSession(w, launcher);
    const c = await runningBox(w, launcher);
    await startedBy(c.sessionId, s.sessionId);
    expect((await share(w, launcher, s.sessionId, 'project')).status).toBe(200);
    expect((await share(w, launcher, s.sessionId, 'private')).status).toBe(200);
    await db.delete(projectSessions).where(eq(projectSessions.sessionId, s.sessionId));
    await expectNotPersonal(w, launcher, c);
  });
});

describe('a narrowing write marks from the old row: a share or a Space filing written with no mark (an API replica from before the mark, during a deploy)', () => {
  const markOf = async (sessionId: string) =>
    (await db.select({ at: projectSessions.reachedByOthersAt }).from(projectSessions).where(eq(projectSessions.sessionId, sessionId)))[0]?.at ?? null;

  test('S shared with no mark, C started by S; the share withdrawn (PUT …/sharing private): S and C carry the mark; S deleted: C stays not personal', async () => {
    const w = await world('sticky-old-share');
    const launcher = await person(w, 'launcher', { projectRole: 'manager' });
    const s = await runningBox(w, launcher);
    const c = await startSession(w, launcher);
    await startedBy(c.sessionId, s.sessionId);
    await db.update(projectSessions).set({ visibility: 'project' }).where(eq(projectSessions.sessionId, s.sessionId));
    await whileReached(s);
    expect(await markOf(s.sessionId)).toBeNull();
    expect((await share(w, launcher, s.sessionId, 'private')).status).toBe(200);
    expect(await markOf(s.sessionId)).toBeInstanceOf(Date);
    expect(await markOf(c.sessionId)).toBeInstanceOf(Date);
    await expectNotPersonal(w, launcher, s);
    await db.delete(projectSessions).where(eq(projectSessions.sessionId, s.sessionId));
    await expectNotPersonal(w, launcher, c);
  });

  /** While the reach lasts, the drive worker's pass takes the creator's folder out of the box. */
  async function whileReached(box: { sessionId: string; ext: string }): Promise<void> {
    await reconcileSessionDrives(box.sessionId);
    expect(platinum.sandboxes.get(box.ext)?.has('/drives/me')).toBe(false);
  }

  /** A session filed into a project Space by a direct write: no mark. */
  async function oldFiling(label: string) {
    const { w, launcher } = await spacesWorld(label);
    const box = await runningBox(w, launcher);
    const groupId = await projectSpace(w, launcher);
    await db.update(projectSessions).set({ groupId }).where(eq(projectSessions.sessionId, box.sessionId));
    await whileReached(box);
    expect(await markOf(box.sessionId)).toBeNull();
    return { w, launcher, box, groupId };
  }

  test('the Space made private (PUT …/session-groups/:id/sharing): the session in it carries the mark', async () => {
    const { w, launcher, box, groupId } = await oldFiling('sticky-old-space-private');
    expect((await call(launcher.key, 'PUT', `/v1/workspaces/${w.projectId}/session-groups/${groupId}/sharing`, { visibility: 'private' })).status).toBe(200);
    expect(await markOf(box.sessionId)).toBeInstanceOf(Date);
    await expectNotPersonal(w, launcher, box);
  });

  test('a private Space loses its other member: the session in it carries the mark', async () => {
    const { w, launcher, box, groupId } = await oldFiling('sticky-old-space-member');
    const member = await person(w, 'member', { projectRole: 'member' });
    await db.update(projectSessionGroups).set({ visibility: 'private' }).where(eq(projectSessionGroups.groupId, groupId));
    await db.insert(projectSessionGroupMembers).values({ groupId, userId: member.userId, addedBy: launcher.userId });
    expect((await call(launcher.key, 'PUT', `/v1/workspaces/${w.projectId}/session-groups/${groupId}/sharing`, { visibility: 'private', member_ids: [] })).status).toBe(200);
    expect(await markOf(box.sessionId)).toBeInstanceOf(Date);
    await expectNotPersonal(w, launcher, box);
  });

  test('the session moved out (PUT …/sessions/:id/group null): it carries the mark', async () => {
    const { w, launcher, box } = await oldFiling('sticky-old-space-out');
    expect((await call(launcher.key, 'PUT', `/v1/workspaces/${w.projectId}/sessions/${box.sessionId}/group`, { group_id: null })).status).toBe(200);
    expect(await markOf(box.sessionId)).toBeInstanceOf(Date);
    await expectNotPersonal(w, launcher, box);
  });

  test('the Space deleted (DELETE …/session-groups/:id): the session in it carries the mark', async () => {
    const { w, launcher, box, groupId } = await oldFiling('sticky-old-space-deleted');
    expect((await call(launcher.key, 'DELETE', `/v1/workspaces/${w.projectId}/session-groups/${groupId}`)).status).toBe(200);
    expect(await markOf(box.sessionId)).toBeInstanceOf(Date);
    await expectNotPersonal(w, launcher, box);
  });
});

describe('a Space another person sees', () => {
  test('a session filed into it (PUT …/sessions/:id/group), then moved out: no personal folder', async () => {
    const { w, launcher } = await spacesWorld('sticky-space-out');
    const box = await runningBox(w, launcher);
    const groupId = await projectSpace(w, launcher);
    const path = `/v1/workspaces/${w.projectId}/sessions/${box.sessionId}/group`;
    expect((await call(launcher.key, 'PUT', path, { group_id: groupId })).status).toBe(200);
    expect((await call(launcher.key, 'PUT', path, { group_id: null })).status).toBe(200);
    const [row] = await db.select({ groupId: projectSessions.groupId, visibility: projectSessions.visibility }).from(projectSessions).where(eq(projectSessions.sessionId, box.sessionId));
    expect(row).toEqual({ groupId: null, visibility: 'private' });
    await expectNotPersonal(w, launcher, box);
  });

  test('a session filed into it (PUT …/sessions/:id/group) that started C, then deleted with no write that narrows: C stays not personal', async () => {
    const { w, launcher } = await spacesWorld('sticky-space-starter-deleted');
    const s = await startSession(w, launcher);
    const c = await runningBox(w, launcher);
    await startedBy(c.sessionId, s.sessionId);
    const groupId = await projectSpace(w, launcher);
    expect((await call(launcher.key, 'PUT', `/v1/workspaces/${w.projectId}/sessions/${s.sessionId}/group`, { group_id: groupId })).status).toBe(200);
    await db.delete(projectSessions).where(eq(projectSessions.sessionId, s.sessionId));
    await expectNotPersonal(w, launcher, c);
  });

  test('a session filed into it, then the Space deleted (DELETE …/session-groups/:id): no personal folder', async () => {
    const { w, launcher } = await spacesWorld('sticky-space-deleted');
    const box = await runningBox(w, launcher);
    const groupId = await projectSpace(w, launcher);
    expect((await call(launcher.key, 'PUT', `/v1/workspaces/${w.projectId}/sessions/${box.sessionId}/group`, { group_id: groupId })).status).toBe(200);
    expect((await call(launcher.key, 'DELETE', `/v1/workspaces/${w.projectId}/session-groups/${groupId}`)).status).toBe(200);
    const [row] = await db.select({ groupId: projectSessions.groupId }).from(projectSessions).where(eq(projectSessions.sessionId, box.sessionId));
    expect(row?.groupId).toBeNull();
    await expectNotPersonal(w, launcher, box);
  });
});

describe('a chain of starters longer than the walk fails closed', () => {
  /** A private root and `length` sessions below it, each started by the one above. */
  async function longChain(w: World, launcher: Person, length: number): Promise<string[]> {
    const ids = [(await startSession(w, launcher)).sessionId];
    for (let i = 0; i < length; i += 1) {
      const { sessionId } = await startSession(w, launcher);
      await db.update(projectSessions).set({ parentSessionId: ids[ids.length - 1] }).where(eq(projectSessions.sessionId, sessionId));
      ids.push(sessionId);
    }
    return ids;
  }

  test('the session 33 starters below an all-private root is not personal; the one 32 below still is', async () => {
    const w = await world('sticky-deep-up');
    const launcher = await person(w, 'launcher', { projectRole: 'manager' });
    const ids = await longChain(w, launcher, 33);
    expect(await plansPersonalFolder(w, launcher, ids[32]!)).toBe(true);
    await expectNotPersonal(w, launcher, { sessionId: ids[33]! });
  });

  test('a share of a root with sessions 33 starters below: not written (409 SESSION_CHAIN_TOO_DEEP), the root stays private', async () => {
    const w = await world('sticky-deep-down');
    const launcher = await person(w, 'launcher', { projectRole: 'manager' });
    const ids = await longChain(w, launcher, 33);
    const res = await share(w, launcher, ids[0]!, 'project');
    expect({ status: res.status, code: ((await res.json()) as { code?: string }).code }).toEqual({ status: 409, code: 'SESSION_CHAIN_TOO_DEEP' });
    const [row] = await db.select({ visibility: projectSessions.visibility }).from(projectSessions).where(eq(projectSessions.sessionId, ids[0]!));
    expect(row?.visibility).toBe('private');
  });

  test('a filing of that root into a project Space: not written (409 SESSION_CHAIN_TOO_DEEP), the root stays in no Space; the Space shared with its creator only, then the project: the same', async () => {
    const { w, launcher } = await spacesWorld('sticky-deep-space');
    const ids = await longChain(w, launcher, 33);
    const groupId = await projectSpace(w, launcher);
    const res = await call(launcher.key, 'PUT', `/v1/workspaces/${w.projectId}/sessions/${ids[0]}/group`, { group_id: groupId });
    expect({ status: res.status, code: ((await res.json()) as { code?: string }).code }).toEqual({ status: 409, code: 'SESSION_CHAIN_TOO_DEEP' });
    const [row] = await db.select({ groupId: projectSessions.groupId }).from(projectSessions).where(eq(projectSessions.sessionId, ids[0]!));
    expect(row?.groupId).toBeNull();
    // The root in a Space only its creator sees, which is then shared with the project.
    await db.update(projectSessionGroups).set({ visibility: 'private' }).where(eq(projectSessionGroups.groupId, groupId));
    await db.update(projectSessions).set({ groupId }).where(eq(projectSessions.sessionId, ids[0]!));
    const shared = await call(launcher.key, 'PUT', `/v1/workspaces/${w.projectId}/session-groups/${groupId}/sharing`, { visibility: 'project' });
    expect({ status: shared.status, code: ((await shared.json()) as { code?: string }).code }).toEqual({ status: 409, code: 'SESSION_CHAIN_TOO_DEEP' });
    const [group] = await db.select({ visibility: projectSessionGroups.visibility }).from(projectSessionGroups).where(eq(projectSessionGroups.groupId, groupId));
    expect(group?.visibility).toBe('private');
  });
});

describe('negative control', () => {
  test("a session no other person ever reached keeps its creator's folder, after a share of another session and a private save of its own", async () => {
    const { w, launcher } = await spacesWorld('sticky-never');
    const box = await runningBox(w, launcher);
    const other = await startSession(w, launcher);
    expect((await share(w, launcher, other.sessionId, 'project')).status).toBe(200);
    expect((await share(w, launcher, box.sessionId, 'private')).status).toBe(200);
    expect(await plansPersonalFolder(w, launcher, box.sessionId)).toBe(true);
    expect((await sessionFilesScopeFor(box.sessionId, launcher.userId))?.scope).toBe('person');
    expect(platinum.sandboxes.get(box.ext)?.has('/drives/me')).toBe(true);
  });
});
