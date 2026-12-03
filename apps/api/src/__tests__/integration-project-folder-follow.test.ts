/**
 * Integration test (real Postgres, the real routes, a local git repository,
 * Platinum faked at `fetch`): a running box's project folder mount follows
 * the flag `config_volume` and the session's repository access (Config Volume
 * Plan P6.1, drives/project-folder.ts). The import made `/Project`.
 *
 * - An operator turns `config_volume` on (`PUT /v1/admin/api/projects/:id/features`):
 *   the box attaches `/drives/project`, read-only; off: the box detaches it. The
 *   same write republishes the default branch's config (Config Volume Plan P3.6):
 *   the toggle runs both effects, and neither skips the other.
 * - The box's own config release request (`POST /v1/projects/:id/sessions/:sid/config-release`)
 *   decides its repository access again from today's rights: its launcher
 *   lost `project.file.read`, so the access turns off and the box detaches
 *   `/drives/project`; the right is back, so the box attaches it again.
 * - The flag written on again: nothing is republished, and the mounts are still
 *   brought in line (a box that lost `/drives/project` gets it back).
 *
 * The box is a running Platinum sandbox of the fake: every attach and detach
 * is a request it records.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { and, eq, sql } from 'drizzle-orm';

const { accountMembers, iamRoleActions, iamRoles, platformUserRoles, projectSessions, roleAssignments, sessionSandboxes } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { app } = await import('../index');
const { createAccountToken } = await import('../repositories/account-tokens');
const { clearAuthorizeCaches } = await import('../iam/authorize');
const { toggleEffectsSettled } = await import('../feature-flags/toggle-effects');
const publishModule = await import('../config-releases/publish');
const convergence = await import('../projects/lib/session-config-convergence');
const networkApply = await import('../projects/lib/session-network-apply');
const { repositoryAccessFollowsSettled } = await import('../projects/lib/session-repository-access');
const { findProjectDrive } = await import('../drives/service');
const { insertIntoView } = await import('./helpers/compat-views');
const { seedProject } = await import('./helpers/integration-fixtures');
const { cleanupFixtures, installFakePlatinum, platinum, removeFakePlatinum, workspace } = await import('./helpers/config-import');
const { OPERATOR, tokensFor } = await import('./helpers/project-folder-import');

const MADE = { made_at: '2026-12-03T00:00:00.000Z', git_sha: 'a'.repeat(40) };
const LAUNCHER = crypto.randomUUID();
const SESSION = crypto.randomUUID();
/** The box's Platinum sandbox id. */
const EXT = `sbx-follow-${SESSION.slice(0, 8)}`;
const MOUNT = '/drives/project';
const MOUNT_REQUEST = `/v1/sandboxes/${EXT}/volumes/${encodeURIComponent(MOUNT)}`;

let projectId = '';
let accountId = '';
let operator = '';
let sessionKey = '';
let fileReader = '';

const box = () => platinum.sandboxes.get(EXT)!;
const setFlag = (enabled: boolean) =>
  app.request(`/v1/admin/api/projects/${projectId}/features`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${operator}`, 'content-type': 'application/json' },
    body: JSON.stringify({ feature: 'config_volume', enabled }),
  });
/**
 * Write the flag and wait for both toggle effects: the mounts (the effect awaits
 * them) and the config republish it starts. Answers the branches republished:
 * `schedulePublish` records them and runs nothing; the convergence of running
 * sessions and the network re-apply are stubbed.
 */
async function flip(enabled: boolean): Promise<string[]> {
  const republished: string[] = [];
  const publish = spyOn(publishModule, 'schedulePublish').mockImplementation((_id, ref) => {
    republished.push(ref);
  });
  const converge = spyOn(convergence, 'convergeSessionConfig').mockImplementation(async () => 'current');
  const network = spyOn(networkApply, 'scheduleProjectNetworkApply').mockImplementation(() => {});
  try {
    expect((await setFlag(enabled)).status).toBe(200);
    await toggleEffectsSettled();
    // The republish runs behind the effect; the network re-apply is its last step: wait for it, at most 400 turns.
    for (let i = 0; i < 400 && network.mock.calls.length === 0; i++) await new Promise((r) => setTimeout(r, 0));
    return republished;
  } finally {
    publish.mockRestore();
    converge.mockRestore();
    network.mockRestore();
  }
}
/** What the box's daemon asks at boot and on every convergence. */
const configRelease = () =>
  app.request(`/v1/projects/${projectId}/sessions/${SESSION}/config-release`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${sessionKey}`, 'content-type': 'application/json' },
    body: '{}',
  });
const repositoryAccess = async () =>
  ((await db.select({ metadata: projectSessions.metadata }).from(projectSessions).where(eq(projectSessions.sessionId, SESSION)))[0]!.metadata as Record<string, unknown>)
    .repository_access;
const launcherReads = (on: boolean) =>
  on
    ? db.insert(roleAssignments).values({ accountId, principalType: 'user', principalId: LAUNCHER, roleId: fileReader, scopeType: 'project', scopeId: projectId })
    : db.delete(roleAssignments).where(and(eq(roleAssignments.principalId, LAUNCHER), eq(roleAssignments.roleId, fileReader)));

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only project-folder-follow');
  await db.execute(sql`alter table kortix.account_tokens add column if not exists agent_grant jsonb`);
  await db.execute(sql`alter table kortix.account_tokens add column if not exists session_id text`);
  await db.execute(sql`alter table kortix.account_tokens add column if not exists service_account_id uuid`);
  await db.insert(platformUserRoles).values({ accountId: OPERATOR, role: 'admin' });
  installFakePlatinum();
  // No agent declared: the session's grant is null, so its repository access follows its launcher's file rights.
  const ws = await workspace('project-folder-follow', { 'kortix.yaml': 'kortix_version: 3\n', 'docs/guide.md': '# Guide\n' }, {
    metadata: { experimental: { config_volume: false }, project_folder: MADE },
  });
  projectId = ws.projectId;
  accountId = ws.accountId;
  // A second project makes the account a legacy multi-project one: a member holds only the project rights a role gives.
  await seedProject('project-folder-follow-other', { accountId });
  ({ operator } = await tokensFor(accountId));
  await db.execute(
    sql`INSERT INTO auth.users (id, email, instance_id, aud, role) VALUES (${LAUNCHER}::uuid, ${`launcher-${LAUNCHER.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`,
  );
  await insertIntoView(db, accountMembers, { userId: LAUNCHER, accountId, accountRole: 'member' });
  fileReader = crypto.randomUUID();
  await db.insert(iamRoles).values({ roleId: fileReader, accountId, key: `files-reader-${fileReader.slice(0, 8)}`, name: 'files-reader', scopeType: 'project' });
  await db.insert(iamRoleActions).values(['project.read', 'project.file.read'].map((action) => ({ roleId: fileReader, action })));
  await launcherReads(true);
  await db.insert(projectSessions).values({
    sessionId: SESSION,
    accountId,
    projectId,
    branchName: `session/${SESSION}`,
    createdBy: LAUNCHER,
    visibility: 'private',
    origin: 'user',
    agentName: 'helper',
    metadata: { repository_access: true },
  });
  // A running box: the session's credential lives while it is active.
  await db.insert(sessionSandboxes).values({ sandboxId: SESSION, sessionId: SESSION, accountId, projectId, provider: 'platinum', externalId: EXT, status: 'active' });
  platinum.sandboxes.set(EXT, new Map());
  sessionKey = (
    await createAccountToken({ accountId, userId: LAUNCHER, projectId, sessionId: SESSION, name: `Session ${SESSION.slice(0, 8)}`, agentGrant: null, onBehalfOfUserId: LAUNCHER })
  ).secretKey;
  clearAuthorizeCaches();
});

afterAll(async () => {
  platinum.sandboxes.delete(EXT);
  removeFakePlatinum();
  await db.execute(sql`delete from kortix.account_tokens where account_id = ${accountId}`);
  // `guard_session_sandbox_identity` deletes the box row of a tombstoned session only.
  await db.execute(sql`update kortix.project_sessions set metadata = coalesce(metadata, '{}'::jsonb) || '{"deletedAt":"cleanup"}'::jsonb where session_id = ${SESSION}`);
  await db.delete(sessionSandboxes).where(eq(sessionSandboxes.sessionId, SESSION));
  await db.delete(platformUserRoles).where(eq(platformUserRoles.accountId, OPERATOR));
  await db.execute(sql`DELETE FROM auth.users WHERE id = ${LAUNCHER}::uuid`);
  await cleanupFixtures();
});

describe("a running box's /drives/project follows the flag and its repository access", () => {
  test('config_volume on: the box attaches /Project read-only and the default branch is republished; off: the box detaches it and the branch is republished again', async () => {
    expect(box().has(MOUNT)).toBe(false);
    platinum.reset();
    expect(await flip(true)).toEqual(['main']);
    const drive = (await findProjectDrive(projectId))!;
    expect(box().get(MOUNT)).toEqual({ volume: drive.platinumVolumeName, read_only: true, subdir: '/Project' });
    expect(platinum.requests).toContain(`POST ${MOUNT_REQUEST}`);

    platinum.reset();
    expect(await flip(false)).toEqual(['main']);
    expect(box().has(MOUNT)).toBe(false);
    expect(platinum.requests).toContain(`DELETE ${MOUNT_REQUEST}`);

    expect(await flip(true)).toEqual(['main']);
    expect(box().has(MOUNT)).toBe(true);
  });

  test("the box's config release request turns repository access off and on: the box detaches and attaches /Project", async () => {
    expect(box().get(MOUNT)).toMatchObject({ read_only: true, subdir: '/Project' });
    await launcherReads(false);
    clearAuthorizeCaches();
    platinum.reset();
    expect((await configRelease()).status).toBe(200);
    await repositoryAccessFollowsSettled();
    expect(await repositoryAccess()).toBe(false);
    expect(box().has(MOUNT)).toBe(false);
    expect(platinum.requests).toContain(`DELETE ${MOUNT_REQUEST}`);

    await launcherReads(true);
    clearAuthorizeCaches();
    platinum.reset();
    expect((await configRelease()).status).toBe(200);
    await repositoryAccessFollowsSettled();
    expect(await repositoryAccess()).toBe(true);
    expect(box().get(MOUNT)).toMatchObject({ read_only: true, subdir: '/Project' });
    expect(platinum.requests).toContain(`POST ${MOUNT_REQUEST}`);
  });

  test('config_volume written on again: nothing is republished, and a box that lost /drives/project gets it back', async () => {
    // Platinum no longer holds the mount (a VM resumed from memory). The flag stays on.
    box().delete(MOUNT);
    platinum.reset();
    expect(await flip(true)).toEqual([]);
    expect(box().get(MOUNT)).toMatchObject({ read_only: true, subdir: '/Project' });
    expect(platinum.requests).toContain(`POST ${MOUNT_REQUEST}`);
  });
});
