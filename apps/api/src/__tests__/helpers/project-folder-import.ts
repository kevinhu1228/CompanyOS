/**
 * Shared fixtures of the project folder import tests (Config Volume Plan
 * P6.1): a workspace whose config is imported, tokens for an operator and a
 * member, the route call, and the Drive volume as the fake Platinum holds it.
 *
 * `installProjectFolderImportSuite()` registers the file's hooks: the fake
 * Platinum with the Drive's file limit at {@link FILE_LIMIT}, an operator
 * (platform `admin`), and the cleanup.
 */
import { afterAll, afterEach, beforeAll } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { accountMembers, auditEvents, platformUserRoles, projects } from '@kortix/db';
import { and, eq, sql } from 'drizzle-orm';
import { findProjectDrive } from '../../drives/service';
import { importWorkspaceConfigFromGit } from '../../projects/config-volume/import';
import { PROJECT_FOLDER_IMPORT_AUDIT_ACTION } from '../../projects/config-volume/project-folder-import';
import { createAccountToken } from '../../repositories/account-tokens';
import { db } from '../../shared/db';
import { insertIntoView } from './compat-views';
import { type Fixture, cleanupFixtures, headOf, installFakePlatinum, platinum, pushRaw, removeFakePlatinum, workspace } from './config-import';

export const MEMBER = crypto.randomUUID();
export const OPERATOR = crypto.randomUUID();
const minted: string[] = [];

/** The Drive's file limit in these tests: `data/big.bin` (5,000 bytes) is over it. */
export const FILE_LIMIT = 4096;

export function installProjectFolderImportSuite(label: string): void {
  beforeAll(async () => {
    if (!process.env.TEST_DATABASE_URL) throw new Error(`Run through pnpm test -- --db-only ${label}`);
    await db.execute(sql`alter table kortix.account_tokens add column if not exists agent_grant jsonb`);
    await db.execute(sql`alter table kortix.account_tokens add column if not exists session_id text`);
    await db.execute(sql`alter table kortix.account_tokens add column if not exists service_account_id uuid`);
    await db.insert(platformUserRoles).values({ accountId: OPERATOR, role: 'admin' });
    installFakePlatinum();
    // Before the first read: the API caches Platinum's limits for 10 minutes.
    platinum.limits = { max_file_bytes: FILE_LIMIT };
  });
  afterAll(async () => {
    platinum.limits = null;
    removeFakePlatinum();
    for (const tokenId of minted) await db.execute(sql`delete from kortix.account_tokens where token_id = ${tokenId}`);
    await db.delete(platformUserRoles).where(eq(platformUserRoles.accountId, OPERATOR));
  });
  afterEach(cleanupFixtures);
}

/** Bytes that are not valid UTF-8: a text round trip would change them. */
export const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe, 0x00, 0xc3, 0x28, 0x80, 0x9f]);

export const CONFIG: Record<string, string> = { 'kortix.yaml': 'kortix_version: 3\n', 'agents/helper.md': 'You help.\n' };
export const CONTENT: Record<string, string | Buffer> = {
  'memory/notes.md': '# Notes\n',
  'memory/people/ana.md': 'Ana likes tea.\n',
  'apps/site/index.html': '<h1>Site</h1>\n',
  'apps/site/logo.png': PNG,
  'apps/site/build.sh': '#!/bin/sh\necho build\n',
  'docs/guide.md': '# Guide\n',
  'docs/faq.md': '# FAQ\n',
};
/** Where each file of CONTENT lands. */
export const ON_DRIVE: Record<string, string> = {
  'memory/notes.md': '/Project/Memory/notes.md',
  'memory/people/ana.md': '/Project/Memory/people/ana.md',
  'apps/site/index.html': '/Project/Apps/site/index.html',
  'apps/site/logo.png': '/Project/Apps/site/logo.png',
  'apps/site/build.sh': '/Project/Apps/site/build.sh',
  'docs/guide.md': '/Project/docs/guide.md',
  'docs/faq.md': '/Project/docs/faq.md',
};
/** The fixture's uncopyable paths: over the Drive's file limit, a symlink, a submodule. */
export const UNCOPYABLE = [
  { path: 'data/big.bin', why: 'uncopyable' },
  { path: 'docs/latest.md', why: 'uncopyable' },
  { path: 'vendor/lib', why: 'uncopyable' },
];
export const bytesOf = (v: string | Buffer) => (typeof v === 'string' ? Buffer.from(v) : v);
/** The bytes of these paths of CONFIG and CONTENT together. */
export const sum = (paths: string[]) => paths.reduce((n, p) => n + bytesOf(CONTENT[p] ?? CONFIG[p]!).byteLength, 0);

/**
 * A workspace whose config is imported (the config volume holds the tip's
 * config files), with tokens for a member of its account and for an operator
 * who is also a member. By default it holds CONFIG and CONTENT,
 * `apps/site/build.sh` executable, `data/big.bin` over the Drive's file
 * limit, `docs/latest.md` a symlink and `vendor/lib` a submodule (`raw`).
 * `extra` changes the repository before the config import.
 */
export async function importedWorkspace(
  label: string,
  files: Record<string, string | Buffer> = { ...CONFIG, ...CONTENT, 'data/big.bin': Buffer.alloc(5000, 0x61) },
  raw = true,
  extra?: (repo: Fixture) => void,
) {
  const ws = await workspace(label, files);
  extra?.(ws.repo);
  if (raw) {
    pushRaw(ws.repo, [
      ['chmod', '+x', 'apps/site/build.sh'],
      ['ln', '-s', 'guide.md', 'docs/latest.md'],
      ['git', 'init', '--quiet', 'vendor/lib'],
      ['git', '-C', 'vendor/lib', 'commit', '--quiet', '--allow-empty', '-m', 'library'],
    ]);
  }
  await importWorkspaceConfigFromGit(ws.projectId);
  return { ...ws, ...(await tokensFor(ws.accountId)) };
}

/** Tokens for a member of the account and for an operator who is also a member. */
export async function tokensFor(accountId: string): Promise<{ member: string; operator: string }> {
  await insertIntoView(db, accountMembers, [
    { userId: MEMBER, accountId, accountRole: 'member', isSuperAdmin: false },
    { userId: OPERATOR, accountId, accountRole: 'member', isSuperAdmin: false },
  ]);
  const member = await createAccountToken({ accountId, userId: MEMBER, name: 'project-folder-member' });
  const operator = await createAccountToken({ accountId, userId: OPERATOR, name: 'project-folder-operator' });
  minted.push(member.tokenId, operator.tokenId);
  return { member: member.secretKey, operator: operator.secretKey };
}

export const postImport = async (projectId: string, bearer: string, dryRun = false) => {
  const { app } = await import('../../index');
  return app.request(`/v1/admin/api/projects/${projectId}/project-folder/import${dryRun ? '?dry_run=1' : ''}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${bearer}` },
  });
};

/** The files the Drive volume holds now (fake Platinum), by path. */
export async function driveFiles(projectId: string) {
  const drive = (await findProjectDrive(projectId))!;
  return headOf(platinum.volumes.get(drive.platinumVolumeName)!).files;
}

/**
 * Commit `path` through the index alone and push it: a path that differs from
 * another only in case, which a case-insensitive disk (macOS) cannot hold in
 * a working copy.
 */
export function commitIndexOnly(repo: Fixture, path: string, content: string): void {
  const seed = join(repo.root, 'seed');
  const env = { ...process.env, GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@kortix.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@kortix.invalid' };
  const git = (args: string[], input?: string) =>
    execFileSync('git', ['-c', 'core.ignorecase=false', ...args], { cwd: seed, env, ...(input ? { input } : {}) }).toString().trim();
  const blob = git(['hash-object', '-w', '--stdin'], content);
  git(['update-index', '--add', '--cacheinfo', `100644,${blob},${path}`]);
  git(['commit', '--quiet', '-m', 'index only']);
  git(['push', '--quiet', 'origin', 'HEAD:refs/heads/main']);
}

/** The import's own audit events of the project (a request row of a dry run has no `after`). */
export const importEvents = async (projectId: string) =>
  (await db.select().from(auditEvents).where(and(eq(auditEvents.projectId, projectId), eq(auditEvents.action, PROJECT_FOLDER_IMPORT_AUDIT_ACTION)))).filter((e) => e.after);

export const projectMetadata = async (projectId: string) =>
  (await db.select({ metadata: projects.metadata }).from(projects).where(eq(projects.projectId, projectId)))[0]!.metadata as Record<string, unknown>;
