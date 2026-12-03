/**
 * The shared world of the project-folder access suites
 * (`integration-project-folder-access`, `-people`, `-artifacts`; Config Volume
 * Plan P6.1, drives/project-folder.ts): one account with two projects, people
 * by their project rights, sessions of the agent `helper` by what their
 * credential may do, and the project Drive with `/Project` made by the import.
 * Each suite file runs on its own database, so each builds this world once
 * (`installProjectFolderAccessSuite`). `driveId` and `volumeName` are set in
 * its `beforeAll`: import them with a static `import` to read the live value.
 */
import { afterAll, beforeAll } from 'bun:test';
import { eq, sql } from 'drizzle-orm';
import type { AgentGrant } from '@kortix/db';

const { accountMembers, accountTokens, accounts, artifacts, iamRoleActions, iamRoles, projectMembers, projectSessions, projects, roleAssignments, serviceAccounts, sessionSandboxes } = await import('@kortix/db');
const { db } = await import('../../shared/db');
const { app } = await import('../../index');
const { createAccountToken, revokeAccountToken } = await import('../../repositories/account-tokens');
const { clearAuthorizeCaches } = await import('../../iam/authorize');
const { tokenCredential } = await import('../../iam/actor');
const { MANIFEST_WRITE_ACTIONS } = await import('../../projects/change-request-policy');
const { ensureProjectDrive, openVolumeFor, planSessionDrives, setFolderGrant } = await import('../../drives/service');
const { deleteFromView, insertIntoView } = await import('./compat-views');
const { headOf, installFakePlatinum, platinum, putFakeFile, removeFakePlatinum } = await import('./config-import');

export const ACCOUNT = crypto.randomUUID();
export const PROJECT = crypto.randomUUID();
/** A second project makes the account a legacy multi-project one: membership alone grants no project right there. */
export const OTHER_PROJECT = crypto.randomUUID();
export const OWNER = crypto.randomUUID();
export const READER = crypto.randomUUID();
export const WRITER = crypto.randomUUID();
export const HALF = crypto.randomUUID();
export const MEMBER = crypto.randomUUID();
/** A project admin (`project.write`) without file rights. */
export const ADMIN = crypto.randomUUID();
/** May push the default branch: `project.gitops.ref.any` and every kortix.yaml write permission. */
export const MAINTAINER = crypto.randomUUID();
/** Starts a session, then leaves the account. */
export const GONE = crypto.randomUUID();
/** May merge, may not push. */
export const MERGER = crypto.randomUUID();
/** A super-admin: `authorize` allows every action to a credential that acts as them, so only the routes' grant checks narrow their sessions. */
export const SUPER = crypto.randomUUID();
/** A project admin (`project.write`) who publishes, edits and manages artifacts, public links included, without file rights. */
export const PUBLISHER = crypto.randomUUID();
export const HELPER = crypto.randomUUID();

/** Sessions of `helper`, by what their credential may do. */
export const MERGES = crypto.randomUUID();
export const PUSHES_MAIN = crypto.randomUUID();
export const GOVERNED_READS = crypto.randomUUID();
export const PUSHES = crypto.randomUUID();
export const READS = crypto.randomUUID();
export const BLIND = crypto.randomUUID();
export const NO_REPO = crypto.randomUUID();
export const REVOKED = crypto.randomUUID();
export const LEFT = crypto.randomUUID();
export const OWNER_OWN = crypto.randomUUID();
/** The maintainer's sessions with a second live credential, a colleague's: minted after the maintainer's, and before it. */
export const SHARED = crypto.randomUUID();
export const SHARED_LATE = crypto.randomUUID();
/** The key of the colleague's credential of `SHARED`. */
export const SHARED_COLLEAGUE = `${SHARED}:colleague`;
/** Each fails one check of read-write and passes every other. */
export const MERGES_NO_PUSH = crypto.randomUUID();
export const MERGES_OTHER_BASE = crypto.randomUUID();
export const ROLE_NO_MERGE = crypto.randomUUID();
export const ROLE_NO_PUSH = crypto.randomUUID();
export const GRANT_NO_MERGE = crypto.randomUUID();
export const GRANT_NO_PUSH = crypto.randomUUID();
export const PUSHES_MAIN_SHORT = crypto.randomUUID();
export const GOVERNED_PUSHES_MAIN = crypto.randomUUID();
/** Mounts read-write until its only token expires. */
export const EXPIRES = crypto.randomUUID();

export const MADE = { made_at: '2026-12-03T00:00:00.000Z', git_sha: 'a'.repeat(40) };
export const GUIDE = '# Guide\n';
export const grant = (permissions: string[]): AgentGrant => ({ agent: 'helper', permissions, connectors: [] });
/** Opens and self-merges its change request: lands on the default branch without a person. */
export const MERGE_GRANT = grant(['project.gitops.read', 'project.gitops.push', 'project.gitops.merge', 'project.file.read']);
/** Pushes the default branch, folded with a launcher who may (no service account: launcher ∩ grant). */
export const DEFAULT_PUSH_GRANT = grant(['project.gitops.read', 'project.file.read', 'project.gitops.ref.any', ...MANIFEST_WRITE_ACTIONS]);

export let driveId = '';
export let volumeName = '';
export const keys: Record<string, string> = {};
export const tokenIds: Record<string, string> = {};

/** The project's flags and folder record, as the import and an operator leave them. */
export async function setProject(state: { configVolume: boolean; made: boolean }) {
  await db
    .update(projects)
    .set({ metadata: { experimental: { shared_drives: true, config_volume: state.configVolume }, ...(state.made ? { project_folder: MADE } : {}) } })
    .where(eq(projects.projectId, PROJECT));
}

export async function customRole(name: string, actions: readonly string[]): Promise<string> {
  const roleId = crypto.randomUUID();
  await db.insert(iamRoles).values({ roleId, accountId: ACCOUNT, key: `${name}-${roleId.slice(0, 8)}`, name, scopeType: 'project' });
  await db.insert(iamRoleActions).values(actions.map((action) => ({ roleId, action })));
  return roleId;
}

export async function person(userId: string, label: string, accountRole: 'owner' | 'member', projectRole?: string, opts: { superAdmin?: boolean } = {}) {
  await db.execute(
    sql`INSERT INTO auth.users (id, email, instance_id, aud, role) VALUES (${userId}::uuid, ${`${label}-${userId.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`,
  );
  await insertIntoView(db, accountMembers, { userId, accountId: ACCOUNT, accountRole, ...(opts.superAdmin ? { isSuperAdmin: true } : {}) });
  if (projectRole) {
    await db.insert(roleAssignments).values({ accountId: ACCOUNT, principalType: 'user', principalId: userId, roleId: projectRole, scopeType: 'project', scopeId: PROJECT });
  }
  keys[userId] = (await createAccountToken({ accountId: ACCOUNT, userId, name: `project-folder-${label}` })).secretKey;
}

/**
 * A private session of `helper` started by `createdBy`, and its credential as
 * `mintSessionToken` mints it: a governed grant names the agent's service
 * account; `folded` mints a grant without one (authorized as its launcher ∩ the grant).
 * `baseRef`: the branch it started from; without it, the column's default
 * `main`, which is the project's default branch.
 */
export async function session(sessionId: string, createdBy: string, opts: { grant?: AgentGrant; folded?: boolean; metadata?: Record<string, unknown>; baseRef?: string } = {}) {
  await db.insert(projectSessions).values({
    sessionId,
    accountId: ACCOUNT,
    projectId: PROJECT,
    branchName: `session/${sessionId}`,
    ...(opts.baseRef ? { baseRef: opts.baseRef } : {}),
    createdBy,
    visibility: 'private',
    origin: 'user',
    agentName: 'helper',
    metadata: opts.metadata ?? {},
  });
  const token = await createAccountToken({
    accountId: ACCOUNT,
    userId: createdBy,
    projectId: PROJECT,
    sessionId,
    name: `Session ${sessionId.slice(0, 8)}`,
    agentGrant: opts.grant ?? null,
    serviceAccountId: opts.grant && !opts.folded ? HELPER : null,
    onBehalfOfUserId: createdBy,
  });
  keys[sessionId] = token.secretKey;
  tokenIds[sessionId] = token.tokenId;
}

/**
 * A colleague's box for `sessionId`: `mintSessionToken` mints a token for
 * whoever asked for the box, and an older token of the session stays live.
 */
export async function colleagueCredential(sessionId: string) {
  const token = await createAccountToken({
    accountId: ACCOUNT,
    userId: READER,
    projectId: PROJECT,
    sessionId,
    name: `Session ${sessionId.slice(0, 8)}`,
    agentGrant: DEFAULT_PUSH_GRANT,
    serviceAccountId: null,
    onBehalfOfUserId: READER,
  });
  keys[`${sessionId}:colleague`] = token.secretKey;
  tokenIds[`${sessionId}:colleague`] = token.tokenId;
}

export const plan = (sessionId: string, bootingUserId: string, slots = 16) =>
  planSessionDrives({ accountId: ACCOUNT, projectId: PROJECT, sessionId, bootingUserId, agentName: 'helper', slots });
export const projectMount = async (sessionId: string, bootingUserId: string) => (await plan(sessionId, bootingUserId)).mounts.find((m) => m.path === '/Project') ?? null;
/** `write`, `read` or null: how the session's box mounts `/Project`. */
export const level = async (sessionId: string, bootingUserId: string) => {
  const mount = await projectMount(sessionId, bootingUserId);
  return mount ? (mount.readOnly ? 'read' : 'write') : null;
};
export const as = (who: string, path: string, init: RequestInit = {}) =>
  app.request(path, { ...init, headers: { 'content-type': 'application/json', ...(init.headers as Record<string, string>), Authorization: `Bearer ${keys[who]}` } });
export const list = (who: string, path: string) => as(who, `/v1/drives/${driveId}/files?path=${encodeURIComponent(path)}`);
export const read = (who: string, path: string) => as(who, `/v1/drives/${driveId}/files/content?path=${encodeURIComponent(path)}`);
export const upload = (who: string, path: string, text: string) =>
  as(who, `/v1/drives/${driveId}/files/content?path=${encodeURIComponent(path)}`, { method: 'PUT', body: text, headers: { 'content-type': 'application/octet-stream' } });
export const remove = (who: string, path: string, recursive = false) =>
  as(who, `/v1/drives/${driveId}/files?path=${encodeURIComponent(path)}${recursive ? '&recursive=true' : ''}`, { method: 'DELETE' });
export const move = (who: string, from: string, to: string) => as(who, `/v1/drives/${driveId}/files/move`, { method: 'POST', body: JSON.stringify({ from, to }) });
export const share = (who: string, path: string) =>
  as(who, `/v1/drives/${driveId}/access`, { method: 'PUT', body: JSON.stringify({ path, principalType: 'agent', principalId: 'helper', level: 'read' }) });
export const accessOf = (who: string, path: string) => as(who, `/v1/drives/${driveId}/access?path=${encodeURIComponent(path)}`);
export const restore = (who: string, versionId: string) => as(who, `/v1/drives/${driveId}/restore`, { method: 'POST', body: JSON.stringify({ versionId }) });
export const codeOf = async (res: Response) => ((await res.json()) as { code?: string }).code;
export const listed = async (res: Response) => (await res.json()) as { access: string; entries: Array<{ path: string; type: string }> };

export function installProjectFolderAccessSuite(label: string): void {
  beforeAll(async () => {
    if (!process.env.TEST_DATABASE_URL) throw new Error(`Run through pnpm test -- --db-only ${label}`);
    await db.execute(sql`alter table kortix.account_tokens add column if not exists agent_grant jsonb`);
    await db.execute(sql`alter table kortix.account_tokens add column if not exists session_id text`);
    await db.execute(sql`alter table kortix.account_tokens add column if not exists service_account_id uuid`);
    installFakePlatinum();
    await db.insert(accounts).values({ accountId: ACCOUNT, name: 'project-folder-access' });
    await db.insert(projects).values([
      { projectId: PROJECT, accountId: ACCOUNT, name: 'project-folder-access', repoUrl: 'https://example.test/project-folder-access.git', splitPending: true },
      { projectId: OTHER_PROJECT, accountId: ACCOUNT, name: 'project-folder-other', repoUrl: 'https://example.test/project-folder-other.git', splitPending: true },
    ]);
    await setProject({ configVolume: true, made: true });
    const reads = await customRole('files-reader', ['project.read', 'project.file.read']);
    const writes = await customRole('files-writer', ['project.read', 'project.file.read', 'project.file.write', 'project.gitops.read', 'project.gitops.push']);
    const half = await customRole('files-editor', ['project.read', 'project.file.read', 'project.file.write']);
    const admin = await customRole('project-admin', ['project.read', 'project.write']);
    const maintains = await customRole('maintainer', ['project.read', 'project.file.read', 'project.gitops.read', 'project.gitops.push', 'project.gitops.ref.any', ...MANIFEST_WRITE_ACTIONS]);
    const merges = await customRole('merger', ['project.read', 'project.file.read', 'project.gitops.read', 'project.gitops.merge']);
    const publishes = await customRole('artifact-admin', ['project.read', 'project.write', 'project.artifact.read', 'project.artifact.write', 'project.artifact.manage', 'project.artifact.public']);
    await person(OWNER, 'owner', 'owner');
    await person(READER, 'reader', 'member', reads);
    await person(WRITER, 'writer', 'member', writes);
    await person(HALF, 'editor', 'member', half);
    await person(MEMBER, 'member', 'member');
    await insertIntoView(db, projectMembers, { accountId: ACCOUNT, projectId: PROJECT, userId: MEMBER, projectRole: 'member' });
    await person(ADMIN, 'admin', 'member', admin);
    await person(MAINTAINER, 'maintainer', 'member', maintains);
    await person(GONE, 'gone', 'member', writes);
    await person(MERGER, 'merger', 'member', merges);
    await person(SUPER, 'super', 'owner', undefined, { superAdmin: true });
    await person(PUBLISHER, 'publisher', 'member', publishes);
    await db.insert(serviceAccounts).values({
      serviceAccountId: HELPER,
      accountId: ACCOUNT,
      projectId: PROJECT,
      agentName: 'helper',
      name: 'helper',
      secretHash: `project-folder-${HELPER}`,
      publicPrefix: 'kortix_sa_pfold',
    });
    clearAuthorizeCaches();
    const drive = await ensureProjectDrive(ACCOUNT, PROJECT);
    driveId = drive.driveId;
    volumeName = drive.platinumVolumeName;
    await openVolumeFor(drive);
    putFakeFile(volumeName, '/Project/docs/guide.md', Buffer.from(GUIDE));
    putFakeFile(volumeName, '/Project/Memory/notes.md', Buffer.from('# Notes\n'));
    await setFolderGrant({ drive, path: '/Shared/Reports', principal: { type: 'agent', id: HELPER }, level: 'write', grantedBy: OWNER });
    await session(MERGES, WRITER, { grant: MERGE_GRANT });
    await session(PUSHES_MAIN, MAINTAINER, { grant: DEFAULT_PUSH_GRANT, folded: true });
    await session(SHARED, MAINTAINER, { grant: DEFAULT_PUSH_GRANT, folded: true });
    await colleagueCredential(SHARED);
    await colleagueCredential(SHARED_LATE);
    await session(SHARED_LATE, MAINTAINER, { grant: DEFAULT_PUSH_GRANT, folded: true });
    await session(GOVERNED_READS, WRITER, { grant: grant(['project.gitops.read', 'project.file.read']) });
    await session(PUSHES, WRITER);
    await session(READS, READER);
    await session(BLIND, WRITER, { grant: grant(['project.gitops.read']) });
    await session(NO_REPO, WRITER, { grant: MERGE_GRANT, metadata: { repository_access: false } });
    await session(REVOKED, WRITER, { grant: MERGE_GRANT });
    await session(LEFT, GONE, { grant: MERGE_GRANT });
    await session(OWNER_OWN, OWNER);
    await session(MERGES_NO_PUSH, WRITER, { grant: grant(['project.gitops.read', 'project.gitops.merge', 'project.file.read']) });
    await session(MERGES_OTHER_BASE, WRITER, { grant: MERGE_GRANT, baseRef: 'dev' });
    await session(ROLE_NO_MERGE, WRITER, { grant: MERGE_GRANT, folded: true });
    await session(ROLE_NO_PUSH, MERGER, { grant: MERGE_GRANT, folded: true });
    await session(GRANT_NO_MERGE, SUPER, { grant: grant(['project.gitops.read', 'project.gitops.push', 'project.file.read']), folded: true });
    await session(GRANT_NO_PUSH, SUPER, { grant: grant(['project.gitops.read', 'project.gitops.merge', 'project.file.read']), folded: true });
    await session(PUSHES_MAIN_SHORT, MAINTAINER, { grant: grant(['project.gitops.read', 'project.file.read', 'project.gitops.ref.any', ...MANIFEST_WRITE_ACTIONS.slice(1)]), folded: true });
    await session(GOVERNED_PUSHES_MAIN, MAINTAINER, { grant: DEFAULT_PUSH_GRANT });
    await session(EXPIRES, WRITER, { grant: MERGE_GRANT });
    // A session credential authenticates only while its box is provisioning or active.
    for (const sessionId of [OWNER_OWN, SHARED]) {
      await db.insert(sessionSandboxes).values({ sandboxId: sessionId, sessionId, accountId: ACCOUNT, projectId: PROJECT, provider: 'platinum', status: 'provisioning' });
    }
  });

  afterAll(async () => {
    removeFakePlatinum();
    await db.execute(sql`delete from kortix.account_tokens where account_id = ${ACCOUNT}`);
    await db.delete(sessionSandboxes).where(eq(sessionSandboxes.accountId, ACCOUNT));
    await db.delete(artifacts).where(eq(artifacts.accountId, ACCOUNT));
    await db.delete(projects).where(eq(projects.accountId, ACCOUNT));
    await db.delete(accounts).where(eq(accounts.accountId, ACCOUNT));
    for (const userId of [OWNER, READER, WRITER, HALF, MEMBER, ADMIN, MAINTAINER, GONE, MERGER, SUPER, PUBLISHER]) await db.execute(sql`DELETE FROM auth.users WHERE id = ${userId}::uuid`);
  });
}
