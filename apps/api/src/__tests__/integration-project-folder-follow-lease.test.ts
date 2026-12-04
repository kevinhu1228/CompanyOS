/**
 * Integration test (real Postgres, Platinum faked at `fetch`): one mount pass
 * at a time per box (drives/service.ts, the box's mount lease). A pass that
 * starts while another pass changes the box waits for it, then plans from the
 * box and the level of its own time, so the box ends at its session's level
 * (Config Volume Plan P6.1).
 *
 * Each box first holds `/drives/project` read-write: a member with a custom
 * merger role started its session of `helper`. A reader's turn remounts it
 * read-only. Then the launcher's turn raises it again, and the fake Platinum
 * holds that raise's attach while the change under test happens.
 *
 * - A reader's turn during the raise: its pass waits, and the box ends read-only.
 * - An IAM change during the raise (`followAccessChange`, lower only): it finds
 *   the box although the raise took the folder out of the box's record, waits,
 *   and the box ends without the folder.
 * - The share of the session during the raise (`detachPersonalDrives`): the
 *   detach waits, and the record keeps the folder the raise attached. The
 *   share is written under the lease: a box created meanwhile waits for it
 *   before its row records the mounts (`recordBootedBox`), reads the share,
 *   and goes live, or stays stopped, without the person's folders. A share
 *   that found no box row follows a box that went live before its write; a
 *   detach the provider refuses there leaves a pending revocation, which the
 *   sync routes fence and the drive worker takes out.
 * - A move of the default branch during the raise: the box is queued for the
 *   drive worker although its record lacks the folder, the raise's own pass
 *   does not clear that request (a request already pending is renewed), and
 *   the worker remounts the box read-only.
 * - One pass over two boxes: only the box that fails is recorded. Each box's
 *   lease reads its own pending revocation, not another box's.
 * - The lease of a holder that died: a pass waits until it expires, then runs.
 *   A resume's pass (`reconcileSessionDrives`) waits for a held lease too. No
 *   pass leaves its lease behind.
 */
import { afterAll, afterEach, describe, expect, spyOn, test } from 'bun:test';
import { eq, sql } from 'drizzle-orm';
import type { RecordedDriveMount } from '../drives/service';

const { driveMountRevocations, roleAssignments, sessionSandboxes } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { authorizedSyncMounts, detachPersonalDrives, enforceDriveMounts, followAccessChange, reconcileSessionDrives, recordedDriveMounts, retryMountRevocations } = await import('../drives/service');
const { bindSessionTurnIdentity } = await import('../projects/lib/on-behalf-of');
const { cleanupFixtures, platinum } = await import('./helpers/config-import');
const { interleave } = await import('./helpers/interleave');
const { MERGER_ACTIONS, READER_ACTIONS, bindRole, call, creatingBox, customRole, expectReadOnly, installFollowSuite, mountOf, person, projectRequests, recordedProject, runningBox, startSession, world } = await import(
  './helpers/project-folder-follow'
);

installFollowSuite('project-folder-follow-lease');
afterAll(cleanupFixtures);

type Box = Awaited<ReturnType<typeof runningBox>>;
type Person = Awaited<ReturnType<typeof person>>;

const realSleep = Bun.sleep.bind(Bun);
let sleepSpy: { mockRestore(): void } | null = null;
afterEach(() => {
  sleepSpy?.mockRestore();
  sleepSpy = null;
});

/** Resolves when a pass first waits for a box's lease (its `Bun.sleep`, which still sleeps). */
function firstLeaseWait(): Promise<'waits'> {
  sleepSpy?.mockRestore();
  let waited!: (value: 'waits') => void;
  const waits = new Promise<'waits'>((resolve) => (waited = resolve));
  sleepSpy = spyOn(Bun, 'sleep').mockImplementation((ms) => {
    waited('waits');
    return realSleep(ms);
  });
  return waits;
}

/** Holds the next attach of the box's `/drives/project` at the fake Platinum: `reached` when it arrives, `release()` answers it. */
function holdAttach(box: Box): { reached: Promise<void>; release: () => void } {
  let arrived!: () => void;
  let answer!: () => void;
  const reached = new Promise<void>((resolve) => (arrived = resolve));
  const answered = new Promise<void>((resolve) => (answer = resolve));
  let holding = true;
  platinum.onSandboxRequest = async (method, path) => {
    if (!holding || method !== 'POST' || path !== box.mountRequest) return;
    holding = false;
    arrived();
    await answered;
  };
  return { reached, release: () => answer() };
}

/** The lease a holder left in the box row, as another API process would: it runs out `ms` from now. */
const holdLease = (box: Box, ms: number) =>
  db.execute(
    sql`update kortix.session_sandboxes set metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('driveMountsLease', jsonb_build_object('id', 'holder-that-died', 'untilMs', floor(extract(epoch from now()) * 1000) + ${ms}::int)) where sandbox_id = ${box.sessionId}`,
  );

async function leaseOf(box: Box): Promise<unknown> {
  const [row] = await db.select({ metadata: sessionSandboxes.metadata }).from(sessionSandboxes).where(eq(sessionSandboxes.sandboxId, box.sessionId));
  return (row?.metadata as Record<string, unknown> | null)?.driveMountsLease;
}

/** A launcher with a custom merger role, a reader, and the launcher's box, read-only after the reader's turn. */
async function readOnlyBox(label: string) {
  const w = await world(label);
  const launcher = await person(w, 'launcher');
  const merger = await bindRole(w, { type: 'user', id: launcher.userId }, await customRole(w, 'merger', MERGER_ACTIONS));
  const reader = await person(w, 'reader');
  await bindRole(w, { type: 'user', id: reader.userId }, await customRole(w, 'reader', READER_ACTIONS));
  const box = await runningBox(w, launcher);
  const turn = (prompter: Person) => bindSessionTurnIdentity({ accountId: w.accountId, sessionId: box.sessionId, prompterUserId: prompter.userId });
  expect(await turn(reader)).toBe(true);
  await expectReadOnly(box);
  expect(await leaseOf(box)).toBeUndefined();
  platinum.reset();
  return { w, launcher, reader, merger, box, turn };
}

describe('a pass that starts while another pass changes the box waits for it', () => {
  test("a reader's turn during the launcher's raise: the box ends read-only", async () => {
    const { launcher, reader, box, turn } = await readOnlyBox('turn');
    const attach = holdAttach(box);
    const raising = turn(launcher);
    await attach.reached;
    const waits = firstLeaseWait();
    const lowering = turn(reader);
    expect(await Promise.race([waits, lowering.then(() => 'ran')])).toBe('waits');
    attach.release();
    expect(await raising).toBe(true);
    expect(await lowering).toBe(true);
    const at = box.mountRequest;
    expect(projectRequests(box)).toEqual([`DELETE ${at}`, `POST ${at}`, `DELETE ${at}`, `POST ${at}`]);
    expect(mountOf(box)).toMatchObject({ read_only: true, subdir: '/Project' });
    expect(await recordedProject(box)).toMatchObject({ readOnly: true });
    expect(await leaseOf(box)).toBeUndefined();
  });

  test('an IAM change during the raise (followAccessChange): it finds the box the raise took the folder out of, and the box ends without it', async () => {
    const { w, launcher, merger, box, turn } = await readOnlyBox('iam');
    const attach = holdAttach(box);
    const raising = turn(launcher);
    await attach.reached;
    // The raise took the read-only mount out of the record and attaches the writable one.
    expect(await recordedProject(box)).toBeNull();
    await db.delete(roleAssignments).where(eq(roleAssignments.assignmentId, merger));
    const waits = firstLeaseWait();
    const following = followAccessChange({ projectId: w.projectId });
    expect(await Promise.race([waits, following.then(() => 'ran')])).toBe('waits');
    attach.release();
    expect(await raising).toBe(true);
    await following;
    const at = box.mountRequest;
    expect(projectRequests(box)).toEqual([`DELETE ${at}`, `POST ${at}`, `DELETE ${at}`]);
    expect(mountOf(box)).toBeNull();
    expect(await recordedProject(box)).toBeNull();
    expect(await leaseOf(box)).toBeUndefined();
  });
});

/** The mounts the API recorded for the box. */
async function recordedMounts(box: Box) {
  const [row] = await db.select({ metadata: sessionSandboxes.metadata }).from(sessionSandboxes).where(eq(sessionSandboxes.sandboxId, box.sessionId));
  return recordedDriveMounts(row?.metadata);
}

describe('a private session is shared during the raise (detachPersonalDrives)', () => {
  test("the detach waits for the raise, takes the person's folder out of the box and the record, and keeps the folder the raise recorded", async () => {
    const { launcher, box, turn } = await readOnlyBox('share');
    expect(await recordedMounts(box)).toContainEqual(expect.objectContaining({ mountPath: '/drives/me', role: 'me' }));
    const attach = holdAttach(box);
    const raising = turn(launcher);
    await attach.reached;
    const waits = firstLeaseWait();
    let shared = false;
    const detaching = detachPersonalDrives(box.sessionId, async () => {
      shared = true;
    });
    expect(await Promise.race([waits, detaching.then(() => 'ran')])).toBe('waits');
    attach.release();
    expect(await raising).toBe(true);
    expect(await detaching).toBe(true);
    expect(shared).toBe(true);
    expect(platinum.sandboxes.get(box.ext)?.has('/drives/me')).toBe(false);
    expect(mountOf(box)).toMatchObject({ read_only: false, subdir: '/Project' });
    expect(await recordedMounts(box)).toEqual([expect.objectContaining({ mountPath: '/drives/project', subdir: '/Project', readOnly: false })]);
    expect(await leaseOf(box)).toBeUndefined();
  });
});

describe('a private session is shared while its box is created (PUT …/sharing)', () => {
  test.each([
    ['the box goes live', 'activate', 'active'],
    ['the session stopped during the create', 'stop', 'stopped'],
  ] as const)("the share is written under the box's lease; %s: the row write waits for it, reads the share, and records no folder of the person", async (_label, end, status) => {
    const w = await world(`share-${end}`);
    const launcher = await person(w, 'launcher', { projectRole: 'manager' });
    const creating = await creatingBox(w, launcher);
    const { box } = creating;
    let ending: Promise<RecordedDriveMount[]> | undefined;
    let write: string | undefined;
    let statusAtDetach: string | undefined;
    platinum.onSandboxRequest = async (method, path) => {
      if (method !== 'DELETE' || !path.endsWith(encodeURIComponent('/drives/me'))) return;
      const [row] = await db.select({ status: sessionSandboxes.status }).from(sessionSandboxes).where(eq(sessionSandboxes.sandboxId, box.sessionId));
      statusAtDetach = row?.status;
    };
    // The share's write of the session's sharing waits here on the session row, while the create would write the box row.
    const shared = await interleave(
      (tx) => tx.query('select 1 from kortix.project_sessions where session_id = $1 for update', [box.sessionId]),
      () => call(launcher.key, 'PUT', `/v1/workspaces/${w.projectId}/sessions/${box.sessionId}/sharing`, { mode: 'project' }),
      'set "visibility"',
      async () => {
        const waits = firstLeaseWait();
        ending = creating[end]();
        write = await Promise.race([waits, ending.then(() => 'ran')]);
      },
    );
    expect(shared.status).toBe(200);
    expect(write).toBe('waits');
    expect(await ending).toContainEqual(expect.objectContaining({ mountPath: '/drives/me', role: 'me' }));
    platinum.onSandboxRequest = null;
    // The folder left the box before the row write.
    expect(statusAtDetach).toBe('provisioning');
    const [row] = await db.select({ status: sessionSandboxes.status }).from(sessionSandboxes).where(eq(sessionSandboxes.sandboxId, box.sessionId));
    expect(row?.status).toBe(status);
    expect(platinum.sandboxes.get(box.ext)?.has('/drives/me')).toBe(false);
    expect((await recordedMounts(box)).filter((m) => m.role === 'me' || m.viaPerson)).toEqual([]);
    expect(mountOf(box)).toMatchObject({ read_only: false, subdir: '/Project' });
    expect(await leaseOf(box)).toBeUndefined();
  });

  test("the share found no box row, and a whole create ran before its write: the share follows that box after the write and takes the person's folders out", async () => {
    const w = await world('share-no-row');
    const launcher = await person(w, 'launcher', { projectRole: 'manager' });
    const session = await startSession(w, launcher);
    let box: Box | undefined;
    // The share read no box row; its write of the session's sharing waits here while a create
    // plans and goes live, reading the session as still private.
    const shared = await interleave(
      (tx) => tx.query('select 1 from kortix.project_sessions where session_id = $1 for no key update', [session.sessionId]),
      () => call(launcher.key, 'PUT', `/v1/workspaces/${w.projectId}/sessions/${session.sessionId}/sharing`, { mode: 'project' }),
      'set "visibility"',
      async () => {
        const creating = await creatingBox(w, launcher, session);
        box = creating.box;
        await creating.activate();
        expect(platinum.sandboxes.get(box.ext)?.has('/drives/me')).toBe(true);
      },
    );
    expect(shared.status).toBe(200);
    expect(platinum.sandboxes.get(box!.ext)?.has('/drives/me')).toBe(false);
    expect((await recordedMounts(box!)).filter((m) => m.role === 'me' || m.viaPerson)).toEqual([]);
    expect(mountOf(box!)).toMatchObject({ read_only: false, subdir: '/Project' });
    expect(await leaseOf(box!)).toBeUndefined();
  });

  test("the same, and the provider refuses that detach: 200; the box is a pending revocation, the sync routes fence the folder, and the drive worker takes it out", async () => {
    const w = await world('share-no-row-refused');
    const launcher = await person(w, 'launcher', { projectRole: 'manager' });
    const session = await startSession(w, launcher);
    let box: Box | undefined;
    const shared = await interleave(
      (tx) => tx.query('select 1 from kortix.project_sessions where session_id = $1 for no key update', [session.sessionId]),
      () => call(launcher.key, 'PUT', `/v1/workspaces/${w.projectId}/sessions/${session.sessionId}/sharing`, { mode: 'project' }),
      'set "visibility"',
      async () => {
        const creating = await creatingBox(w, launcher, session);
        box = creating.box;
        await creating.activate();
        platinum.onSandboxRequest = async (method, path) => {
          if (method === 'DELETE' && path.endsWith(encodeURIComponent('/drives/me'))) throw new Error('storage refused the detach');
        };
      },
    );
    platinum.onSandboxRequest = null;
    expect(shared.status).toBe(200);
    expect(platinum.sandboxes.get(box!.ext)?.has('/drives/me')).toBe(true);
    expect(await pendingBoxes(w.projectId)).toEqual([box!.sessionId]);
    const [row] = await db.select().from(sessionSandboxes).where(eq(sessionSandboxes.sandboxId, box!.sessionId));
    const fenced = await authorizedSyncMounts({ sandboxId: row!.sandboxId, sessionId: row!.sessionId, accountId: w.accountId, projectId: w.projectId, metadata: row!.metadata });
    expect(fenced.filter((m) => m.role === 'me' || m.viaPerson)).toEqual([]);
    // The drive worker's retry is due once the backoff has passed.
    await db.update(driveMountRevocations).set({ notBefore: new Date(Date.now() - 1000) }).where(eq(driveMountRevocations.sandboxId, box!.sessionId));
    expect(await retryMountRevocations()).toMatchObject({ failed: 0 });
    expect(platinum.sandboxes.get(box!.ext)?.has('/drives/me')).toBe(false);
    expect(await pendingBoxes(w.projectId)).toEqual([]);
  });
});

/** The boxes of the project with a pending revocation. */
async function pendingBoxes(projectId: string): Promise<string[]> {
  const rows = await db
    .select({ sandboxId: driveMountRevocations.sandboxId })
    .from(driveMountRevocations)
    .innerJoin(sessionSandboxes, eq(sessionSandboxes.sandboxId, driveMountRevocations.sandboxId))
    .where(eq(sessionSandboxes.projectId, projectId));
  return rows.map((r) => r.sandboxId).sort();
}

describe('the default branch moves during the raise (PATCH /v1/projects/:id)', () => {
  test.each([
    ['no request pending', false],
    ['a request pending from an earlier failed pass, due in an hour', true],
  ])("%s: the box is queued although the raise took the folder out of its record; the raise's own pass does not clear the request; the drive worker remounts it read-only", async (_label, earlierRequest) => {
    const { w, launcher, box, turn } = await readOnlyBox(earlierRequest ? 'default-branch-pending' : 'default-branch');
    if (earlierRequest) {
      await db.insert(driveMountRevocations).values({ sandboxId: box.sessionId, lastError: 'an earlier pass failed', notBefore: new Date(Date.now() + 3_600_000) });
    }
    const attach = holdAttach(box);
    const raising = turn(launcher);
    await attach.reached;
    expect(await recordedProject(box)).toBeNull();
    expect((await call(w.owner.key, 'PATCH', `/v1/projects/${w.projectId}`, { default_branch: 'release' })).status).toBe(200);
    expect(await pendingBoxes(w.projectId)).toEqual([box.sessionId]);
    attach.release();
    expect(await raising).toBe(true);
    // The raise planned from the old branch: the box is writable, and its request stays.
    expect(mountOf(box)).toMatchObject({ read_only: false, subdir: '/Project' });
    expect(await pendingBoxes(w.projectId)).toEqual([box.sessionId]);
    platinum.reset();
    expect(await retryMountRevocations()).toEqual({ retried: 1, failed: 0 });
    await expectReadOnly(box);
    expect(await pendingBoxes(w.projectId)).toEqual([]);
    expect(await leaseOf(box)).toBeUndefined();
  });
});

describe('one pass over several boxes', () => {
  test('a box that fails is recorded; a box in line that finishes after it is not', async () => {
    const w = await world('two-boxes');
    const launcher = await person(w, 'launcher');
    await bindRole(w, { type: 'user', id: launcher.userId }, await customRole(w, 'merger', MERGER_ACTIONS));
    const inLine = await runningBox(w, launcher);
    const failing = await runningBox(w, launcher);
    // Platinum lost the failing box's folder and refuses it again; the box in line waits for its lease first.
    platinum.sandboxes.get(failing.ext)!.delete('/drives/project');
    platinum.refusedAttaches.set('/drives/project', { status: 500, code: 'internal' });
    await holdLease(inLine, 300);
    try {
      expect(await enforceDriveMounts({ sandboxIds: [inLine.sessionId, failing.sessionId] })).toEqual({ sessions: 2, failed: 1 });
    } finally {
      platinum.reset();
    }
    expect(await pendingBoxes(w.projectId)).toEqual([failing.sessionId]);
    expect(await leaseOf(inLine)).toBeUndefined();
  });

  test("each box's lease reads its own pending revocation: with a request on two boxes, a pass over one clears that box's request only", async () => {
    const w = await world('two-requests');
    const launcher = await person(w, 'launcher');
    await bindRole(w, { type: 'user', id: launcher.userId }, await customRole(w, 'merger', MERGER_ACTIONS));
    const passed = await runningBox(w, launcher);
    const other = await runningBox(w, launcher);
    const due = Date.now() + 3_600_000;
    await db.insert(driveMountRevocations).values([
      { sandboxId: passed.sessionId, lastError: 'an earlier pass failed', notBefore: new Date(due) },
      { sandboxId: other.sessionId, lastError: 'an earlier pass failed', notBefore: new Date(due + 1_000) },
    ]);
    expect(await enforceDriveMounts({ sandboxIds: [passed.sessionId] })).toEqual({ sessions: 1, failed: 0 });
    expect(await pendingBoxes(w.projectId)).toEqual([other.sessionId]);
    expect(await leaseOf(passed)).toBeUndefined();
  });
});

describe('the lease of a holder that died', () => {
  test('a pass waits until it expires, then runs; a resume waits for a held lease; no pass leaves its lease', async () => {
    const w = await world('dead-holder');
    const launcher = await person(w, 'launcher');
    await bindRole(w, { type: 'user', id: launcher.userId }, await customRole(w, 'merger', MERGER_ACTIONS));
    const reader = await person(w, 'reader');
    await bindRole(w, { type: 'user', id: reader.userId }, await customRole(w, 'reader', READER_ACTIONS));
    const box = await runningBox(w, launcher);
    expect(await leaseOf(box)).toBeUndefined();
    await holdLease(box, 300);
    const waits = firstLeaseWait();
    const lowering = bindSessionTurnIdentity({ accountId: w.accountId, sessionId: box.sessionId, prompterUserId: reader.userId });
    expect(await Promise.race([waits, lowering.then(() => 'ran')])).toBe('waits');
    expect(await lowering).toBe(true);
    await expectReadOnly(box);
    expect(await leaseOf(box)).toBeUndefined();

    await holdLease(box, 60_000);
    const resumeWaits = firstLeaseWait();
    const resume = reconcileSessionDrives(box.sessionId);
    expect(await Promise.race([resumeWaits, resume.then(() => 'ran')])).toBe('waits');
    // The holder lets go: the resume's pass runs.
    await db.execute(sql`update kortix.session_sandboxes set metadata = metadata - 'driveMountsLease' where sandbox_id = ${box.sessionId}`);
    await resume;
    expect(await leaseOf(box)).toBeUndefined();
    expect(await recordedProject(box)).toMatchObject({ readOnly: true });
  });
});
