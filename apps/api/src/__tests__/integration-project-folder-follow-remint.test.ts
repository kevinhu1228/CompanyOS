/**
 * Integration test (real Postgres, a real git upstream, Platinum faked at
 * `fetch`): a re-minted session grant brings the session's running box in
 * line before the prompt is forwarded or the gateway call goes on (Config
 * Volume Plan P6.1, projects/lib/session-token-grant.ts
 * `remintSessionAgentGrant`). Each box holds `/drives/project` read-write
 * first: its session runs `helper`, whose grant lands a change on the default
 * branch, and a project manager started it.
 *
 * - A prompt runs `reader`, which lands nothing (`remintGrantForAgentSwitch`):
 *   when the re-mint returns, the box holds `/Project` read-only. A prompt
 *   back to `helper`: read-write again, as a new box would mount it.
 * - The manifest narrows `helper` during the session, and a connector or CLI
 *   call reconciles the grant (`reconcileStoredSessionAgentGrant`): the box
 *   holds `/Project` read-only before the call goes on.
 */
import { afterAll, describe, expect, test } from 'bun:test';

const { invalidateProjectMirror } = await import('../projects/git/mirror');
const { reconcileStoredSessionAgentGrant, remintGrantForAgentSwitch } = await import('../projects/lib/session-token-grant');
const { cleanupFixtures, platinum } = await import('./helpers/config-import');
const { expectKept, expectReadOnly, installFollowSuite, person, runningBox } = await import('./helpers/project-folder-follow');
const { READER_PERMISSIONS, expectReadWrite, manifest, remintWorld, storedGrantOf } = await import('./helpers/project-folder-follow-remint');

installFollowSuite('project-folder-follow-remint');
afterAll(cleanupFixtures);

type World = Awaited<ReturnType<typeof remintWorld>>;
type Box = Awaited<ReturnType<typeof runningBox>>;

/** The prompt path's re-mint: the prompt asks for `requestedAgent` in a session created with `helper`. */
const prompt = (w: World, box: Box, requestedAgent: string | null) =>
  remintGrantForAgentSwitch({ projectId: w.projectId, sessionId: box.sessionId, sessionAgent: 'helper', requestedAgent });

// Each check of the box starts in the same turn as the re-mint's return, before any other await: a
// follow that the re-mint did not wait for has made no provider call yet.
describe('a prompt re-mints the grant (remintGrantForAgentSwitch)', () => {
  test('it runs an agent that lands nothing: the box holds /Project read-only when the re-mint returns', async () => {
    const w = await remintWorld('prompt-narrows');
    const box = await runningBox(w, await person(w, 'launcher', { projectRole: 'manager' }));
    expect((await prompt(w, box, 'reader')).action).toBe('write');
    await expectReadOnly(box);
    expect(await storedGrantOf(box)).toMatchObject({ agent: 'reader', permissions: READER_PERMISSIONS });
  });

  test('it runs the landing agent again: the box holds /Project read-write when the re-mint returns', async () => {
    const w = await remintWorld('prompt-widens');
    const box = await runningBox(w, await person(w, 'launcher', { projectRole: 'manager' }));
    expect((await prompt(w, box, 'reader')).action).toBe('write');
    await expectReadOnly(box);
    platinum.reset();
    expect((await prompt(w, box, 'helper')).action).toBe('write');
    await expectReadWrite(box);
    expect(await storedGrantOf(box)).toMatchObject({ agent: 'helper' });
  });
});

describe('a connector or CLI call reconciles the grant (reconcileStoredSessionAgentGrant)', () => {
  test('the manifest narrows the running agent: the box holds /Project read-only before the call goes on', async () => {
    const w = await remintWorld('gateway-narrows');
    const box = await runningBox(w, await person(w, 'launcher', { projectRole: 'manager' }));
    // The first call stamps the grant with the manifest it read: the level holds, and no mount changes.
    expect(await reconcileStoredSessionAgentGrant({ projectId: w.projectId, sessionId: box.sessionId })).toMatchObject({ agent: 'helper' });
    await expectKept(box);
    await w.repo.push({ 'kortix.yaml': manifest(READER_PERMISSIONS) }, 'helper lands nothing');
    // As a manifest commit through Kortix does: the next read asks the upstream.
    invalidateProjectMirror(w.projectId);
    expect(await reconcileStoredSessionAgentGrant({ projectId: w.projectId, sessionId: box.sessionId })).toMatchObject({ agent: 'helper', permissions: READER_PERMISSIONS });
    await expectReadOnly(box);
    expect(await storedGrantOf(box)).toMatchObject({ agent: 'helper', permissions: READER_PERMISSIONS });
  });
});
