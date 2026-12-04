/**
 * The source of a trigger, checked when it is written (Config Volume P1
 * follow-up): a kortix.yaml trigger through `POST /triggers` or
 * `PATCH /triggers/{slug}`, and a runtime trigger through
 * `POST /triggers/runtime`. A trigger whose source can match an event that
 * carries a `perm:` grant needs its writer to hold that action, else 403
 * naming it, and nothing is written. Delivery does not close it: a
 * kortix.yaml handler counts as holding every capability, and a merge whose
 * origin is a private session reaches whoever may open that session.
 *
 * A PATCH skips the check only when every key it sends is one that cannot
 * change which events the trigger hears or where a run delivers them
 * (`DELIVERY_SAFE_TRIGGER_FIELDS`: enabled, name, timezone, the run caps),
 * and `enabled` only when it turns the trigger off: turning it on resumes
 * delivery. The prompt, the agent, the target, a session field and the filter
 * decide where a merge's payload goes: the trigger they leave is checked.
 *
 * A trigger that lands in kortix.yaml through a change-request merge asks the
 * same actions at the merge gate (`requiredManifestActions`), from the same
 * table: a change of only those fields that does not turn the trigger on asks
 * `project.trigger.update` alone.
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
import { accountMembers, changeRequests, projectTriggerRuntime, projects } from '@kortix/db';
import { and, eq, sql } from 'drizzle-orm';
import { isMap, isSeq, parseDocument, type YAMLMap } from 'yaml';
import { syncProjectConnectors } from '../connectors/sync';
import { app } from '../index';
import { clearAuthorizeCaches } from '../iam/authorize';
import { upsertResourceGrant } from '../iam/resource-grants';
import { db } from '../shared/db';
import { MANIFEST, createAutomergeWorld, type AutomergeWorld } from './helpers/automerge-world';
import { insertIntoView } from './helpers/compat-views';

let world: AutomergeWorld;
let manager = '';
/** A person with every Manager action but members.manage and `without`. */
const people: Array<{ userId: string; roleId: string }> = [];

async function personWithout(without: string[]): Promise<string> {
  return personWithoutAs(crypto.randomUUID(), without);
}

async function personWithoutAs(userId: string, without: string[]): Promise<string> {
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

const runtimeRows = async () =>
  (await db.select({ slug: projectTriggerRuntime.slug }).from(projectTriggerRuntime).where(eq(projectTriggerRuntime.projectId, world.project.project_id))).length;

/** `POST /triggers/runtime` with an agent target. */
const createRuntime = (token: string, source: Record<string, unknown>) =>
  app.request(`/v1/projects/${world.project.project_id}/triggers/runtime`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: 'Look at {{ event.type }}', source, target: { agent: 'builder' } }),
  });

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

/**
 * PATCH bodies that change where or how a merge trigger's runs deliver what
 * they hear. `cr_id`: no field of a kortix.yaml trigger, so any key outside
 * the allowlist checks.
 */
const DELIVERY_PATCHES: Array<Record<string, unknown>> = [
  { prompt_template: 'Merged into {{ change_request.base_ref }}' },
  { agent: 'builder' },
  { target: { app: 'merge-sink', path: '/hook' } },
  { session_key: 'merges' },
  { session_mode: 'fresh' },
  { filter: { base: 'main' } },
  { cr_id: '00000000-0000-4000-8000-000000000000' },
  { enabled: false, prompt_template: 'Merged into {{ change_request.base_ref }}' },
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

// First in the file: `main` still holds the world's MANIFEST and no trigger.
describe('a trigger that lands through a change-request merge', () => {
  /** Opens request `number` by `createdBy`: its branch adds one trigger to kortix.yaml. */
  async function requestAdding(number: number, createdBy: string, trigger: string[]): Promise<void> {
    world.providerPush(`cr-${number}`, { 'kortix.yaml': `${MANIFEST}triggers:\n${trigger.map((line, i) => `${i === 0 ? '  - ' : '    '}${line}\n`).join('')}` });
    await db.insert(changeRequests).values({
      accountId: world.project.account_id,
      projectId: world.project.project_id,
      number,
      title: `Change ${number}`,
      baseRef: 'main',
      headRef: `cr-${number}`,
      status: 'open',
      createdBy,
    });
  }
  const merge = (number: number, token: string) => world.post(`/v1/projects/${world.project.project_id}/change-requests/${number}/merge`, token, {});
  /** The trigger runtime after the reconcile a merge starts in the background, run here to its end. */
  async function runtimeHas(slug: string): Promise<boolean> {
    await syncProjectConnectors(world.project.project_id, world.project.account_id);
    const rows = await db
      .select({ slug: projectTriggerRuntime.slug })
      .from(projectTriggerRuntime)
      .where(and(eq(projectTriggerRuntime.projectId, world.project.project_id), eq(projectTriggerRuntime.slug, slug)));
    return rows.length > 0;
  }
  test('a member who may merge, without project.gitops.read: a trigger on change_request.merged is refused, not in the runtime', async () => {
    const userId = crypto.randomUUID();
    const token = await personWithoutAs(userId, ['project.gitops.read']);
    await requestAdding(1, userId, ['slug: merge-watch', 'type: change_request', 'prompt: Merged {{ change_request.number }}', 'agent: builder']);
    const before = world.tip('main');
    const res = await merge(1, token);
    const body = await res.text();
    expect(res.status, body).toBe(403);
    expect(body).toContain('project.gitops.read');
    expect(world.tip('main')).toBe(before);
    expect((await world.row(1)).status).toBe('open');
    expect(await runtimeHas('merge-watch')).toBe(false);
  });

  test('a member who may merge, without project.trigger.read: a log trigger on handler.failed is refused, not in the runtime', async () => {
    const userId = crypto.randomUUID();
    const token = await personWithoutAs(userId, ['project.trigger.read']);
    await requestAdding(2, userId, ['slug: failure-watch', 'type: log', 'events: [handler.failed]', 'prompt: A run failed', 'agent: builder']);
    const before = world.tip('main');
    const res = await merge(2, token);
    const body = await res.text();
    expect(res.status, body).toBe(403);
    expect(body).toContain('project.trigger.read');
    expect(world.tip('main')).toBe(before);
    expect((await world.row(2)).status).toBe('open');
    expect(await runtimeHas('failure-watch')).toBe(false);
  });

  test('a member who holds the actions: merged, and the trigger is in the runtime', async () => {
    await requestAdding(3, world.MANAGER, [
      'slug: merge-watch-held',
      'type: change_request',
      'prompt: Merged {{ change_request.number }}',
      'agent: builder',
    ]);
    const res = await merge(3, manager);
    expect(res.status, await res.text()).toBe(200);
    expect((await world.row(3)).status).toBe('merged');
    expect(world.fileOnMain('kortix.yaml')).toContain('merge-watch-held');
    expect(await runtimeHas('merge-watch-held')).toBe(true);
  });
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

    test(`PATCH a schedule into ${form.name}: 403 naming project.gitops.read, nothing written to kortix.yaml`, async () => {
      const slug = nextSlug();
      const created = await send('POST', '', manager, triggerBody(slug, { type: 'cron', cron: '0 9 * * *' }));
      expect(created.status, await created.text()).toBe(201);
      const before = world.tip('main');
      const res = await send('PATCH', `/${slug}`, noRead, { ...form.source, prompt_template: 'Now {{ event.subject }}' });
      const body = await res.text();
      expect(res.status, body).toBe(403);
      expect(body).toContain('gitops.read');
      expect(world.tip('main')).toBe(before);
      expect(world.fileOnMain('kortix.yaml')).not.toContain('Now {{ event.subject }}');
    });
  }

  test('a merge trigger someone else wrote: disabling, renaming, a new timezone or new run caps answer 200', async () => {
    const slug = nextSlug();
    const created = await send('POST', '', manager, triggerBody(slug, { type: 'change_request' }));
    expect(created.status, await created.text()).toBe(201);
    for (const patch of [{ enabled: false }, { name: 'Renamed merge watch' }, { timezone: 'Europe/Berlin' }, { max_runs_per_hour: 5, max_runs_per_day: 20 }]) {
      const res = await send('PATCH', `/${slug}`, noRead, patch);
      expect(res.status, `${JSON.stringify(patch)} ${await res.text()}`).toBe(200);
    }
    expect(world.fileOnMain('kortix.yaml')).toContain('Renamed merge watch');
  });

  test('a merge trigger someone else wrote: a new prompt, agent, target, session field, base filter or any other key answers 403 naming project.gitops.read; nothing stored', async () => {
    const slug = nextSlug();
    const created = await send('POST', '', manager, triggerBody(slug, { type: 'change_request' }));
    expect(created.status, await created.text()).toBe(201);
    for (const patch of DELIVERY_PATCHES) {
      const before = world.tip('main');
      const res = await send('PATCH', `/${slug}`, noRead, patch);
      const body = await res.text();
      expect(res.status, `${JSON.stringify(patch)} ${body}`).toBe(403);
      expect(body).toContain('project.gitops.read');
      expect(world.tip('main')).toBe(before);
    }
    expect(world.fileOnMain('kortix.yaml')).not.toContain('Merged into {{ change_request.base_ref }}');
  });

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
    const created = await send('POST', '', manager, triggerBody(slug, { type: 'log', events: ['lead.*'] }));
    expect(created.status, await created.text()).toBe(201);
    const before = world.tip('main');
    const res = await send('PATCH', `/${slug}`, noTriggerRead, { events: ['handler.*'] });
    const body = await res.text();
    expect(res.status, body).toBe(403);
    expect(body).toContain('trigger.read');
    expect(world.tip('main')).toBe(before);
  });
});

describe('a runtime trigger (POST /triggers/runtime)', () => {
  test('a caller without project.gitops.read: a change_request source or a log source that can match a merge answers 403, nothing stored', async () => {
    const noRead = await personWithout(['project.gitops.read']);
    for (const source of [{ type: 'change_request' }, { type: 'log', events: ['change_request.merged'] }, { type: 'log', event: '*' }]) {
      const before = await runtimeRows();
      const res = await createRuntime(noRead, source);
      const body = await res.text();
      expect(res.status, `${JSON.stringify(source)} ${body}`).toBe(403);
      expect(body).toContain('gitops.read');
      expect(await runtimeRows()).toBe(before);
    }
  });

  test('a caller without project.trigger.read: a log source that can match handler.failed answers 403, nothing stored', async () => {
    const noTriggerRead = await personWithout(['project.trigger.read']);
    const before = await runtimeRows();
    const res = await createRuntime(noTriggerRead, { type: 'log', events: ['handler.failed'] });
    const body = await res.text();
    expect(res.status, body).toBe(403);
    expect(body).toContain('trigger.read');
    expect(await runtimeRows()).toBe(before);
  });

  test('a caller who holds the actions: 201 for each source, as today', async () => {
    for (const source of [{ type: 'change_request' }, { type: 'log', events: ['change_request.merged'] }, { type: 'log', events: ['handler.failed'] }]) {
      const res = await createRuntime(manager, source);
      expect(res.status, `${JSON.stringify(source)} ${await res.text()}`).toBe(201);
    }
  });
});

describe('a caller who holds the actions keeps today\'s behavior', () => {
  test('a merge trigger: each PATCH that changes delivery passes the capability check', async () => {
    const slug = nextSlug();
    const created = await send('POST', '', manager, triggerBody(slug, { type: 'change_request' }));
    expect(created.status, await created.text()).toBe(201);
    for (const patch of DELIVERY_PATCHES) {
      const res = await send('PATCH', `/${slug}`, manager, patch);
      const body = await res.text();
      // The target names an App this workspace does not have: the App check answers, after the capability check.
      if ('target' in patch) {
        expect(res.status, body).toBe(400);
        expect(body).toContain('merge-sink');
      } else expect(res.status, `${JSON.stringify(patch)} ${body}`).toBe(200);
    }
  });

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

describe('the delivery-safe fields of a capability trigger: PATCH and merge ask the same', () => {
  // A `log *` trigger hears both capability events.
  const slug = 'everything-watch';
  /** Without project.trigger.read: may read and merge requests. */
  let writerId = '';
  let writer = '';
  /** Without either read: may edit triggers, may not read a request. */
  let noReads = '';

  beforeAll(async () => {
    writerId = crypto.randomUUID();
    writer = await personWithoutAs(writerId, ['project.trigger.read']);
    noReads = await personWithout(['project.gitops.read', 'project.trigger.read']);
    const created = await send('POST', '', manager, triggerBody(slug, { type: 'log', events: ['*'] }));
    expect(created.status, await created.text()).toBe(201);
  });

  /** The trigger's entry in `kortix.yaml` on main, as a YAML document and the entry node. */
  function mainEntry(): { doc: ReturnType<typeof parseDocument>; entry: YAMLMap } {
    const doc = parseDocument(world.fileOnMain('kortix.yaml')!);
    const triggers = doc.get('triggers');
    if (!isSeq(triggers)) throw new Error('kortix.yaml on main has no trigger list');
    const entry = triggers.items.find((item) => isMap(item) && item.get('slug') === slug);
    if (!isMap(entry)) throw new Error(`kortix.yaml on main has no trigger ${slug}`);
    return { doc, entry: entry as YAMLMap };
  }
  const enabledOnMain = () => mainEntry().entry.get('enabled') !== false;
  const setEnabled = async (enabled: boolean) => {
    const res = await send('PATCH', `/${slug}`, manager, { enabled });
    expect(res.status, await res.text()).toBe(200);
    expect(enabledOnMain()).toBe(enabled);
  };

  /** Opens request `number` by the writer: main's kortix.yaml with `edit` applied to the trigger's entry. */
  async function requestEditing(number: number, edit: (entry: YAMLMap) => void): Promise<void> {
    const { doc, entry } = mainEntry();
    edit(entry);
    world.providerPush(`cr-${number}`, { 'kortix.yaml': doc.toString() });
    await db.insert(changeRequests).values({
      accountId: world.project.account_id,
      projectId: world.project.project_id,
      number,
      title: `Change ${number}`,
      baseRef: 'main',
      headRef: `cr-${number}`,
      status: 'open',
      createdBy: writerId,
    });
  }
  const merge = (number: number, token: string) => world.post(`/v1/projects/${world.project.project_id}/change-requests/${number}/merge`, token, {});

  test('PATCH without either read: rename, timezone, run caps and disable answer 200; turning it on answers 403 naming the read, nothing written', async () => {
    for (const [token, read] of [
      [writer, 'project.trigger.read'],
      [noReads, 'project.gitops.read'],
    ] as const) {
      await setEnabled(true);
      // `enabled: true` on a trigger that is on turns nothing on: a form that sends every field still saves.
      for (const patch of [
        { enabled: true },
        { name: 'Everything, renamed' },
        { timezone: 'Europe/Berlin' },
        { max_runs_per_hour: 5, max_runs_per_day: 20 },
        { enabled: false },
      ]) {
        const res = await send('PATCH', `/${slug}`, token, patch);
        expect(res.status, `${JSON.stringify(patch)} ${await res.text()}`).toBe(200);
      }
      expect(enabledOnMain()).toBe(false);
      const before = world.tip('main');
      const res = await send('PATCH', `/${slug}`, token, { enabled: true });
      const body = await res.text();
      expect(res.status, body).toBe(403);
      expect(body).toContain(read);
      expect(world.tip('main')).toBe(before);
      expect(enabledOnMain()).toBe(false);
    }
  });

  test('merge without project.trigger.read: a request that only disables the trigger merges', async () => {
    await setEnabled(true);
    await requestEditing(4, (entry) => entry.set('enabled', false));
    const res = await merge(4, writer);
    expect(res.status, await res.text()).toBe(200);
    expect((await world.row(4)).status).toBe('merged');
    expect(enabledOnMain()).toBe(false);
  });

  // kortix.yaml refuses a `timezone` on a log trigger (the validator: the log
  // drives it), so no merge can set one here; change-request-policy.test.ts
  // runs the timezone row of the gate.
  test('merge without project.trigger.read: a request that renames it and sets its run caps merges', async () => {
    await requestEditing(5, (entry) => {
      entry.set('name', 'Everything, renamed by a request');
      entry.set('max_runs_per_hour', 4);
      entry.set('max_runs_per_day', 12);
      entry.set('hard_run_caps', true);
    });
    const res = await merge(5, writer);
    expect(res.status, await res.text()).toBe(200);
    expect((await world.row(5)).status).toBe('merged');
    expect(world.fileOnMain('kortix.yaml')).toContain('Everything, renamed by a request');
  });

  test('merge without project.trigger.read: a request that turns the trigger on is refused naming the read; nothing merges', async () => {
    await setEnabled(false);
    await requestEditing(6, (entry) => entry.delete('enabled'));
    const before = world.tip('main');
    const res = await merge(6, writer);
    const body = await res.text();
    expect(res.status, body).toBe(403);
    expect(body).toContain('project.trigger.read');
    expect(world.tip('main')).toBe(before);
    expect((await world.row(6)).status).toBe('open');
    expect(enabledOnMain()).toBe(false);
  });
});
