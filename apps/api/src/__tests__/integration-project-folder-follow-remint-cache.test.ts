/**
 * Integration test (real Postgres, a real git upstream, Platinum faked at
 * `fetch`), with the IAM memos on (`KORTIX_TTL_MEMO_IN_TESTS`,
 * shared/ttl-memo.ts): a re-mint drops the cached bindings of the tokens it
 * rewrote before the box follows (projects/lib/session-token-grant.ts
 * `followWrittenGrant`). The box is planned from the new grant, not from the
 * binding cached when it was planned before (Config Volume Plan P6.1).
 *
 * Under `bun test` the memos are off unless the switch is set before the IAM
 * modules load: this file sets it first and imports the rest after. A grant
 * written past the re-mint, after it, is not seen while the binding the
 * follow cached lives: that step proves the memos are on.
 */
process.env.KORTIX_TTL_MEMO_IN_TESTS = '1';
import { afterAll, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';

const { accountTokens } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { followRepositoryAccess } = await import('../drives/service');
const { remintGrantForAgentSwitch } = await import('../projects/lib/session-token-grant');
const { cleanupFixtures, platinum } = await import('./helpers/config-import');
const { MERGE_GRANT, expectLost, installFollowSuite, person, projectRequests, runningBox } = await import('./helpers/project-folder-follow');
const { remintWorld } = await import('./helpers/project-folder-follow-remint');

installFollowSuite('project-folder-follow-remint-cache');
afterAll(cleanupFixtures);

test("a prompt runs an agent that holds no action while the token's binding is cached: the box detaches /Project", async () => {
  const w = await remintWorld('cached-binding');
  // Planning the box cached the token's binding, which holds the merge grant.
  const box = await runningBox(w, await person(w, 'launcher', { projectRole: 'manager' }));
  const decision = await remintGrantForAgentSwitch({ projectId: w.projectId, sessionId: box.sessionId, sessionAgent: 'helper', requestedAgent: 'outsider' });
  expect(decision.action).toBe('write');
  await expectLost(box);
  // The memos are on: the merge grant written past the re-mint is not seen while the binding the follow cached lives.
  await db.update(accountTokens).set({ agentGrant: MERGE_GRANT }).where(eq(accountTokens.tokenId, box.tokenId));
  platinum.reset();
  await followRepositoryAccess(box.sessionId, w.projectId);
  expect(projectRequests(box)).toEqual([]);
});
