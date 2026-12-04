/**
 * Every action on one change request reads it first, as GET does.
 *
 * Merge, revert, close, reopen, edit (PATCH) and request-changes resolve the
 * request through GET's read test (`readableCr`): `project.gitops.read`, then
 * the row (`projectReadView`). A caller who holds the action's permission but
 * may not read the request gets GET's 404, and nothing changes: no state, no
 * base branch move, no record, no message to the request's session.
 *
 * The caller is a person with a custom role: the Manager's actions without
 * `project.members.manage`, so it reads only the requests it opened and those
 * whose session it may open. The other requests come from a Manager's private
 * session. The same person acting on a request it opened still gets each
 * answer, and My Kortix still merges and closes its colleague's requests, as
 * its `kortix_change_requests` tool does through the CLI with its session
 * token.
 *
 * Reading a request is not the right to prompt its session. Request-changes
 * records the feedback for every caller who may read the request, and queues
 * it for the origin session only when the caller may prompt that session
 * (`mayPromptSessions`): a Manager reads a member's request, but the member's
 * private session stays the member's. A person who opens a request may name
 * only a session they may prompt as its origin. A session token is judged as
 * the token too (`sessionTokenMayMessage`): its note reaches only a session
 * the token may read, never another end user's backend session of the same
 * person, and its own request names only its own session.
 *
 * Real HTTP routes, real PostgreSQL, a real local git upstream, and session
 * tokens minted by the production mint.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { accountMembers, changeRequests, projectSessions, sessionLifecycleCommands } from '@kortix/db';
import { and, eq, like, sql } from 'drizzle-orm';
import { app } from '../index';
import { clearAuthorizeCaches } from '../iam/authorize';
import { db } from '../shared/db';
import { createAutomergeWorld, type AutomergeWorld, type MintedSession } from './helpers/automerge-world';
import { insertIntoView } from './helpers/compat-views';

let world: AutomergeWorld;
/** Holds every Manager action but `project.members.manage`. */
const WRITER = crypto.randomUUID();
const writerRole = crypto.randomUUID();
let writer = '';
let manager = '';
/** A Manager's private session: the origin of the requests WRITER may not read. */
let managerSession: MintedSession;

const base = () => `/v1/projects/${world.project.project_id}/change-requests`;

const send = (method: 'GET' | 'POST' | 'PATCH', path: string, token: string, body?: Record<string, unknown>) =>
  app.request(`${base()}${path ? `/${path}` : ''}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });

/**
 * A request on its own branch `cr-<number>`, which adds one file. `foreign`:
 * opened by the Manager's private session, which WRITER may not read; `own`:
 * opened by WRITER.
 */
async function request(number: number, who: 'foreign' | 'own', status: 'open' | 'closed' = 'open'): Promise<void> {
  world.providerPush(`cr-${number}`, { [`notes/cr-${number}.md`]: `change ${number}\n` });
  const by = who === 'own' ? WRITER : world.MANAGER;
  await db.insert(changeRequests).values({
    accountId: world.project.account_id,
    projectId: world.project.project_id,
    number,
    title: `Change ${number}`,
    baseRef: 'main',
    headRef: `cr-${number}`,
    status,
    createdBy: by,
    originSessionId: who === 'own' ? null : managerSession.sessionId,
    ...(status === 'closed' ? { closedAt: new Date(), closedBy: by } : {}),
  });
}

/** GET hides the request from WRITER (404) and shows it to the Manager (200). */
async function expectHiddenFromWriter(number: number): Promise<{ status: number; body: unknown }> {
  const shown = await send('GET', `${number}`, manager);
  expect(shown.status, await shown.clone().text()).toBe(200);
  const hidden = await send('GET', `${number}`, writer);
  const body = await hidden.json();
  expect(hidden.status, JSON.stringify(body)).toBe(404);
  return { status: hidden.status, body };
}

/** The action answered WRITER exactly what GET answers WRITER for this request. */
async function expectAnswerOfGet(res: Response, number: number): Promise<void> {
  const get = await expectHiddenFromWriter(number);
  const body = await res.json();
  expect(res.status, JSON.stringify(body)).toBe(get.status);
  expect(body).toEqual(get.body);
}

/** The request-changes messages queued for `sessionId` on request `crId`. */
const queuedFor = (sessionId: string, crId: string) =>
  db
    .select({ commandId: sessionLifecycleCommands.commandId })
    .from(sessionLifecycleCommands)
    .where(and(
      eq(sessionLifecycleCommands.sessionId, sessionId),
      like(sessionLifecycleCommands.idempotencyKey, `change-request:${crId}:%`),
    ));

beforeAll(async () => {
  world = await createAutomergeWorld('cr-action-read');
  const accountId = world.project.account_id;
  const projectId = world.project.project_id;
  await db.execute(sql`
    insert into auth.users (id, email, instance_id, aud, role)
    values (${WRITER}::uuid, ${`action-read-${WRITER.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`);
  await insertIntoView(db, accountMembers, [{ userId: WRITER, accountId, accountRole: 'member', isSuperAdmin: false }]);
  await db.execute(sql`
    insert into kortix.roles (role_id, account_id, key, name, scope_type, is_system)
    values (${writerRole}, ${accountId}, ${`writer-${writerRole.slice(0, 8)}`}, 'Manager without members.manage', 'project', false)`);
  await db.execute(sql`
    insert into kortix.role_permissions (role_id, action)
    select ${writerRole}::uuid, rp.action from kortix.role_permissions rp
      join kortix.roles r on r.role_id = rp.role_id
     where r.account_id is null and r.key = 'manager' and rp.action <> 'project.members.manage'`);
  await db.execute(sql`
    insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id)
    values (${accountId}, 'user', ${WRITER}, ${writerRole}, 'project', ${projectId})`);
  clearAuthorizeCaches();
  writer = await world.personToken(WRITER);
  manager = await world.personToken(world.MANAGER);
  managerSession = await world.session('builder', world.MANAGER);
});

afterAll(async () => {
  await db.execute(sql`delete from kortix.role_assignments where role_id = ${writerRole}::uuid`);
  await db.execute(sql`delete from kortix.role_permissions where role_id = ${writerRole}::uuid`);
  await db.execute(sql`delete from kortix.roles where role_id = ${writerRole}::uuid`);
  await world.remove();
  await db.execute(sql`delete from auth.users where id = ${WRITER}::uuid`);
});

describe("a caller with the permission who may not read the request gets GET's 404, and nothing changes", () => {
  test('merge: the request stays open and the base branch does not move', async () => {
    await request(1, 'foreign');
    const tip = world.tip('main');
    const res = await send('POST', '1/merge', writer, {});
    await expectAnswerOfGet(res, 1);
    const row = await world.row(1);
    expect(row.status).toBe('open');
    expect(row.mergeCommitSha).toBeNull();
    expect(world.tip('main')).toBe(tip);
  });

  test('revert: the merge stays, with no revert record', async () => {
    await request(2, 'foreign');
    const merged = await send('POST', '2/merge', manager, {});
    expect(merged.status, await merged.text()).toBe(200);
    const tip = world.tip('main');
    const res = await send('POST', '2/revert', writer, {});
    await expectAnswerOfGet(res, 2);
    const row = await world.row(2);
    expect(row.status).toBe('merged');
    expect(row.revertCommitSha).toBeNull();
    expect(row.revertPendingCommitSha).toBeNull();
    expect(row.revertedAt).toBeNull();
    expect(world.tip('main')).toBe(tip);
    expect(world.fileOnMain('notes/cr-2.md')).toBe('change 2\n');
  });

  test('close: the request stays open', async () => {
    await request(3, 'foreign');
    const res = await send('POST', '3/close', writer);
    await expectAnswerOfGet(res, 3);
    const row = await world.row(3);
    expect(row.status).toBe('open');
    expect(row.closedAt).toBeNull();
  });

  test('reopen: the request stays closed', async () => {
    await request(4, 'foreign', 'closed');
    const res = await send('POST', '4/reopen', writer);
    await expectAnswerOfGet(res, 4);
    expect((await world.row(4)).status).toBe('closed');
  });

  test('edit (PATCH): the title stays', async () => {
    await request(5, 'foreign');
    const res = await send('PATCH', '5', writer, { title: 'Renamed by a caller who may not read it' });
    await expectAnswerOfGet(res, 5);
    expect((await world.row(5)).title).toBe('Change 5');
  });

  test("request-changes: no feedback is recorded and no message goes to the request's session", async () => {
    await request(6, 'foreign');
    const res = await send('POST', '6/request-changes', writer, { feedback: 'Please rename the file.' });
    await expectAnswerOfGet(res, 6);
    expect((await world.row(6)).metadata ?? {}).not.toHaveProperty('requested_changes');
    // request-changes queues its message under `change-request:<id>:<at>`. The
    // session holds other messages: the merge notice of request 2 (`cr-merged:`).
    const asked = await db
      .select({ commandId: sessionLifecycleCommands.commandId })
      .from(sessionLifecycleCommands)
      .where(and(
        eq(sessionLifecycleCommands.sessionId, managerSession.sessionId),
        like(sessionLifecycleCommands.idempotencyKey, 'change-request:%'),
      ));
    expect(asked).toEqual([]);
  });
});

describe('a caller who may read the request', () => {
  test('the same caller, on requests it opened, gets each answer: merge, revert, close, reopen, edit, request-changes', async () => {
    await request(11, 'own');
    const merged = await send('POST', '11/merge', writer, {});
    expect(merged.status, await merged.clone().text()).toBe(200);
    expect((await world.row(11)).status).toBe('merged');

    const reverted = await send('POST', '11/revert', writer, {});
    const revertBody = (await reverted.json()) as { revert?: { commit_sha: string } };
    expect(reverted.status, JSON.stringify(revertBody)).toBe(200);
    expect((await world.row(11)).revertCommitSha).toBe(revertBody.revert!.commit_sha);
    expect(world.fileOnMain('notes/cr-11.md')).toBeNull();

    await request(12, 'own');
    const closed = await send('POST', '12/close', writer);
    expect(closed.status, await closed.clone().text()).toBe(200);
    expect((await world.row(12)).status).toBe('closed');

    const reopened = await send('POST', '12/reopen', writer);
    expect(reopened.status, await reopened.clone().text()).toBe(200);
    expect((await world.row(12)).status).toBe('open');

    const edited = await send('PATCH', '12', writer, { title: 'Renamed by its author' });
    expect(edited.status, await edited.clone().text()).toBe(200);
    expect((await world.row(12)).title).toBe('Renamed by its author');

    const asked = await send('POST', '12/request-changes', writer, { feedback: 'Please rename the file.' });
    const askedBody = (await asked.json()) as { delivering?: boolean };
    expect(asked.status, JSON.stringify(askedBody)).toBe(200);
    expect(askedBody.delivering).toBe(false);
    expect((await world.row(12)).metadata).toMatchObject({ requested_changes: [expect.objectContaining({ text: 'Please rename the file.', by: WRITER })] });
  });

  test("My Kortix merges and closes its colleague's requests, with its own session token", async () => {
    const mine = await world.session('mykortix', world.MANAGER);
    // The production mint: grant `all`, no service account, bound to its session.
    expect(mine.credential.kind).toBe('pat');
    const colleagues = [await world.session('builder', world.MANAGER), await world.session('builder', world.MANAGER)];
    const numbers: number[] = [];
    for (const [i, colleague] of colleagues.entries()) {
      // My Kortix started it, for its person.
      await db.update(projectSessions).set({ parentSessionId: mine.sessionId }).where(eq(projectSessions.sessionId, colleague.sessionId));
      await world.pushBranch(colleague.branch, { [`notes/colleague-${i}.md`]: `colleague ${i}\n` });
      // The colleague opens the request, as it does in production.
      const opened = await world.post(`${base()}`, colleague.secret, { title: `Colleague change ${i}`, head_ref: colleague.branch });
      const body = (await opened.json()) as { number: number; origin_session_id: string | null; status: string };
      expect(opened.status, JSON.stringify(body)).toBe(201);
      expect(body.origin_session_id).toBe(colleague.sessionId);
      expect(body.status).toBe('open');
      numbers.push(body.number);
    }
    const [toMerge, toClose] = numbers as [number, number];

    // `kortix cr show` reads each one first.
    for (const number of numbers) {
      const shown = await send('GET', `${number}`, mine.secret);
      expect(shown.status, await shown.clone().text()).toBe(200);
    }
    const merged = await send('POST', `${toMerge}/merge`, mine.secret, {});
    expect(merged.status, await merged.clone().text()).toBe(200);
    const mergedRow = await world.row(toMerge);
    expect(mergedRow.status).toBe('merged');
    expect(mergedRow.mergedBy).toBe(world.MANAGER);
    expect(world.fileOnMain('notes/colleague-0.md')).toBe('colleague 0\n');

    const closed = await send('POST', `${toClose}/close`, mine.secret);
    expect(closed.status, await closed.clone().text()).toBe(200);
    expect((await world.row(toClose)).status).toBe('closed');
  });
});

describe('the origin session gets a message only from a caller who may prompt it', () => {
  /** WRITER's private session: the Manager reads its requests but may not prompt it. */
  let writerSession: MintedSession;
  beforeAll(async () => {
    writerSession = await world.session('builder', WRITER);
  });

  /** A request WRITER's private session opened, on its own branch `cr-<number>`. */
  async function requestOfWriterSession(number: number): Promise<string> {
    world.providerPush(`cr-${number}`, { [`notes/cr-${number}.md`]: `change ${number}\n` });
    const [row] = await db.insert(changeRequests).values({
      accountId: world.project.account_id,
      projectId: world.project.project_id,
      number,
      title: `Change ${number}`,
      baseRef: 'main',
      headRef: `cr-${number}`,
      createdBy: WRITER,
      originSessionId: writerSession.sessionId,
    }).returning({ crId: changeRequests.crId });
    return row!.crId;
  }

  test("request-changes by a Manager on a request from a member's private session: 200, the feedback is recorded, nothing is queued for the session", async () => {
    const crId = await requestOfWriterSession(21);
    const res = await send('POST', '21/request-changes', manager, { feedback: 'Please split the file.' });
    const body = (await res.json()) as { delivering?: boolean };
    expect(res.status, JSON.stringify(body)).toBe(200);
    expect(body.delivering).toBe(false);
    expect((await world.row(21)).metadata).toMatchObject({
      requested_changes: [expect.objectContaining({ text: 'Please split the file.', by: world.MANAGER })],
    });
    expect(await queuedFor(writerSession.sessionId, crId)).toEqual([]);
  });

  test("request-changes by the session's own person: the feedback is recorded and queued for the session", async () => {
    const crId = await requestOfWriterSession(22);
    const res = await send('POST', '22/request-changes', writer, { feedback: 'Please split the file.' });
    const body = (await res.json()) as { delivering?: boolean };
    expect(res.status, JSON.stringify(body)).toBe(200);
    expect(body.delivering).toBe(true);
    expect((await world.row(22)).metadata).toMatchObject({
      requested_changes: [expect.objectContaining({ text: 'Please split the file.', by: WRITER })],
    });
    // Queued before the answer: `delivering` is true only for a queued message.
    expect(await queuedFor(writerSession.sessionId, crId)).toHaveLength(1);
  });

  test("a person who opens a request naming another member's private session: 403 CR_SESSION_CANNOT_PROMPT, and no request is written", async () => {
    world.providerPush('cr-23', { 'notes/cr-23.md': 'change 23\n' });
    const res = await world.post(base(), manager, { title: 'Aimed at a colleague', head_ref: 'cr-23', session_id: writerSession.sessionId });
    const body = (await res.json()) as { code?: string; error?: string };
    expect(res.status, JSON.stringify(body)).toBe(403);
    expect(body.code).toBe('CR_SESSION_CANNOT_PROMPT');
    const written = await db
      .select({ crId: changeRequests.crId })
      .from(changeRequests)
      .where(and(eq(changeRequests.projectId, world.project.project_id), eq(changeRequests.headRef, 'cr-23')));
    expect(written).toEqual([]);
  });

  test('a person who opens a request naming their own session: 201, with that session as the origin', async () => {
    world.providerPush('cr-24', { 'notes/cr-24.md': 'change 24\n' });
    const res = await world.post(base(), manager, { title: 'From my session', head_ref: 'cr-24', session_id: managerSession.sessionId });
    const body = (await res.json()) as { origin_session_id?: string | null; status?: string };
    expect(res.status, JSON.stringify(body)).toBe(201);
    expect(body.origin_session_id).toBe(managerSession.sessionId);
    expect(body.status).toBe('open');
  });
});

describe("a session token's note reaches only a session the token may read", () => {
  /** A My Kortix session of the Manager: a session token with every grant, bound to its own session. */
  let token: MintedSession;
  beforeAll(async () => {
    token = await world.session('mykortix', world.MANAGER);
  });

  /**
   * Another session of the same person that serves another end user
   * (`origin = 'backend'`): its person may prompt it, but a token bound to
   * another session may not read it.
   */
  async function backendSibling(): Promise<MintedSession> {
    const sibling = await world.session('builder', world.MANAGER);
    await db.update(projectSessions).set({ origin: 'backend' }).where(eq(projectSessions.sessionId, sibling.sessionId));
    return sibling;
  }

  /** `session` opens a request from its own branch with its own token, as in production. */
  async function openedBy(session: MintedSession, label: string): Promise<{ number: number; crId: string }> {
    await world.pushBranch(session.branch, { [`notes/${label}.md`]: `${label}\n` });
    const res = await world.post(base(), session.secret, { title: `Change ${label}`, head_ref: session.branch });
    const body = (await res.json()) as { number: number; origin_session_id: string | null };
    expect(res.status, JSON.stringify(body)).toBe(201);
    expect(body.origin_session_id).toBe(session.sessionId);
    return { number: body.number, crId: (await world.row(body.number)).crId };
  }

  test("request-changes from a session token on a request its backend sibling opened: 200, the note is recorded, nothing is queued for the sibling", async () => {
    const sibling = await backendSibling();
    const { number, crId } = await openedBy(sibling, 'sibling-31');
    const read = await app.request(`/v1/projects/${world.project.project_id}/sessions/${sibling.sessionId}`, {
      headers: { Authorization: `Bearer ${token.secret}` },
    });
    expect(read.status, await read.text()).toBe(404);
    const res = await send('POST', `${number}/request-changes`, token.secret, { feedback: 'Please split the file.' });
    const body = (await res.json()) as { delivering?: boolean };
    expect(res.status, JSON.stringify(body)).toBe(200);
    expect(body.delivering).toBe(false);
    expect((await world.row(number)).metadata).toMatchObject({
      requested_changes: [expect.objectContaining({ text: 'Please split the file.', by: world.MANAGER })],
    });
    expect(await queuedFor(sibling.sessionId, crId)).toEqual([]);
  });

  test("request-changes from a session token on its own session's request: queued for its session", async () => {
    const { number, crId } = await openedBy(token, 'own-32');
    const res = await send('POST', `${number}/request-changes`, token.secret, { feedback: 'Please split the file.' });
    const body = (await res.json()) as { delivering?: boolean };
    expect(res.status, JSON.stringify(body)).toBe(200);
    expect(body.delivering).toBe(true);
    expect(await queuedFor(token.sessionId, crId)).toHaveLength(1);
  });

  test("request-changes from the person on the backend sibling's request: queued, since the person may prompt it", async () => {
    const sibling = await backendSibling();
    const { number, crId } = await openedBy(sibling, 'sibling-33');
    const res = await send('POST', `${number}/request-changes`, manager, { feedback: 'Please split the file.' });
    const body = (await res.json()) as { delivering?: boolean };
    expect(res.status, JSON.stringify(body)).toBe(200);
    expect(body.delivering).toBe(true);
    expect(await queuedFor(sibling.sessionId, crId)).toHaveLength(1);
  });

  test('a session token that names the backend sibling at create: 400 CR_SESSION_ID_MISMATCH, and no request is written', async () => {
    const sibling = await backendSibling();
    world.providerPush('cr-34', { 'notes/cr-34.md': 'change 34\n' });
    const res = await world.post(base(), token.secret, { title: 'Aimed at a sibling', head_ref: 'cr-34', session_id: sibling.sessionId });
    const body = (await res.json()) as { code?: string };
    expect(res.status, JSON.stringify(body)).toBe(400);
    expect(body.code).toBe('CR_SESSION_ID_MISMATCH');
    const written = await db
      .select({ crId: changeRequests.crId })
      .from(changeRequests)
      .where(and(eq(changeRequests.projectId, world.project.project_id), eq(changeRequests.headRef, 'cr-34')));
    expect(written).toEqual([]);
  });
});
