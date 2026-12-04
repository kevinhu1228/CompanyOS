/**
 * KRTX-5409: GitLab's `POST /projects` takes `namespace_id` as a numeric group
 * ID. The UI asks for the group ID; a path must fail here, before GitLab.
 */
import { expect, mock, test } from 'bun:test';

const requests: Array<{ url: string; body: unknown }> = [];
mock.module('../shared/ssrf-guard', () => ({
  safeEgressFetch: async (url: string, init: { body?: string }) => {
    requests.push({ url, body: init.body ? JSON.parse(init.body) : undefined });
    return new Response(JSON.stringify({ id: 9, name: 'repo', path_with_namespace: 'group/repo', http_url_to_repo: 'https://gitlab.com/group/repo.git', visibility: 'private' }));
  },
}));
const { gitHostingRepositories } = await import('./git-hosting');

test('a GitLab group ID is sent as the numeric namespace_id', async () => {
  requests.length = 0;
  await gitHostingRepositories('gitlab', 'synthetic-token', { create: { name: 'repo', namespace: '42' } });
  expect(requests).toEqual([{ url: 'https://gitlab.com/api/v4/projects', body: { name: 'repo', visibility: 'private', namespace_id: 42 } }]);
});

test('a GitLab group path is refused before any request', async () => {
  requests.length = 0;
  await expect(gitHostingRepositories('gitlab', 'synthetic-token', { create: { name: 'repo', namespace: 'my-group' } })).rejects.toThrow('GitLab group ID');
  expect(requests).toEqual([]);
});

test('no namespace creates under the GitLab user', async () => {
  requests.length = 0;
  await gitHostingRepositories('gitlab', 'synthetic-token', { create: { name: 'repo' } });
  expect(requests[0]?.body).toEqual({ name: 'repo', visibility: 'private' });
});
