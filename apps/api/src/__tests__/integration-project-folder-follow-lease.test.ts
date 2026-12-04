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
 *   share finds the raise's pass, waits for it, then writes the sharing; the
 *   record keeps the folder the raise attached. The reader's turn marked the
 *   session, so the person's folder left the box before it. A share that finds
 *   a pass that may record the person's folder waits for it, and takes the
 *   folder out of the box and the record before it writes the sharing. A share not committed yet holds its
 *   project's reach lock (`SESSION_REACH_LOCK`): a box created meanwhile
 *   waits on that lock before its row records the mounts (`recordBootedBox`),
 *   reads the share, and goes live, or stays stopped, without the person's
 *   folders. A resume's pass that would attach the folder waits the same way,
 *   and attaches nothing. A share that comes after a new box read its session,
 *   and before its row write, finds the box under that pass, waits for the
 *   write, and takes the folder out after it.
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

const { driveMountRevocations, projectSessions, roleAssignments, sessionSandboxes } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { SESSION_REACH_LOCK, detachPersonalDrives, enforceDriveMounts, followAccessChange, reconcileSessionDrives, recordedDriveMounts, retryMountRevocations } = await import('../drives/service');
const { bindSessionTurnIdentity } = await import('../projects/lib/on-behalf-of');
const { setSessionSharing } = await import('../connectors/share');
const { cleanupFixtures, platinum } = await import('./helpers/config-import');
const { interleave } = await import('./helpers/interleave');
const { MERGER_ACTIONS, READER_ACTIONS, bindRole, call, creatingBox, customRole, expectReadOnly, installFollowSuite, mountOf, person, projectRequests, recordedProject, runningBox, world } = await import(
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

const isPersonal = (m: RecordedDriveMount) => m.role === 'me' || !!m.viaPerson;

describe('a private session is shared during the raise (detachPersonalDrives)', () => {
  test("the share finds the raise's pass, waits for it, then writes the sharing; the reader's turn already took the person's folder out", async () => {
    const { w, launcher, box, turn } = await readOnlyBox('share');
    // Another person's turn marked the session (on-behalf-of.ts): the folder left before that turn.
    expect((await recordedMounts(box)).filter(isPersonal)).toEqual([]);
    expect(platinum.sandboxes.get(box.ext)?.has('/drives/me')).toBe(false);
    const attach = holdAttach(box);
    const raising = turn(launcher);
    await attach.reached;
    const waits = firstLeaseWait();
    const detaching = detachPersonalDrives(w.projectId, box.sessionId, () => setSessionSharing(box.sessionId, { mode: 'project' }));
    expect(await Promise.race([waits, detaching.then(() => 'ran')])).toBe('waits');
    expect(await visibilityOf(box.sessionId)).toBe('private');
    attach.release();
    expect(await raising).toBe(true);
    expect(await detaching).toBeNull();
    expect(await visibilityOf(box.sessionId)).toBe('project');
    expect(platinum.sandboxes.get(box.ext)?.has('/drives/me')).toBe(false);
    expect(mountOf(box)).toMatchObject({ read_only: false, subdir: '/Project' });
    expect(await recordedMounts(box)).toEqual([expect.objectContaining({ mountPath: '/drives/project', subdir: '/Project', readOnly: false })]);
    expect(await leaseOf(box)).toBeUndefined();
  });

  test("a pass that may record the person's folder holds the box: the share waits for it, then takes the folder out before it writes the sharing", async () => {
    const w = await world('share-pass');
    const launcher = await person(w, 'launcher', { projectRole: 'manager' });
    const box = await runningBox(w, launcher);
    const booted = await recordedMounts(box);
    expect(booted).toContainEqual(expect.objectContaining({ mountPath: '/drives/me', role: 'me' }));
    // Another API process changes the box: its record does not name the person's folder yet.
    await db.execute(
      sql`update kortix.session_sandboxes set metadata = metadata || jsonb_build_object('driveMounts', ${JSON.stringify(booted.filter((m) => !isPersonal(m)))}::jsonb) where sandbox_id = ${box.sessionId}`,
    );
    await holdLease(box, 60_000);
    let visibilityAtDetach: string | undefined;
    platinum.onSandboxRequest = async (method, path) => {
      if (method === 'DELETE' && path.endsWith(encodeURIComponent('/drives/me'))) visibilityAtDetach = await visibilityOf(box.sessionId);
    };
    const waits = firstLeaseWait();
    const sharing = call(launcher.key, 'PUT', `/v1/workspaces/${w.projectId}/sessions/${box.sessionId}/sharing`, { mode: 'project' });
    expect(await Promise.race([waits, sharing.then(() => 'ran')])).toBe('waits');
    expect(await visibilityOf(box.sessionId)).toBe('private');
    // That pass ends: it recorded the person's folder, and lets the lease go.
    await db.execute(
      sql`update kortix.session_sandboxes set metadata = (metadata - 'driveMountsLease') || jsonb_build_object('driveMounts', ${JSON.stringify(booted)}::jsonb) where sandbox_id = ${box.sessionId}`,
    );
    const shared = await sharing;
    platinum.onSandboxRequest = null;
    expect(shared.status).toBe(200);
    expect(visibilityAtDetach).toBe('private');
    expect(await visibilityOf(box.sessionId)).toBe('project');
    expect(platinum.sandboxes.get(box.ext)?.has('/drives/me')).toBe(false);
    expect((await recordedMounts(box)).filter(isPersonal)).toEqual([]);
    expect(await leaseOf(box)).toBeUndefined();
  });
});

/** A share of the session after its look at the box and before its commit (`widenSessionReach`): the project's reach lock held, the sharing written. */
const uncommittedShare = (projectId: string, sessionId: string) => async (tx: { query: (text: string, values: unknown[]) => Promise<unknown> }) => {
  await tx.query(`select pg_advisory_xact_lock(hashtextextended($1 || $2::uuid::text, 0))`, [SESSION_REACH_LOCK, projectId]);
  await tx.query(`update kortix.project_sessions set visibility = 'project' where session_id = $1`, [sessionId]);
};

describe("a share not committed yet holds its project's reach lock (PUT …/sharing)", () => {
  test.each([
    ['the box goes live', 'activate', 'active'],
    ['the session stopped during the create', 'stop', 'stopped'],
  ] as const)("%s: the row write of a new box waits for the share, reads it, and records no folder of the person", async (_label, end, status) => {
    const w = await world(`share-${end}`);
    const launcher = await person(w, 'launcher', { projectRole: 'manager' });
    const creating = await creatingBox(w, launcher);
    const { box } = creating;
    let statusAtDetach: string | undefined;
    platinum.onSandboxRequest = async (method, path) => {
      if (method !== 'DELETE' || !path.endsWith(encodeURIComponent('/drives/me'))) return;
      const [row] = await db.select({ status: sessionSandboxes.status }).from(sessionSandboxes).where(eq(sessionSandboxes.sandboxId, box.sessionId));
      statusAtDetach = row?.status;
    };
    // The share, not committed yet: the create's read of the session waits for it.
    const booted = await interleave(uncommittedShare(w.projectId, box.sessionId), () => creating[end](), 'pg_advisory_xact_lock_shared');
    platinum.onSandboxRequest = null;
    expect(booted).toContainEqual(expect.objectContaining({ mountPath: '/drives/me', role: 'me' }));
    // The folder left the box before the row write.
    expect(statusAtDetach).toBe('provisioning');
    const [row] = await db.select({ status: sessionSandboxes.status }).from(sessionSandboxes).where(eq(sessionSandboxes.sandboxId, box.sessionId));
    expect(row?.status).toBe(status);
    expect(platinum.sandboxes.get(box.ext)?.has('/drives/me')).toBe(false);
    expect((await recordedMounts(box)).filter(isPersonal)).toEqual([]);
    expect(mountOf(box)).toMatchObject({ read_only: false, subdir: '/Project' });
    expect(await leaseOf(box)).toBeUndefined();
  });

  test("a resume's pass that would attach the person's folder waits for the share, reads it, and attaches nothing", async () => {
    const w = await world('share-resume');
    const launcher = await person(w, 'launcher', { projectRole: 'manager' });
    const box = await runningBox(w, launcher);
    // The box came back without the person's folder (a VM resumed from memory); a pass would attach it again.
    const booted = await recordedMounts(box);
    platinum.sandboxes.get(box.ext)?.delete('/drives/me');
    await db.execute(
      sql`update kortix.session_sandboxes set metadata = metadata || jsonb_build_object('driveMounts', ${JSON.stringify(booted.filter((m) => !isPersonal(m)))}::jsonb) where sandbox_id = ${box.sessionId}`,
    );
    await interleave(uncommittedShare(w.projectId, box.sessionId), () => reconcileSessionDrives(box.sessionId), 'pg_advisory_xact_lock_shared');
    expect(platinum.requests.filter((r) => r.includes(encodeURIComponent('/drives/me')))).toEqual([]);
    expect(platinum.sandboxes.get(box.ext)?.has('/drives/me')).toBe(false);
    expect((await recordedMounts(box)).filter(isPersonal)).toEqual([]);
    expect(mountOf(box)).toMatchObject({ read_only: false, subdir: '/Project' });
    expect(await leaseOf(box)).toBeUndefined();
  });
});

describe('a share after a new box read its session, before its row write (PUT …/sharing)', () => {
  test("the share finds the create's pass, waits for its row write, then takes the person's folder out of the box and the record; 200", async () => {
    const w = await world('share-at-write');
    const launcher = await person(w, 'launcher', { projectRole: 'manager' });
    const creating = await creatingBox(w, launcher);
    const { box } = creating;
    let reached!: () => void;
    let release!: () => void;
    const atWrite = new Promise<void>((resolve) => (reached = resolve));
    const released = new Promise<void>((resolve) => (release = resolve));
    // The create read the session as its person's own, and holds its row write.
    const activating = creating.activate(async () => {
      reached();
      await released;
    });
    await atWrite;
    let statusAtDetach: string | undefined;
    platinum.onSandboxRequest = async (method, path) => {
      if (method !== 'DELETE' || !path.endsWith(encodeURIComponent('/drives/me'))) return;
      const [row] = await db.select({ status: sessionSandboxes.status }).from(sessionSandboxes).where(eq(sessionSandboxes.sandboxId, box.sessionId));
      statusAtDetach = row?.status;
    };
    const waits = firstLeaseWait();
    const sharing = call(launcher.key, 'PUT', `/v1/workspaces/${w.projectId}/sessions/${box.sessionId}/sharing`, { mode: 'project' });
    try {
      expect(await Promise.race([waits, sharing.then(() => 'ran')])).toBe('waits');
      expect(await visibilityOf(box.sessionId)).toBe('private');
    } finally {
      release();
    }
    expect(await activating).toContainEqual(expect.objectContaining({ mountPath: '/drives/me', role: 'me' }));
    const shared = await sharing;
    platinum.onSandboxRequest = null;
    expect(shared.status).toBe(200);
    // The row write recorded the folder; the share took it out after.
    expect(statusAtDetach).toBe('active');
    expect(await visibilityOf(box.sessionId)).toBe('project');
    expect(platinum.sandboxes.get(box.ext)?.has('/drives/me')).toBe(false);
    expect((await recordedMounts(box)).filter(isPersonal)).toEqual([]);
    expect(mountOf(box)).toMatchObject({ read_only: false, subdir: '/Project' });
    expect(await leaseOf(box)).toBeUndefined();
  });
});

async function visibilityOf(sessionId: string): Promise<string | undefined> {
  const [row] = await db.select({ visibility: projectSessions.visibility }).from(projectSessions).where(eq(projectSessions.sessionId, sessionId));
  return row?.visibility;
}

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
