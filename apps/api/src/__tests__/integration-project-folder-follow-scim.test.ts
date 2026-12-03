/**
 * Integration test (real Postgres, the real SCIM routes, Platinum faked at
 * `fetch`): a SCIM write that lowers a session's level of the project folder
 * (`/Project`) brings its running box in line after the write commits,
 * outside its transaction and the directory lock, and answers after that
 * (Config Volume Plan P6.1; scim/app.ts, shared/after-commit.ts).
 *
 * When the fake Platinum receives the box's detach, a connection of its own
 * sees the SCIM change and takes the directory lock. Covered: a member
 * removed from a group (`PATCH …/Groups/:id`), a group deleted
 * (`DELETE …/Groups/:id`), and a user deactivated (`PATCH …/Users/:id`,
 * through `offboardMember` and `releaseMemberDrives`).
 *
 * A write that fails after its follow point answers 500 and rolls back, and
 * the box receives no Platinum call. Under `bun test` the audit row is written
 * in the request's transaction (shared/audit.ts `auditWritesAreSynchronous`,
 * shared/audit-db.ts `auditDb`), so a trigger that refuses the write's audit
 * row aborts the transaction, and the handler's next statement fails.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';

const { accountGroupMembers, accountGroups, projectGroupGrants } = await import('@kortix/db');
const { sql } = await import('drizzle-orm');
const { config } = await import('../config');
const { db } = await import('../shared/db');
const { app } = await import('../index');
const { createScimToken } = await import('../repositories/scim');
const { saveDirectoryUser } = await import('../scim/directory-users');
const { insertIntoView } = await import('./helpers/compat-views');
const { platinum } = await import('./helpers/config-import');
const { expectKept, expectLost, installFollowSuite, person, projectRequests, runningBox, world } = await import('./helpers/project-folder-follow');

installFollowSuite('project-folder-follow-scim');

type World = Awaited<ReturnType<typeof world>>;
type Box = Awaited<ReturnType<typeof runningBox>>;

/** A connection of its own: it sees only what committed, and holds no lock of the request. */
const outside = postgres(config.DATABASE_URL!, { max: 1, prepare: false, onnotice: () => {} });
afterAll(() => outside.end());

const count = async (query: PromiseLike<readonly { n: number }[]>) => (await query)[0]!.n;

/** Can a connection of its own take the account's directory lock (iam/directory-transaction.ts) now? */
async function directoryLockFree(accountId: string): Promise<boolean> {
  const key = `directory:${accountId}`;
  const [row] = await outside<{ free: boolean }[]>`select pg_try_advisory_lock(hashtextextended(${key}, 0)) as free`;
  if (row!.free) await outside`select pg_advisory_unlock(hashtextextended(${key}, 0))`;
  return row!.free;
}

/**
 * Sends the SCIM write and looks at the world each time the box's
 * `/drives/project` detach reaches Platinum: `committed` is what `changed`
 * reads from the connection of its own, `lockFree` whether that connection
 * takes the directory lock. `order` holds the detach and the answer in the
 * order they happened.
 */
async function atDetach(w: World, box: Box, changed: () => Promise<boolean>, write: () => Response | Promise<Response>) {
  const order: string[] = [];
  const moments: Array<{ committed: boolean; lockFree: boolean }> = [];
  platinum.onSandboxRequest = async (method, path) => {
    if (method !== 'DELETE' || path !== box.mountRequest) return;
    order.push('detach');
    moments.push({ committed: await changed(), lockFree: await directoryLockFree(w.accountId) });
  };
  try {
    const res = await write();
    order.push('answer');
    return { res, order, moments };
  } finally {
    platinum.onSandboxRequest = null;
  }
}

/** Refuses the audit row of `action` in the account, so the write's transaction aborts after its follow point. */
async function refuseAudit(accountId: string, action: string): Promise<() => Promise<unknown>> {
  const trigger = `refuse_audit_${accountId.replaceAll('-', '')}`;
  await db.execute(
    sql.raw(`create or replace function kortix.refuse_audit_for_test() returns trigger language plpgsql as $$ begin raise exception 'synthetic audit failure'; end $$`),
  );
  await db.execute(
    sql.raw(
      `create trigger ${trigger} before insert on kortix.audit_events for each row when (new.account_id = '${accountId}'::uuid and new.action = '${action}') execute function kortix.refuse_audit_for_test()`,
    ),
  );
  return () => db.execute(sql.raw(`drop trigger ${trigger} on kortix.audit_events`));
}

/** A SCIM-owned group of the account that is a manager of the project, with `userId` in it. */
async function managerGroup(w: World, userId: string): Promise<string> {
  const groupId = crypto.randomUUID();
  await db.insert(accountGroups).values({ groupId, accountId: w.accountId, name: `builders-${groupId.slice(0, 8)}`, source: 'scim' });
  await db.insert(accountGroupMembers).values({ groupId, userId });
  await insertIntoView(db, projectGroupGrants, { projectId: w.projectId, groupId, accountId: w.accountId, role: 'manager' });
  return groupId;
}

const scimSecret = async (w: World) => (await createScimToken({ accountId: w.accountId, name: 'follow-scim', createdBy: w.owner.userId })).secret;

const scim = (w: World, secret: string, method: string, path: string, body?: unknown) =>
  app.request(`/scim/v2/accounts/${w.accountId}/${path}`, {
    method,
    headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/scim+json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

const removeMember = (userId: string) => ({
  schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
  Operations: [{ op: 'remove', path: `members[value eq "${userId}"]` }],
});

const deactivate = { schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'], Operations: [{ op: 'replace', value: { active: false } }] };

const inGroup = (groupId: string, userId: string) =>
  count(outside<{ n: number }[]>`select count(*)::int as n from kortix.group_members where group_id = ${groupId} and user_id = ${userId}`);

const isMember = (w: World, userId: string) =>
  count(outside<{ n: number }[]>`select count(*)::int as n from kortix.account_memberships where account_id = ${w.accountId} and user_id = ${userId}`);

/** A launcher the identity provider provisioned (its directory row exists), holding `/Project` read-write as a project manager. */
async function provisionedLauncher(w: World) {
  const launcher = await person(w, 'launcher', { projectRole: 'manager' });
  await saveDirectoryUser({ accountId: w.accountId, scimId: launcher.userId, userId: launcher.userId, userName: launcher.email });
  return launcher;
}

describe('after the commit: the change is visible from another connection and the directory lock is free when the box detaches /Project', () => {
  test('SCIM removes the launcher from the group: the detach follows the commit, and the answer follows the detach', async () => {
    const w = await world('scim-commit-member');
    const launcher = await person(w, 'launcher');
    const groupId = await managerGroup(w, launcher.userId);
    const secret = await scimSecret(w);
    const box = await runningBox(w, launcher);
    const seen = await atDetach(
      w,
      box,
      async () => (await inGroup(groupId, launcher.userId)) === 0,
      () => scim(w, secret, 'PATCH', `Groups/${groupId}`, removeMember(launcher.userId)),
    );
    expect(seen.res.status).toBe(200);
    expect(seen.moments).toEqual([{ committed: true, lockFree: true }]);
    expect(seen.order).toEqual(['detach', 'answer']);
    await expectLost(box);
  });

  test('SCIM deletes the group: the detach follows the commit, and the answer follows the detach', async () => {
    const w = await world('scim-commit-delete');
    const launcher = await person(w, 'launcher');
    const groupId = await managerGroup(w, launcher.userId);
    const secret = await scimSecret(w);
    const box = await runningBox(w, launcher);
    const seen = await atDetach(
      w,
      box,
      async () => (await count(outside<{ n: number }[]>`select count(*)::int as n from kortix.account_groups where group_id = ${groupId}`)) === 0,
      () => scim(w, secret, 'DELETE', `Groups/${groupId}`),
    );
    expect(seen.res.status).toBe(204);
    expect(seen.moments).toEqual([{ committed: true, lockFree: true }]);
    expect(seen.order).toEqual(['detach', 'answer']);
    await expectLost(box);
  });

  test('SCIM deactivates the launcher: the detach follows the commit, and the answer follows the detach', async () => {
    const w = await world('scim-commit-deactivate');
    const launcher = await provisionedLauncher(w);
    const secret = await scimSecret(w);
    const box = await runningBox(w, launcher);
    const seen = await atDetach(
      w,
      box,
      async () => (await isMember(w, launcher.userId)) === 0,
      () => scim(w, secret, 'PATCH', `Users/${launcher.userId}`, deactivate),
    );
    expect(seen.res.status).toBe(200);
    expect(seen.moments).toEqual([{ committed: true, lockFree: true }]);
    expect(seen.order).toEqual(['detach', 'answer']);
    await expectLost(box);
  });
});

describe('a SCIM write that fails after its follow point rolls back and makes no Platinum call', () => {
  test('the group write: its audit row is refused, the request answers 500, the launcher stays in the group, and the box keeps /Project', async () => {
    const w = await world('scim-rollback-member');
    const launcher = await person(w, 'launcher');
    const groupId = await managerGroup(w, launcher.userId);
    const secret = await scimSecret(w);
    const box = await runningBox(w, launcher);
    const allow = await refuseAudit(w.accountId, 'scim.group.update');
    try {
      const res = await scim(w, secret, 'PATCH', `Groups/${groupId}`, removeMember(launcher.userId));
      expect(res.status).toBe(500);
    } finally {
      await allow();
    }
    expect(await inGroup(groupId, launcher.userId)).toBe(1);
    expect(platinum.requests.filter((r) => r.includes(`/v1/sandboxes/${box.ext}`))).toEqual([]);
    await expectKept(box);
  });

  test('the deactivation: its audit row is refused, the request answers 500, the launcher stays a member, and the box keeps /Project', async () => {
    const w = await world('scim-rollback-deactivate');
    const launcher = await provisionedLauncher(w);
    const secret = await scimSecret(w);
    const box = await runningBox(w, launcher);
    const allow = await refuseAudit(w.accountId, 'scim.user.deactivate');
    try {
      const res = await scim(w, secret, 'PATCH', `Users/${launcher.userId}`, deactivate);
      expect(res.status).toBe(500);
    } finally {
      await allow();
    }
    expect(await isMember(w, launcher.userId)).toBe(1);
    expect(projectRequests(box)).toEqual([]);
    expect(platinum.requests.filter((r) => r.includes(`/v1/sandboxes/${box.ext}`))).toEqual([]);
    await expectKept(box);
  });
});
