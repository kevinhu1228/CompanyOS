/**
 * A revert gets the checks a merge gets (Config Volume P1.6): the revert
 * commit is checked as a merge of that inverse change.
 *
 *  - A revert whose result has an invalid kortix.yaml answers 422
 *    `MANIFEST_INVALID`, as that merge would.
 *  - A revert that brings back a key the merge removed answers 409
 *    `CR_SECRET_DETECTED`. A workspace-bound key may not override (403
 *    `CR_SECRET_OVERRIDE_REFUSED`); the person (a personal key bound to no
 *    workspace) may, and the audit row records the override.
 *
 * Nothing a refused revert computed reaches the base branch. Real HTTP route,
 * real Postgres, real git.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { accountMembers, accounts, auditEvents, changeRequests, projectMembers, projects } from '@kortix/db';
import { and, eq, sql } from 'drizzle-orm';
import { app } from '../index';
import { createAccountToken } from '../repositories/account-tokens';
import { flushAuditEvents } from '../shared/audit';
import { db } from '../shared/db';
import { insertIntoView } from './helpers/compat-views';
import { createLocalGitUpstream, type LocalGitUpstream } from './helpers/local-git-upstream';

const ACCOUNT = crypto.randomUUID();
const PROJECT = crypto.randomUUID();
const MANAGER = crypto.randomUUID();

/** A synthetic GitHub-shaped token, assembled at runtime so this file carries no scanner-flagged literal. */
const fakeGithubToken = (): string =>
  ['ghp', Array.from({ length: 36 }, (_, i) => 'aB3dE5gH7jK9mN2pQ4sT6vW8yZ'[(i * 7) % 26]).join('')].join('_');
const TOKEN = fakeGithubToken();
const CONFIG_WITH_KEY = `// config\nexport const GITHUB_TOKEN = '${TOKEN}';\n`;
const CONFIG_WITHOUT_KEY = '// config\nexport const GITHUB_TOKEN = process.env.GITHUB_TOKEN;\n';
const INVALID_MANIFEST = 'project:\n  name: cr-revert-checks\nagents:\n  worker:\n    tools: "*"\n    model: 42\n';
const VALID_MANIFEST = 'project:\n  name: cr-revert-checks\nagents:\n  worker:\n    tools: "*"\n    prompt: Help.\n';

const minted: string[] = [];
const workDirs: string[] = [];
let upstream: LocalGitUpstream;
/** Bound to this workspace: not the person for the secret override. */
let boundKey = '';
/** A personal key bound to no workspace: the person. */
let personalKey = '';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=Kortix Test', '-c', 'user.email=test@kortix.invalid', ...args], {
    cwd,
    stdio: 'pipe',
  }).toString();
}

/** Commits `files` on top of `main` and pushes the commit to `branch`. */
function pushCommit(branch: string, files: Record<string, string>): void {
  const work = mkdtempSync(join(tmpdir(), 'kortix-cr-revert-checks-'));
  workDirs.push(work);
  git(work, 'clone', '-q', '--branch', 'main', upstream.repoUrl, '.');
  for (const [path, content] of Object.entries(files)) writeFileSync(join(work, path), content);
  git(work, 'add', '-A');
  git(work, 'commit', '-q', '-m', `change ${Object.keys(files).join(', ')}`);
  git(work, 'push', '-q', 'origin', `HEAD:refs/heads/${branch}`);
}

const mainTip = () => git(upstream.repoUrl, 'rev-parse', 'main').trim();
const fileOnMain = (path: string) => git(upstream.repoUrl, 'show', `main:${path}`);

const post = (path: string, key: string, body: Record<string, unknown> = {}) =>
  app.request(`/v1/projects/${PROJECT}/change-requests/${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

async function mergedRequest(number: number, files: Record<string, string>): Promise<void> {
  pushCommit(`cr-${number}`, files);
  await db.insert(changeRequests).values({
    accountId: ACCOUNT,
    projectId: PROJECT,
    number,
    title: `Change ${number}`,
    baseRef: 'main',
    headRef: `cr-${number}`,
    status: 'open',
    createdBy: MANAGER,
  });
  const merged = await post(`${number}/merge`, boundKey);
  expect(merged.status, await merged.text()).toBe(200);
}

async function revertOf(number: number): Promise<string | null> {
  const [row] = await db
    .select({ sha: changeRequests.revertCommitSha })
    .from(changeRequests)
    .where(and(eq(changeRequests.projectId, PROJECT), eq(changeRequests.number, number)));
  return row?.sha ?? null;
}

beforeAll(async () => {
  upstream = createLocalGitUpstream('cr-revert-checks', { 'kortix.yaml': INVALID_MANIFEST, 'config.ts': CONFIG_WITH_KEY });
  await db.execute(sql`alter table kortix.account_tokens add column if not exists agent_grant jsonb`);
  await db.execute(sql`alter table kortix.account_tokens add column if not exists session_id text`);
  await db.execute(sql`alter table kortix.account_tokens add column if not exists service_account_id uuid`);
  await db.insert(accounts).values({ accountId: ACCOUNT, name: 'cr-revert-checks-test' });
  await db.insert(projects).values({ projectId: PROJECT, accountId: ACCOUNT, name: 'cr-revert-checks-test-project', repoUrl: upstream.repoUrl });
  await insertIntoView(db, accountMembers, [{ userId: MANAGER, accountId: ACCOUNT, accountRole: 'member', isSuperAdmin: false }]);
  await insertIntoView(db, projectMembers, [{ accountId: ACCOUNT, projectId: PROJECT, userId: MANAGER, projectRole: 'manager' }]);
  const bound = await createAccountToken({ accountId: ACCOUNT, userId: MANAGER, projectId: PROJECT, name: 'cr-revert-checks-bound' });
  const personal = await createAccountToken({ accountId: ACCOUNT, userId: MANAGER, name: 'cr-revert-checks-personal' });
  minted.push(bound.tokenId, personal.tokenId);
  boundKey = bound.secretKey;
  personalKey = personal.secretKey;
  // #1 fixes kortix.yaml; #2 removes the key. Both merge: neither adds a key,
  // and each leaves a valid kortix.yaml.
  await mergedRequest(1, { 'kortix.yaml': VALID_MANIFEST });
  await mergedRequest(2, { 'config.ts': CONFIG_WITHOUT_KEY });
});

afterAll(async () => {
  for (const tokenId of minted) await db.execute(sql`delete from kortix.account_tokens where token_id = ${tokenId}`);
  await db.delete(projects).where(eq(projects.accountId, ACCOUNT));
  await db.delete(accounts).where(eq(accounts.accountId, ACCOUNT));
  upstream.remove();
  for (const dir of workDirs) rmSync(dir, { recursive: true, force: true });
});

describe('a revert gets the checks a merge gets', () => {
  test('a revert whose result has an invalid kortix.yaml answers 422 MANIFEST_INVALID; main keeps the valid one', async () => {
    const tip = mainTip();
    const res = await post('1/revert', boundKey);
    const body = (await res.json()) as { code?: string; error?: string; issues?: Array<{ path: string }> };
    expect(res.status, JSON.stringify(body)).toBe(422);
    expect(body.code).toBe('MANIFEST_INVALID');
    expect(body.error).toBe('Manifest validation failed — revert blocked.');
    expect(body.issues?.map((issue) => issue.path)).toContain('agents.worker.model');
    expect(mainTip()).toBe(tip);
    expect(fileOnMain('kortix.yaml')).toBe(VALID_MANIFEST);
    expect(await revertOf(1)).toBeNull();
  });

  test('a revert that brings back a key answers 409 CR_SECRET_DETECTED, never the value; main unchanged', async () => {
    const tip = mainTip();
    const res = await post('2/revert', boundKey);
    const text = await res.text();
    expect(text).not.toContain(TOKEN);
    const body = JSON.parse(text) as { code?: string; error?: string; findings?: Array<{ file: string; line: number; rule: string }> };
    expect(res.status, text).toBe(409);
    expect(body.code).toBe('CR_SECRET_DETECTED');
    expect(body.error).toEndWith('Nothing was reverted.');
    expect(body.findings).toEqual([expect.objectContaining({ file: 'config.ts', line: 2, rule: 'github_token' })]);
    expect(mainTip()).toBe(tip);
    expect(fileOnMain('config.ts')).toBe(CONFIG_WITHOUT_KEY);
    expect(await revertOf(2)).toBeNull();
  });

  test('a workspace-bound key may not override the secret check: 403 CR_SECRET_OVERRIDE_REFUSED; main unchanged', async () => {
    const tip = mainTip();
    const res = await post('2/revert', boundKey, { allow_secrets: true });
    const body = (await res.json()) as { code?: string };
    expect(res.status, JSON.stringify(body)).toBe(403);
    expect(body.code).toBe('CR_SECRET_OVERRIDE_REFUSED');
    expect(mainTip()).toBe(tip);
  });

  test('the person overrides with allow_secrets: the revert lands and its audit row records the override', async () => {
    const res = await post('2/revert', personalKey, { allow_secrets: true });
    const body = (await res.json()) as { revert: { commit_sha: string } };
    expect(res.status, JSON.stringify(body)).toBe(200);
    expect(mainTip()).toBe(body.revert.commit_sha);
    expect(fileOnMain('config.ts')).toBe(CONFIG_WITH_KEY);
    expect(await revertOf(2)).toBe(body.revert.commit_sha);

    await flushAuditEvents({ waitMs: 2_000 });
    const [row] = await db
      .select()
      .from(auditEvents)
      .where(and(eq(auditEvents.projectId, PROJECT), eq(auditEvents.action, 'change_request.revert'), eq(auditEvents.outcome, 'success')));
    expect(row?.actorUserId).toBe(MANAGER);
    expect(row?.metadata).toMatchObject({
      change_request: { number: 2 },
      revert_commit_sha: body.revert.commit_sha,
      secret_override: { by: MANAGER, findings_total: 1, findings: [expect.objectContaining({ file: 'config.ts', rule: 'github_token' })] },
    });
    expect(JSON.stringify(row?.metadata)).not.toContain(TOKEN);
  });
});
