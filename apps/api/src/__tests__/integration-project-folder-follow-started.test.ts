/**
 * Integration test (real Postgres, the real routes, Platinum faked at
 * `fetch`): a session another session started is not its person's own while
 * a session up its chain of starters, to the root, is not private, or sits in
 * a Space another person sees (drives/service.ts `REACHED_BY_OTHERS`,
 * `isPersonalSession`). Whoever may prompt a shared session prompts its
 * agent, and the agent prompts the sessions it started.
 *
 * - A share of a session (`PUT …/sessions/:id/sharing`) takes its person's
 *   folders (`/drives/me`, shares with the person) out of the boxes of the
 *   sessions it started, at any depth, before the sharing is written
 *   (`widenSessionReach`). Their next boxes plan none of those folders, and
 *   their credentials reach Files as the session. A folder that does not
 *   leave a started session's box: 409 `PERSONAL_DRIVE_DETACH_FAILED`, and
 *   the session stays private.
 * - A session started by a private session keeps its person's folders.
 *   Making the shared session private again changes no box.
 * - A Space: a session two levels below a session in a Space another person
 *   sees plans no folder of its person, and filing the top session into such
 *   a Space takes the folder out of that session's box first.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { eq, sql } from 'drizzle-orm';

const { projectSessionGroups, projectSessions, projects, sessionSandboxes } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { recordedDriveMounts, sessionFilesScopeFor, sessionVolumeMounts } = await import('../drives/service');
const { cleanupFixtures, platinum } = await import('./helpers/config-import');
const { MADE, call, installFollowSuite, person, runningBox, startSession, world } = await import('./helpers/project-folder-follow');

installFollowSuite('project-folder-follow-started');
afterAll(cleanupFixtures);

type World = Awaited<ReturnType<typeof world>>;
type Person = Awaited<ReturnType<typeof person>>;
type Box = Awaited<ReturnType<typeof runningBox>>;

const ME = encodeURIComponent('/drives/me');

/** `sessionId` was started by `starterId`: by the spawn tool (`metadata.spawned_by_session`) or by the create route (`parent_session_id`). */
async function startedBy(sessionId: string, starterId: string, how: 'spawn' | 'parent' = 'spawn'): Promise<void> {
  if (how === 'parent') {
    await db.update(projectSessions).set({ parentSessionId: starterId }).where(eq(projectSessions.sessionId, sessionId));
    return;
  }
  await db.execute(sql`update kortix.project_sessions set metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('spawned_by_session', ${starterId}::text) where session_id = ${sessionId}`);
}

/**
 * A private session of `launcher` with a running box (`top`), a session it
 * started with a running box (`child`), and a session that one started with a
 * running box (`grandchild`). Each box holds `/drives/me`: each session was
 * its person's own when its box was planned.
 */
async function chain(w: World, launcher: Person): Promise<{ top: Box; child: Box; grandchild: Box }> {
  const top = await runningBox(w, launcher);
  const child = await runningBox(w, launcher);
  const grandchild = await runningBox(w, launcher);
  await startedBy(child.sessionId, top.sessionId, 'spawn');
  await startedBy(grandchild.sessionId, child.sessionId, 'parent');
  for (const box of [top, child, grandchild]) expect(platinum.sandboxes.get(box.ext)?.has('/drives/me')).toBe(true);
  platinum.reset();
  return { top, child, grandchild };
}

/** The folders the API recorded for the box that reached it through the session's person. */
async function recordedPersonal(sessionId: string) {
  const [row] = await db.select({ metadata: sessionSandboxes.metadata }).from(sessionSandboxes).where(eq(sessionSandboxes.sandboxId, sessionId));
  return recordedDriveMounts(row?.metadata).filter((m) => m.role === 'me' || m.viaPerson);
}

/** Whether the plan of a new box of the session names a folder of its person. */
async function plansPersonalFolder(w: World, launcher: Person, sessionId: string): Promise<boolean> {
  const plan = await sessionVolumeMounts({ accountId: w.accountId, projectId: w.projectId, sessionId, bootingUserId: launcher.userId, agentName: 'helper' });
  return !!plan?.mounts.some((m) => m.role === 'me' || m.viaPerson);
}

async function visibilityOf(sessionId: string): Promise<string | undefined> {
  const [row] = await db.select({ visibility: projectSessions.visibility }).from(projectSessions).where(eq(projectSessions.sessionId, sessionId));
  return row?.visibility;
}

const share = (w: World, by: Person, sessionId: string, mode: 'project' | 'private') =>
  call(by.key, 'PUT', `/v1/workspaces/${w.projectId}/sessions/${sessionId}/sharing`, { mode });

/** The box mount changes since the last `platinum.reset()`: hot attaches and detaches. */
const volumeRequests = () => platinum.requests.filter((r) => r.includes('/v1/sandboxes/') && r.includes('/volumes/'));

describe('a session is shared (PUT …/sessions/:id/sharing): the sessions it started are no longer their person’s own', () => {
  test("the person's folder leaves the boxes of the sessions it started, at any depth, before the sharing is written; their next boxes plan none, and Files reach them as the session", async () => {
    const w = await world('started-share');
    const launcher = await person(w, 'launcher', { projectRole: 'manager' });
    const { top, child, grandchild } = await chain(w, launcher);
    expect(await plansPersonalFolder(w, launcher, child.sessionId)).toBe(true);
    expect((await sessionFilesScopeFor(child.sessionId, launcher.userId))?.scope).toBe('person');
    const visibilityAtDetach = new Map<string, string | undefined>();
    platinum.onSandboxRequest = async (method, path) => {
      if (method === 'DELETE' && path.endsWith(ME)) visibilityAtDetach.set(path, await visibilityOf(top.sessionId));
    };
    try {
      expect((await share(w, launcher, top.sessionId, 'project')).status).toBe(200);
    } finally {
      platinum.onSandboxRequest = null;
    }
    expect(await visibilityOf(top.sessionId)).toBe('project');
    const detaches = [top, child, grandchild].map((b) => `DELETE /v1/sandboxes/${b.ext}/volumes/${ME}`);
    expect(volumeRequests().sort()).toEqual([...detaches].sort());
    // Every box lost the folder while the session was still private: the sharing was written after.
    expect([...visibilityAtDetach.values()]).toEqual(['private', 'private', 'private']);
    for (const box of [top, child, grandchild]) {
      expect(platinum.sandboxes.get(box.ext)?.has('/drives/me')).toBe(false);
      expect(await recordedPersonal(box.sessionId)).toEqual([]);
      expect(await plansPersonalFolder(w, launcher, box.sessionId)).toBe(false);
      expect((await sessionFilesScopeFor(box.sessionId, launcher.userId))?.scope).toBe('session');
    }
    // The started sessions stay private themselves: their own sharing did not change.
    expect(await visibilityOf(child.sessionId)).toBe('private');
    expect(await visibilityOf(grandchild.sessionId)).toBe('private');
  });

  test("a started session's folder does not leave its box: 409 PERSONAL_DRIVE_DETACH_FAILED, the session stays private, and that box keeps the folder", async () => {
    const w = await world('started-share-refused');
    const launcher = await person(w, 'launcher', { projectRole: 'manager' });
    const { top, grandchild } = await chain(w, launcher);
    const refused = `/v1/sandboxes/${grandchild.ext}/volumes/${ME}`;
    platinum.onSandboxRequest = async (method, path) => {
      if (method === 'DELETE' && path === refused) throw new Error('storage refused the detach');
    };
    try {
      const res = await share(w, launcher, top.sessionId, 'project');
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: 'PERSONAL_DRIVE_DETACH_FAILED' });
    } finally {
      platinum.onSandboxRequest = null;
    }
    expect(await visibilityOf(top.sessionId)).toBe('private');
    expect(platinum.sandboxes.get(grandchild.ext)?.has('/drives/me')).toBe(true);
    expect(await recordedPersonal(grandchild.sessionId)).toEqual([expect.objectContaining({ mountPath: '/drives/me', role: 'me' })]);
  });

  test('a session started by a private session keeps its person’s folders; making a shared session private again changes no box', async () => {
    const w = await world('started-private');
    const launcher = await person(w, 'launcher', { projectRole: 'manager' });
    const { top, child, grandchild } = await chain(w, launcher);
    const other = await startSession(w, launcher);
    // A share of a session that started none of them reaches none of their boxes.
    expect((await share(w, launcher, other.sessionId, 'project')).status).toBe(200);
    expect(volumeRequests()).toEqual([]);
    for (const box of [child, grandchild]) {
      expect(await plansPersonalFolder(w, launcher, box.sessionId)).toBe(true);
      expect((await sessionFilesScopeFor(box.sessionId, launcher.userId))?.scope).toBe('person');
    }
    expect((await share(w, launcher, top.sessionId, 'project')).status).toBe(200);
    platinum.reset();
    expect((await share(w, launcher, top.sessionId, 'private')).status).toBe(200);
    expect(await visibilityOf(top.sessionId)).toBe('private');
    expect(platinum.requests).toEqual([]);
  });
});

describe('a Space reaches the sessions its sessions started, at any depth', () => {
  async function spacesWorld(label: string) {
    const w = await world(label);
    await db
      .update(projects)
      .set({ metadata: { experimental: { config_volume: true, session_groups: true }, project_folder: MADE } })
      .where(eq(projects.projectId, w.projectId));
    return { w, launcher: await person(w, 'launcher', { projectRole: 'manager' }) };
  }

  async function projectSpace(w: World, creator: Person): Promise<string> {
    const [group] = await db
      .insert(projectSessionGroups)
      .values({ accountId: w.accountId, projectId: w.projectId, name: `space-${crypto.randomUUID().slice(0, 8)}`, position: 0, visibility: 'project', createdBy: creator.userId })
      .returning({ groupId: projectSessionGroups.groupId });
    return group!.groupId;
  }

  test('a session two levels below a session in a Space the project sees plans no folder of its person, and Files reach it as the session', async () => {
    const { w, launcher } = await spacesWorld('started-space-plan');
    const top = await startSession(w, launcher);
    const child = await startSession(w, launcher);
    const grandchild = await startSession(w, launcher);
    await startedBy(child.sessionId, top.sessionId);
    await startedBy(grandchild.sessionId, child.sessionId, 'parent');
    expect(await plansPersonalFolder(w, launcher, grandchild.sessionId)).toBe(true);
    await db.update(projectSessions).set({ groupId: await projectSpace(w, launcher) }).where(eq(projectSessions.sessionId, top.sessionId));
    expect(await plansPersonalFolder(w, launcher, grandchild.sessionId)).toBe(false);
    expect((await sessionFilesScopeFor(grandchild.sessionId, launcher.userId))?.scope).toBe('session');
  });

  test("filing a session into such a Space (PUT …/sessions/:id/group): the box of a session two levels below it loses its person's folder first; 200", async () => {
    const { w, launcher } = await spacesWorld('started-space-file');
    const { top, child, grandchild } = await chain(w, launcher);
    const groupId = await projectSpace(w, launcher);
    const filed = await call(launcher.key, 'PUT', `/v1/workspaces/${w.projectId}/sessions/${top.sessionId}/group`, { group_id: groupId });
    expect(filed.status).toBe(200);
    expect(volumeRequests().sort()).toEqual([top, child, grandchild].map((b) => `DELETE /v1/sandboxes/${b.ext}/volumes/${ME}`).sort());
    expect(await recordedPersonal(grandchild.sessionId)).toEqual([]);
  });
});
