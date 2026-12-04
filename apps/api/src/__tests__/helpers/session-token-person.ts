/**
 * One person and their sessions on the auto-merge world, for the suites on
 * what a session token reads and whom a merge notice reaches.
 *
 * PERSON holds every Manager action but `project.members.manage`, so they read
 * only their own work and the sessions they may open, never the whole
 * project. `token` is a My Kortix session of PERSON (grant `all`), minted by
 * the production mint: the session token under test.
 */
import { accountMembers, changeRequests, projectSessions, sessionLifecycleCommands } from '@kortix/db';
import { expect } from 'bun:test';
import { and, eq, sql } from 'drizzle-orm';
import { app } from '../../index';
import { clearAuthorizeCaches } from '../../iam/authorize';
import { db } from '../../shared/db';
import { createAutomergeWorld, type AutomergeWorld, type MintedSession } from './automerge-world';
import { insertIntoView } from './compat-views';

export interface PersonWorld {
  world: AutomergeWorld;
  PERSON: string;
  /** PERSON's personal token: unbound, as the person's own browser or CLI. */
  person: string;
  /** The Manager's personal token: the project-wide reader. */
  manager: string;
  /** A My Kortix session of PERSON. */
  token: MintedSession;
  base(): string;
  send(method: 'GET' | 'POST' | 'PATCH', path: string, secret: string, body?: Record<string, unknown>): Promise<Response>;
  /** The request numbers the list answers `secret`. */
  listed(secret: string): Promise<number[]>;
  /** A request number no request of the project holds yet, for a row written directly. */
  nextNumber(): Promise<number>;
  /** Another session of PERSON that serves another end user (`origin = 'backend'`): `token` may not read it. */
  backendSibling(): Promise<MintedSession>;
  /** `session` opens a request from its own branch (cut from `from`) with its own token, as in production. */
  openedBy(session: MintedSession, label: string, from?: string): Promise<{ number: number; crId: string }>;
  /** The merge notices of request `crId` queued for `sessionId` (a batched notice row lists its keys). */
  mergeNoticesFor(sessionId: string, crId: string): Promise<number>;
  /** The same, awaited (up to 5 s) until one is there. */
  awaitNotice(sessionId: string, crId: string): Promise<number>;
  remove(): Promise<void>;
}

export async function createPersonWorld(label: string): Promise<PersonWorld> {
  const world = await createAutomergeWorld(label);
  const accountId = world.project.account_id;
  const projectId = world.project.project_id;
  const PERSON = crypto.randomUUID();
  const personRole = crypto.randomUUID();
  await db.execute(sql`
    insert into auth.users (id, email, instance_id, aud, role)
    values (${PERSON}::uuid, ${`${label}-${PERSON.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`);
  await insertIntoView(db, accountMembers, [{ userId: PERSON, accountId, accountRole: 'member', isSuperAdmin: false }]);
  await db.execute(sql`
    insert into kortix.roles (role_id, account_id, key, name, scope_type, is_system)
    values (${personRole}, ${accountId}, ${`person-${personRole.slice(0, 8)}`}, 'Manager without members.manage', 'project', false)`);
  await db.execute(sql`
    insert into kortix.role_permissions (role_id, action)
    select ${personRole}::uuid, rp.action from kortix.role_permissions rp
      join kortix.roles r on r.role_id = rp.role_id
     where r.account_id is null and r.key = 'manager' and rp.action <> 'project.members.manage'`);
  await db.execute(sql`
    insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id)
    values (${accountId}, 'user', ${PERSON}, ${personRole}, 'project', ${projectId})`);
  clearAuthorizeCaches();

  const base = () => `/v1/projects/${projectId}/change-requests`;
  const send: PersonWorld['send'] = async (method, path, secret, body) =>
    app.request(`${base()}${path ? `/${path}` : ''}`, {
      method,
      headers: { Authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  const mergeNoticesFor: PersonWorld['mergeNoticesFor'] = async (sessionId, crId) => {
    const key = `cr-merged:${crId}`;
    const rows = await db
      .select({ id: sessionLifecycleCommands.commandId })
      .from(sessionLifecycleCommands)
      .where(and(
        eq(sessionLifecycleCommands.sessionId, sessionId),
        sql`(${sessionLifecycleCommands.idempotencyKey} = ${key} or coalesce(${sessionLifecycleCommands.payload} -> 'noticeKeys', '[]'::jsonb) ? ${key})`,
      ));
    return rows.length;
  };

  return {
    world,
    PERSON,
    person: await world.personToken(PERSON),
    manager: await world.personToken(world.MANAGER),
    token: await world.session('mykortix', PERSON),
    base,
    send,
    async listed(secret) {
      const res = await app.request(`${base()}?limit=100`, { headers: { Authorization: `Bearer ${secret}` } });
      const body = (await res.json()) as { change_requests: { number: number }[] };
      expect(res.status, JSON.stringify(body)).toBe(200);
      return body.change_requests.map((cr) => cr.number);
    },
    async nextNumber() {
      const [row] = await db
        .select({ max: sql<number>`coalesce(max(${changeRequests.number}), 0)::int` })
        .from(changeRequests)
        .where(eq(changeRequests.projectId, projectId));
      return row!.max + 1;
    },
    async backendSibling() {
      const sibling = await world.session('builder', PERSON);
      await db.update(projectSessions).set({ origin: 'backend' }).where(eq(projectSessions.sessionId, sibling.sessionId));
      return sibling;
    },
    async openedBy(session, label, from) {
      await world.pushBranch(session.branch, { [`notes/${label}.md`]: `${label}\n` }, from);
      const res = await world.post(base(), session.secret, { title: `Change ${label}`, head_ref: session.branch });
      const body = (await res.json()) as { number: number; origin_session_id: string | null };
      expect(res.status, JSON.stringify(body)).toBe(201);
      expect(body.origin_session_id).toBe(session.sessionId);
      return { number: body.number, crId: (await world.row(body.number)).crId };
    },
    mergeNoticesFor,
    async awaitNotice(sessionId, crId) {
      const deadline = Date.now() + 5_000;
      while ((await mergeNoticesFor(sessionId, crId)) === 0 && Date.now() < deadline) await Bun.sleep(50);
      return mergeNoticesFor(sessionId, crId);
    },
    async remove() {
      await db.delete(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.projectId, projectId));
      await db.execute(sql`delete from kortix.role_assignments where role_id = ${personRole}::uuid`);
      await db.execute(sql`delete from kortix.role_permissions where role_id = ${personRole}::uuid`);
      await db.execute(sql`delete from kortix.roles where role_id = ${personRole}::uuid`);
      await world.remove();
      await db.execute(sql`delete from auth.users where id = ${PERSON}::uuid`);
    },
  };
}
