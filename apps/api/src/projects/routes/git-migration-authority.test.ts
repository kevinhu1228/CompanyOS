/** The migration route requires account owner/admin, like every Git hosting surface: a manager's leaf capabilities are not enough. */
import { beforeEach, expect, mock, test } from 'bun:test';

const PROJECT_ID = '00000000-0000-4000-a000-000000005409';
let accountRole = 'manager';
let migrations = 0;
const access = await import('../lib/access');
mock.module('../lib/access', () => ({
  ...access,
  loadProjectForUser: async () => ({ userId: 'user-1', row: { projectId: PROJECT_ID, accountId: 'account-1' }, projectRole: 'manager', effectiveRole: 'manager' }),
  getAccountMembership: async () => ({ accountId: 'account-1', accountRole }),
  assertProjectCapability: async () => {},
}));
mock.module('../lib/git-migration', () => ({ migrateProjectGit: async () => { migrations++; throw new Error('stop after authorization'); } }));

const { projectsApp } = await import('../lib/app');
(await import('./git-migration')).registerGitMigrationRoutes();
const migrate = () => projectsApp.request(`/${PROJECT_ID}/git/migrate`, { method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ provider: 'github', repo_url: 'https://github.com/acme/app', expected_repo_url: 'https://github.com/acme/app', token: 'synthetic' }) });

beforeEach(() => { migrations = 0; });

test('a manager holding settings and connector write is refused before any transfer', async () => {
  accountRole = 'manager';
  expect((await migrate()).status).toBe(403);
  expect(migrations).toBe(0);
});

test.each(['owner', 'admin'])('an account %s reaches the transfer', async role => {
  accountRole = role;
  expect((await migrate()).status).toBe(400);
  expect(migrations).toBe(1);
});
