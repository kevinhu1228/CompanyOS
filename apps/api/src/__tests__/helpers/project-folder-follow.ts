/**
 * Shared fixtures of the tests that an IAM change brings a running box's
 * project folder (`/Project`) in line at once (Config Volume Plan P6.1,
 * drives/service.ts `followAccessChange`).
 *
 * `world()` makes an account whose project folder is made, with the flag
 * `config_volume` on and the Drive volume open; by default the account is a
 * legacy multi-project one, so a member holds only the project rights a role
 * gives. `runningBox()` starts a session of `helper` with a merge grant and a
 * running Platinum box, and brings its mounts in line: the box holds
 * `/drives/project` read-write. Platinum is faked at `fetch`, so every attach
 * and detach is a request it records; `expectLost`, `expectReadOnly` and
 * `expectKept` read those requests, the box's mounts and the mounts the API
 * recorded for the box.
 */
import { afterAll, beforeAll, expect } from 'bun:test';
import type { AgentGrant } from '@kortix/db';
import { accountMembers, accounts, iamRoleActions, iamRoles, projectMembers, projectSessions, projects, roleAssignments, serviceAccounts, sessionSandboxes } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import { config } from '../../config';
import { DRIVE_MOUNTS_METADATA_KEY, type RecordedDriveMount, activateBootedBox, enforceDriveMounts, ensureProjectDrive, openVolumeFor, sessionVolumeMounts } from '../../drives/service';
import { createAccountToken } from '../../repositories/account-tokens';
import { db } from '../../shared/db';
import { insertIntoView } from './compat-views';
import { installFakePlatinum, platinum, removeFakePlatinum } from './config-import';

/** The `project_folder` record of a project whose folder is made. */
export const MADE = { made_at: '2026-12-03T00:00:00.000Z', git_sha: 'a'.repeat(40) };
const MOUNT = '/drives/project';
/** Opens and self-merges its change request: the session's change lands on the default branch without a person. */
export const MERGE_GRANT: AgentGrant = { agent: 'helper', permissions: ['project.gitops.read', 'project.gitops.push', 'project.gitops.merge', 'project.file.read'], connectors: [] };
/** What a custom role needs for a session folded with {@link MERGE_GRANT} to write `/Project`. */
export const MERGER_ACTIONS = ['project.read', 'project.file.read', 'project.file.write', 'project.gitops.read', 'project.gitops.push', 'project.gitops.merge'];
/** Reads `/Project`, lands nothing: a session folded with it mounts the folder read-only. */
export const READER_ACTIONS = ['project.read', 'project.file.read'];

export interface World {
  accountId: string;
  projectId: string;
  otherProjectId: string | null;
  owner: Person;
}
export interface Person {
  userId: string;
  email: string;
  /** A personal token of the person. */
  key: string;
}
export interface Box {
  sessionId: string;
  ext: string;
  tokenId: string;
  /** The Platinum path of the box's `/drives/project` mount. */
  mountRequest: string;
}

/**
 * The file's hooks: the fake Platinum and the Enterprise entitlement for the
 * custom-role routes. Each file runs on its own database (tests/bin/db-suites.ts),
 * which the runner drops after the run.
 */
export function installFollowSuite(label: string): void {
  const enterprise = config.ENTERPRISE_LICENSE_AVAILABLE;
  beforeAll(async () => {
    if (!process.env.TEST_DATABASE_URL) throw new Error(`Run through pnpm test -- --db-only ${label}`);
    await db.execute(sql`alter table kortix.account_tokens add column if not exists agent_grant jsonb`);
    await db.execute(sql`alter table kortix.account_tokens add column if not exists session_id text`);
    await db.execute(sql`alter table kortix.account_tokens add column if not exists service_account_id uuid`);
    installFakePlatinum();
    config.ENTERPRISE_LICENSE_AVAILABLE = true;
  });
  afterAll(() => {
    config.ENTERPRISE_LICENSE_AVAILABLE = enterprise;
    removeFakePlatinum();
  });
}

/** An account whose project folder is made, with the flag on and the Drive volume open. */
export async function world(label: string, opts: { singleProject?: boolean; ownerDomain?: string } = {}): Promise<World> {
  const accountId = crypto.randomUUID();
  const projectId = crypto.randomUUID();
  const otherProjectId = opts.singleProject ? null : crypto.randomUUID();
  await db.insert(accounts).values({ accountId, name: `follow-${label}` });
  await db.insert(projects).values({
    projectId,
    accountId,
    name: `follow-${label}`,
    repoUrl: `https://example.test/follow-${label}.git`,
    splitPending: !opts.singleProject,
    metadata: { experimental: { config_volume: true }, project_folder: MADE },
  });
  // A second project makes the account a legacy multi-project one: membership alone grants no project right there.
  if (otherProjectId) {
    await db.insert(projects).values({ projectId: otherProjectId, accountId, name: `follow-${label}-other`, repoUrl: `https://example.test/follow-${label}-other.git`, splitPending: true });
  }
  const w = { accountId, projectId, otherProjectId, owner: null as unknown as Person };
  w.owner = await person(w, 'owner', { accountRole: 'owner', domain: opts.ownerDomain });
  await openVolumeFor(await ensureProjectDrive(accountId, projectId));
  return w;
}

/** An auth user, an account membership and a personal token; `projectRole` adds a system project role. */
export async function person(
  w: Pick<World, 'accountId' | 'projectId'>,
  label: string,
  opts: { accountRole?: 'owner' | 'admin' | 'member'; projectRole?: 'manager' | 'member'; superAdmin?: boolean; domain?: string } = {},
): Promise<Person> {
  const userId = crypto.randomUUID();
  const email = `${label}-${userId.slice(0, 8)}@${opts.domain ?? 'example.test'}`;
  await db.execute(
    sql`INSERT INTO auth.users (id, email, instance_id, aud, role) VALUES (${userId}::uuid, ${email}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`,
  );
  await insertIntoView(db, accountMembers, { userId, accountId: w.accountId, accountRole: opts.accountRole ?? 'member', ...(opts.superAdmin ? { isSuperAdmin: true } : {}) });
  if (opts.projectRole) await insertIntoView(db, projectMembers, { accountId: w.accountId, projectId: w.projectId, userId, projectRole: opts.projectRole });
  const { secretKey } = await createAccountToken({ accountId: w.accountId, userId, name: `follow-${label}` });
  return { userId, email, key: secretKey };
}

/** A custom project role of the account. */
export async function customRole(w: World, name: string, actions: readonly string[]): Promise<string> {
  const roleId = crypto.randomUUID();
  await db.insert(iamRoles).values({ roleId, accountId: w.accountId, key: `${name}-${roleId.slice(0, 8)}`, name, scopeType: 'project' });
  await db.insert(iamRoleActions).values(actions.map((action) => ({ roleId, action })));
  return roleId;
}

/** A role bound to a principal on the world's project; answers the assignment (policy) id. */
export async function bindRole(w: World, principal: { type: 'user' | 'group' | 'service_account'; id: string }, roleId: string, expiresAt?: Date): Promise<string> {
  const [row] = await db
    .insert(roleAssignments)
    .values({ accountId: w.accountId, principalType: principal.type, principalId: principal.id, roleId, scopeType: 'project', scopeId: w.projectId, ...(expiresAt ? { expiresAt } : {}) })
    .returning({ assignmentId: roleAssignments.assignmentId });
  return row!.assignmentId;
}

/** The service account of the agent `helper` in the world's project. */
export async function helperAccount(w: World): Promise<string> {
  const serviceAccountId = crypto.randomUUID();
  await db.insert(serviceAccounts).values({
    serviceAccountId,
    accountId: w.accountId,
    projectId: w.projectId,
    agentName: 'helper',
    name: 'helper',
    secretHash: `follow-${serviceAccountId}`,
    publicPrefix: 'kortix_sa_follow',
  });
  return serviceAccountId;
}

/**
 * A private session of `helper` started by `launcher`, its credential minted
 * as `mintSessionToken` mints it (`serviceAccountId`: a governed grant that
 * acts as the agent; without: folded, it acts as its launcher). It has no box yet.
 */
export async function startSession(w: World, launcher: Person, opts: { serviceAccountId?: string } = {}): Promise<{ sessionId: string; tokenId: string }> {
  const sessionId = crypto.randomUUID();
  await db.insert(projectSessions).values({
    sessionId,
    accountId: w.accountId,
    projectId: w.projectId,
    branchName: `session/${sessionId}`,
    createdBy: launcher.userId,
    visibility: 'private',
    origin: 'user',
    agentName: 'helper',
    metadata: {},
  });
  const token = await createAccountToken({
    accountId: w.accountId,
    userId: launcher.userId,
    projectId: w.projectId,
    sessionId,
    name: `Session ${sessionId.slice(0, 8)}`,
    agentGrant: MERGE_GRANT,
    serviceAccountId: opts.serviceAccountId ?? null,
    onBehalfOfUserId: launcher.userId,
  });
  return { sessionId, tokenId: token.tokenId };
}

/** A session of {@link startSession} and its running box, brought in line: it holds `/drives/project` read-write. */
export async function runningBox(w: World, launcher: Person, opts: { serviceAccountId?: string } = {}): Promise<Box> {
  const { sessionId, tokenId } = await startSession(w, launcher, opts);
  const ext = `sbx-follow-${sessionId.slice(0, 8)}`;
  await db.insert(sessionSandboxes).values({ sandboxId: sessionId, sessionId, accountId: w.accountId, projectId: w.projectId, provider: 'platinum', externalId: ext, status: 'active' });
  platinum.sandboxes.set(ext, new Map());
  await enforceDriveMounts({ sandboxIds: [sessionId] });
  const box = { sessionId, ext, tokenId, mountRequest: `/v1/sandboxes/${ext}/volumes/${encodeURIComponent(MOUNT)}` };
  expect(mountOf(box)).toMatchObject({ read_only: false, subdir: '/Project' });
  expect(await recordedProject(box)).toMatchObject({ readOnly: false, mountPath: MOUNT });
  platinum.reset();
  return box;
}

/** The box's `/drives/project` mount as Platinum holds it, or null. */
export const mountOf = (box: Box) => platinum.sandboxes.get(box.ext)?.get(MOUNT) ?? null;

/** The `/Project` mount the API recorded for the box, or null. */
export async function recordedProject(box: Box): Promise<{ readOnly: boolean; mountPath: string; subdir: string } | null> {
  const [row] = await db.select({ metadata: sessionSandboxes.metadata }).from(sessionSandboxes).where(eq(sessionSandboxes.sandboxId, box.sessionId));
  const mounts = ((row?.metadata as Record<string, unknown> | null)?.[DRIVE_MOUNTS_METADATA_KEY] ?? []) as Array<{ readOnly: boolean; mountPath: string; subdir: string }>;
  return mounts.find((m) => m.subdir === '/Project') ?? null;
}

/** The attach and detach requests of the box's `/drives/project` since the last `platinum.reset()`. */
export const projectRequests = (box: Box) => platinum.requests.filter((r) => r.endsWith(` ${box.mountRequest}`));

/** The box detached `/drives/project`, and the API recorded no `/Project` mount for it. */
export async function expectLost(box: Box): Promise<void> {
  expect(projectRequests(box)).toEqual([`DELETE ${box.mountRequest}`]);
  expect(mountOf(box)).toBeNull();
  expect(await recordedProject(box)).toBeNull();
}

/** The box remounted `/drives/project` read-only, and the API recorded it so. */
export async function expectReadOnly(box: Box): Promise<void> {
  expect(projectRequests(box)).toEqual([`DELETE ${box.mountRequest}`, `POST ${box.mountRequest}`]);
  expect(mountOf(box)).toMatchObject({ read_only: true, subdir: '/Project' });
  expect(await recordedProject(box)).toMatchObject({ readOnly: true, mountPath: MOUNT });
}

/** Nothing reached the box's `/drives/project`: it is still read-write. */
export async function expectKept(box: Box): Promise<void> {
  expect(projectRequests(box)).toEqual([]);
  expect(mountOf(box)).toMatchObject({ read_only: false, subdir: '/Project' });
  expect(await recordedProject(box)).toMatchObject({ readOnly: false });
}

/** A JSON request to the API as the holder of `key`. */
export async function call(key: string, method: string, path: string, body?: unknown): Promise<Response> {
  const { app } = await import('../../index');
  return app.request(path, {
    method,
    headers: { Authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

/**
 * A session of `launcher` whose box Platinum creates now (`session`, or a new
 * one): the create planned the launcher's mounts, and the box row has no
 * record yet. `activate` is the end of the create: Platinum holds the planned
 * volumes, and the box goes live through `activateBootedBox` as the create
 * path does, its activation write recording the mounts it keeps; it answers
 * what the box booted with. `stop` ends the create of a session stopped
 * meanwhile: the stopped box's row records every planned mount.
 */
export async function creatingBox(
  w: World,
  launcher: Person,
  session?: { sessionId: string; tokenId: string },
): Promise<{ box: Box; activate: () => Promise<RecordedDriveMount[]>; stop: () => Promise<RecordedDriveMount[]> }> {
  const { sessionId, tokenId } = session ?? (await startSession(w, launcher));
  const plan = await sessionVolumeMounts({ accountId: w.accountId, projectId: w.projectId, sessionId, bootingUserId: launcher.userId, agentName: 'helper' });
  expect(plan?.mounts.find((m) => m.subdir === '/Project')).toMatchObject({ readOnly: false });
  await db.insert(sessionSandboxes).values({ sandboxId: sessionId, sessionId, accountId: w.accountId, projectId: w.projectId, provider: 'platinum', status: 'provisioning' });
  const ext = `sbx-boot-${sessionId.slice(0, 8)}`;
  const box: Box = { sessionId, ext, tokenId, mountRequest: `/v1/sandboxes/${ext}/volumes/${encodeURIComponent('/drives/project')}` };
  // Platinum created the box with the planned volumes.
  const holdPlanned = () =>
    platinum.sandboxes.set(ext, new Map(Object.entries(plan!.volumes).map(([path, v]) => [path, { volume: v.volume, read_only: v.read_only === true, subdir: v.subdir ?? '/' }])));
  const activate = async () => {
    holdPlanned();
    await activateBootedBox(sessionId, { provider: 'platinum', externalId: ext }, plan!.mounts, async (kept) => {
      const [row] = await db
        .update(sessionSandboxes)
        .set({ status: 'active', externalId: ext, metadata: sql`coalesce(${sessionSandboxes.metadata}, '{}'::jsonb) || ${JSON.stringify({ [DRIVE_MOUNTS_METADATA_KEY]: kept })}::jsonb` })
        .where(eq(sessionSandboxes.sandboxId, sessionId))
        .returning({ sandboxId: sessionSandboxes.sandboxId });
      return row ?? null;
    });
    return plan!.mounts;
  };
  const stop = async () => {
    holdPlanned();
    await db
      .update(sessionSandboxes)
      .set({ status: 'stopped', externalId: ext, metadata: sql`coalesce(${sessionSandboxes.metadata}, '{}'::jsonb) || ${JSON.stringify({ [DRIVE_MOUNTS_METADATA_KEY]: plan!.mounts })}::jsonb` })
      .where(eq(sessionSandboxes.sandboxId, sessionId));
    return plan!.mounts;
  };
  platinum.reset();
  return { box, activate, stop };
}
