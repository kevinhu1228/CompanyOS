/**
 * A person's push to the default branch through the git proxy needs the reads
 * that gate the capability events (`CAPABILITY_EVENTS`): `project.gitops.read`
 * and `project.trigger.read`. That push lands kortix.yaml with no merge gate,
 * and a trigger in it can hear change-request merges and failed runs. A
 * custom role grants exactly the actions it lists, so `project.gitops.push`
 * does not imply them. The proxy cannot read the pack, so it asks them of
 * every push to the default branch, against the person's role, as it asks
 * `project.gitops.ref.delete` of a deletion (ref-scopes.ts). A push to any
 * other branch is unchanged.
 *
 * Every built-in role that holds `project.gitops.push` holds both reads, so no
 * built-in role loses its push: read here from the migrated role table.
 *
 * A real `git push` through the real API app to the workspace's bare
 * repository, served over smart HTTP by `git http-backend`; real PostgreSQL.
 * Seam: the upstream URL (a bare repository on disk is not an HTTP origin).
 * The pushes change one plain file.
 */
import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import { rmSync } from 'node:fs';
import { commitAndPushThroughProxy, serveApi, serveBareRepository, type BareRepositoryServer } from './helpers/git-http-upstream';

let upstreamUrl = '';
const realProjects = { ...(await import('../projects')) };
mock.module('../projects', () => ({
  ...realProjects,
  resolveProjectUpstream: async () => ({ url: upstreamUrl, headers: {} }),
}));

const { projects, accountMembers } = await import('@kortix/db');
const { eq, sql } = await import('drizzle-orm');
const { app } = await import('../index');
const { clearAuthorizeCaches } = await import('../iam/authorize');
const { db } = await import('../shared/db');
const { insertIntoView } = await import('./helpers/compat-views');
const { createAutomergeWorld } = await import('./helpers/automerge-world');

let world: Awaited<ReturnType<typeof createAutomergeWorld>>;
let upstream: BareRepositoryServer;
let proxy: ReturnType<typeof Bun.serve>;
const workDirs: string[] = [];
const people: Array<{ userId: string; roleId: string }> = [];
let pushes = 0;

type Rows = Array<Record<string, unknown>>;
const rowsOf = (result: unknown): Rows => ((result as { rows?: Rows }).rows ?? result) as Rows;

/** A person with a custom project role: the Manager's actions but members.manage and `without`. */
async function personWithout(without: string[]): Promise<{ userId: string; roleId: string; token: string }> {
  const userId = crypto.randomUUID();
  const roleId = crypto.randomUUID();
  const accountId = world.project.account_id;
  people.push({ userId, roleId });
  await db.execute(sql`
    insert into auth.users (id, email, instance_id, aud, role)
    values (${userId}::uuid, ${`pusher-${userId.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`);
  await insertIntoView(db, accountMembers, [{ userId, accountId, accountRole: 'member', isSuperAdmin: false }]);
  await db.execute(sql`
    insert into kortix.roles (role_id, account_id, key, name, scope_type, is_system)
    values (${roleId}, ${accountId}, ${`pusher-${roleId.slice(0, 8)}`}, 'Pusher without some reads', 'project', false)`);
  await db.execute(sql`
    insert into kortix.role_permissions (role_id, action)
    select ${roleId}::uuid, rp.action from kortix.role_permissions rp
      join kortix.roles r on r.role_id = rp.role_id
     where r.account_id is null and r.key = 'manager'
       and rp.action <> 'project.members.manage'
       and not (rp.action = any(${`{${without.join(',')}}`}::text[]))`);
  await db.execute(sql`
    insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id)
    values (${accountId}, 'user', ${userId}, ${roleId}, 'project', ${world.project.project_id})`);
  clearAuthorizeCaches();
  return { userId, roleId, token: await world.personToken(userId) };
}

/** Commits one new file on top of main and pushes it to `branch` through the git proxy as `token`. */
async function pushAs(token: string, branch: string): Promise<{ ok: true; tip: string } | { ok: false; output: string }> {
  pushes += 1;
  try {
    const tip = await commitAndPushThroughProxy({
      repo: world.upstream.repoUrl,
      remote: `http://127.0.0.1:${proxy.port}/v1/git/${world.project.project_id}.git`,
      secret: token,
      branch,
      files: { [`notes/push-${pushes}.md`]: `push ${pushes}\n` },
      from: 'main',
      workDirs,
    });
    return { ok: true, tip };
  } catch (error) {
    return { ok: false, output: error instanceof Error ? error.message : String(error) };
  }
}

beforeAll(async () => {
  world = await createAutomergeWorld('git-proxy-default-branch-reads');
  // An account member reaches the account's one workspace at the member tier.
  // A split_pending workspace is no sole workspace: the people below hold only
  // their assigned roles.
  await db.update(projects).set({ splitPending: true }).where(eq(projects.projectId, world.project.project_id));
  clearAuthorizeCaches();
  upstream = serveBareRepository(world.upstream.repoUrl);
  upstreamUrl = upstream.url;
  proxy = serveApi((req, server) => app.fetch(req, server));
});

afterAll(async () => {
  proxy?.stop(true);
  upstream?.server.stop(true);
  for (const { userId, roleId } of people) {
    await db.execute(sql`delete from kortix.role_assignments where role_id = ${roleId}::uuid`);
    await db.execute(sql`delete from kortix.role_permissions where role_id = ${roleId}::uuid`);
    await db.execute(sql`delete from kortix.roles where role_id = ${roleId}::uuid`);
    await db.execute(sql`delete from auth.users where id = ${userId}::uuid`);
  }
  await world.remove();
  for (const dir of workDirs) rmSync(dir, { recursive: true, force: true });
});

describe("a person's push to the default branch", () => {
  test('a custom role that holds push but not project.trigger.read: refused, the reason names the action, main does not move; another branch is accepted', async () => {
    const pusher = await personWithout(['project.trigger.read']);
    const before = world.tip('main');
    const refused = await pushAs(pusher.token, 'main');
    expect(refused.ok).toBe(false);
    if (refused.ok) return;
    expect(refused.output).toContain('project.trigger.read');
    expect(world.tip('main')).toBe(before);

    const feature = await pushAs(pusher.token, 'feature-reads');
    expect(feature).toMatchObject({ ok: true });
    if (feature.ok) expect(world.tip('feature-reads')).toBe(feature.tip);
    expect(world.tip('main')).toBe(before);
  });

  test('a custom role that holds push but not project.gitops.read: refused, the reason names the action', async () => {
    const pusher = await personWithout(['project.gitops.read']);
    const before = world.tip('main');
    const refused = await pushAs(pusher.token, 'main');
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.output).toContain('project.gitops.read');
    expect(world.tip('main')).toBe(before);
  });

  test('the same role with project.trigger.read added: accepted', async () => {
    const pusher = await personWithout(['project.trigger.read']);
    expect((await pushAs(pusher.token, 'main')).ok).toBe(false);
    await db.execute(sql`insert into kortix.role_permissions (role_id, action) values (${pusher.roleId}::uuid, 'project.trigger.read')`);
    clearAuthorizeCaches();
    const accepted = await pushAs(pusher.token, 'main');
    expect(accepted).toMatchObject({ ok: true });
    if (accepted.ok) expect(world.tip('main')).toBe(accepted.tip);
  });

  test('the built-in project manager and the account owner: accepted', async () => {
    for (const userId of [world.MANAGER, world.OWNER]) {
      const accepted = await pushAs(await world.personToken(userId), 'main');
      expect(accepted).toMatchObject({ ok: true });
      if (accepted.ok) expect(world.tip('main')).toBe(accepted.tip);
    }
  });

  test('every built-in role that holds project.gitops.push holds both reads: no built-in role loses its push', async () => {
    const roles = rowsOf(
      await db.execute(sql`
        select r.scope_type, r.key,
               coalesce(bool_or(rp.action = 'project.gitops.push'), false) as push,
               coalesce(bool_or(rp.action = 'project.gitops.read'), false) as gitops_read,
               coalesce(bool_or(rp.action = 'project.trigger.read'), false) as trigger_read
          from kortix.roles r
          left join kortix.role_permissions rp on rp.role_id = r.role_id
         where r.account_id is null
         group by r.scope_type, r.key
         order by r.scope_type, r.key`),
    );
    const pushers = roles.filter((role) => role.push === true);
    expect(pushers.length).toBeGreaterThan(0);
    for (const role of pushers) {
      expect({ role: `${role.scope_type}/${role.key}`, gitops_read: role.gitops_read, trigger_read: role.trigger_read }).toEqual({
        role: `${role.scope_type}/${role.key}`,
        gitops_read: true,
        trigger_read: true,
      });
    }
  });
});
