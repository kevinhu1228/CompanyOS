/**
 * Integration test (real Postgres, a real git upstream, Platinum faked at
 * `fetch`): a re-mint that writes no grant re-plans no box, and a written
 * grant reaches no box while the project folder is not live (Config Volume
 * Plan P6.1, projects/lib/session-token-grant.ts `remintSessionAgentGrant`).
 *
 * - `skip`: the prompt and the gateway call resolve the grant the token holds.
 * - `keep`: the manifest read is older than the commit the stored grant came
 *   from (a stale mirror), so the stored grant stays.
 * - The flag `config_volume` is off, or the project folder is not made: the
 *   grant is written, and the box gets no provider call.
 *
 * - A written grant that leaves the level as it is (a re-mint `write` that
 *   keeps `/Project` read-write): the follow reads the level and makes no
 *   provider call at all. A box with a pending revocation at the same level
 *   still runs its pass, which clears the revocation.
 *
 * The box follows through `followRepositoryAccess` (drives/service.ts); a spy
 * counts its calls.
 */
import { afterAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { eq } from 'drizzle-orm';

const { accountTokens, driveMountRevocations } = await import('@kortix/db');
const { db } = await import('../shared/db');
const driveService = await import('../drives/service');
const { reconcileStoredSessionAgentGrant, remintGrantForAgentSwitch } = await import('../projects/lib/session-token-grant');
const { cleanupFixtures, platinum } = await import('./helpers/config-import');
const { MERGE_GRANT, expectKept, installFollowSuite, person, runningBox } = await import('./helpers/project-folder-follow');
const { HELPER_PERMISSIONS, manifest, remintWorld, storedGrantOf, unplannedBox } = await import('./helpers/project-folder-follow-remint');

installFollowSuite('project-folder-follow-remint-cost');
const follow = spyOn(driveService, 'followRepositoryAccess');
beforeEach(() => follow.mockClear());
afterAll(async () => {
  follow.mockRestore();
  await cleanupFixtures();
});

type World = Awaited<ReturnType<typeof remintWorld>>;
type Box = Awaited<ReturnType<typeof runningBox>>;

const prompt = (w: World, box: Box, requestedAgent: string | null) =>
  remintGrantForAgentSwitch({ projectId: w.projectId, sessionId: box.sessionId, sessionAgent: 'helper', requestedAgent });
const gateway = (w: World, box: Box) => reconcileStoredSessionAgentGrant({ projectId: w.projectId, sessionId: box.sessionId });

describe('no grant is written: nothing follows', () => {
  test('skip: the prompt and the gateway call resolve the grant the token holds; no follow, no provider call', async () => {
    const w = await remintWorld('skip');
    const box = await runningBox(w, await person(w, 'launcher', { projectRole: 'manager' }));
    // The first prompt stamps the grant with the manifest it read: a write that keeps the level.
    expect((await prompt(w, box, null)).action).toBe('write');
    expect(follow).toHaveBeenCalledTimes(1);
    await expectKept(box);
    follow.mockClear();
    platinum.reset();
    expect((await prompt(w, box, null)).action).toBe('skip');
    expect(await gateway(w, box)).toMatchObject({ agent: 'helper' });
    expect(follow).not.toHaveBeenCalled();
    expect(platinum.requests).toEqual([]);
  });

  test('keep: a manifest read older than the stored grant leaves the grant and the box; no follow, no provider call', async () => {
    const w = await remintWorld('keep');
    // A newer manifest on another branch: the mirror's first clone holds every branch, so the read of
    // the default branch is provably older than the commit the stored grant names.
    const wider = [...HELPER_PERMISSIONS, 'project.trigger.fire'];
    const newer = await w.repo.push({ 'kortix.yaml': manifest(wider) }, 'helper fires triggers', 'next');
    const box = await runningBox(w, await person(w, 'launcher', { projectRole: 'manager' }));
    const stored = { ...MERGE_GRANT, permissions: wider, manifestRevision: await w.repo.upstreamBlob('kortix.yaml', 'next'), manifestCommit: newer };
    await db.update(accountTokens).set({ agentGrant: stored }).where(eq(accountTokens.tokenId, box.tokenId));
    expect(await gateway(w, box)).toMatchObject({ permissions: wider, manifestCommit: newer });
    expect(await prompt(w, box, null)).toMatchObject({ action: 'keep', reason: 'stale_manifest_read' });
    expect(await storedGrantOf(box)).toMatchObject({ permissions: wider, manifestCommit: newer });
    expect(follow).not.toHaveBeenCalled();
    expect(platinum.requests).toEqual([]);
  });
});

describe('the project folder is not live: a written grant reaches no box', () => {
  for (const [label, name, opts] of [
    ['flag-off', 'the flag config_volume is off', { flag: false }],
    ['not-made', 'the project folder is not made', { folderMade: false }],
  ] as const) {
    test(`${name}: the grant is written; the follow makes no provider call`, async () => {
      const w = await remintWorld(label, opts);
      const box = await unplannedBox(w, await person(w, 'launcher', { projectRole: 'manager' }));
      expect((await prompt(w, box, 'reader')).action).toBe('write');
      expect(await storedGrantOf(box)).toMatchObject({ agent: 'reader' });
      expect(follow).toHaveBeenCalledTimes(1);
      expect(platinum.requests).toEqual([]);
    });
  }
});

describe('a written grant that keeps the level: the follow makes no provider call', () => {
  test('the first prompt stamps the grant (write) and /Project stays read-write: no provider request at all', async () => {
    const w = await remintWorld('write-same-level');
    const box = await runningBox(w, await person(w, 'launcher', { projectRole: 'manager' }));
    expect((await prompt(w, box, null)).action).toBe('write');
    expect(follow).toHaveBeenCalledTimes(1);
    expect(platinum.requests).toEqual([]);
    await expectKept(box);
  });

  test('a box with a pending revocation at the same level still runs its pass, which clears the revocation', async () => {
    const w = await remintWorld('write-same-level-pending');
    const box = await runningBox(w, await person(w, 'launcher', { projectRole: 'manager' }));
    await db.insert(driveMountRevocations).values({ sandboxId: box.sessionId, lastError: 'a pass that did not land', notBefore: new Date() });
    expect((await prompt(w, box, null)).action).toBe('write');
    expect(platinum.requests).toContain(`GET /v1/sandboxes/${box.ext}`);
    await expectKept(box);
    expect(await db.select().from(driveMountRevocations).where(eq(driveMountRevocations.sandboxId, box.sessionId))).toEqual([]);
  });
});
