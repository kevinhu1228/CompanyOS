/**
 * Integration test (the real HTTP route and Postgres, a local git repository,
 * Platinum faked at `fetch`): `POST /v1/admin/api/projects/:id/config-volume/import`
 * of Config Volume Plan P3.2.
 *
 * - A project member who is no platform operator gets 403 and nothing is written.
 * - An operator gets 200 with the import's answer, then `already_imported`.
 * - A refusal answers its status, its `code` and the paths it names.
 * - A manifest that does not parse answers its parse error (kind, line,
 *   column) and the last commit where it parses; neither the answer nor any
 *   log line of the request holds text of the file.
 * - A tree over the route's bound (500 files) answers 413
 *   `config_import_use_script` before any Platinum call.
 * - A re-import on a Platinum without the `base_id` echo answers 503
 *   `base_unsupported`, and the volume head does not move.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';

const { eq, sql } = await import('drizzle-orm');
const { accountMembers, platformUserRoles } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { app } = await import('../index');
const { createAccountToken } = await import('../repositories/account-tokens');
const { insertIntoView } = await import('./helpers/compat-views');
const { findConfigVolume } = await import('../projects/config-volume');
const { logger } = await import('../lib/logger');
const { cleanupFixtures, headOf, installFakePlatinum, platinum, removeFakePlatinum, tipSha, workspace } = await import('./helpers/config-import');

const MEMBER = crypto.randomUUID();
const OPERATOR = crypto.randomUUID();
const minted: string[] = [];

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only config-import-http');
  await db.execute(sql`alter table kortix.account_tokens add column if not exists agent_grant jsonb`);
  await db.execute(sql`alter table kortix.account_tokens add column if not exists session_id text`);
  await db.execute(sql`alter table kortix.account_tokens add column if not exists service_account_id uuid`);
  await db.insert(platformUserRoles).values({ accountId: OPERATOR, role: 'admin' });
  installFakePlatinum();
});
afterAll(async () => {
  removeFakePlatinum();
  for (const tokenId of minted) await db.execute(sql`delete from kortix.account_tokens where token_id = ${tokenId}`);
  await db.delete(platformUserRoles).where(eq(platformUserRoles.accountId, OPERATOR));
});
afterEach(cleanupFixtures);

/** A workspace, and a token each for a member of its account and for an operator who is also a member. */
async function workspaceWithTokens(label: string, files: Record<string, string>, metadata?: Record<string, unknown>) {
  const ws = await workspace(label, files, metadata ? { metadata } : {});
  await insertIntoView(db, accountMembers, [
    { userId: MEMBER, accountId: ws.accountId, accountRole: 'member', isSuperAdmin: false },
    { userId: OPERATOR, accountId: ws.accountId, accountRole: 'member', isSuperAdmin: false },
  ]);
  const member = await createAccountToken({ accountId: ws.accountId, userId: MEMBER, name: 'config-import-member' });
  const operator = await createAccountToken({ accountId: ws.accountId, userId: OPERATOR, name: 'config-import-operator' });
  minted.push(member.tokenId, operator.tokenId);
  return { ...ws, member: member.secretKey, operator: operator.secretKey };
}

const post = (projectId: string, bearer: string) =>
  app.request(`/v1/admin/api/projects/${projectId}/config-volume/import`, { method: 'POST', headers: { Authorization: `Bearer ${bearer}` } });

const FILES = { 'kortix.yaml': 'kortix_version: 3\n', 'agents/a.md': 'A.\n', 'skills/s/SKILL.md': 'S.\n', 'README.md': '# Workspace\n' };

describe('POST /v1/admin/api/projects/:id/config-volume/import', () => {
  test('a member who is no operator gets 403; an operator gets 200, then already_imported', async () => {
    const { projectId, member, operator } = await workspaceWithTokens('config-import-http', FILES);
    platinum.reset();
    const denied = await post(projectId, member);
    expect(denied.status).toBe(403);
    expect(platinum.requests).toEqual([]);
    expect(await findConfigVolume(projectId)).toBeNull();

    const first = await post(projectId, operator);
    expect(first.status).toBe(200);
    const body = await first.json();
    expect(body).toMatchObject({ project_id: projectId, status: 'imported', files: 3, changed_files: 3, manifest_path: 'kortix.yaml', classes: { manifest: 1, convention: 2, reference: 0, closure: 0 } });
    expect(body.version_id).toBe((await findConfigVolume(projectId))!.head);

    platinum.reset();
    const again = await post(projectId, operator);
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({ status: 'already_imported', version_id: body.version_id, changed_files: 0 });
    expect(platinum.writes()).toEqual([]);
  });

  test('a refusal answers its status, code and paths', async () => {
    const { projectId, operator } = await workspaceWithTokens('config-import-http-refused', {
      'kortix.yaml': 'kortix_version: 3\nagents:\n  helper:\n    prompt_file: apps/site/helper.md\n',
      'apps/site/helper.md': 'You help.\n',
    });
    const res = await post(projectId, operator);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'config_import_content_conflict', paths: ['apps/site/helper.md'] });
  });

  test('a manifest that does not parse answers its parse error and no text of the file; no log line holds it', async () => {
    const TOKEN = 'SYNTHETIC_TOKEN_5d81e0c4';
    const { projectId, operator, repo } = await workspaceWithTokens('config-import-http-invalid', { 'kortix.yaml': 'kortix_version: 3\nagents:\n  writer:\n    prompt: Write.\n' });
    const good = tipSha(repo);
    // A bare `*` makes the manifest reader quote the line back in its message.
    const bad = await repo.push({ 'kortix.yaml': `kortix_version: 3\nagents:\n  writer:\n    prompt: Write.\n    tools: * ${TOKEN}\n` });
    const logged: unknown[] = [];
    const spies = (['debug', 'info', 'warn', 'error'] as const).map((level) => spyOn(logger, level).mockImplementation((...args: unknown[]) => void logged.push([level, ...args])));
    let text = '';
    let status = 0;
    try {
      const res = await post(projectId, operator);
      status = res.status;
      text = await res.text();
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    expect(status).toBe(409);
    expect(JSON.parse(text)).toMatchObject({
      code: 'config_import_manifest_invalid',
      git_sha: bad,
      last_good_commit: good,
      paths: ['kortix.yaml'],
      parse_error: { format: 'yaml', kind: 'BAD_ALIAS', line: 5, column: 12 },
    });
    expect(text).not.toContain(TOKEN);
    expect(logged).toContainEqual(['info', `[config-import] operator ${OPERATOR}: project ${projectId} refused config_import_manifest_invalid`]);
    expect(JSON.stringify(logged)).not.toContain(TOKEN);
  });

  test('a tree over 500 files answers 413 config_import_use_script before any Platinum call', async () => {
    const many = { 'kortix.yaml': 'kortix_version: 3\n', ...Object.fromEntries(Array.from({ length: 501 }, (_, i) => [`agents/a-${i}.md`, `A ${i}.\n`])) };
    const { projectId, operator } = await workspaceWithTokens('config-import-http-large', many);
    platinum.reset();
    const res = await post(projectId, operator);
    expect(res.status).toBe(413);
    const body = await res.json();
    expect(body.code).toBe('config_import_use_script');
    expect(body.error).toContain('src/scripts/config-volume-import.ts');
    expect(platinum.requests).toEqual([]);
  });

  test('a re-import on a Platinum without the base_id echo answers 503 base_unsupported; the volume head did not move', async () => {
    const { projectId, operator, repo } = await workspaceWithTokens('config-import-http-legacy', FILES);
    expect((await post(projectId, operator)).status).toBe(200);
    const cv = (await findConfigVolume(projectId))!;
    const volume = [...platinum.volumes.values()].find((v) => v.id === cv.volume.name)!;
    const head = headOf(volume).id;
    expect(cv.head).toBe(head);
    await repo.push({ 'agents/a.md': 'A, changed.\n' });
    platinum.reset();
    platinum.legacy.noBaseEcho = true;
    const res = await post(projectId, operator);
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body).toMatchObject({ code: 'base_unsupported' });
    expect(body.error).toContain('Nothing changed');
    expect(platinum.requests.filter((r) => /^POST .*\/commit$/.test(r))).toEqual([]);
    expect(headOf(volume).id).toBe(head);
    expect((await findConfigVolume(projectId))!.head).toBe(head);
  });
});
