/**
 * Integration test (real local DB, real route): the audit CSV export writes
 * text a spreadsheet would run as a formula as inert quoted text.
 *
 * `user_agent` is the request's header, so its text is chosen by whoever sent
 * the request. A value starting with `=`, `+`, `-` or `@` (also behind
 * leading whitespace) is exported as `"'<value>"`. A plain value and a number
 * are exported unchanged.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { accountMembers, accounts, projects } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import { app } from '../index';
import { applyAdminOverride } from '../billing/services/account-write-owner';
import { createAccountToken } from '../repositories/account-tokens';
import { db } from '../shared/db';
import { insertIntoView } from './helpers/compat-views';

const ACCOUNT = crypto.randomUUID();
const PROJECT = crypto.randomUUID();
const ADMIN = crypto.randomUUID();
const ACTION = `csvtest.${ACCOUNT.slice(0, 8)}`;
// [user_agent as stored, the cell the export must write]
const CASES: Array<[string, string]> = [
  ['=1+1', `"'=1+1"`],
  ['  @SUM(A1)', `"'  @SUM(A1)"`],
  ['+cmd', `"'+cmd"`],
  ['-2+3', `"'-2+3"`],
  ['=HYPERLINK("https://example.test/x","y")', `"'=HYPERLINK(""https://example.test/x"",""y"")"`],
  ['curl/8.0', 'curl/8.0'],
];
let secret = '';
const minted: string[] = [];

beforeAll(async () => {
  await db.insert(accounts).values({ accountId: ACCOUNT, name: 'audit-csv-export', adminsSeeAllSessions: false });
  await db.insert(projects).values({ splitPending: false, projectId: PROJECT, accountId: ACCOUNT, name: 'Csv', repoUrl: 'https://example.test/c.git', metadata: {} });
  await db.execute(sql`
    insert into auth.users (id, email, instance_id, aud, role, raw_user_meta_data)
    values (${ADMIN}::uuid, ${`${ADMIN.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', '{}'::jsonb)`);
  await insertIntoView(db, accountMembers, [{ userId: ADMIN, accountId: ACCOUNT, accountRole: 'admin' as const, isSuperAdmin: false }]);
  await applyAdminOverride(ACCOUNT, { tier: 'enterprise' }, { action: 'test.enterprise_plan.set' });
  await db.execute(sql`select kortix.audit_events_ensure_partitions('kortix.audit_events', current_date - 7, 2)`);
  for (const [i, [userAgent]] of CASES.entries()) {
    await db.execute(sql`
      insert into kortix.audit_events (account_id, project_id, action, resource_type, authoritative_source, http_status, duration_ms, user_agent, occurred_at)
      values (${ACCOUNT}::uuid, ${PROJECT}::uuid, ${ACTION}, 'test', 'system', 200, ${-5 + i}, ${userAgent}, now() - make_interval(secs => ${100 - i}))`);
  }
  const token = await createAccountToken({ accountId: ACCOUNT, userId: ADMIN, name: 'audit-csv-export', agentGrant: null as any });
  minted.push(token.tokenId);
  secret = token.secretKey;
});

afterAll(async () => {
  for (const tokenId of minted) await db.execute(sql`delete from kortix.account_tokens where token_id = ${tokenId}`);
  await db.transaction(async (tx) => {
    await tx.execute(sql`set local kortix.audit_maintenance = 'on'`);
    await tx.execute(sql`delete from kortix.audit_events where account_id = ${ACCOUNT}::uuid`);
  });
  await db.delete(projects).where(eq(projects.accountId, ACCOUNT));
  await db.delete(accounts).where(eq(accounts.accountId, ACCOUNT));
  await db.execute(sql`delete from auth.users where id = ${ADMIN}::uuid`);
});

test('a user_agent a spreadsheet would run as a formula exports as inert quoted text; a plain value and numbers stay unchanged', async () => {
  const res = await app.request(`/v1/accounts/${ACCOUNT}/audit/export?format=csv&action=${ACTION}`, {
    headers: { Authorization: `Bearer ${secret}` },
  });
  expect(res.status).toBe(200);
  expect(res.headers.get('content-type')).toContain('text/csv');
  const [header, ...lines] = (await res.text()).split('\n');
  const columns = header!.split(',');
  // Only the HYPERLINK cell holds commas, and it is near the end: read the cells before it by
  // position, and the user_agent cell as the line's tail (user_agent, before, after, metadata).
  expect(columns.slice(-4)).toEqual(['user_agent', 'before', 'after', 'metadata']);
  expect(lines).toHaveLength(CASES.length);
  for (const [i, [userAgent, cell]] of CASES.entries()) {
    const line = lines[i]!;
    expect({ userAgent, endsWith: line.endsWith(`,${cell},,,{}`) }).toEqual({ userAgent, endsWith: true });
    const cells = line.split(',');
    expect(cells[columns.indexOf('http_status')]).toBe('200');
    // A negative number is a number, never neutralised.
    expect(cells[columns.indexOf('duration_ms')]).toBe(String(-5 + i));
  }
});
