/**
 * Integration test (real Postgres, the real routes, Platinum faked at
 * `fetch`): a change to an input of a session's level of the project folder
 * (`/Project`, drives/project-folder.ts `sessionProjectFolderLevel`) that is
 * not an IAM record or the agent grant brings the session's running box in
 * line before the change returns (Config Volume Plan P6.1). Each box holds
 * `/drives/project` read-write first: a project manager started its session
 * of `helper`, whose grant lands a change on the default branch.
 *
 * - A turn starts for another person (`bindSessionTurnIdentity`): the box
 *   follows the person the session's tokens act as, both ways. A turn of the
 *   same person, or a change of `on_behalf_of` alone, reaches no box. A bind
 *   that waits on the row lock of another turn's bind compares the person it
 *   replaces, not the one its statement first read.
 * - The project's default branch moves (`PATCH /v1/projects/:id` or
 *   `PATCH /v1/workspaces/:id`): the
 *   session's change no longer lands without a person. The answer waits on
 *   one statement that queues each box holding `/Project` writable as a
 *   pending revocation, never on a provider call: the sync routes fence the
 *   box at once, and the drive worker's pass remounts it read-only. A box that
 *   holds it read-only is not queued. The same branch again queues nothing.
 * - A live token with a reading grant joins the session: a superseded token
 *   is reactivated (`healSupersededSessionToken`), or a legacy box's key is
 *   replaced by a new session token (`rotateKortixToken`). The box remounts
 *   `/Project` read-only.
 * - The level drops while the session's box is created: the drop's follow
 *   finds no record in the box row. The box goes live recording the mounts
 *   the create planned, and follows the level of now (`recordBootedBox`).
 * - The session is shared while its box is created: the share finds no
 *   record and answers at once. The box loses the folders of the session's
 *   person before its row records the mounts; a session still private keeps
 *   them. A folder that does not detach keeps the row from being written, at
 *   the activation or at the stop: the create fails.
 * - The session stops while its box is created: the stopped box's row is
 *   written the same way. A private session's stopped box keeps its person's
 *   folder; after another person's turn during the create (a lowered level,
 *   and the reach mark) it keeps neither the writable `/Project` nor that folder.
 * - A private session is shared: with no box, the sharing is written and no
 *   provider call goes out; when the person's folder does not detach from the
 *   box, the share answers 409 and the session stays private. A synced box
 *   (off Platinum) keeps its own copy of each folder, so the share of a
 *   session whose synced box records a folder of its person answers 409.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';

const { accountTokens, driveMountRevocations, projectSessions, sessionSandboxes } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { DRIVE_MOUNTS_METADATA_KEY, DriveMountError, authorizedSyncMounts, recordedDriveMounts, retryMountRevocations, sessionVolumeMounts } = await import('../drives/service');
const { createAccountToken } = await import('../repositories/account-tokens');
const { invalidateProjectMirror } = await import('../projects/git/mirror');
const { healSupersededSessionToken } = await import('../projects/lib/heal-session-token');
const { buildLegacyBootstrapDeps } = await import('../projects/lib/legacy-runtime-bootstrap-wiring');
const { bindSessionTurnIdentity, clearSessionOnBehalfOfForPrompt } = await import('../projects/lib/on-behalf-of');
const { cleanupFixtures, platinum } = await import('./helpers/config-import');
const { interleave } = await import('./helpers/interleave');
const { READER_ACTIONS, bindRole, call, creatingBox, customRole, expectReadOnly, installFollowSuite, mountOf, person, runningBox, startSession, world } = await import('./helpers/project-folder-follow');
const { READER_PERMISSIONS, expectReadWrite, manifest, remintWorld } = await import('./helpers/project-folder-follow-remint');

installFollowSuite('project-folder-follow-session-inputs');
afterAll(cleanupFixtures);

type World = Awaited<ReturnType<typeof world>>;
type Box = Awaited<ReturnType<typeof runningBox>>;
type Person = Awaited<ReturnType<typeof person>>;

/** A turn of `prompter` in the box's session, as the prompt paths bind it. */
const turnOf = (w: World, box: Box, prompter: Person) => bindSessionTurnIdentity({ accountId: w.accountId, sessionId: box.sessionId, prompterUserId: prompter.userId });

// Each check of the box starts in the same turn as the change's return, before any other await: a
// follow that the change did not wait for has made no provider call yet.
describe('a turn starts for another person (bindSessionTurnIdentity)', () => {
  test('a reader takes the turn: read-only when the bind returns; the launcher takes it back: read-write', async () => {
    const w = await world('turn');
    const launcher = await person(w, 'launcher', { projectRole: 'manager' });
    const reader = await person(w, 'reader');
    await bindRole(w, { type: 'user', id: reader.userId }, await customRole(w, 'reader', READER_ACTIONS));
    const box = await runningBox(w, launcher);
    expect(await turnOf(w, box, reader)).toBe(true);
    await expectReadOnly(box);
    platinum.reset();
    expect(await turnOf(w, box, launcher)).toBe(true);
    await expectReadWrite(box);
  });

  test('the same person again, or a change of on_behalf_of alone: nothing reaches the box', async () => {
    const w = await world('turn-same');
    const launcher = await person(w, 'launcher', { projectRole: 'manager' });
    const box = await runningBox(w, launcher);
    expect(await turnOf(w, box, launcher)).toBe(false);
    // A turn of the automation actor clears on_behalf_of; the launcher's next turn sets it again and keeps the user.
    expect(await clearSessionOnBehalfOfForPrompt({ accountId: w.accountId, sessionId: box.sessionId, prompterUserId: null })).toBe(true);
    expect(await turnOf(w, box, launcher)).toBe(true);
    expect(platinum.requests).toEqual([]);
  });

  test("a reader's bind that waits on the launcher's bind replaces the launcher: read-only when it returns", async () => {
    const w = await world('turn-overlap');
    const launcher = await person(w, 'launcher', { projectRole: 'manager' });
    const reader = await person(w, 'reader');
    await bindRole(w, { type: 'user', id: reader.userId }, await customRole(w, 'reader', READER_ACTIONS));
    const box = await runningBox(w, launcher);
    await db.update(projectSessions).set({ visibility: 'project' }).where(eq(projectSessions.sessionId, box.sessionId));
    // The token as a turn of the reader and then a turn of an automation left it: the reader's, with no
    // on_behalf_of. The box is read-write, as the follow of the launcher's bind below leaves it.
    await db.update(accountTokens).set({ userId: reader.userId, onBehalfOfUserId: null }).where(eq(accountTokens.tokenId, box.tokenId));
    // The launcher's bind holds the token's row lock. The reader's statement starts while the token is still the
    // reader's, waits on that lock, and replaces the launcher when the launcher's bind commits.
    const bound = await interleave(
      (tx) => tx.query('update kortix.account_tokens set user_id = $1, on_behalf_of_user_id = $1 where token_id = $2', [launcher.userId, box.tokenId]),
      () => turnOf(w, box, reader),
      'kortix.account_tokens',
    );
    expect(bound).toBe(true);
    await expectReadOnly(box);
  });
});

/** The boxes of the world's project with a pending revocation. */
async function pendingBoxes(w: World): Promise<string[]> {
  const rows = await db
    .select({ sandboxId: driveMountRevocations.sandboxId })
    .from(driveMountRevocations)
    .innerJoin(sessionSandboxes, eq(sessionSandboxes.sandboxId, driveMountRevocations.sandboxId))
    .where(eq(sessionSandboxes.projectId, w.projectId));
  return rows.map((r) => r.sandboxId);
}

describe("the project's default branch moves (PATCH /v1/projects/:id)", () => {
  test('the answer queues each box that holds the folder writable; the sync routes fence it; the drive worker remounts it read-only', async () => {
    const w = await world('default-branch');
    const launcher = await person(w, 'launcher', { projectRole: 'manager' });
    const reader = await person(w, 'reader');
    await bindRole(w, { type: 'user', id: reader.userId }, await customRole(w, 'reader', READER_ACTIONS));
    const writable = await runningBox(w, launcher);
    const readOnly = await runningBox(w, launcher);
    expect(await turnOf(w, readOnly, reader)).toBe(true);
    await expectReadOnly(readOnly);
    platinum.reset();
    expect((await call(w.owner.key, 'PATCH', `/v1/projects/${w.projectId}`, { default_branch: 'main' })).status).toBe(200);
    expect(await pendingBoxes(w)).toEqual([]);
    const res = await call(w.owner.key, 'PATCH', `/v1/projects/${w.projectId}`, { default_branch: 'release' });
    expect(res.status).toBe(200);
    expect(platinum.requests).toEqual([]);
    expect(await pendingBoxes(w)).toEqual([writable.sessionId]);
    const [row] = await db.select().from(sessionSandboxes).where(eq(sessionSandboxes.sandboxId, writable.sessionId));
    const fenced = await authorizedSyncMounts({ sandboxId: row!.sandboxId, sessionId: row!.sessionId, accountId: w.accountId, projectId: w.projectId, metadata: row!.metadata });
    expect(fenced.find((m) => m.subdir === '/Project')).toMatchObject({ readOnly: true });
    expect(await retryMountRevocations()).toEqual({ retried: 1, failed: 0 });
    await expectReadOnly(writable);
    expect(await pendingBoxes(w)).toEqual([]);
  });

  test('PATCH /v1/workspaces/:id moves it the same way: the answer queues the box that holds the folder writable, with no provider call', async () => {
    const w = await world('default-branch-workspace');
    const launcher = await person(w, 'launcher', { projectRole: 'manager' });
    const writable = await runningBox(w, launcher);
    const res = await call(w.owner.key, 'PATCH', `/v1/workspaces/${w.projectId}`, { default_branch: 'release' });
    expect(res.status).toBe(200);
    expect(platinum.requests).toEqual([]);
    expect(await pendingBoxes(w)).toEqual([writable.sessionId]);
    expect(await retryMountRevocations()).toEqual({ retried: 1, failed: 0 });
    await expectReadOnly(writable);
  });
});

describe('a live token with a reading grant joins the session', () => {
  test('a superseded token is reactivated (healSupersededSessionToken): read-only when the heal returns', async () => {
    const w = await world('heal');
    const launcher = await person(w, 'launcher', { projectRole: 'manager' });
    const box = await runningBox(w, launcher);
    // The box's own key: an older token of the session, revoked before the heal's cutoff.
    const superseded = await createAccountToken({
      accountId: w.accountId,
      userId: launcher.userId,
      projectId: w.projectId,
      sessionId: box.sessionId,
      name: 'Session superseded',
      agentGrant: { agent: 'helper', permissions: READER_PERMISSIONS, connectors: [] },
      onBehalfOfUserId: launcher.userId,
    });
    await db.update(accountTokens).set({ status: 'revoked', revokedAt: new Date('2026-09-15T00:00:00Z') }).where(eq(accountTokens.tokenId, superseded.tokenId));
    await db.update(sessionSandboxes).set({ config: { serviceKey: superseded.secretKey } }).where(eq(sessionSandboxes.sandboxId, box.sessionId));
    expect(await healSupersededSessionToken(box.sessionId)).toBe(superseded.tokenId);
    await expectReadOnly(box);
    // Nothing is left to heal: nothing reaches the box.
    platinum.reset();
    expect(await healSupersededSessionToken(box.sessionId)).toBeNull();
    expect(platinum.requests).toEqual([]);
  });

  test("a legacy box's key is replaced (rotateKortixToken) after the manifest narrowed helper: read-only when the mint returns", async () => {
    const w = await remintWorld('legacy-key');
    const box = await runningBox(w, await person(w, 'launcher', { projectRole: 'manager' }));
    await db.update(sessionSandboxes).set({ config: { serviceKey: `kortix_sb_${'0'.repeat(32)}` } }).where(eq(sessionSandboxes.sandboxId, box.sessionId));
    await w.repo.push({ 'kortix.yaml': manifest(READER_PERMISSIONS) }, 'helper lands nothing');
    invalidateProjectMirror(w.projectId);
    const deps = buildLegacyBootstrapDeps({ sandboxId: box.sessionId, sessionId: box.sessionId, accountId: w.accountId, projectId: w.projectId, provider: 'platinum', externalId: box.ext, metadata: null });
    expect(await deps.rotateKortixToken?.()).toMatch(/^kortix_/);
    await expectReadOnly(box);
  });
});

describe('the level drops while the box is created (recordBootedBox)', () => {
  test("a reader's turn during the create finds no record; the box goes live and follows: read-only", async () => {
    const w = await world('boot-drop');
    const launcher = await person(w, 'launcher', { projectRole: 'manager' });
    const reader = await person(w, 'reader');
    await bindRole(w, { type: 'user', id: reader.userId }, await customRole(w, 'reader', READER_ACTIONS));
    const { box, activate } = await creatingBox(w, launcher);
    expect(await turnOf(w, box, reader)).toBe(true);
    expect(platinum.requests).toEqual([]);
    await activate();
    await expectReadOnly(box);
  });

  test("a private box whose level did not drop goes live with what it booted with, its person's folder too: no provider call", async () => {
    const w = await world('boot-same');
    const launcher = await person(w, 'launcher', { projectRole: 'manager' });
    const { box, activate } = await creatingBox(w, launcher);
    await activate();
    expect(platinum.requests).toEqual([]);
    expect(mountOf(box)).toMatchObject({ read_only: false, subdir: '/Project' });
    expect(platinum.sandboxes.get(box.ext)?.has('/drives/me')).toBe(true);
    expect(await recordedPersonal(box)).toEqual([expect.objectContaining({ mountPath: '/drives/me', role: 'me' })]);
  });

  test('a session shared before its create plans no personal folder: the box goes live with what it booted with, no provider call', async () => {
    const w = await world('boot-shared');
    const launcher = await person(w, 'launcher', { projectRole: 'manager' });
    const session = await startSession(w, launcher);
    expect((await call(launcher.key, 'PUT', `/v1/workspaces/${w.projectId}/sessions/${session.sessionId}/sharing`, { mode: 'project' })).status).toBe(200);
    const { box, activate } = await creatingBox(w, launcher, session);
    const booted = await activate();
    expect(booted.filter((m) => m.role === 'me' || m.viaPerson)).toEqual([]);
    expect(await statusOf(box.sessionId)).toBe('active');
    expect(platinum.requests).toEqual([]);
    const [row] = await db.select({ metadata: sessionSandboxes.metadata }).from(sessionSandboxes).where(eq(sessionSandboxes.sandboxId, box.sessionId));
    expect(recordedDriveMounts(row?.metadata)).toEqual(booted);
    expect(mountOf(box)).toMatchObject({ read_only: false, subdir: '/Project' });
  });

  test("the session is shared during the create (PUT …/sharing): 200 with no provider call; the box loses its person's folders before it goes live", async () => {
    const w = await world('boot-share');
    const launcher = await person(w, 'launcher', { projectRole: 'manager' });
    const { box, activate } = await creatingBox(w, launcher);
    const shared = await call(launcher.key, 'PUT', `/v1/workspaces/${w.projectId}/sessions/${box.sessionId}/sharing`, { mode: 'project' });
    expect(shared.status).toBe(200);
    expect(await visibilityOf(box.sessionId)).toBe('project');
    expect(platinum.requests).toEqual([]);
    let statusAtDetach: string | undefined;
    platinum.onSandboxRequest = async (method, path) => {
      if (method === 'DELETE' && path.endsWith(encodeURIComponent('/drives/me'))) statusAtDetach = await statusOf(box.sessionId);
    };
    try {
      expect(await activate()).toContainEqual(expect.objectContaining({ mountPath: '/drives/me', role: 'me' }));
    } finally {
      platinum.onSandboxRequest = null;
    }
    expect(statusAtDetach).toBe('provisioning');
    expect(await statusOf(box.sessionId)).toBe('active');
    // The only volume change; the drive notes the box gets after it are not one.
    expect(platinum.requests.filter((r) => r.includes('/volumes/'))).toEqual([`DELETE /v1/sandboxes/${box.ext}/volumes/${encodeURIComponent('/drives/me')}`]);
    expect(platinum.sandboxes.get(box.ext)?.has('/drives/me')).toBe(false);
    expect(await recordedPersonal(box)).toEqual([]);
    expect(mountOf(box)).toMatchObject({ read_only: false, subdir: '/Project' });
  });

  test.each([
    ['the box goes live', 'activate'],
    ['the session stopped during the create', 'stop'],
  ] as const)("the person's folder does not detach before the row write (%s): no write, and the create fails", async (_label, end) => {
    const w = await world(`boot-share-refused-${end}`);
    const launcher = await person(w, 'launcher', { projectRole: 'manager' });
    const creating = await creatingBox(w, launcher);
    const { box } = creating;
    expect((await call(launcher.key, 'PUT', `/v1/workspaces/${w.projectId}/sessions/${box.sessionId}/sharing`, { mode: 'project' })).status).toBe(200);
    platinum.onSandboxRequest = async (method, path) => {
      if (method === 'DELETE' && path.endsWith(encodeURIComponent('/drives/me'))) throw new Error('storage refused the detach');
    };
    try {
      expect(await creating[end]().catch((err: unknown) => err)).toBeInstanceOf(DriveMountError);
    } finally {
      platinum.onSandboxRequest = null;
    }
    const [row] = await db.select().from(sessionSandboxes).where(eq(sessionSandboxes.sandboxId, box.sessionId));
    expect(row?.status).toBe('provisioning');
    expect(recordedDriveMounts(row?.metadata)).toEqual([]);
    expect((row?.metadata as Record<string, unknown> | null)?.driveMountsLease).toBeUndefined();
    expect(await pendingBoxes(w)).toEqual([]);
  });
});

describe('the session stops while its box is created (recordBootedBox)', () => {
  test("a private session's stopped box keeps its person's folder", async () => {
    const w = await world('stop-keep');
    const launcher = await person(w, 'launcher', { projectRole: 'manager' });
    const { box, stop } = await creatingBox(w, launcher);
    await stop();
    expect(await statusOf(box.sessionId)).toBe('stopped');
    expect(platinum.sandboxes.get(box.ext)?.has('/drives/me')).toBe(true);
    expect(await recordedPersonal(box)).toEqual([expect.objectContaining({ mountPath: '/drives/me', role: 'me' })]);
  });

  test("another person's turn during the create (the level drops, the session is marked): the stopped box keeps neither the writable folder nor the person's folder", async () => {
    const w = await world('stop-drop');
    const launcher = await person(w, 'launcher', { projectRole: 'manager' });
    const reader = await person(w, 'reader');
    await bindRole(w, { type: 'user', id: reader.userId }, await customRole(w, 'reader', READER_ACTIONS));
    const { box, stop } = await creatingBox(w, launcher);
    expect(await turnOf(w, box, reader)).toBe(true);
    await stop();
    expect(await statusOf(box.sessionId)).toBe('stopped');
    expect(platinum.sandboxes.get(box.ext)?.has('/drives/me')).toBe(false);
    expect(await recordedPersonal(box)).toEqual([]);
    expect(mountOf(box)).toBeNull();
    const [row] = await db.select({ metadata: sessionSandboxes.metadata }).from(sessionSandboxes).where(eq(sessionSandboxes.sandboxId, box.sessionId));
    expect(recordedDriveMounts(row?.metadata).find((m) => m.subdir === '/Project')).toBeUndefined();
  });
});

describe('a private session is shared (PUT …/sharing)', () => {
  test('a session with no box yet: 200, the sharing is written, no provider call', async () => {
    const w = await world('share-no-box');
    const launcher = await person(w, 'launcher', { projectRole: 'manager' });
    const { sessionId } = await startSession(w, launcher);
    platinum.reset();
    const shared = await call(launcher.key, 'PUT', `/v1/workspaces/${w.projectId}/sessions/${sessionId}/sharing`, { mode: 'project' });
    expect(shared.status).toBe(200);
    expect(await visibilityOf(sessionId)).toBe('project');
    expect(platinum.requests).toEqual([]);
  });

  test("the box's person's folder does not detach: 409, the session stays private and the box keeps the folder", async () => {
    const w = await world('share-refused');
    const launcher = await person(w, 'launcher', { projectRole: 'manager' });
    const box = await runningBox(w, launcher);
    expect(platinum.sandboxes.get(box.ext)?.has('/drives/me')).toBe(true);
    platinum.onSandboxRequest = async (method, path) => {
      if (method === 'DELETE' && path.endsWith(encodeURIComponent('/drives/me'))) throw new Error('storage refused the detach');
    };
    try {
      const shared = await call(launcher.key, 'PUT', `/v1/workspaces/${w.projectId}/sessions/${box.sessionId}/sharing`, { mode: 'project' });
      expect(shared.status).toBe(409);
      expect(await shared.json()).toMatchObject({ code: 'PERSONAL_DRIVE_DETACH_FAILED' });
    } finally {
      platinum.onSandboxRequest = null;
    }
    expect(await visibilityOf(box.sessionId)).toBe('private');
    expect(platinum.sandboxes.get(box.ext)?.has('/drives/me')).toBe(true);
  });

  test("a synced box (off Platinum) that records the person's folder: 409, the session stays private and the record keeps the folder", async () => {
    const w = await world('share-synced');
    const launcher = await person(w, 'launcher', { projectRole: 'manager' });
    const { sessionId } = await startSession(w, launcher);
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
    const before = await recordedPersonal({ sessionId });
    expect(before.map((m) => m.mountPath)).toContain('/drives/me');
    platinum.reset();
    const shared = await call(launcher.key, 'PUT', `/v1/workspaces/${w.projectId}/sessions/${sessionId}/sharing`, { mode: 'project' });
    expect(shared.status).toBe(409);
    expect(await shared.json()).toMatchObject({ code: 'PERSONAL_DRIVE_DETACH_FAILED' });
    expect(await visibilityOf(sessionId)).toBe('private');
    expect(await recordedPersonal({ sessionId })).toEqual(before);
    expect(platinum.requests).toEqual([]);
  });
});

async function statusOf(sessionId: string): Promise<string | undefined> {
  const [row] = await db.select({ status: sessionSandboxes.status }).from(sessionSandboxes).where(eq(sessionSandboxes.sandboxId, sessionId));
  return row?.status;
}

/** The folders the API recorded for the box that reached it through the session's person. */
async function recordedPersonal(box: { sessionId: string }) {
  const [row] = await db.select({ metadata: sessionSandboxes.metadata }).from(sessionSandboxes).where(eq(sessionSandboxes.sandboxId, box.sessionId));
  return recordedDriveMounts(row?.metadata).filter((m) => m.role === 'me' || m.viaPerson);
}

async function visibilityOf(sessionId: string): Promise<string | undefined> {
  const [row] = await db.select({ visibility: projectSessions.visibility }).from(projectSessions).where(eq(projectSessions.sessionId, sessionId));
  return row?.visibility;
}
