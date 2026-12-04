/**
 * Integration test (real Postgres, the real routes, Platinum faked at
 * `fetch`): a Space (a session group, flag `session_groups`) shares the
 * sessions in it, and the sessions they started, with everyone who sees it
 * (shared/session-group-access.ts). A session that its Space shares with a
 * person other than its creator is not that person's own
 * (drives/service.ts `isPersonalSession`): its box keeps none of the person's
 * folders (`/drives/me`, shares with the person), as a shared session does.
 *
 * - A session in a Space its whole project sees, in a Space shared with
 *   another person, or started by a session in one, plans no folder of its
 *   person, and its credential reaches Files as the session. A session in its
 *   person's own Space plans the person's folder.
 * - Filing a session into such a Space (`PUT …/sessions/:id/group`): its
 *   person's folders leave its box, and the boxes of the sessions it started,
 *   before the filing is written (`widenSessionReach`). A folder that stays:
 *   409 `PERSONAL_DRIVE_DETACH_FAILED`, and the session stays where it was.
 *   Filing into the person's own Space changes no box.
 * - Sharing a Space (`PUT …/session-groups/:id/sharing`) with the project or
 *   with a person: the same for every session in it and the sessions those
 *   started. A synced box (off Platinum) that records a person's folder: 409,
 *   and the Space keeps its sharing.
 * - Such a write, not committed yet, holds its project's reach lock
 *   (`SESSION_REACH_LOCK`): a resume's pass that would attach the person's
 *   folder waits for it, reads it, and attaches nothing; a filing into a Space
 *   waits for the Space's sharing, reads it, and takes the folder out first.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { eq, sql } from 'drizzle-orm';

const { projectSessionGroupMembers, projectSessionGroups, projectSessions, projects, sessionSandboxes } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { DRIVE_MOUNTS_METADATA_KEY, SESSION_REACH_LOCK, reconcileSessionDrives, recordedDriveMounts, sessionFilesScopeFor, sessionVolumeMounts } = await import('../drives/service');
const { cleanupFixtures, platinum } = await import('./helpers/config-import');
const { interleave } = await import('./helpers/interleave');
const { MADE, call, installFollowSuite, mountOf, person, runningBox, startSession, world } = await import('./helpers/project-folder-follow');

installFollowSuite('project-folder-follow-spaces');
afterAll(cleanupFixtures);

type World = Awaited<ReturnType<typeof world>>;
type Person = Awaited<ReturnType<typeof person>>;

const ME = encodeURIComponent('/drives/me');

/** A world whose project has Spaces on, its project manager, and a colleague. */
async function spacesWorld(label: string) {
  const w = await world(label);
  await db
    .update(projects)
    .set({ metadata: { experimental: { config_volume: true, session_groups: true }, project_folder: MADE } })
    .where(eq(projects.projectId, w.projectId));
  const launcher = await person(w, 'launcher', { projectRole: 'manager' });
  const colleague = await person(w, 'colleague', { projectRole: 'member' });
  return { w, launcher, colleague };
}

/** A Space of the project that `creator` made: `project`, or `private` with `members`. */
async function space(w: World, creator: Person, visibility: 'private' | 'project', members: Person[] = []): Promise<string> {
  const [group] = await db
    .insert(projectSessionGroups)
    .values({ accountId: w.accountId, projectId: w.projectId, name: `space-${crypto.randomUUID().slice(0, 8)}`, position: 0, visibility, createdBy: creator.userId })
    .returning({ groupId: projectSessionGroups.groupId });
  if (members.length) await db.insert(projectSessionGroupMembers).values(members.map((m) => ({ groupId: group!.groupId, userId: m.userId, addedBy: creator.userId })));
  return group!.groupId;
}

const fileInto = (sessionId: string, groupId: string | null) => db.update(projectSessions).set({ groupId }).where(eq(projectSessions.sessionId, sessionId));
const startedBy = (sessionId: string, parentSessionId: string) => db.update(projectSessions).set({ parentSessionId }).where(eq(projectSessions.sessionId, sessionId));

async function groupOf(sessionId: string): Promise<string | null | undefined> {
  const [row] = await db.select({ groupId: projectSessions.groupId }).from(projectSessions).where(eq(projectSessions.sessionId, sessionId));
  return row?.groupId;
}

/** The folders the API recorded for the box that reached it through the session's person. */
async function recordedPersonal(sessionId: string) {
  const [row] = await db.select({ metadata: sessionSandboxes.metadata }).from(sessionSandboxes).where(eq(sessionSandboxes.sandboxId, sessionId));
  return recordedDriveMounts(row?.metadata).filter((m) => m.role === 'me' || m.viaPerson);
}

/** Whether the plan of a new box of the session names its person's own folder. */
async function plansPersonalFolder(w: World, launcher: Person, sessionId: string): Promise<boolean> {
  const plan = await sessionVolumeMounts({ accountId: w.accountId, projectId: w.projectId, sessionId, bootingUserId: launcher.userId, agentName: 'helper' });
  return !!plan?.mounts.some((m) => m.role === 'me');
}

const refuseDetachOfMe = () => {
  platinum.onSandboxRequest = async (method, path) => {
    if (method === 'DELETE' && path.endsWith(ME)) throw new Error('storage refused the detach');
  };
};

describe('a session that its Space shares is not its person’s own', () => {
  test("a Space the project sees, a Space shared with another person, a session started in one: no folder of the person, and Files as the session; the person's own Space: the person's folder", async () => {
    const { w, launcher, colleague } = await spacesWorld('plan');
    const inProject = await startSession(w, launcher);
    await fileInto(inProject.sessionId, await space(w, launcher, 'project'));
    const inShared = await startSession(w, launcher);
    await fileInto(inShared.sessionId, await space(w, launcher, 'private', [colleague]));
    const child = await startSession(w, launcher);
    await startedBy(child.sessionId, inProject.sessionId);
    const inOwn = await startSession(w, launcher);
    await fileInto(inOwn.sessionId, await space(w, launcher, 'private'));
    expect(await plansPersonalFolder(w, launcher, inProject.sessionId)).toBe(false);
    expect(await plansPersonalFolder(w, launcher, inShared.sessionId)).toBe(false);
    expect(await plansPersonalFolder(w, launcher, child.sessionId)).toBe(false);
    expect(await plansPersonalFolder(w, launcher, inOwn.sessionId)).toBe(true);
    expect((await sessionFilesScopeFor(inProject.sessionId, launcher.userId))?.scope).toBe('session');
    expect((await sessionFilesScopeFor(inOwn.sessionId, launcher.userId))?.scope).toBe('person');
  });
});

describe('a session is filed into a Space (PUT …/sessions/:id/group)', () => {
  test("a Space the project sees: the person's folder leaves the box before the filing is written; 200", async () => {
    const { w, launcher } = await spacesWorld('file');
    const box = await runningBox(w, launcher);
    expect(platinum.sandboxes.get(box.ext)?.has('/drives/me')).toBe(true);
    const groupId = await space(w, launcher, 'project');
    let groupAtDetach: string | null | undefined;
    platinum.onSandboxRequest = async (method, path) => {
      if (method === 'DELETE' && path.endsWith(ME)) groupAtDetach = await groupOf(box.sessionId);
    };
    try {
      const filed = await call(launcher.key, 'PUT', `/v1/workspaces/${w.projectId}/sessions/${box.sessionId}/group`, { group_id: groupId });
      expect(filed.status).toBe(200);
    } finally {
      platinum.onSandboxRequest = null;
    }
    expect(groupAtDetach).toBeNull();
    expect(await groupOf(box.sessionId)).toBe(groupId);
    expect(platinum.requests.filter((r) => r.includes('/volumes/'))).toEqual([`DELETE /v1/sandboxes/${box.ext}/volumes/${ME}`]);
    expect(platinum.sandboxes.get(box.ext)?.has('/drives/me')).toBe(false);
    expect(await recordedPersonal(box.sessionId)).toEqual([]);
    expect(mountOf(box)).toMatchObject({ read_only: false, subdir: '/Project' });
  });

  test("the person's own Space: 200, and nothing leaves the box", async () => {
    const { w, launcher } = await spacesWorld('file-own');
    const box = await runningBox(w, launcher);
    const groupId = await space(w, launcher, 'private');
    const filed = await call(launcher.key, 'PUT', `/v1/workspaces/${w.projectId}/sessions/${box.sessionId}/group`, { group_id: groupId });
    expect(filed.status).toBe(200);
    expect(await groupOf(box.sessionId)).toBe(groupId);
    expect(platinum.requests.filter((r) => r.includes('/volumes/'))).toEqual([]);
    expect(platinum.sandboxes.get(box.ext)?.has('/drives/me')).toBe(true);
    expect(await recordedPersonal(box.sessionId)).toEqual([expect.objectContaining({ mountPath: '/drives/me', role: 'me' })]);
  });

  test("the folder does not leave the box: 409 PERSONAL_DRIVE_DETACH_FAILED, the session stays out of the Space, and the box keeps the folder", async () => {
    const { w, launcher } = await spacesWorld('file-refused');
    const box = await runningBox(w, launcher);
    const groupId = await space(w, launcher, 'project');
    refuseDetachOfMe();
    try {
      const filed = await call(launcher.key, 'PUT', `/v1/workspaces/${w.projectId}/sessions/${box.sessionId}/group`, { group_id: groupId });
      expect(filed.status).toBe(409);
      expect(await filed.json()).toMatchObject({ code: 'PERSONAL_DRIVE_DETACH_FAILED' });
    } finally {
      platinum.onSandboxRequest = null;
    }
    expect(await groupOf(box.sessionId)).toBeNull();
    // A refused detach ends the filing: it is not tried again.
    expect(platinum.requests.filter((r) => r.includes('/volumes/'))).toEqual([`DELETE /v1/sandboxes/${box.ext}/volumes/${ME}`]);
    expect(platinum.sandboxes.get(box.ext)?.has('/drives/me')).toBe(true);
    expect(await recordedPersonal(box.sessionId)).toEqual([expect.objectContaining({ mountPath: '/drives/me', role: 'me' })]);
  });

  test("a session the filed session started: its box loses its person's folder too", async () => {
    const { w, launcher } = await spacesWorld('file-child');
    const parent = await startSession(w, launcher);
    const child = await runningBox(w, launcher);
    await startedBy(child.sessionId, parent.sessionId);
    const groupId = await space(w, launcher, 'project');
    const filed = await call(launcher.key, 'PUT', `/v1/workspaces/${w.projectId}/sessions/${parent.sessionId}/group`, { group_id: groupId });
    expect(filed.status).toBe(200);
    expect(await groupOf(parent.sessionId)).toBe(groupId);
    expect(platinum.requests.filter((r) => r.includes('/volumes/'))).toEqual([`DELETE /v1/sandboxes/${child.ext}/volumes/${ME}`]);
    expect(await recordedPersonal(child.sessionId)).toEqual([]);
  });
});

describe('a Space is shared (PUT …/session-groups/:id/sharing)', () => {
  test.each([
    ['with the project', 'project', false],
    ['with a person', 'private', true],
  ] as const)("%s: the person's folder leaves the boxes of its sessions and the sessions they started before the sharing is written; 200", async (_label, visibility, withColleague) => {
    const { w, launcher, colleague } = await spacesWorld(`share-space-${visibility}`);
    const groupId = await space(w, launcher, 'private');
    const filed = await runningBox(w, launcher);
    await fileInto(filed.sessionId, groupId);
    const child = await runningBox(w, launcher);
    await startedBy(child.sessionId, filed.sessionId);
    const sharingAtDetach: Array<{ visibility: string; members: number }> = [];
    platinum.onSandboxRequest = async (method, path) => {
      if (method !== 'DELETE' || !path.endsWith(ME)) return;
      const rows = (await db.execute(
        sql`select g.visibility, (select count(*)::int from kortix.project_session_group_members m where m.group_id = g.group_id) as members from kortix.project_session_groups g where g.group_id = ${groupId}::uuid`,
      )) as unknown as Array<{ visibility: string; members: number }>;
      sharingAtDetach.push({ visibility: rows[0]!.visibility, members: rows[0]!.members });
    };
    try {
      const shared = await call(launcher.key, 'PUT', `/v1/workspaces/${w.projectId}/session-groups/${groupId}/sharing`, {
        visibility,
        member_ids: withColleague ? [colleague.userId] : [],
      });
      expect(shared.status).toBe(200);
    } finally {
      platinum.onSandboxRequest = null;
    }
    expect(sharingAtDetach).toEqual([
      { visibility: 'private', members: 0 },
      { visibility: 'private', members: 0 },
    ]);
    expect(platinum.requests.filter((r) => r.includes('/volumes/')).sort()).toEqual(
      [`DELETE /v1/sandboxes/${filed.ext}/volumes/${ME}`, `DELETE /v1/sandboxes/${child.ext}/volumes/${ME}`].sort(),
    );
    expect(await recordedPersonal(filed.sessionId)).toEqual([]);
    expect(await recordedPersonal(child.sessionId)).toEqual([]);
    const [group] = await db.select({ visibility: projectSessionGroups.visibility }).from(projectSessionGroups).where(eq(projectSessionGroups.groupId, groupId));
    expect(group?.visibility).toBe(visibility);
  });

  test("a synced box (off Platinum) that records its person's folder: 409 PERSONAL_DRIVE_DETACH_FAILED, and the Space keeps its sharing", async () => {
    const { w, launcher } = await spacesWorld('share-space-synced');
    const groupId = await space(w, launcher, 'private');
    const { sessionId } = await startSession(w, launcher);
    await fileInto(sessionId, groupId);
    const plan = (await sessionVolumeMounts({ accountId: w.accountId, projectId: w.projectId, sessionId, bootingUserId: launcher.userId, agentName: 'helper' }))!;
    // A box off Platinum whose daemon copies its recorded folders in (drives/sync.ts `isDriveSyncBox`).
    await db.insert(sessionSandboxes).values({
      sandboxId: sessionId,
      sessionId,
      accountId: w.accountId,
      projectId: w.projectId,
      provider: 'daytona',
      externalId: `sbx-sync-${sessionId.slice(0, 8)}`,
      status: 'active',
      metadata: { [DRIVE_MOUNTS_METADATA_KEY]: plan.mounts, driveSync: true },
    });
    const before = await recordedPersonal(sessionId);
    expect(before.map((m) => m.mountPath)).toContain('/drives/me');
    platinum.reset();
    const shared = await call(launcher.key, 'PUT', `/v1/workspaces/${w.projectId}/session-groups/${groupId}/sharing`, { visibility: 'project', member_ids: [] });
    expect(shared.status).toBe(409);
    expect(await shared.json()).toMatchObject({ code: 'PERSONAL_DRIVE_DETACH_FAILED' });
    const [group] = await db.select({ visibility: projectSessionGroups.visibility }).from(projectSessionGroups).where(eq(projectSessionGroups.groupId, groupId));
    expect(group?.visibility).toBe('private');
    expect(await recordedPersonal(sessionId)).toEqual(before);
    expect(platinum.requests).toEqual([]);
  });
});

type Tx = { query: (text: string, values: unknown[]) => Promise<unknown> };

/** A write that lets more people reach the project's sessions, after its look at their boxes and before its commit (`widenSessionReach`): the project's reach lock held, `then` written. */
const uncommitted = (projectId: string, then: (tx: Tx) => Promise<unknown>) => async (tx: Tx) => {
  await tx.query(`select pg_advisory_xact_lock(hashtextextended($1 || $2::uuid::text, 0))`, [SESSION_REACH_LOCK, projectId]);
  await then(tx);
};

/** The box comes back without its person's folder (a VM resumed from memory): a pass would attach it again. */
async function resumedWithoutPersonal(box: { sessionId: string; ext: string }): Promise<void> {
  const [row] = await db.select({ metadata: sessionSandboxes.metadata }).from(sessionSandboxes).where(eq(sessionSandboxes.sandboxId, box.sessionId));
  const kept = recordedDriveMounts(row?.metadata).filter((m) => m.role !== 'me' && !m.viaPerson);
  platinum.sandboxes.get(box.ext)?.delete('/drives/me');
  await db.execute(sql`update kortix.session_sandboxes set metadata = metadata || jsonb_build_object('driveMounts', ${JSON.stringify(kept)}::jsonb) where sandbox_id = ${box.sessionId}`);
}

describe("a write that shares sessions through a Space, not committed yet, holds its project's reach lock", () => {
  test.each([
    ['its Space is shared with the project', 'space'],
    ['the session that started it is filed into a Space the project sees', 'starter'],
  ] as const)("%s: a resume's pass waits for the write, reads it, and attaches no folder of the person", async (_label, widening) => {
    const { w, launcher } = await spacesWorld(`race-${widening}`);
    const box = await runningBox(w, launcher);
    let write: (tx: Tx) => Promise<unknown>;
    if (widening === 'space') {
      const groupId = await space(w, launcher, 'private');
      await fileInto(box.sessionId, groupId);
      write = (tx) => tx.query(`update kortix.project_session_groups set visibility = 'project' where group_id = $1`, [groupId]);
    } else {
      const starter = await startSession(w, launcher);
      await startedBy(box.sessionId, starter.sessionId);
      const groupId = await space(w, launcher, 'project');
      write = (tx) => tx.query(`update kortix.project_sessions set group_id = $1 where session_id = $2`, [groupId, starter.sessionId]);
    }
    await resumedWithoutPersonal(box);
    await interleave(uncommitted(w.projectId, write), () => reconcileSessionDrives(box.sessionId), 'pg_advisory_xact_lock_shared');
    expect(platinum.requests.filter((r) => r.includes(ME))).toEqual([]);
    expect(platinum.sandboxes.get(box.ext)?.has('/drives/me')).toBe(false);
    expect(await recordedPersonal(box.sessionId)).toEqual([]);
    expect(mountOf(box)).toMatchObject({ read_only: false, subdir: '/Project' });
  });

  test("a filing into a Space waits for the Space's sharing, reads it, and takes the person's folder out of the box first; 200", async () => {
    const { w, launcher } = await spacesWorld('race-file-share');
    const box = await runningBox(w, launcher);
    const groupId = await space(w, launcher, 'private');
    let groupAtDetach: string | null | undefined;
    platinum.onSandboxRequest = async (method, path) => {
      if (method === 'DELETE' && path.endsWith(ME)) groupAtDetach = await groupOf(box.sessionId);
    };
    try {
      const filed = await interleave(
        uncommitted(w.projectId, (tx) => tx.query(`update kortix.project_session_groups set visibility = 'project' where group_id = $1`, [groupId])),
        () => call(launcher.key, 'PUT', `/v1/workspaces/${w.projectId}/sessions/${box.sessionId}/group`, { group_id: groupId }),
        'pg_advisory_xact_lock(hashtextextended',
      );
      expect(filed.status).toBe(200);
    } finally {
      platinum.onSandboxRequest = null;
    }
    expect(groupAtDetach).toBeNull();
    expect(await groupOf(box.sessionId)).toBe(groupId);
    expect(platinum.sandboxes.get(box.ext)?.has('/drives/me')).toBe(false);
    expect(await recordedPersonal(box.sessionId)).toEqual([]);
  });
});
