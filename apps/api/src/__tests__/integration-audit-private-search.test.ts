/**
 * Integration test (real local DB, real routes): an audit search, its pages
 * and its cursors say nothing about rows of sessions closed to the reader.
 *
 * People: ADMIN (account admin, session oversight off), ALICE (account admin
 * who owns the sessions). ALICE has a private session and a project-visible
 * one. Rows of both name a search word in `resource_id`, which a closed
 * session's row never shows.
 *
 * - Only hidden rows match: the account list, the project list and the export
 *   answer no row and no cursor, at every page size.
 * - Hidden and shown rows match: every page holds shown rows only, in order,
 *   and the cursor walks all of them without an empty page.
 * - ALICE, and ADMIN with oversight on, read every row, as before.
 * - A session-bound token of ADMIN never holds oversight: even with it on,
 *   ALICE's private session stays closed to the token.
 * - A row that names one project and a private session of another is judged
 *   by the session's own project: closed to ADMIN, open with oversight on.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { accountMembers, accounts, projectMembers, projectSessions, projects, sessionSandboxes } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import { app } from '../index';
import { applyAdminOverride } from '../billing/services/account-write-owner';
import { invalidateSessionOversight } from '../iam/session-oversight';
import { createAccountToken } from '../repositories/account-tokens';
import { db } from '../shared/db';
import { insertIntoView } from './helpers/compat-views';

const ACCOUNT = crypto.randomUUID();
const PROJECT = crypto.randomUUID();
const ADMIN = crypto.randomUUID();
const ALICE = crypto.randomUUID();
const USERS = [ADMIN, ALICE];
const PRIVATE_S = crypto.randomUUID();
const SHARED_S = crypto.randomUUID();
// ADMIN's own private session: the session a session-bound token of ADMIN is bound to.
const ADMIN_S = crypto.randomUUID();
// Only rows of the private session name ONLY_HIDDEN; both sessions' rows name MIXED.
const ONLY_HIDDEN = `wombat${PROJECT.slice(0, 6)}`;
const MIXED = `numbat${PROJECT.slice(0, 6)}`;
const minted: string[] = [];
const keys: Record<string, string> = {};
// Newest first: the session of each MIXED row, and its event id once written.
const MIXED_ROWS = [SHARED_S, PRIVATE_S, PRIVATE_S, SHARED_S, PRIVATE_S, SHARED_S];
const mixedIds: string[] = [];
const onlyHiddenIds: string[] = [];

async function mint(name: string, userId: string, projectId?: string, sessionId?: string, accountId = ACCOUNT): Promise<string> {
  const t = await createAccountToken({ accountId, userId, name, agentGrant: null as any, ...(projectId ? { projectId } : {}), ...(sessionId ? { sessionId } : {}) });
  minted.push(t.tokenId);
  return t.secretKey;
}

async function get(path: string, secret: string) {
  const res = await app.request(`/v1${path}`, { headers: { Authorization: `Bearer ${secret}` } });
  const text = await res.text();
  let body: any = text;
  if (res.headers.get('content-type')?.includes('ndjson')) return { status: res.status, headers: res.headers, body };
  try {
    body = JSON.parse(text);
  } catch {}
  return { status: res.status, headers: res.headers, body };
}

async function setOversight(on: boolean, accountId = ACCOUNT) {
  await db.update(accounts).set({ adminsSeeAllSessions: on }).where(eq(accounts.accountId, accountId));
  invalidateSessionOversight();
}

async function auditRow(sessionId: string, resourceId: string, secondsAgo: number): Promise<string> {
  const eventId = crypto.randomUUID();
  await db.execute(sql`
    insert into kortix.audit_events (event_id, account_id, project_id, session_id, actor_type, action, resource_type, resource_id, authoritative_source, occurred_at)
    values (${eventId}::uuid, ${ACCOUNT}::uuid, ${PROJECT}::uuid, ${sessionId}, 'agent', 'agent.tool.bash', 'agent_event', ${resourceId}, 'agent',
            now() - make_interval(secs => ${secondsAgo}))`);
  return eventId;
}

/** Every page of a list route, newest first, following `next_cursor`. */
async function listPages(path: string, secret: string, limit: number): Promise<string[][]> {
  const pages: string[][] = [];
  let cursor: string | null = null;
  for (let n = 0; n < 50; n += 1) {
    const res = await get(`${path}${path.includes('?') ? '&' : '?'}limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`, secret);
    expect(res.status).toBe(200);
    pages.push(res.body.events.map((e: any) => e.event_id));
    cursor = res.body.next_cursor;
    if (!cursor) return pages;
  }
  throw new Error(`${path} did not end`);
}

/** Every page of the export, oldest first, following `X-Audit-Next-Cursor` until `X-Audit-Complete`. */
async function exportPages(q: string, secret: string, limit: number): Promise<string[][]> {
  const pages: string[][] = [];
  let cursor = '';
  for (let n = 0; n < 50; n += 1) {
    const res = await get(`/accounts/${ACCOUNT}/audit/export?format=jsonl&q=${q}&limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`, secret);
    expect(res.status).toBe(200);
    const ids = String(res.body).split('\n').filter(Boolean).map((line) => JSON.parse(line).event_id);
    expect(res.headers.get('X-Audit-Row-Count')).toBe(String(ids.length));
    pages.push(ids);
    cursor = res.headers.get('X-Audit-Next-Cursor') ?? '';
    expect(res.headers.get('X-Audit-Complete')).toBe(cursor ? 'false' : 'true');
    if (!cursor) return pages;
  }
  throw new Error('the export did not end');
}

beforeAll(async () => {
  await db.insert(accounts).values({ accountId: ACCOUNT, name: 'audit-private-search', adminsSeeAllSessions: false });
  // One workspace per account: a session-bound token reads the account log only there.
  await db.insert(projects).values({ splitPending: false, projectId: PROJECT, accountId: ACCOUNT, name: 'Search', repoUrl: 'https://example.test/s.git', metadata: {} });
  for (const id of USERS) {
    await db.execute(sql`
      insert into auth.users (id, email, instance_id, aud, role, raw_user_meta_data)
      values (${id}::uuid, ${`${id.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', '{}'::jsonb)`);
  }
  await insertIntoView(db, accountMembers, [
    { userId: ADMIN, accountId: ACCOUNT, accountRole: 'admin' as const, isSuperAdmin: false },
    { userId: ALICE, accountId: ACCOUNT, accountRole: 'admin' as const, isSuperAdmin: false },
  ]);
  await insertIntoView(db, projectMembers, [{ accountId: ACCOUNT, projectId: PROJECT, userId: ALICE, projectRole: 'member' }]);
  const base = { accountId: ACCOUNT, projectId: PROJECT, agentName: 'kortix', createdBy: ALICE };
  await db.insert(projectSessions).values([
    { ...base, sessionId: PRIVATE_S, branchName: PRIVATE_S, visibility: 'private', metadata: {} },
    { ...base, sessionId: SHARED_S, branchName: SHARED_S, visibility: 'project', metadata: {} },
    { ...base, sessionId: ADMIN_S, branchName: ADMIN_S, createdBy: ADMIN, visibility: 'private', metadata: {} },
  ]);
  // A session credential is valid only while its sandbox is live.
  await db.insert(sessionSandboxes).values({ sandboxId: crypto.randomUUID(), sessionId: ADMIN_S, accountId: ACCOUNT, projectId: PROJECT, externalId: `aps-${ADMIN_S.slice(0, 8)}`, status: 'active' as const });
  await applyAdminOverride(ACCOUNT, { tier: 'enterprise' }, { action: 'test.enterprise_plan.set' });
  await db.execute(sql`select kortix.audit_events_ensure_partitions('kortix.audit_events', current_date - 7, 2)`);
  for (let i = 0; i < 3; i += 1) onlyHiddenIds.push(await auditRow(PRIVATE_S, `tool-${ONLY_HIDDEN}-${i}`, 100 + i));
  for (const [i, sessionId] of MIXED_ROWS.entries()) mixedIds.push(await auditRow(sessionId, `tool-${MIXED}-${i}`, 10 + i));
  keys.admin = await mint('audit-search-admin', ADMIN);
  keys.adminProject = await mint('audit-search-admin-p', ADMIN, PROJECT);
  keys.alice = await mint('audit-search-alice', ALICE);
  keys.aliceProject = await mint('audit-search-alice-p', ALICE, PROJECT);
  keys.adminSession = await mint('audit-search-admin-s', ADMIN, PROJECT, ADMIN_S);
  invalidateSessionOversight();
});

afterAll(async () => {
  for (const tokenId of minted) await db.execute(sql`delete from kortix.account_tokens where token_id = ${tokenId}`);
  await db.transaction(async (tx) => {
    await tx.execute(sql`set local kortix.audit_maintenance = 'on'`);
    await tx.execute(sql`delete from kortix.audit_events where account_id = ${ACCOUNT}::uuid`);
  });
  await db.delete(projects).where(eq(projects.accountId, ACCOUNT));
  await db.delete(accounts).where(eq(accounts.accountId, ACCOUNT));
  for (const id of USERS) await db.execute(sql`delete from auth.users where id = ${id}::uuid`);
  invalidateSessionOversight();
});

const shownMixed = () => mixedIds.filter((_, i) => MIXED_ROWS[i] === SHARED_S);
const lists = () => [
  [`/accounts/${ACCOUNT}/audit`, keys.admin!],
  [`/projects/${PROJECT}/audit`, keys.adminProject!],
] as const;

describe('an admin without session oversight', () => {
  test('a search only hidden rows match answers no row and no cursor: account list, project list', async () => {
    for (const [path, secret] of lists()) {
      for (const limit of [1, 2, 50]) {
        const res = await get(`${path}?q=${ONLY_HIDDEN}&limit=${limit}`, secret);
        expect({ path, limit, status: res.status, events: res.body.events, next_cursor: res.body.next_cursor })
          .toEqual({ path, limit, status: 200, events: [], next_cursor: null });
      }
    }
  });

  test('the export of that search is complete with no row and no next cursor', async () => {
    for (const limit of [1, 2]) {
      const res = await get(`/accounts/${ACCOUNT}/audit/export?format=jsonl&q=${ONLY_HIDDEN}&limit=${limit}`, keys.admin!);
      expect(res.status).toBe(200);
      expect({
        body: res.body,
        rows: res.headers.get('X-Audit-Row-Count'),
        complete: res.headers.get('X-Audit-Complete'),
        next: res.headers.get('X-Audit-Next-Cursor'),
      }).toEqual({ body: '', rows: '0', complete: 'true', next: '' });
    }
  });

  test('with shown rows mixed in, every page holds shown rows only, in order, and the cursor walks all of them', async () => {
    for (const [path, secret] of lists()) {
      for (const limit of [1, 2]) {
        const pages = await listPages(`${path}?q=${MIXED}`, secret, limit);
        expect({ path, limit, empty: pages.filter((page) => page.length === 0).length }).toEqual({ path, limit, empty: 0 });
        expect(pages.flat()).toEqual(shownMixed());
      }
    }
    for (const limit of [1, 2]) {
      const pages = await exportPages(MIXED, keys.admin!, limit);
      expect({ limit, empty: pages.filter((page) => page.length === 0).length }).toEqual({ limit, empty: 0 });
      expect(pages.flat()).toEqual([...shownMixed()].reverse());
    }
  });

  test('without a search, the private session\'s rows stay listed with their content cleared', async () => {
    const res = await get(`/accounts/${ACCOUNT}/audit?limit=200`, keys.admin!);
    expect(res.status).toBe(200);
    const hidden = res.body.events.filter((e: any) => e.session_id === PRIVATE_S && e.action === 'agent.tool.bash');
    expect(hidden).toHaveLength(3 + 3);
    expect(hidden.every((e: any) => e.resource_id === null)).toBe(true);
  });
});

describe('a reader the private session is open to', () => {
  const everyRow = async (account: string, project: string) => {
    for (const [path, secret] of [[`/accounts/${ACCOUNT}/audit`, account], [`/projects/${PROJECT}/audit`, project]] as const) {
      const hidden = await get(`${path}?q=${ONLY_HIDDEN}&limit=200`, secret);
      expect(hidden.status).toBe(200);
      expect(hidden.body.events.map((e: any) => e.event_id)).toEqual(onlyHiddenIds);
      expect((await listPages(`${path}?q=${MIXED}`, secret, 1)).flat()).toEqual(mixedIds);
    }
    expect((await exportPages(MIXED, account, 2)).flat()).toEqual([...mixedIds].reverse());
  };

  test('its owner reads every row of both searches, as before', async () => {
    await everyRow(keys.alice!, keys.aliceProject!);
  });

  test('an admin with session oversight on reads every row of both searches, as before', async () => {
    await setOversight(true);
    try {
      await everyRow(keys.admin!, keys.adminProject!);
    } finally {
      await setOversight(false);
    }
  });
});

describe('a session-bound token of the admin', () => {
  test('with session oversight on, a search only the private session\'s rows match still answers no row and no cursor: account list, project list, export', async () => {
    await setOversight(true);
    try {
      for (const path of [`/accounts/${ACCOUNT}/audit`, `/projects/${PROJECT}/audit`]) {
        const res = await get(`${path}?q=${ONLY_HIDDEN}&limit=1`, keys.adminSession!);
        expect({ path, status: res.status, events: res.body.events, next_cursor: res.body.next_cursor })
          .toEqual({ path, status: 200, events: [], next_cursor: null });
      }
      const exported = await get(`/accounts/${ACCOUNT}/audit/export?format=jsonl&q=${ONLY_HIDDEN}&limit=1`, keys.adminSession!);
      expect({
        status: exported.status,
        body: exported.body,
        rows: exported.headers.get('X-Audit-Row-Count'),
        complete: exported.headers.get('X-Audit-Complete'),
        next: exported.headers.get('X-Audit-Next-Cursor'),
      }).toEqual({ status: 200, body: '', rows: '0', complete: 'true', next: '' });
      // The token still reads the rows of a session open to it: the search is not simply refused.
      for (const path of [`/accounts/${ACCOUNT}/audit`, `/projects/${PROJECT}/audit`]) {
        expect((await listPages(`${path}?q=${MIXED}`, keys.adminSession!, 1)).flat()).toEqual(shownMixed());
      }
    } finally {
      await setOversight(false);
    }
  });
});

// A legacy account with two workspaces: an audit row of workspace A can name a session of workspace B.
describe('a row that names another project than its session\'s', () => {
  const X = crypto.randomUUID();
  const A = crypto.randomUUID();
  const B = crypto.randomUUID();
  const SESSION_B = crypto.randomUUID();
  const WORD = `dingo${X.slice(0, 6)}`;
  const ids: string[] = [];
  const xkeys: Record<string, string> = {};

  beforeAll(async () => {
    await db.insert(accounts).values({ accountId: X, name: 'audit-private-search-x', adminsSeeAllSessions: false });
    await db.insert(projects).values([
      { splitPending: true, projectId: A, accountId: X, name: 'A', repoUrl: 'https://example.test/a.git', metadata: {} },
      { splitPending: true, projectId: B, accountId: X, name: 'B', repoUrl: 'https://example.test/b.git', metadata: {} },
    ]);
    await insertIntoView(db, accountMembers, [
      { userId: ADMIN, accountId: X, accountRole: 'admin' as const, isSuperAdmin: false },
      { userId: ALICE, accountId: X, accountRole: 'member' as const, isSuperAdmin: false },
    ]);
    await insertIntoView(db, projectMembers, [{ accountId: X, projectId: B, userId: ALICE, projectRole: 'member' }]);
    await db.insert(projectSessions).values({ accountId: X, projectId: B, agentName: 'kortix', createdBy: ALICE, sessionId: SESSION_B, branchName: SESSION_B, visibility: 'private', metadata: {} });
    await applyAdminOverride(X, { tier: 'enterprise' }, { action: 'test.enterprise_plan.set' });
    for (let i = 0; i < 2; i += 1) {
      const eventId = crypto.randomUUID();
      await db.execute(sql`
        insert into kortix.audit_events (event_id, account_id, project_id, session_id, actor_type, action, resource_type, resource_id, input_summary, authoritative_source, occurred_at)
        values (${eventId}::uuid, ${X}::uuid, ${A}::uuid, ${SESSION_B}, 'agent', 'agent.tool.bash', 'agent_event', ${`tool-${WORD}-${i}`},
                ${JSON.stringify({ path: `/notes/${WORD}.md` })}::jsonb, 'agent', now() - make_interval(secs => ${20 + i}))`);
      ids.push(eventId);
    }
    xkeys.admin = await mint('audit-search-x-admin', ADMIN, undefined, undefined, X);
    xkeys.adminA = await mint('audit-search-x-admin-a', ADMIN, A, undefined, X);
    invalidateSessionOversight();
  });

  afterAll(async () => {
    await db.transaction(async (tx) => {
      await tx.execute(sql`set local kortix.audit_maintenance = 'on'`);
      await tx.execute(sql`delete from kortix.audit_events where account_id = ${X}::uuid`);
    });
    await db.delete(projects).where(eq(projects.accountId, X));
    await db.delete(accounts).where(eq(accounts.accountId, X));
    invalidateSessionOversight();
  });

  const xlists = () => [
    [`/accounts/${X}/audit`, xkeys.admin!],
    [`/projects/${A}/audit`, xkeys.adminA!],
  ] as const;

  test('an admin\'s search finds none of its rows, with no cursor: account list, project list, export', async () => {
    for (const [path, secret] of xlists()) {
      const res = await get(`${path}?q=${WORD}&limit=1`, secret);
      expect({ path, status: res.status, events: res.body.events, next_cursor: res.body.next_cursor })
        .toEqual({ path, status: 200, events: [], next_cursor: null });
    }
    const exported = await get(`/accounts/${X}/audit/export?format=jsonl&q=${WORD}&limit=1`, xkeys.admin!);
    expect({ status: exported.status, body: exported.body, complete: exported.headers.get('X-Audit-Complete'), next: exported.headers.get('X-Audit-Next-Cursor') })
      .toEqual({ status: 200, body: '', complete: 'true', next: '' });
  });

  test('without a search, an admin reads its rows with their content cleared: account list, project list', async () => {
    for (const [path, secret] of xlists()) {
      const res = await get(`${path}?limit=200`, secret);
      expect(res.status).toBe(200);
      const rows = res.body.events.filter((e: any) => ids.includes(e.event_id));
      expect({ path, rows: rows.map((e: any) => [e.event_id, e.resource_id, e.input_summary]) })
        .toEqual({ path, rows: ids.map((id) => [id, null, null]) });
    }
  });

  test('with session oversight on, the admin finds and reads its rows', async () => {
    await setOversight(true, X);
    try {
      for (const [path, secret] of xlists()) {
        const found = await get(`${path}?q=${WORD}&limit=200`, secret);
        expect({ path, ids: found.body.events.map((e: any) => e.event_id) }).toEqual({ path, ids });
        expect(found.body.events[0].input_summary).toEqual({ path: `/notes/${WORD}.md` });
      }
    } finally {
      await setOversight(false, X);
    }
  });
});
