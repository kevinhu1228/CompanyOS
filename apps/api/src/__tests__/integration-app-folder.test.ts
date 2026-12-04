/**
 * Integration test (real local DB, real routes): an App files in a gallery
 * folder, the folders artifacts use. `PATCH /apps/{id}` with `folder_id` moves
 * it, a folder of another workspace answers 404 and changes nothing, filing is
 * not an update, it takes the right to edit the App (a member without
 * `project.app.write` gets 403), and deleting a folder moves its Apps up one level.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { accountMembers, accounts, apps, artifactFolders, projectMembers, projects } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import { config } from '../config';
import { db } from '../shared/db';
import { insertIntoView } from './helpers/compat-views';

(config as { PLATINUM_API_KEY?: string }).PLATINUM_API_KEY ||= 'test-key';

const { app } = await import('../index');
const { createAccountToken } = await import('../repositories/account-tokens');

const ACCOUNT = crypto.randomUUID();
const PROJECT = crypto.randomUUID();
const OTHER_ACCOUNT = crypto.randomUUID();
const OTHER = crypto.randomUUID();
const ALICE = crypto.randomUUID();
const BOB = crypto.randomUUID();
const metadata = { experimental: { drives: true, artifacts: true } };
const minted: string[] = [];
let key = '';
let memberKey = '';
let appId = '';

async function req(method: string, path: string, body?: unknown, as = key) {
  const res = await app.request(`/v1/workspaces/${PROJECT}${path}`, {
    method,
    headers: { Authorization: `Bearer ${as}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let parsed: any = text;
  try {
    parsed = JSON.parse(text);
  } catch {}
  return { status: res.status, body: parsed };
}

const rowOf = async () => (await db.select().from(apps).where(eq(apps.appId, appId)))[0]!;

beforeAll(async () => {
  await db.insert(accounts).values([
    { accountId: ACCOUNT, name: 'app-folder' },
    { accountId: OTHER_ACCOUNT, name: 'app-folder-other' },
  ]);
  await db.insert(projects).values([
    { projectId: PROJECT, accountId: ACCOUNT, name: 'Folder test', repoUrl: 'https://example.test/f.git', metadata },
    { projectId: OTHER, accountId: OTHER_ACCOUNT, name: 'Other', repoUrl: 'https://example.test/o.git', metadata },
  ]);
  for (const id of [ALICE, BOB]) {
    await db.execute(sql`
      insert into auth.users (id, email, instance_id, aud, role, raw_user_meta_data)
      values (${id}::uuid, ${`${id.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', '{}'::jsonb)`);
  }
  await insertIntoView(db, accountMembers, [
    { userId: ALICE, accountId: ACCOUNT, accountRole: 'member' as const, isSuperAdmin: false },
    { userId: BOB, accountId: ACCOUNT, accountRole: 'member' as const, isSuperAdmin: false },
  ]);
  // Alice manages the project's Apps (`project.app.write`); Bob is a member.
  await insertIntoView(db, projectMembers, [
    { accountId: ACCOUNT, projectId: PROJECT, userId: ALICE, projectRole: 'manager' as const },
    { accountId: ACCOUNT, projectId: PROJECT, userId: BOB, projectRole: 'member' as const },
  ]);
  const token = await createAccountToken({ accountId: ACCOUNT, userId: ALICE, projectId: PROJECT, name: 'app-folder', agentGrant: null as any });
  const member = await createAccountToken({ accountId: ACCOUNT, userId: BOB, projectId: PROJECT, name: 'app-folder-member', agentGrant: null as any });
  minted.push(token.tokenId, member.tokenId);
  key = token.secretKey;
  memberKey = member.secretKey;
  const [row] = await db
    .insert(apps)
    .values({ projectId: PROJECT, accountId: ACCOUNT, slug: 'ledger', name: 'Ledger', routeKey: `ledger-${crypto.randomUUID().slice(0, 8)}`, accessMode: 'project' } as never)
    .returning({ appId: apps.appId });
  appId = row!.appId;
});

afterAll(async () => {
  for (const tokenId of minted) await db.execute(sql`delete from kortix.account_tokens where token_id = ${tokenId}`);
  await db.execute(sql`delete from kortix.role_assignments where account_id = ${ACCOUNT}::uuid`);
  for (const accountId of [ACCOUNT, OTHER_ACCOUNT]) {
    await db.delete(projects).where(eq(projects.accountId, accountId));
    await db.delete(accounts).where(eq(accounts.accountId, accountId));
  }
  for (const id of [ALICE, BOB]) await db.execute(sql`delete from auth.users where id = ${id}::uuid`);
});

describe('App gallery folder', () => {
  test('a new App sits at the root: folder_id null in the list and on the App', async () => {
    const list = await req('GET', '/apps');
    expect(list.status).toBe(200);
    const listed = list.body.apps.find((a: { app_id: string }) => a.app_id === appId);
    expect(listed.folder_id).toBeNull();
  });

  test('PATCH folder_id files the App in the folder and leaves updated_at alone', async () => {
    const folder = await req('POST', '/artifacts/folders', { name: 'Reports' });
    expect(folder.status).toBe(201);
    const before = await rowOf();
    const res = await req('PATCH', `/apps/${appId}`, { folder_id: folder.body.folder_id });
    expect(res.status).toBe(200);
    expect(res.body.folder_id).toBe(folder.body.folder_id);
    const after = await rowOf();
    expect(after.galleryFolderId).toBe(folder.body.folder_id);
    expect(after.updatedAt.getTime()).toBe(before.updatedAt.getTime());
    const again = await req('GET', `/apps/${appId}`);
    expect(again.body.folder_id).toBe(folder.body.folder_id);
  });

  test("a folder of another workspace answers 404 folder_not_found and the App stays where it was", async () => {
    const before = await rowOf();
    const [foreign] = await db
      .insert(artifactFolders)
      .values({ projectId: OTHER, name: 'Not yours', createdByUserId: ALICE })
      .returning({ id: artifactFolders.folderId });
    const res = await req('PATCH', `/apps/${appId}`, { folder_id: foreign!.id, name: 'Renamed' });
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('folder_not_found');
    const after = await rowOf();
    expect(after.galleryFolderId).toBe(before.galleryFolderId);
    expect(after.name).toBe('Ledger');
  });

  test('a member without project.app.write cannot file the App: 403, nothing moves', async () => {
    const before = await rowOf();
    const folder = await req('POST', '/artifacts/folders', { name: 'Bob tries' });
    const res = await req('PATCH', `/apps/${appId}`, { folder_id: folder.body.folder_id }, memberKey);
    expect(res.status).toBe(403);
    expect((await rowOf()).galleryFolderId).toBe(before.galleryFolderId);
  });

  test('folder_id null moves the App back to the root', async () => {
    const res = await req('PATCH', `/apps/${appId}`, { folder_id: null });
    expect(res.status).toBe(200);
    expect(res.body.folder_id).toBeNull();
    expect((await rowOf()).galleryFolderId).toBeNull();
  });

  test('deleting a folder moves its Apps up one level: into the parent, then to the root', async () => {
    const outer = await req('POST', '/artifacts/folders', { name: 'Outer' });
    const inner = await req('POST', '/artifacts/folders', { name: 'Inner', parent_folder_id: outer.body.folder_id });
    expect(inner.status).toBe(201);
    expect((await req('PATCH', `/apps/${appId}`, { folder_id: inner.body.folder_id })).status).toBe(200);

    expect((await req('DELETE', `/artifacts/folders/${inner.body.folder_id}`)).status).toBe(200);
    expect((await rowOf()).galleryFolderId).toBe(outer.body.folder_id);

    expect((await req('DELETE', `/artifacts/folders/${outer.body.folder_id}`)).status).toBe(200);
    expect((await rowOf()).galleryFolderId).toBeNull();
  });
});
