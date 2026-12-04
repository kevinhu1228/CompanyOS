import { eq } from 'drizzle-orm';
import { db } from '../../shared/db';
import { projectsView } from '../../workspaces/rows';

/**
 * The three git columns of a project's `projectsView` row, and its `metadata`;
 * undefined when the project is gone. `metadata` lets the config store decide
 * the `config_volume` flag with no second query (`configSourceFor`).
 */
export async function loadGitProjectRow(projectId: string) {
  const [project] = await db
    .select({
      repoUrl: projectsView.repoUrl,
      defaultBranch: projectsView.defaultBranch,
      manifestPath: projectsView.manifestPath,
      metadata: projectsView.metadata,
    })
    .from(projectsView)
    .where(eq(projectsView.projectId, projectId))
    .limit(1);
  return project;
}
