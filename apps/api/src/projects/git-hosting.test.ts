import { describe, expect, test } from 'bun:test';
import { normalizeGitHostingRepository, gitHostingConfiguration } from './git-hosting';
import { kortixOAuthClients } from '../connectors/kortix-oauth-clients';

describe('Git hosting repository boundary', () => {
  test('normalizes all supported providers without exposing provider payload fields', () => {
    const fixtures = [
      ['github', { id: 1, name: 'repo', full_name: 'example/repo', clone_url: 'https://github.com/example/repo.git', private: true }],
      ['gitlab', { id: 2, name: 'repo', path_with_namespace: 'example/repo', http_url_to_repo: 'https://gitlab.com/example/repo.git', visibility: 'private' }],
      ['bitbucket', { uuid: '{synthetic}', name: 'repo', full_name: 'example/repo', links: { clone: [{ name: 'https', href: 'https://bitbucket.org/example/repo.git' }] }, is_private: true }],
    ] as const;
    for (const [provider, fixture] of fixtures) {
      const repo = normalizeGitHostingRepository(provider, { ...fixture, access_token: 'never-return' });
      expect(repo.full_name).toBe('example/repo');
      expect(repo.private).toBe(true);
      expect(Object.keys(repo).sort()).toEqual(['clone_url','default_branch','full_name','id','name','private']);
    }
  });
  test('rejects credentials and foreign hosts in upstream clone URLs', () => {
    for (const clone_url of ['https://token@github.com/example/repo.git', 'https://github.com.evil.example/repo.git', 'http://github.com/example/repo.git']) {
      expect(() => normalizeGitHostingRepository('github', { clone_url })).toThrow();
    }
  });
  test('missing configuration returns names only', () => {
    kortixOAuthClients('{}');
    const result = gitHostingConfiguration('gitlab');
    expect(result.provider).toBe('gitlab');
    if (!result.configured) expect(result.missing_secrets).toEqual(['KORTIX_OAUTH_CLIENTS.gitlab.client_id', 'KORTIX_OAUTH_CLIENTS.gitlab.client_secret']);
  });
});
