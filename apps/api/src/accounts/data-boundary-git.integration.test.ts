import { afterAll, beforeAll, expect, test } from 'bun:test';
import { projectGitConnections } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { removeSeeded, seedProject, type SeededProject } from '../__tests__/helpers/integration-fixtures';
import { dataBoundaryStatus } from './data-boundary';

let workspace: SeededProject;
beforeAll(async () => {
  workspace = await seedProject('git-boundary');
  await db.insert(projectGitConnections).values({
    projectId: workspace.project_id, accountId: workspace.account_id,
    provider: 'github', repoUrl: 'https://github.com/synthetic-managed/workspace.git',
    managed: true, defaultBranch: 'main', authMethod: 'managed', status: 'connected',
  });
});
afterAll(async () => { await removeSeeded([workspace]); });

test('managed Git needs migration and an owned GitHub repository completes that item without making a location claim', async () => {
  const managed = (await dataBoundaryStatus(workspace.account_id)).parts.find((part) => part.id === 'workspace_config');
  expect(managed?.state).toBe('open');
  expect(managed?.detail).toContain('your own Git');
  expect(managed?.detail).not.toMatch(/GitHub|United States|EU storage/i);
  await db.update(projectGitConnections).set({ managed: false }).where(eq(projectGitConnections.projectId, workspace.project_id));
  const owned = (await dataBoundaryStatus(workspace.account_id)).parts.find((part) => part.id === 'workspace_config');
  expect(owned?.state).toBe('depends');
  expect(owned?.detail).toContain('your own Git');
  expect(owned?.detail).not.toMatch(/GitHub|United States|stored in the EU/i);
});
