/**
 * KRTX-5409: a host-driven push checks the Git migration lock, then pushes
 * after releasing it, so a slow push never pins a database connection. It
 * checks again after the push: a cutover that committed meanwhile fails the
 * write. The lock itself is exercised against PostgreSQL in
 * git-migration-lock.integration.test.ts.
 */
import { afterAll, expect, mock, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const REPO = 'https://github.com/synthetic/workspace.git';
let currentRepoUrl = REPO;
let lockHeld = false;
let cutoverDuringPush = false;
let pushedSha = '';
const pushes: boolean[] = [];

mock.module('../lib/git-migration-lock', () => ({
  withProjectGitWrite: async (_projectId: string, action: () => Promise<unknown>) => {
    lockHeld = true;
    try { return await action(); } finally { lockHeld = false; }
  },
  GitMigrationBusyError: class GitMigrationBusyError extends Error {},
}));
const realDb = await import('../../shared/db');
mock.module('../../shared/db', () => ({ ...realDb, hasDatabase: true, db: {
  select: () => ({ from: () => ({ where: async () => [{ repoUrl: currentRepoUrl, metadata: {} }] }) }),
} }));
const realGit = await import('../lib/git');
mock.module('../lib/git', () => ({ ...realGit, resolveProjectUpstream: async () => ({ url: currentRepoUrl, headers: {} }) }));
const realConfigVolume = await import('../lib/config-volume-head');
mock.module('../lib/config-volume-head', () => ({ ...realConfigVolume, assertConfigWriteAllowed: async () => {} }));

// A local repository stands in for the mirror. Only the push and the remote
// tip read are stood in for: the push "lands" on the retained source.
const mirror = mkdtempSync(join(tmpdir(), 'kortix-migration-push-'));
const git = (...args: string[]) => execFileSync('git', args, { cwd: mirror, encoding: 'utf8' }).trim();
git('init', '-q', '-b', 'main', '.');
git('-c', 'user.name=Synthetic', '-c', 'user.email=synthetic', 'commit', '-q', '--allow-empty', '-m', 'Seed');
git('branch', 'feature');
const realMirror = await import('./mirror');
// Captured before the mock: Bun updates the module namespace in place.
const { runGit: realRunGit, runGitCapture: realRunGitCapture } = realMirror;
mock.module('./mirror', () => ({
  ...realMirror,
  refreshMirror: async () => mirror,
  runGit: async (...args: Parameters<typeof realRunGit>) => {
    if (args[0][0] !== 'push') return realRunGit(...args);
    pushes.push(lockHeld);
    pushedSha = args[0].at(-1)?.split(':')[0] ?? '';
    if (cutoverDuringPush) currentRepoUrl = 'https://gitlab.com/synthetic/destination.git';
    return '';
  },
  runGitCapture: async (...args: Parameters<typeof realRunGitCapture>) => args[0][0] === 'ls-remote'
    ? { exitCode: 0, stdout: `${pushedSha}\trefs/heads/feature\n`, stderr: '' }
    : realRunGitCapture(...args),
}));

const { authGitPush, commitMultipleFilesToBranch } = await import('./commit-writer');
const project = { projectId: 'synthetic-project', repoUrl: REPO, defaultBranch: 'main', manifestPath: 'kortix.yaml' };
const reset = () => { pushes.length = 0; currentRepoUrl = REPO; cutoverDuringPush = false; };
afterAll(() => rmSync(mirror, { recursive: true, force: true }));

test('the push runs after the migration lock is released', async () => {
  reset();
  await authGitPush(project, mirror, ['push', 'origin', 'HEAD:refs/heads/main']);
  expect(pushes).toEqual([false]);
});

test('a repository moved by a migration refuses the push before it runs', async () => {
  reset();
  currentRepoUrl = 'https://gitlab.com/synthetic/destination.git';
  await expect(authGitPush(project, mirror, ['push'])).rejects.toThrow('Project repository changed');
  expect(pushes).toEqual([]);
});

test('a cutover that commits while the push runs fails the write', async () => {
  reset();
  cutoverDuringPush = true;
  await expect(authGitPush(project, mirror, ['push', 'origin', 'HEAD:refs/heads/main'])).rejects.toThrow('Project repository changed');
  expect(pushes).toEqual([false]);
});

test('a leased write a cutover overtook fails, although the old remote shows its commit', async () => {
  reset();
  cutoverDuringPush = true;
  const expectedCommit = git('rev-parse', 'feature');
  await expect(commitMultipleFilesToBranch(project, {
    files: [{ path: 'notes.md', content: 'synthetic\n' }], message: 'Edit', branch: 'feature', expectedCommit,
  })).rejects.toThrow('Project repository changed');
  expect(pushes).toEqual([false]);
});
