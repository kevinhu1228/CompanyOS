/**
 * Integration test (real Postgres, the real Drive routes, Platinum faked at
 * `fetch`): at which level a session's box mounts the project folder
 * `/Project` (Config Volume Plan P6.1, drives/project-folder.ts). The
 * project's import made the folder. Nobody gains access through it. The world
 * is `helpers/project-folder-access.ts`; people, the folder itself, sharing
 * and restore are `integration-project-folder-people`, artifacts
 * `integration-project-folder-artifacts`.
 *
 * Sessions of the agent `helper` (`planSessionDrives`, the plan a box mounts),
 * each with its session credential minted as `mintSessionToken` mints it:
 * - flag `config_volume` off: no `/Project`, and the plan equals the plan of
 *   the same project before the import made the folder;
 * - read-write only when the session's change lands on the default branch
 *   without a person: it opens and self-merges its change request (it started
 *   from the default branch, and its actor and its grant hold
 *   `project.gitops.push` and `project.gitops.merge`), or the Git proxy takes
 *   its push of the default branch (`project.gitops.ref.any` and every
 *   kortix.yaml write permission, and a governed agent holds every grant);
 * - read-only when the file routes serve its reads (its token's actor holds
 *   `project.file.read`): a governed grant without merge, a session without a
 *   grant, which may only push its own branch, and a session that fails one
 *   check of read-write and passes every other;
 * - not mounted: no repository access, a revoked or expired token, a launcher
 *   who left the account, an actor without `project.file.read`;
 * - a session with several live credentials (one per box) mounts at the lowest;
 * - one slot, right after the person's own folder, before the agent's folders.
 * A session-bound credential reaches `/Project` through the Drive API at its
 * session's level, never by its person's rights, an owner's included.
 */
import { describe, expect, test } from 'bun:test';
import { eq, sql } from 'drizzle-orm';
import {
  ACCOUNT,
  BLIND,
  EXPIRES,
  GONE,
  GOVERNED_PUSHES_MAIN,
  GOVERNED_READS,
  GRANT_NO_MERGE,
  GRANT_NO_PUSH,
  HELPER,
  installProjectFolderAccessSuite,
  LEFT,
  level,
  list,
  listed,
  MAINTAINER,
  MERGER,
  MERGES,
  MERGES_NO_PUSH,
  MERGES_OTHER_BASE,
  NO_REPO,
  OWNER,
  OWNER_OWN,
  plan,
  projectMount,
  PUSHES,
  PUSHES_MAIN,
  PUSHES_MAIN_SHORT,
  READER,
  READS,
  REVOKED,
  ROLE_NO_MERGE,
  ROLE_NO_PUSH,
  setProject,
  SHARED,
  SHARED_COLLEAGUE,
  SHARED_LATE,
  SUPER,
  tokenIds,
  upload,
  volumeName,
  WRITER,
} from './helpers/project-folder-access';

const { accountMembers, accountTokens, roleAssignments } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { revokeAccountToken } = await import('../repositories/account-tokens');
const { clearAuthorizeCaches } = await import('../iam/authorize');
const { tokenCredential } = await import('../iam/actor');
const { deleteFromView } = await import('./helpers/compat-views');
const { headOf, platinum } = await import('./helpers/config-import');

installProjectFolderAccessSuite('project-folder-access');

describe('a session mounts /Project at the level its credential has today', () => {
  test('the credentials are minted like production: a governed grant acts as the agent, a folded one as its launcher', async () => {
    expect(await tokenCredential(tokenIds[MERGES]!, ACCOUNT, MERGES)).toMatchObject({ kind: 'agent_session', serviceAccountId: HELPER, agentPrincipal: true });
    expect(await tokenCredential(tokenIds[PUSHES_MAIN]!, ACCOUNT, PUSHES_MAIN)).toMatchObject({ kind: 'pat' });
    expect(await tokenCredential(tokenIds[PUSHES]!, ACCOUNT, PUSHES)).toMatchObject({ kind: 'pat' });
  });

  test('flag off: no /Project, and the plan is the plan before the import made the folder', async () => {
    await setProject({ configVolume: false, made: false });
    const before = await plan(MERGES, WRITER);
    await setProject({ configVolume: false, made: true });
    const after = await plan(MERGES, WRITER);
    expect(after.mounts.map((m) => m.path)).not.toContain('/Project');
    expect(after).toEqual({ ...before, projectFolderMade: true });
    await setProject({ configVolume: true, made: true });
  });

  test('read-write: an explicit project.gitops.merge grant, or the right to push the default branch', async () => {
    expect(await projectMount(MERGES, WRITER)).toMatchObject({ path: '/Project', mountPath: '/drives/project', readOnly: false });
    expect(await level(PUSHES_MAIN, MAINTAINER)).toBe('write');
  });

  test('read-only: no merge grant and no default-branch push, whatever the launcher may push', async () => {
    expect(await projectMount(GOVERNED_READS, WRITER)).toMatchObject({ path: '/Project', mountPath: '/drives/project', readOnly: true });
    // No grant: the session pushes only its own branch, and a person merges its change.
    expect(await level(PUSHES, WRITER)).toBe('read');
    expect(await level(READS, READER)).toBe('read');
  });

  // One case per check of read-write: each session fails that check alone.
  test.each([
    ['a merge grant without project.gitops.push cannot open its change request', MERGES_NO_PUSH, WRITER],
    ['a session started from another branch merges its change request there', MERGES_OTHER_BASE, WRITER],
    ["the merge grant, on a launcher's role without project.gitops.merge", ROLE_NO_MERGE, WRITER],
    ["the merge grant, on a launcher's role without project.gitops.push", ROLE_NO_PUSH, MERGER],
    ['a grant without project.gitops.merge, on an actor that holds every action', GRANT_NO_MERGE, SUPER],
    ['a grant without project.gitops.push, on an actor that holds every action', GRANT_NO_PUSH, SUPER],
    ['project.gitops.ref.any without one kortix.yaml write permission', PUSHES_MAIN_SHORT, MAINTAINER],
    ['a governed agent that may push the default branch but does not hold every grant', GOVERNED_PUSHES_MAIN, MAINTAINER],
  ])('read-only: %s', async (_case, sessionId, launcher) => {
    expect(await level(sessionId, launcher)).toBe('read');
  });

  test('not mounted: no repository access, an actor without project.file.read', async () => {
    expect(await level(NO_REPO, WRITER)).toBeNull();
    expect(await level(BLIND, WRITER)).toBeNull();
  });

  test('not mounted: its only token expired', async () => {
    expect(await level(EXPIRES, WRITER)).toBe('write');
    await db.update(accountTokens).set({ expiresAt: sql`now() - interval '1 hour'` }).where(eq(accountTokens.tokenId, tokenIds[EXPIRES]!));
    expect(await level(EXPIRES, WRITER)).toBeNull();
  });

  test('not mounted: its token revoked', async () => {
    expect(await level(REVOKED, WRITER)).toBe('write');
    expect(await revokeAccountToken(tokenIds[REVOKED]!, ACCOUNT)).toBe(true);
    clearAuthorizeCaches();
    expect(await level(REVOKED, WRITER)).toBeNull();
  });

  test('not mounted: its launcher left the account', async () => {
    expect(await level(LEFT, GONE)).toBe('write');
    // Their membership and roles go; their session's credential stays active.
    await deleteFromView(db, accountMembers, sql`user_id = ${GONE}::uuid`);
    await db.delete(roleAssignments).where(eq(roleAssignments.principalId, GONE));
    clearAuthorizeCaches();
    // Their own folder and /Project leave the plan; the folder granted to the agent stays.
    expect((await plan(LEFT, GONE)).mounts.map((m) => m.path)).toEqual(['/Shared/Reports']);
  });

  test('flag on but no folder made yet: not mounted', async () => {
    await setProject({ configVolume: true, made: false });
    expect(await projectMount(MERGES, WRITER)).toBeNull();
    await setProject({ configVolume: true, made: true });
  });

  test("one slot, right after the person's own folder and before the agent's folders", async () => {
    const two = await plan(MERGES, WRITER, 2);
    expect(two.mounts.map((m) => [m.path.startsWith('/Users/') ? 'own' : m.path, m.mountPath])).toEqual([
      ['own', '/drives/me'],
      ['/Project', '/drives/project'],
    ]);
    expect(two.skipped).toEqual(['/Shared/Reports']);
    const three = await plan(MERGES, WRITER, 3);
    expect(three.mounts.map((m) => (m.path.startsWith('/Users/') ? 'own' : m.path))).toEqual(['own', '/Project', '/Shared/Reports']);
  });

  test("a session-bound credential gets its session's level through the Drive API, never its person's rights", async () => {
    // The owner as a person writes /Project; their session without a grant mounts it read-only.
    expect((await listed(await list(OWNER, '/Project'))).access).toBe('write');
    expect(await level(OWNER_OWN, OWNER)).toBe('read');
    const res = await list(OWNER_OWN, '/Project');
    expect(res.status).toBe(200);
    expect((await listed(res)).access).toBe('read');
    expect((await upload(OWNER_OWN, '/Project/docs/session.md', 'from a session\n')).status).toBe(403);
    expect(headOf(platinum.volumes.get(volumeName)!).files.has('/Project/docs/session.md')).toBe(false);
  });

  test("two live credentials, minted in either order: the lower one decides, so a colleague's token never lifts another's", async () => {
    // Alone, the maintainer's credential pushes the default branch (as PUSHES_MAIN); the colleague's only reads.
    expect(await level(SHARED, MAINTAINER)).toBe('read');
    expect(await level(SHARED_LATE, MAINTAINER)).toBe('read');
    for (const who of [SHARED, SHARED_COLLEAGUE]) {
      const res = await list(who, '/Project');
      expect(res.status).toBe(200);
      expect((await listed(res)).access).toBe('read');
      expect((await upload(who, '/Project/docs/shared.md', 'from a shared session\n')).status).toBe(403);
    }
    expect(headOf(platinum.volumes.get(volumeName)!).files.has('/Project/docs/shared.md')).toBe(false);
    // The colleague's token revoked: the maintainer's credential alone decides.
    expect(await revokeAccountToken(tokenIds[SHARED_COLLEAGUE]!, ACCOUNT)).toBe(true);
    clearAuthorizeCaches();
    expect(await level(SHARED, MAINTAINER)).toBe('write');
  });
});
