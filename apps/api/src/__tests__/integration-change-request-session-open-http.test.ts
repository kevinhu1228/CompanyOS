/**
 * One open change request per session (project flag `change_request_lifecycle`,
 * Config Volume P1.5). A session that opens a request from its own branch,
 * while it has an open request from that branch into the same base, updates
 * that request: `200`, `updated: true`, the same id, the new title, and the
 * description only when one is given. No row is written. Two opens at the same
 * moment write one row; a create never waits for another create's lock (it
 * answers 429 `CR_OPEN_BUSY`). A session with several open requests from before
 * updates the newest. A refused open leaves the open request as it was. A
 * person's request that names the session is never the one a session's open
 * updates. The idle clock of the 7-day expiry moves on the session's update
 * and a person's edit, not on a read that refreshes the tips. The create's
 * audit row names the request and says whether it updated one. Auto-merge
 * runs on the updated request as it runs on a created one. The flag off and a
 * person's create are the REST flow CR-21.
 *
 * Real HTTP route, real PostgreSQL and a real local git upstream.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { auditEvents, changeRequests, projects } from '@kortix/db';
import { and, asc, eq, sql } from 'drizzle-orm';
import { app } from '../index';
import { sessionOpenLockKey } from '../projects/change-request-lifecycle';
import { flushAuditEvents } from '../shared/audit';
import { db } from '../shared/db';
import { createAutomergeWorld, MANIFEST, type AutomergeWorld } from './helpers/automerge-world';

let world: AutomergeWorld;
const crs = () => `/v1/projects/${world.project.project_id}/change-requests`;
const INVALID = MANIFEST.replace('  reviewer:\n', '  reviewer:\n    model: 42\n');

type Answer = { status: number; body: Record<string, unknown>; retryAfter: string | null };

/** Sets `experimental.change_request_lifecycle` and keeps every other flag (`world.setFlag` replaces `experimental`). */
async function setLifecycle(on: boolean): Promise<void> {
  await db
    .update(projects)
    .set({
      metadata: sql`jsonb_set(coalesce(${projects.metadata}, '{}'::jsonb), '{experimental}',
        coalesce(${projects.metadata} -> 'experimental', '{}'::jsonb) || ${JSON.stringify({ change_request_lifecycle: on })}::jsonb)`,
    })
    .where(eq(projects.projectId, world.project.project_id));
}

async function open(token: string, branch: string, body: { title: string; description?: string }): Promise<Answer> {
  const res = await world.post(crs(), token, { head_ref: branch, ...body });
  return { status: res.status, body: (await res.json()) as Record<string, unknown>, retryAfter: res.headers.get('retry-after') };
}

/** Every request the session opened, oldest first. */
async function requestsOf(sessionId: string) {
  return db
    .select()
    .from(changeRequests)
    .where(and(eq(changeRequests.projectId, world.project.project_id), eq(changeRequests.originSessionId, sessionId)))
    .orderBy(asc(changeRequests.number));
}

beforeAll(async () => {
  world = await createAutomergeWorld('cr-session-open');
  await setLifecycle(true);
});

afterAll(async () => {
  await world.remove();
});

test('a session opens again from its branch: 200, updated, the same request with the new title and head; no second row', async () => {
  const session = await world.session('reviewer', world.MANAGER);
  await world.pushBranch(session.branch, { 'notes.md': 'one\n' });
  const first = await open(session.secret, session.branch, { title: 'First title', description: 'Why: one' });
  expect(first.status, JSON.stringify(first.body)).toBe(201);
  expect(first.body.updated).toBeUndefined();

  const tip = await world.pushBranch(session.branch, { 'notes.md': 'two\n' }, session.branch);
  const second = await open(session.secret, session.branch, { title: 'Second title' });
  expect(second.status, JSON.stringify(second.body)).toBe(200);
  expect(second.body).toMatchObject({
    updated: true,
    cr_id: first.body.cr_id,
    number: first.body.number,
    status: 'open',
    title: 'Second title',
    // No description in the body: the request keeps its own.
    description: 'Why: one',
    head_commit_sha: tip,
  });

  const third = await open(session.secret, session.branch, { title: 'Third title', description: 'Why: three' });
  expect(third.status, JSON.stringify(third.body)).toBe(200);
  expect(third.body).toMatchObject({ updated: true, cr_id: first.body.cr_id, title: 'Third title', description: 'Why: three' });

  const rows = await requestsOf(session.sessionId);
  expect(rows.map((row) => [row.crId, row.status, row.title])).toEqual([[String(first.body.cr_id), 'open', 'Third title']]);
});

test('two opens from one session at the same moment write one row: one 201, the other 200 for it or 429', async () => {
  const session = await world.session('reviewer', world.MANAGER);
  await world.pushBranch(session.branch, { 'race.md': 'race\n' });
  const answers = await Promise.all([
    open(session.secret, session.branch, { title: 'Race A' }),
    open(session.secret, session.branch, { title: 'Race B' }),
  ]);
  const created = answers.find((answer) => answer.status === 201);
  const other = answers.find((answer) => answer !== created);
  expect(created, JSON.stringify(answers.map((a) => [a.status, a.body]))).toBeDefined();
  // The second create either ran after the first (it updated that request) or overlapped it (its lock was held).
  if (other!.status === 200) expect(other!.body).toMatchObject({ updated: true, cr_id: created!.body.cr_id });
  else expect(other).toMatchObject({ status: 429, body: { code: 'CR_OPEN_BUSY' }, retryAfter: '1' });
  const rows = await requestsOf(session.sessionId);
  expect(rows.map((row) => [row.crId, row.status])).toEqual([[String(created!.body.cr_id), 'open']]);
});

test('a create while another create of the session holds its lock answers 429 at once and writes nothing', async () => {
  const session = await world.session('reviewer', world.MANAGER);
  await world.pushBranch(session.branch, { 'busy.md': 'busy\n' });
  let answer: Answer | 'waited' | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${sessionOpenLockKey(world.project.project_id, session.sessionId)}, 0))`);
    // A create that waits for the lock would wait for this transaction, which waits for the create.
    const waited = new Promise<'waited'>((resolve) => {
      timer = setTimeout(() => resolve('waited'), 5_000);
    });
    answer = await Promise.race([open(session.secret, session.branch, { title: 'Busy' }), waited]);
    clearTimeout(timer);
  });
  expect(answer).toMatchObject({ status: 429, body: { code: 'CR_OPEN_BUSY' }, retryAfter: '1' });
  expect(await requestsOf(session.sessionId)).toHaveLength(0);
  // The lock is free again: the create goes through.
  expect((await open(session.secret, session.branch, { title: 'Free' })).status).toBe(201);
}, 15_000);

test('a session with several open requests from before updates the newest; the older keeps its title', async () => {
  const session = await world.session('reviewer', world.MANAGER);
  await world.pushBranch(session.branch, { 'pile.md': 'pile\n' });
  // With the flag off, each open writes a row (as on the base branch).
  await setLifecycle(false);
  try {
    expect((await open(session.secret, session.branch, { title: 'Older' })).status).toBe(201);
    expect((await open(session.secret, session.branch, { title: 'Newer' })).status).toBe(201);
  } finally {
    await setLifecycle(true);
  }
  const [older, newer] = await requestsOf(session.sessionId);
  const again = await open(session.secret, session.branch, { title: 'Updated' });
  expect(again.status, JSON.stringify(again.body)).toBe(200);
  expect(again.body).toMatchObject({ updated: true, cr_id: newer!.crId, title: 'Updated' });
  const rows = await requestsOf(session.sessionId);
  expect(rows.map((row) => [row.crId, row.title, row.status])).toEqual([
    [older!.crId, 'Older', 'open'],
    [newer!.crId, 'Updated', 'open'],
  ]);
});

test('a refused open leaves the open request as it was', async () => {
  const session = await world.session('reviewer', world.MANAGER);
  const head = await world.pushBranch(session.branch, { 'valid.md': 'valid\n' });
  const first = await open(session.secret, session.branch, { title: 'Valid', description: 'Why: valid' });
  expect(first.status, JSON.stringify(first.body)).toBe(201);
  const [before] = await requestsOf(session.sessionId);

  await world.pushBranch(session.branch, { 'kortix.yaml': INVALID }, session.branch);
  const refused = await open(session.secret, session.branch, { title: 'Broken', description: 'Why: broken' });
  expect(refused.status, JSON.stringify(refused.body)).toBe(422);
  expect(refused.body.code).toBe('MANIFEST_INVALID');

  const rows = await requestsOf(session.sessionId);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ crId: before!.crId, title: 'Valid', description: 'Why: valid', headCommitSha: head, status: 'open' });
  expect(rows[0]!.updatedAt.getTime()).toBe(before!.updatedAt.getTime());
});

test("a person's request that names the session is not the session's: the session's open writes its own request and then updates only that one", async () => {
  const session = await world.session('reviewer', world.MANAGER);
  await world.pushBranch(session.branch, { 'named.md': 'named\n' });
  const person = await world.personToken(world.MANAGER);
  const res = await world.post(crs(), person, {
    head_ref: session.branch,
    session_id: session.sessionId,
    title: 'Person names the session',
    description: 'Why: person',
  });
  const named = (await res.json()) as Record<string, unknown>;
  expect(res.status, JSON.stringify(named)).toBe(201);
  expect(named.origin_session_id).toBe(session.sessionId);

  const own = await open(session.secret, session.branch, { title: 'Session, first' });
  expect(own.status, JSON.stringify(own.body)).toBe(201);
  expect(own.body.cr_id).not.toBe(named.cr_id);
  const again = await open(session.secret, session.branch, { title: 'Session, second' });
  expect(again.status, JSON.stringify(again.body)).toBe(200);
  expect(again.body).toMatchObject({ updated: true, cr_id: own.body.cr_id, title: 'Session, second', metadata: {} });

  const rows = await requestsOf(session.sessionId);
  expect(rows.map((row) => [row.crId, row.title, row.description, row.status])).toEqual([
    [String(named.cr_id), 'Person names the session', 'Why: person', 'open'],
    [String(own.body.cr_id), 'Session, second', '', 'open'],
  ]);
  // Only the session's own create marks the row as the session's.
  expect(rows.map((row) => row.metadata?.opened_by_session ?? null)).toEqual([null, session.sessionId]);
});

test("the idle clock moves on the session's update and on a person's edit, never on a read that refreshes the tips", async () => {
  const session = await world.session('reviewer', world.MANAGER);
  await world.pushBranch(session.branch, { 'clock.md': 'one\n' });
  const first = await open(session.secret, session.branch, { title: 'Clock' });
  expect(first.status, JSON.stringify(first.body)).toBe(201);
  const crId = String(first.body.cr_id);
  const rowOf = async () => (await db.select().from(changeRequests).where(eq(changeRequests.crId, crId)))[0]!;
  const lastActivity = (row: typeof changeRequests.$inferSelect) => row.metadata?.last_activity_at ?? null;
  const created = await rowOf();
  // The creation is the first activity: no mark yet.
  expect(lastActivity(created)).toBeNull();

  // The branch moves. A read refreshes the stored tips and updated_at, not the clock.
  const person = await world.personToken(world.MANAGER);
  const tip = await world.pushBranch(session.branch, { 'clock.md': 'two\n' }, session.branch);
  await world.get(`${crs()}/${crId}`, person);
  const read = await rowOf();
  expect(read.headCommitSha).toBe(tip);
  expect(read.updatedAt.getTime()).toBeGreaterThan(created.updatedAt.getTime());
  expect(lastActivity(read)).toBeNull();

  // A person's edit is activity.
  const editedAt = Date.now();
  const edit = await app.request(`${crs()}/${crId}`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${person}`, 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Clock, edited' }),
  });
  expect(edit.status).toBe(200);
  const edited = lastActivity(await rowOf());
  expect(typeof edited).toBe('string');
  expect(Date.parse(String(edited))).toBeGreaterThanOrEqual(editedAt);

  // The session's update in place is activity.
  const again = await open(session.secret, session.branch, { title: 'Clock, again' });
  expect(again.status, JSON.stringify(again.body)).toBe(200);
  expect(Date.parse(String(lastActivity(await rowOf())))).toBeGreaterThan(Date.parse(String(edited)));
});

test('the audit row of a create names the request and says whether it updated one', async () => {
  const session = await world.session('reviewer', world.MANAGER);
  await world.pushBranch(session.branch, { 'audit.md': 'audit\n' });
  const created = await open(session.secret, session.branch, { title: 'Audit, new' });
  const updated = await open(session.secret, session.branch, { title: 'Audit, update' });
  expect([created.status, updated.status]).toEqual([201, 200]);
  await flushAuditEvents({ waitMs: 2_000 });
  const rows = await db
    .select({ httpStatus: auditEvents.httpStatus, metadata: auditEvents.metadata })
    .from(auditEvents)
    .where(
      and(
        eq(auditEvents.projectId, world.project.project_id),
        eq(auditEvents.action, 'change_request.create'),
        sql`${auditEvents.metadata} -> 'change_request' ->> 'cr_id' = ${String(created.body.cr_id)}`,
      ),
    )
    .orderBy(asc(auditEvents.occurredAt));
  expect(rows.map((row) => [row.httpStatus, row.metadata?.updated, (row.metadata?.change_request as { number?: unknown } | undefined)?.number])).toEqual([
    [201, false, created.body.number],
    [200, true, created.body.number],
  ]);
});

test('auto-merge runs on the updated request as on a created one: a held request merges when the session opens it again', async () => {
  // `setFlag` replaces `experimental`: set the lifecycle flag after it.
  await world.setFlag(true);
  const session = await world.session('builder', world.MANAGER);
  try {
    // Opened while the lifecycle flag was off: the create checks did not run, auto-merge held it.
    await setLifecycle(false);
    await world.pushBranch(session.branch, { 'kortix.yaml': INVALID, 'notes/held.md': 'held\n' });
    const held = await open(session.secret, session.branch, { title: 'Held' });
    expect(held.status, JSON.stringify(held.body)).toBe(201);
    expect(held.body).toMatchObject({ status: 'open', auto_merge: { status: 'held', code: 'MANIFEST_INVALID' } });

    await setLifecycle(true);
    await world.pushBranch(session.branch, { 'kortix.yaml': MANIFEST }, session.branch);
    const again = await open(session.secret, session.branch, { title: 'Fixed' });
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    expect(again.body).toMatchObject({ updated: true, cr_id: held.body.cr_id, title: 'Fixed', status: 'merged', merge_mode: 'auto' });
    expect(world.fileOnMain('notes/held.md')).toBe('held\n');
    expect(await requestsOf(session.sessionId)).toHaveLength(1);
  } finally {
    await world.setFlag(false);
    await setLifecycle(true);
  }
});
