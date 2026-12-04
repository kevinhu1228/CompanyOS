import { afterEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspectOwnRepository, ownGitDelegationDenial, ownGitUpstream, parseOwnGitSource, seedOwnRepository } from './own-host-provision';

const source = { source_workspace_id: '00000000-0000-4000-8000-000000000001', provider: 'github', connection_id: 'synthetic-connection' };
const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map(path => rm(path, { recursive: true, force: true }))); });

test('own Git source rejects ambiguous, credential-bearing, cross-host and malformed inputs', () => {
  for (const git of [null, {}, { ...source, repository: { clone_url: 'https://github.com/acme/repo.git' }, create: { name: 'repo' } }, ...['https://secret@github.com/acme/repo.git', 'https://gitlab.com/acme/repo.git', 'file:///tmp/repo', 'https://github.com/acme/repo?secret=x'].map(clone_url => ({ ...source, repository: { clone_url } }))]) {
    expect(() => parseOwnGitSource(git)).toThrow();
  }
  expect(parseOwnGitSource({ ...source, create: { name: 'example' } }).provider).toBe('github');
  expect(parseOwnGitSource({ ...source, repository: { clone_url: 'https://github.com/acme/repo.git' } }).connection_id).toBe(source.connection_id);
});

test('provider Git credentials use the provider username', () => {
  for (const [provider, username] of [['github', 'x-access-token'], ['gitlab', 'oauth2'], ['bitbucket', 'x-token-auth']] as const) {
    const auth = ownGitUpstream(provider, `https://${provider === 'bitbucket' ? 'bitbucket.org' : provider + '.com'}/example/repo.git`, 'synthetic-token').headers.Authorization;
    expect(Buffer.from(auth.slice(6), 'base64').toString()).toBe(`${username}:synthetic-token`);
  }
});

test('empty-only seed preserves existing refs, manifest and complete history', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'own-provision-test-'));
  dirs.push(dir);
  const repo = join(dir, 'repo.git');
  execFileSync('git', ['init', '--bare', repo]);
  const upstream = { url: `file://${repo}`, headers: { Authorization: 'Basic c3ludGhldGljOnRva2Vu' } };
  expect(await inspectOwnRepository(upstream, 'main')).toBe(false);
  await seedOwnRepository(upstream, 'main', [{ path: 'kortix.yaml', content: 'project:\n  name: example\nagents: {}\n' }]);
  const before = execFileSync('git', ['--git-dir', repo, 'show-ref']).toString();
  expect(await inspectOwnRepository(upstream, 'main')).toBe(true);
  await expect(seedOwnRepository(upstream, 'main', [{ path: 'kortix.yaml', content: 'replaced' }])).rejects.toThrow('no longer empty');
  expect(execFileSync('git', ['--git-dir', repo, 'show-ref']).toString()).toBe(before);
  expect(execFileSync('git', ['--git-dir', repo, 'rev-list', '--count', 'main']).toString().trim()).toBe('1');
});

test('nonempty repository without manifest is refused, not seeded', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'own-provision-test-'));
  dirs.push(dir);
  const repo = join(dir, 'repo.git');
  execFileSync('git', ['init', '--bare', repo]);
  const upstream = { url: `file://${repo}`, headers: { Authorization: 'Basic c3ludGhldGljOnRva2Vu' } };
  await seedOwnRepository(upstream, 'main', [{ path: 'README.md', content: 'existing content' }]);
  await expect(inspectOwnRepository(upstream, 'main')).rejects.toThrow();
  expect(execFileSync('git', ['--git-dir', repo, 'show', 'main:README.md']).toString()).toBe('existing content');
});

test('Git operations ignore inherited URL rewrites and protocol configuration', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'own-provision-test-'));
  dirs.push(dir);
  const repo = join(dir, 'repo.git');
  execFileSync('git', ['init', '--bare', repo]);
  const old = { count: Bun.env.GIT_CONFIG_COUNT, key: Bun.env.GIT_CONFIG_KEY_0, value: Bun.env.GIT_CONFIG_VALUE_0 };
  try {
    Bun.env.GIT_CONFIG_COUNT = '1';
    Bun.env.GIT_CONFIG_KEY_0 = 'url.ext::false.insteadOf';
    Bun.env.GIT_CONFIG_VALUE_0 = 'file://';
    expect(await inspectOwnRepository({ url: `file://${repo}`, headers: { Authorization: 'Basic synthetic' } }, 'main')).toBe(false);
  } finally {
    for (const [key, value] of [['GIT_CONFIG_COUNT', old.count], ['GIT_CONFIG_KEY_0', old.key], ['GIT_CONFIG_VALUE_0', old.value]] as const) {
      if (value === undefined) delete Bun.env[key]; else Bun.env[key] = value;
    }
  }
});

test('provider upstream rejects SSRF targets and embedded credentials', () => {
  for (const url of ['http://github.com/example/repo', 'https://127.0.0.1/example/repo', 'https://gitlab.com/example/repo', 'https://secret@github.com/example/repo']) expect(() => ownGitUpstream('github', url, 'synthetic')).toThrow();
});

test('cross-account delegation requires both owners while same-account admins retain access', () => {
  expect(ownGitDelegationDenial('source', 'admin')).toHaveProperty('status', 403);
  expect(ownGitDelegationDenial('source', 'owner', 'target', 'admin')).toHaveProperty('status', 403);
  expect(ownGitDelegationDenial('source', 'owner', 'target', 'owner')).toBeNull();
  expect(ownGitDelegationDenial('source', 'admin', 'source', 'admin')).toBeNull();
});
