/**
 * A trigger written to kortix.yaml through `POST /triggers` or
 * `PATCH /triggers/{slug}` (Config Volume P1 follow-up). At fire time a
 * kortix.yaml handler counts as holding every capability: whoever writes the
 * config is taken to hold what an event's `perm:<action>` grant asks. These
 * routes let a caller with only `project.trigger.create` or
 * `project.trigger.update` write that file, so they check it at write time: a
 * trigger whose source can match an event that carries a `perm:` grant needs
 * its writer to hold that action, else 403 naming it, and nothing is written.
 *
 * The events with such a grant: `change_request.merged`
 * (`perm:project.gitops.read`, a request no private session opened) and
 * `handler.failed` (`perm:project.trigger.read`, a failed run with no
 * session). The sources that can match `change_request.merged`: type
 * `change_request`, and type `log` naming it or a glob over it.
 *
 * Real HTTP routes, real PostgreSQL, a local git upstream with a kortix.yaml.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { accountMembers, projects } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import { app } from '../index';
import { clearAuthorizeCaches } from '../iam/authorize';
import { upsertResourceGrant } from '../iam/resource-grants';
import { db } from '../shared/db';
import { createAutomergeWorld, type AutomergeWorld } from './helpers/automerge-world';
import { insertIntoView } from './helpers/compat-views';

let world: AutomergeWorld;
let manager = '';
/** A person with every Manager action but members.manage and `without`. */
const people: Array<{ userId: string; roleId: string }> = [];

async function personWithout(without: string[]): Promise<string> {
  const userId = crypto.randomUUID();
  const roleId = crypto.randomUUID();
  const accountId = world.project.account_id;
  const projectId = world.project.project_id;
  people.push({ userId, roleId });
  await db.execute(sql`
    insert into auth.users (id, email, instance_id, aud, role)
    values (${userId}::uuid, ${`declared-${userId.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`);
  await insertIntoView(db, accountMembers, [{ userId, accountId, accountRole: 'member', isSuperAdmin: false }]);
  await db.execute(sql`
    insert into kortix.roles (role_id, account_id, key, name, scope_type, is_system)
    values (${roleId}, ${accountId}, ${`declared-${roleId.slice(0, 8)}`}, 'Manager without some actions', 'project', false)`);
  await db.execute(sql`
    insert into kortix.role_permissions (role_id, action)
    select ${roleId}::uuid, rp.action from kortix.role_permissions rp
      join kortix.roles r on r.role_id = rp.role_id
     where r.account_id is null and r.key = 'manager'
       and rp.action <> 'project.members.manage'
       and not (rp.action = any(${`{${without.join(',')}}`}::text[]))`);
  await db.execute(sql`
    insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id)
    values (${accountId}, 'user', ${userId}, ${roleId}, 'project', ${projectId})`);
  await upsertResourceGrant({ accountId, projectId, resourceType: 'agent', resourceId: 'builder', principalType: 'member', principalId: userId, grantedBy: world.OWNER });
  clearAuthorizeCaches();
  return world.personToken(userId);
}

const send = (method: 'POST' | 'PATCH', path: string, token: string, body: Record<string, unknown>) =>
  app.request(`/v1/projects/${world.project.project_id}/triggers${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

/** Each source form that can match `change_request.merged`. */
const MERGE_FORMS: Array<{ name: string; source: Record<string, unknown> }> = [
  { name: 'type change_request', source: { type: 'change_request' } },
  { name: 'log change_request.merged', source: { type: 'log', events: ['change_request.merged'] } },
  { name: 'log change_request.*', source: { type: 'log', events: ['change_request.*'] } },
  { name: 'log *', source: { type: 'log', events: ['*'] } },
];

let slugs = 0;
const nextSlug = () => `declared-${(slugs += 1)}`;
const triggerBody = (slug: string, source: Record<string, unknown>) => ({ name: slug, slug, prompt_template: 'Look at {{ event.type }}', agent: 'builder', ...source });

const localDevBefore = process.env.KORTIX_LOCAL_DEV;

beforeAll(async () => {
  // The upstream is a local bare repository: the manifest writer commits to it as on a local stack.
  process.env.KORTIX_LOCAL_DEV = '1';
  world = await createAutomergeWorld('trigger-declared-capability');
  // An account member reaches the account's one workspace at the member tier,
  // which holds project.gitops.read. A split_pending workspace is no sole
  // workspace: the people below hold only their assigned roles.
  await db.update(projects).set({ splitPending: true }).where(eq(projects.projectId, world.project.project_id));
  await upsertResourceGrant({
    accountId: world.project.account_id,
    projectId: world.project.project_id,
    resourceType: 'agent',
    resourceId: 'builder',
    principalType: 'member',
    principalId: world.MANAGER,
    grantedBy: world.OWNER,
  });
  clearAuthorizeCaches();
  manager = await world.personToken(world.MANAGER);
});

afterAll(async () => {
  for (const { userId, roleId } of people) {
    await db.execute(sql`delete from kortix.role_assignments where role_id = ${roleId}::uuid`);
    await db.execute(sql`delete from kortix.role_permissions where role_id = ${roleId}::uuid`);
    await db.execute(sql`delete from kortix.roles where role_id = ${roleId}::uuid`);
    await db.execute(sql`delete from auth.users where id = ${userId}::uuid`);
  }
  await world.remove();
  if (localDevBefore === undefined) delete process.env.KORTIX_LOCAL_DEV;
  else process.env.KORTIX_LOCAL_DEV = localDevBefore;
});

describe('a caller without project.gitops.read', () => {
  let noRead = '';
  beforeAll(async () => {
    noRead = await personWithout(['project.gitops.read']);
    // The setup reads no request: GET answers 403.
    const listed = await app.request(`/v1/projects/${world.project.project_id}/change-requests`, { headers: { Authorization: `Bearer ${noRead}` } });
    expect(listed.status).toBe(403);
  });

  for (const form of MERGE_FORMS) {
    test(`POST ${form.name}: 403 naming project.gitops.read, nothing written to kortix.yaml`, async () => {
      const before = world.tip('main');
      const res = await send('POST', '', noRead, triggerBody(nextSlug(), form.source));
      const body = await res.text();
      expect(res.status, body).toBe(403);
      expect(body).toContain('gitops.read');
      expect(world.tip('main')).toBe(before);
    });

    test(`PATCH ${form.name}: 403 naming project.gitops.read, nothing written to kortix.yaml`, async () => {
      const slug = nextSlug();
      const created = await send('POST', '', manager, triggerBody(slug, form.source));
      expect(created.status, await created.text()).toBe(201);
      const before = world.tip('main');
      const res = await send('PATCH', `/${slug}`, noRead, { prompt_template: 'Now {{ event.subject }}' });
      const body = await res.text();
      expect(res.status, body).toBe(403);
      expect(body).toContain('gitops.read');
      expect(world.tip('main')).toBe(before);
      expect(world.fileOnMain('kortix.yaml')).not.toContain('Now {{ event.subject }}');
    });
  }

  test('PATCH that turns a schedule into a merge trigger: 403; a schedule edit and an unrelated log trigger still work', async () => {
    const slug = nextSlug();
    const created = await send('POST', '', noRead, triggerBody(slug, { type: 'cron', cron: '0 9 * * *' }));
    expect(created.status, await created.text()).toBe(201);
    const before = world.tip('main');
    const turned = await send('PATCH', `/${slug}`, noRead, { type: 'log', events: ['change_request.merged'] });
    expect(turned.status, await turned.text()).toBe(403);
    expect(world.tip('main')).toBe(before);
    const edited = await send('PATCH', `/${slug}`, noRead, { prompt_template: 'Every morning' });
    expect(edited.status, await edited.text()).toBe(200);
    const other = await send('POST', '', noRead, triggerBody(nextSlug(), { type: 'log', events: ['lead.*'] }));
    expect(other.status, await other.text()).toBe(201);
  });
});

describe('a caller without project.trigger.read', () => {
  test('a log trigger that can match handler.failed: 403 naming project.trigger.read on POST and PATCH; nothing written', async () => {
    const noTriggerRead = await personWithout(['project.trigger.read']);
    for (const events of [['handler.failed'], ['handler.*'], ['*']]) {
      const before = world.tip('main');
      const res = await send('POST', '', noTriggerRead, triggerBody(nextSlug(), { type: 'log', events }));
      const body = await res.text();
      expect(res.status, body).toBe(403);
      expect(body).toContain('trigger.read');
      expect(world.tip('main')).toBe(before);
    }
    const slug = nextSlug();
    const created = await send('POST', '', manager, triggerBody(slug, { type: 'log', events: ['handler.failed'] }));
    expect(created.status, await created.text()).toBe(201);
    const before = world.tip('main');
    const res = await send('PATCH', `/${slug}`, noTriggerRead, { prompt_template: 'Again' });
    expect(res.status, await res.text()).toBe(403);
    expect(world.tip('main')).toBe(before);
  });
});

describe('a caller who holds the actions keeps today\'s behavior', () => {
  for (const form of MERGE_FORMS) {
    test(`${form.name}: POST 201, PATCH 200`, async () => {
      const slug = nextSlug();
      const created = await send('POST', '', manager, triggerBody(slug, form.source));
      expect(created.status, await created.text()).toBe(201);
      const patched = await send('PATCH', `/${slug}`, manager, { prompt_template: 'Merged: {{ change_request.number }}' });
      expect(patched.status, await patched.text()).toBe(200);
    });
  }
});
