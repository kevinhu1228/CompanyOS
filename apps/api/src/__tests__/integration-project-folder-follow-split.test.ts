/**
 * Integration test (real Postgres, Platinum faked at `fetch`), with the IAM
 * memos on (`KORTIX_TTL_MEMO_IN_TESTS`, shared/ttl-memo.ts): a workspace
 * split reversed brings the keeper's boxes in line before the reverse returns
 * (Config Volume Plan P6.1, workspaces/split/split-runner.ts
 * `reverseWorkspaceSplitRun`).
 *
 * After the split the keeper is the account's one workspace, so a member
 * reaches it at the member tier (`project.read`, `project.gitops.read`;
 * iam/authorize.ts `effectiveProjectRole`). The launcher's own role holds the
 * other rights a landing session needs: the box holds `/drives/project`
 * read-write. The reverse returns the other project, the keeper loses the
 * tier, and the box remounts `/Project` read-only. The memos are on, so the
 * box follows only after the reverse dropped the account's cached workspace
 * facts, which planned the box with the tier.
 */
process.env.KORTIX_TTL_MEMO_IN_TESTS = '1';
import { expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';

const { projects, workspaceSplitRuns } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { applyWorkspaceSplitRun, planWorkspaceSplits, reverseWorkspaceSplitRun } = await import('../workspaces/split/split-runner');
const { MERGER_ACTIONS, bindRole, customRole, expectReadOnly, installFollowSuite, person, runningBox, world } = await import('./helpers/project-folder-follow');

installFollowSuite('project-folder-follow-split');

/** {@link MERGER_ACTIONS} without the two rights of the member tier. */
const LANDER_ACTIONS = MERGER_ACTIONS.filter((action) => action !== 'project.read' && action !== 'project.gitops.read');

/** The projects of these tests deploy no App: the move copies no site blob. */
const NO_SITES = { put: async () => {}, open: async () => null, remove: async () => {} };

test("a split reversed: the keeper's box, which a member's session holds through the member tier, remounts /Project read-only", async () => {
  const w = await world('split-reverse');
  const launcher = await person(w, 'launcher');
  await bindRole(w, { type: 'user', id: launcher.userId }, await customRole(w, 'lander', LANDER_ACTIONS));
  // The world's project keeps the account: it is the one opened last.
  await db.update(projects).set({ lastOpenedAt: new Date() }).where(eq(projects.projectId, w.projectId));
  await planWorkspaceSplits({ accountIds: [w.accountId] });
  const [run] = await db.select({ runId: workspaceSplitRuns.runId }).from(workspaceSplitRuns).where(eq(workspaceSplitRuns.projectId, w.otherProjectId!));
  expect(await applyWorkspaceSplitRun(run!.runId, { siteStorage: NO_SITES })).toBe('done');
  const box = await runningBox(w, launcher);
  await reverseWorkspaceSplitRun(run!.runId);
  await expectReadOnly(box);
});
