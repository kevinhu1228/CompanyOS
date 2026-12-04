import { test, expect } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalMigrationUrl, copyMigrationRefs } from './git-migration-copy';

test('canonical provider URLs reject credential, SSRF and cross-provider destinations', () => {
  expect(canonicalMigrationUrl('gitlab', 'https://gitlab.com/group/sub/repo')).toBe('https://gitlab.com/group/sub/repo.git');
  for (const url of ['http://github.com/a/b', 'https://localhost/a/b', 'https://secret@github.com/a/b',
    'https://github.com:8443/a/b', 'https://gitlab.com/a/b', 'https://github.com/a/b?token=secret']) {
    expect(() => canonicalMigrationUrl('github', url)).toThrow();
  }
});

test('real Git copies branches, annotated tags and custom refs; retry is safe and conflicts do not overwrite', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'git-migration-test-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  try {
    git('init', '-b', 'trunk', 'work');
    git('-C', 'work', 'config', 'user.name', 'Test');
    git('-C', 'work', 'config', 'user.email', 'test@example.com');
    await writeFile(join(dir, 'work', 'kortix.yaml'), 'name: test\n');
    git('-C', 'work', 'add', '.'); git('-C', 'work', 'commit', '-m', 'root');
    git('-C', 'work', 'branch', 'feature'); git('-C', 'work', 'tag', '-a', 'v1', '-m', 'release');
    git('-C', 'work', 'update-ref', 'refs/kortix/snapshot', 'HEAD');
    git('clone', '--mirror', 'work', 'source.git'); git('init', '--bare', 'target.git');
    const source = { url: join(dir, 'source.git'), headers: {} };
    const target = { url: join(dir, 'target.git'), headers: {} };
    // A previous attempt can stop after creating only some refs.
    git('--git-dir=source.git', 'push', target.url, 'refs/heads/trunk:refs/heads/trunk');
    expect(await copyMigrationRefs(source, target)).toBe(4);
    expect(git('ls-remote', '--refs', target.url)).toBe(git('ls-remote', '--refs', source.url));
    expect(await copyMigrationRefs(source, target)).toBe(4);
    git('--git-dir=source.git', 'update-ref', 'refs/pull/1/head', 'refs/heads/trunk');
    expect(await copyMigrationRefs(source, target, 'github')).toBe(4);
    expect(git('ls-remote', '--refs', target.url)).not.toContain('refs/pull/');
    expect(git('ls-remote', '--refs', target.url)).toContain('refs/kortix/snapshot');
    expect(git('ls-remote', '--refs', source.url)).toContain('refs/pull/1/head');
    git('--git-dir=target.git', 'update-ref', 'refs/heads/unrelated', 'refs/heads/trunk');
    const before = git('ls-remote', '--refs', target.url);
    await expect(copyMigrationRefs(source, target)).rejects.toThrow('unrelated refs');
    expect(git('ls-remote', '--refs', target.url)).toBe(before);
    expect(git('ls-remote', '--refs', source.url)).toContain('refs/tags/v1');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('retry after a failed cutover fast-forwards refs the source advanced; diverged refs and moved tags are refused', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'git-migration-retry-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const commit = (parent: string, message: string) => git('--git-dir=source.git', '-c', 'user.name=Test', '-c', 'user.email=test@example.com',
    'commit-tree', git('--git-dir=source.git', 'mktree'), '-p', parent, '-m', message);
  try {
    git('init', '--bare', 'source.git'); git('init', '--bare', 'target.git');
    const root = git('--git-dir=source.git', '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit-tree', git('--git-dir=source.git', 'mktree'), '-m', 'root');
    git('--git-dir=source.git', 'update-ref', 'refs/heads/main', root);
    git('--git-dir=source.git', 'update-ref', 'refs/tags/v1', root);
    const source = { url: join(dir, 'source.git'), headers: {} };
    const target = { url: join(dir, 'target.git'), headers: {} };
    expect(await copyMigrationRefs(source, target)).toBe(2);
    // Cutover failed, the source stayed canonical and a session pushed a descendant commit.
    const advanced = commit(root, 'after failed cutover');
    git('--git-dir=source.git', 'update-ref', 'refs/heads/main', advanced);
    expect(await copyMigrationRefs(source, target)).toBe(2);
    expect(git('ls-remote', '--refs', target.url)).toBe(git('ls-remote', '--refs', source.url));
    // A destination commit the source does not contain is never overwritten.
    const foreign = git('--git-dir=target.git', '-c', 'user.name=Other', '-c', 'user.email=o@example.com', 'commit-tree', git('--git-dir=target.git', 'mktree'), '-m', 'foreign');
    git('--git-dir=target.git', 'update-ref', 'refs/heads/main', foreign);
    git('--git-dir=source.git', 'update-ref', 'refs/heads/main', commit(git('--git-dir=source.git', 'rev-parse', 'refs/heads/main'), 'later'));
    const diverged = git('ls-remote', '--refs', target.url);
    await expect(copyMigrationRefs(source, target)).rejects.toThrow('unrelated refs');
    expect(git('ls-remote', '--refs', target.url)).toBe(diverged);
    // A tag never moves, even forward.
    git('--git-dir=target.git', 'update-ref', 'refs/heads/main', advanced);
    git('--git-dir=source.git', 'update-ref', 'refs/tags/v1', 'refs/heads/main');
    await expect(copyMigrationRefs(source, target)).rejects.toThrow('unrelated refs');
    expect(git('ls-remote', target.url, 'refs/tags/v1')).toContain(root);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('Git failures never expose credentials in error messages', async () => {
  await expect(copyMigrationRefs({ url: '/does-not-exist/secret-token', headers: { Authorization: 'secret-token' } },
    { url: '/also-missing', headers: {} })).rejects.toThrow('Git migration transfer failed; verify repository access and retry');
});

test('inherited Git URL rewrites and executable template hooks cannot alter migration', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'git-migration-env-'));
  const names = ['GIT_CONFIG_PARAMETERS', 'GIT_TEMPLATE_DIR'];
  const before = new Map(names.map(name => [name, process.env[name]]));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  try {
    git('init', '--bare', 'source.git'); git('init', '--bare', 'target.git');
    const tree = git('--git-dir=source.git', 'mktree');
    const sha = git('--git-dir=source.git', '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit-tree', tree, '-m', 'root');
    git('--git-dir=source.git', 'update-ref', 'refs/heads/main', sha);
    const { mkdir, chmod } = await import('node:fs/promises');
    await mkdir(join(dir, 'template', 'hooks'), { recursive: true });
    const marker = join(dir, 'hook-ran');
    await writeFile(join(dir, 'template', 'hooks', 'pre-push'), `#!/bin/sh\ntouch '${marker}'\nexit 1\n`);
    await chmod(join(dir, 'template', 'hooks', 'pre-push'), 0o755);
    process.env.GIT_TEMPLATE_DIR = join(dir, 'template');
    process.env.GIT_CONFIG_PARAMETERS = `'url.${join(dir, 'missing')}.insteadOf=${join(dir, 'source.git')}'`;
    expect(await copyMigrationRefs({ url: join(dir, 'source.git'), headers: {} }, { url: join(dir, 'target.git'), headers: {} })).toBe(1);
    const { existsSync } = await import('node:fs');
    expect(existsSync(marker)).toBe(false);
  } finally {
    for (const [name, value] of before) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    await rm(dir, { recursive: true, force: true });
  }
});
