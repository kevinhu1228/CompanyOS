/**
 * Integration test (real Postgres, Platinum faked at `fetch`): bringing a
 * box's folders in line touches only the folders whose mount changed
 * (drives/service.ts `compareMounts`; Config Volume Plan P6.1).
 *
 * Each box holds two folders read-write: its person's own at `/drives/me`
 * and the project folder at `/drives/project`. An unchanged plan
 * (`enforceDriveMounts`, the pass that sharing changes, the drive worker and
 * the IAM follow end in) leaves both alone: a running Platinum box gets no
 * attach and no detach, a synced box no flush, and the recorded mounts stay
 * as they were. A role change that makes `/Project` read-only remounts that
 * folder only. A kept folder that Platinum no longer holds (a VM resumed from
 * memory) is attached again, and nothing else is. A kept folder that
 * Platinum's list leaves out while the box still holds it stays recorded when
 * its attach fails, so a revocation still detaches it. A folder that keeps its
 * path but now reaches the box only through its person (the person's own
 * folder, no longer shared with the agent) is detached and attached again, and
 * its record says so (`viaPerson`, which `detachPersonalDrives` reads).
 */
import { afterAll, afterEach, describe, expect, spyOn, test } from 'bun:test';

const { sessionSandboxes } = await import('@kortix/db');
const { eq } = await import('drizzle-orm');
const surface = await import('../projects/surface');
const { enforceDriveMounts, ensurePersonalFolder, ensureProjectDrive, recordedDriveMounts, setFolderGrant } = await import('../drives/service');
const { DRIVE_SYNC_METADATA_KEY } = await import('../drives/sync');
const { db } = await import('../shared/db');
const { platinum } = await import('./helpers/config-import');
const {
  MERGER_ACTIONS,
  READER_ACTIONS,
  bindRole,
  call,
  customRole,
  expectLost,
  helperAccount,
  installFollowSuite,
  mountOf,
  person,
  projectRequests,
  runningBox,
  startSession,
  world,
} = await import('./helpers/project-folder-follow');

installFollowSuite('project-folder-follow-mounts');

type World = Awaited<ReturnType<typeof world>>;
type Person = Awaited<ReturnType<typeof person>>;

/** A synced box's flush of what it has not sent yet (projects/reaping/stop-box.ts): no daemon runs here, so each is counted and answers done. */
const flushes = spyOn(surface, 'flushDriveSyncBeforeStop').mockImplementation(async () => true);
// A test that fails midway leaves no knob of the fake set for the next one.
afterEach(() => {
  flushes.mockClear();
  platinum.reset();
});
afterAll(() => flushes.mockRestore());

/** The mounts the API recorded for the box, by mount path. */
async function recorded(sandboxId: string) {
  const [row] = await db.select({ metadata: sessionSandboxes.metadata }).from(sessionSandboxes).where(eq(sessionSandboxes.sandboxId, sandboxId));
  return recordedDriveMounts(row?.metadata).sort((a, b) => a.mountPath.localeCompare(b.mountPath));
}

/** The person's own folder and the project folder, both read-write. */
const BOTH_WRITABLE = [
  expect.objectContaining({ mountPath: '/drives/me', role: 'me', readOnly: false }),
  expect.objectContaining({ mountPath: '/drives/project', subdir: '/Project', readOnly: false }),
];

/** The same mounts, with `/Project` read-only. */
const projectReadOnly = (mounts: Awaited<ReturnType<typeof recorded>>) => mounts.map((m) => (m.subdir === '/Project' ? { ...m, readOnly: true } : m));

/** A launcher whose custom role writes `/Project`, and that role. */
async function merger(w: World) {
  const launcher = await person(w, 'launcher');
  const role = await customRole(w, 'merger', MERGER_ACTIONS);
  await bindRole(w, { type: 'user', id: launcher.userId }, role);
  return { launcher, role };
}

/** The role now reads `/Project` only; the IAM follow brings the boxes in line before the answer. */
async function toReader(w: World, role: string) {
  const res = await call(w.owner.key, 'PUT', `/v1/accounts/${w.accountId}/iam/roles/${role}/permissions`, { actions: READER_ACTIONS });
  expect(res.status).toBe(200);
}

/** A session of the launcher on a box off Platinum, whose daemon syncs its folders (drives/sync.ts), brought in line. */
async function syncedBox(w: World, launcher: Person): Promise<string> {
  const { sessionId } = await startSession(w, launcher);
  await db.insert(sessionSandboxes).values({
    sandboxId: sessionId,
    sessionId,
    accountId: w.accountId,
    projectId: w.projectId,
    provider: 'daytona',
    externalId: `box-sync-${sessionId.slice(0, 8)}`,
    status: 'active',
    metadata: { [DRIVE_SYNC_METADATA_KEY]: true },
  });
  await enforceDriveMounts({ sandboxIds: [sessionId] });
  platinum.reset();
  flushes.mockClear();
  return sessionId;
}

describe('a running Platinum box', () => {
  test('an unchanged plan: no attach and no detach, and the recorded mounts stay as they were', async () => {
    const w = await world('mounts-running-same');
    const { launcher } = await merger(w);
    const box = await runningBox(w, launcher);
    const before = await recorded(box.sessionId);
    expect(before).toEqual(BOTH_WRITABLE);
    await enforceDriveMounts({ sandboxIds: [box.sessionId] });
    // The one call reads the box's volume mounts: the plan counts the mount slots left.
    expect(platinum.requests).toEqual([`GET /v1/sandboxes/${box.ext}`]);
    expect(await recorded(box.sessionId)).toEqual(before);
  });

  test('a role change that makes /Project read-only: only /drives/project is detached and attached again', async () => {
    const w = await world('mounts-running-lower');
    const { launcher, role } = await merger(w);
    const box = await runningBox(w, launcher);
    const before = await recorded(box.sessionId);
    expect(before).toEqual(BOTH_WRITABLE);
    await toReader(w, role);
    expect(platinum.requests.filter((r) => r.includes(`/v1/sandboxes/${box.ext}/volumes/`))).toEqual([`DELETE ${box.mountRequest}`, `POST ${box.mountRequest}`]);
    expect(await recorded(box.sessionId)).toEqual(projectReadOnly(before));
  });

  test('a kept folder Platinum no longer holds (a VM resumed from memory): only that folder is attached again', async () => {
    const w = await world('mounts-running-lost');
    const { launcher } = await merger(w);
    const box = await runningBox(w, launcher);
    const before = await recorded(box.sessionId);
    expect(before).toEqual(BOTH_WRITABLE);
    platinum.sandboxes.get(box.ext)!.delete('/drives/me');
    await enforceDriveMounts({ sandboxIds: [box.sessionId] });
    const me = `/v1/sandboxes/${box.ext}/volumes/${encodeURIComponent('/drives/me')}`;
    expect(platinum.requests.filter((r) => r.includes(`/v1/sandboxes/${box.ext}/volumes/`))).toEqual([`POST ${me}`]);
    expect(platinum.sandboxes.get(box.ext)!.get('/drives/me')).toMatchObject({ read_only: false });
    expect(await recorded(box.sessionId)).toEqual(before);
  });

  test("a kept folder Platinum's list leaves out but the box holds, whose attach fails: it stays recorded, and a revocation detaches it", async () => {
    const w = await world('mounts-running-unlisted');
    const { launcher, role } = await merger(w);
    const box = await runningBox(w, launcher);
    const before = await recorded(box.sessionId);
    expect(before).toEqual(BOTH_WRITABLE);
    platinum.unlistedMounts.add('/drives/project');
    platinum.refusedAttaches.set('/drives/project', { status: 500, code: 'internal' });
    expect(await enforceDriveMounts({ sandboxIds: [box.sessionId] })).toEqual({ sessions: 1, failed: 1 });
    expect(projectRequests(box)).toEqual([`POST ${box.mountRequest}`]);
    expect(mountOf(box)).toMatchObject({ read_only: false, subdir: '/Project' });
    expect(await recorded(box.sessionId)).toEqual(before);

    // The launcher's role goes: the record still names /drives/project, so the box detaches it.
    platinum.reset();
    expect((await call(w.owner.key, 'DELETE', `/v1/accounts/${w.accountId}/iam/roles/${role}`)).status).toBe(200);
    await expectLost(box);
  });

  test("the person's own folder loses the agent's grant: one detach and one attach, and the record says it reaches the box through its person", async () => {
    const w = await world('mounts-running-via-person');
    const { launcher } = await merger(w);
    const drive = await ensureProjectDrive(w.accountId, w.projectId);
    // A person's grant that mounts is one Kortix made: their own folder. Shared with
    // the session's agent too, it reaches the box through both.
    const own = await ensurePersonalFolder(drive, launcher.userId);
    const agentGrant = await setFolderGrant({ drive, path: own, principal: { type: 'agent', id: await helperAccount(w) }, level: 'write', grantedBy: launcher.userId });
    const box = await runningBox(w, launcher);
    const me = async () => (await recorded(box.sessionId)).find((m) => m.mountPath === '/drives/me');
    expect(await me()).toMatchObject({ subdir: own, role: 'me', readOnly: false });
    expect((await me())?.viaPerson).toBeUndefined();

    // The launcher stops sharing their folder with the agent through the Drive access route.
    const res = await call(launcher.key, 'DELETE', `/v1/drives/${drive.driveId}/access/${agentGrant}`);
    expect(res.status).toBe(204);
    const meRequest = `/v1/sandboxes/${box.ext}/volumes/${encodeURIComponent('/drives/me')}`;
    expect(platinum.requests.filter((r) => r.includes(`/v1/sandboxes/${box.ext}/volumes/`))).toEqual([`DELETE ${meRequest}`, `POST ${meRequest}`]);
    expect(await me()).toMatchObject({ subdir: own, role: 'me', readOnly: false, viaPerson: true });
  });
});

describe('a synced box (off Platinum)', () => {
  test('an unchanged plan: no flush, no Platinum call, and the recorded mounts stay as they were', async () => {
    const w = await world('mounts-synced-same');
    const { launcher } = await merger(w);
    const sandboxId = await syncedBox(w, launcher);
    const before = await recorded(sandboxId);
    expect(before).toEqual(BOTH_WRITABLE);
    await enforceDriveMounts({ sandboxIds: [sandboxId] });
    expect(flushes).not.toHaveBeenCalled();
    expect(platinum.requests).toEqual([]);
    expect(await recorded(sandboxId)).toEqual(before);
  });

  test('a role change that makes /Project read-only: one flush of the drive, and only /Project turns read-only in the record', async () => {
    const w = await world('mounts-synced-lower');
    const { launcher, role } = await merger(w);
    const sandboxId = await syncedBox(w, launcher);
    const before = await recorded(sandboxId);
    expect(before).toEqual(BOTH_WRITABLE);
    await toReader(w, role);
    expect(flushes).toHaveBeenCalledTimes(1);
    expect(flushes.mock.calls[0]![0]).toMatchObject({ sandboxId, driveId: before[0]!.driveId });
    expect(platinum.requests).toEqual([]);
    expect(await recorded(sandboxId)).toEqual(projectReadOnly(before));
  });
});
