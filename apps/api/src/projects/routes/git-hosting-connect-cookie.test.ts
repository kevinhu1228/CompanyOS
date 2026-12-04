/**
 * KRTX-5409: the OAuth browser-binding cookie must reach the public callback.
 * Behind the load balancer the request URL is http and carries no public path
 * prefix, so the cookie takes its path and Secure flag from the callback URL.
 */
import { expect, mock, test } from 'bun:test';

const PROJECT_ID = '00000000-0000-4000-a000-000000005409';
const config = await import('../../config');
mock.module('../../config', () => ({ ...config, config: { ...config.config, KORTIX_URL: 'https://api.example.test/prefix', KORTIX_OAUTH_CALLBACK_ORIGIN: undefined } }));
mock.module('../lib/git-admin-scope', () => ({
  gitAdminScope: async () => ({ projectId: PROJECT_ID, accountId: 'account-1', userId: 'user-1', projectRole: 'owner', effectiveRole: 'owner' }),
}));
const hosting = await import('../git-hosting');
mock.module('../git-hosting', () => ({ ...hosting, startGitHostingConnection: async () => ({ authorization_url: 'https://gitlab.com/oauth/authorize', connection_id: 'connection-1' }) }));

const { projectsApp } = await import('../lib/app');
(await import('./git-hosting')).registerGitHostingRoutes();

test('the binding cookie is Secure and scoped to the public callback path, prefix included', async () => {
  const response = await projectsApp.request(`http://internal.example/${PROJECT_ID}/git/providers/gitlab/connect`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  });
  expect(response.status).toBe(200);
  const cookie = response.headers.get('set-cookie') ?? '';
  expect(cookie).toStartWith('kortix_git_oauth=');
  expect(cookie).toContain('Path=/prefix/v1/connectors/oauth2/callback');
  expect(cookie).toContain('Secure');
  expect(cookie).toContain('HttpOnly');
});
