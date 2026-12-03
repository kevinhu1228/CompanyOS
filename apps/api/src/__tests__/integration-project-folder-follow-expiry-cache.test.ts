/**
 * Integration test (real Postgres, Platinum faked at `fetch`), with the IAM
 * memos on (`KORTIX_TTL_MEMO_IN_TESTS`, shared/ttl-memo.ts): a grant lapses
 * while its holder's verdict is cached. The expiry sweep busts that cache
 * before its follow (iam/expiry-sweeper.ts), so the box detaches `/Project`
 * (Config Volume Plan P6.1).
 *
 * Under `bun test` the memos are off unless the switch is set before the IAM
 * modules load: this file sets it first and imports the rest after. A follow
 * between the lapse and the sweep keeps the box, because every read filters a
 * lapsed grant out and only the cached verdict still says write: that step
 * proves the memos are on.
 */
process.env.KORTIX_TTL_MEMO_IN_TESTS = '1';
import { test } from 'bun:test';
import { eq, sql } from 'drizzle-orm';

const { roleAssignments } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { runGrantExpirySweepOnce } = await import('../iam/expiry-sweeper');
const { followAccessChange } = await import('../drives/service');
const { MERGER_ACTIONS, bindRole, customRole, expectKept, expectLost, installFollowSuite, person, runningBox, world } = await import(
  './helpers/project-folder-follow'
);

installFollowSuite('project-folder-follow-expiry-cache');

test("the launcher's role lapses while its verdict is cached: the expiry sweep still detaches /Project", async () => {
  const w = await world('lapsed-cached');
  const launcher = await person(w, 'launcher');
  const role = await customRole(w, 'merger', MERGER_ACTIONS);
  const policy = await bindRole(w, { type: 'user', id: launcher.userId }, role, new Date(Date.now() + 3_600_000));
  const box = await runningBox(w, launcher);
  // The level is read while the grant holds: its verdict is cached now.
  await followAccessChange({ accountId: w.accountId });
  await expectKept(box);
  // The grant lapses; the sweep has not run yet.
  await db
    .update(roleAssignments)
    .set({ expiresAt: sql`now() - interval '1 minute'`, updatedAt: sql`now() - interval '2 minutes'` })
    .where(eq(roleAssignments.assignmentId, policy));
  await followAccessChange({ accountId: w.accountId });
  await expectKept(box);
  await runGrantExpirySweepOnce();
  await expectLost(box);
});
