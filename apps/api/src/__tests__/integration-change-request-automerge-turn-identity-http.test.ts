/**
 * Every automatic check reads the session token right before it runs (fix
 * round 4 of the auto-merge pull request): who the token acts as, and its
 * grant, at that moment decide that check. That holds for each head a holder
 * checks: the first, a head it adopted, and a head it hands to the next
 * holder. A token that is revoked, or that is not the origin session's token
 * in the project's account, stops the run with no write.
 *
 * Real HTTP routes, real PostgreSQL, a real local git upstream, and session
 * tokens minted by the production mint. Hook: the hold write, which runs late
 * in a check.
 */
import { afterAll, afterEach, beforeAll, describe, expect, mock, test } from 'bun:test';

const realStore = { ...(await import('../projects/change-requests')) };
/** Runs late in a check, right before its hold is stored. Receives the 1-based number of the hold write. */
let beforeHold: ((call: number) => Promise<void>) | null = null;
/** The records the hold writes were asked to store, in order. */
const holds: unknown[] = [];
mock.module('../projects/change-requests', () => ({
  ...realStore,
  recordAutoMergeHeld: async (...args: Parameters<typeof realStore.recordAutoMergeHeld>) => {
    holds.push(args[1]);
    const hook = beforeHold;
    if (hook) await hook(holds.length);
    return realStore.recordAutoMergeHeld(...args);
  },
}));

const { sql } = await import('drizzle-orm');
const { autoMergeAfterPush, setAutoMergeSleepForTests } = await import('../projects/change-request-automerge');
const { bindSessionTurnIdentity } = await import('../projects/lib/on-behalf-of');
const { loadProjectRow } = await import('../projects/lib/project-access');
const { revokeAccountToken } = await import('../repositories/account-tokens');
const { db } = await import('../shared/db');
const { createAutomergeWorld, MANIFEST } = await import('./helpers/automerge-world');

type World = Awaited<ReturnType<typeof createAutomergeWorld>>;
type Session = Awaited<ReturnType<World['session']>>;
type ProjectRow = NonNullable<Awaited<ReturnType<typeof loadProjectRow>>>;
let world: World;
const crs = () => `/v1/projects/${world.project.project_id}/change-requests`;
const BROKEN = MANIFEST.replace('  reviewer:\n', '  reviewer:\n    model: 42\n');
const GATE_REASON = 'The person who started this session, or its grant, does not hold "project.config.automerge".';

interface CrBody {
  cr_id: string;
  number: number;
  status: string;
  auto_merge?: { status: string; code: string | null; reason: string | null; retryable?: boolean };
}

/** Opens the session's request on an invalid kortix.yaml: the create run holds it for a person. */
async function openBroken(session: Session): Promise<CrBody> {
  await world.pushBranch(session.branch, { 'kortix.yaml': BROKEN });
  const res = await world.post(crs(), session.secret, { title: 'Change', head_ref: session.branch });
  const body = (await res.json()) as CrBody;
  expect(res.status, JSON.stringify(body)).toBe(201);
  expect(body.auto_merge).toMatchObject({ status: 'held', code: 'MANIFEST_INVALID', retryable: false });
  return body;
}

/** The run the git proxy starts after the session's push of `newSha`. */
async function afterPush(session: Session, newSha: string, override: { tokenId?: string; project?: ProjectRow } = {}) {
  return autoMergeAfterPush({
    project: override.project ?? (await loadProjectRow(world.project.project_id))!,
    sessionId: session.sessionId,
    tokenId: override.tokenId ?? session.tokenId,
    updates: [{ ref: `refs/heads/${session.branch}`, newSha }],
  });
}

/** A session other members of the project see and may prompt. */
async function share(session: Session): Promise<void> {
  await db.execute(sql`update kortix.project_sessions set visibility = 'project' where session_id = ${session.sessionId}`);
}

/** A person prompts the session: its token now acts as that person. */
async function prompts(session: Session, userId: string): Promise<void> {
  expect(await bindSessionTurnIdentity({ accountId: world.project.account_id, sessionId: session.sessionId, prompterUserId: userId })).toBe(true);
}

const metadataOf = async (number: number) => (await world.row(number)).metadata as Record<string, unknown>;

beforeAll(async () => {
  world = await createAutomergeWorld('cr-automerge-turn-identity');
  await world.setFlag(true);
  setAutoMergeSleepForTests(async () => {});
});

afterEach(() => {
  beforeHold = null;
  holds.splice(0);
});

afterAll(async () => {
  setAutoMergeSleepForTests(null);
  await world.remove();
});

describe('a person without project.config.automerge prompts while a holder runs', () => {
  test('a head pushed in that turn and adopted by the holder: held with CR_AUTOMERGE_NOT_PERMITTED, never merged', async () => {
    const mine = await world.session('mykortix', world.MANAGER);
    await share(mine);
    const cr = await openBroken(mine);
    const mainBefore = world.tip('main');
    // Push 1, still invalid, while the token acts as the manager.
    const first = await world.pushBranch(mine.branch, { 'notes/one.md': '1\n' }, mine.branch);
    holds.splice(0);
    let rowsOfFix = null as unknown[] | null;
    beforeHold = async (call) => {
      if (call !== 1) return;
      // The editor prompts, and the agent pushes the fix in that turn.
      await prompts(mine, world.EDITOR);
      const fix = await world.pushBranch(mine.branch, { 'kortix.yaml': MANIFEST, 'notes/editor.md': 'asked by the editor\n' }, mine.branch);
      rowsOfFix = await afterPush(mine, fix);
    };

    const rows = await afterPush(mine, first);
    // The push of the fix found the lease taken and left its head for the holder.
    expect(rowsOfFix).toEqual([]);
    expect(rows.map((r) => r.status)).toEqual(['open']);
    const row = await world.row(cr.number);
    expect(row.status).toBe('open');
    expect(row.mergedBy).toBeNull();
    expect((row.metadata as Record<string, unknown>).auto_merge).toMatchObject({
      status: 'held',
      code: 'CR_AUTOMERGE_NOT_PERMITTED',
      reason: GATE_REASON,
      retryable: false,
    });
    expect(world.tip('main')).toBe(mainBefore);
    expect(world.fileOnMain('notes/editor.md')).toBeNull();
  });

  test('a head pushed in that turn during the third check and handed to the next holder: held with CR_AUTOMERGE_NOT_PERMITTED, never merged', async () => {
    const mine = await world.session('mykortix', world.MANAGER);
    await share(mine);
    const cr = await openBroken(mine);
    const mainBefore = world.tip('main');
    holds.splice(0);
    let rowsOfFix = null as unknown[] | null;
    beforeHold = async (call) => {
      if (call !== 3) return;
      await prompts(mine, world.EDITOR);
      const fix = await world.pushBranch(mine.branch, { 'kortix.yaml': MANIFEST, 'notes/editor-2.md': 'asked by the editor\n' }, mine.branch);
      rowsOfFix = await afterPush(mine, fix);
    };

    // A push the upstream refused: the holder makes its 3 transient checks as the manager.
    const rows = await afterPush(mine, 'f'.repeat(40));
    expect(rowsOfFix).toEqual([]);
    // The fix got the next holder, which checked it as the editor.
    expect(holds).toHaveLength(4);
    expect(holds[3]).toMatchObject({ status: 'held', code: 'CR_AUTOMERGE_NOT_PERMITTED', retryable: false });
    expect(rows.map((r) => r.status)).toEqual(['open']);
    const row = await world.row(cr.number);
    expect(row.status).toBe('open');
    expect(row.mergedBy).toBeNull();
    expect((row.metadata as Record<string, unknown>).auto_merge).toMatchObject({ status: 'held', code: 'CR_AUTOMERGE_NOT_PERMITTED', reason: GATE_REASON });
    expect(world.tip('main')).toBe(mainBefore);
    expect(world.fileOnMain('notes/editor-2.md')).toBeNull();
  });
});

describe('a token that no longer acts for the request stops the run with no write', () => {
  test('the token is revoked between two checks of one holder: nothing more is written', async () => {
    const builder = await world.session('builder', world.MANAGER);
    const cr = await openBroken(builder);
    const mainBefore = world.tip('main');
    const first = await world.pushBranch(builder.branch, { 'notes/first.md': '1\n' }, builder.branch);
    holds.splice(0);
    let rowsOfFix = null as unknown[] | null;
    let revoked = false;
    beforeHold = async (call) => {
      if (call !== 1) return;
      // A fix is pushed and noted for the holder; then the token is revoked.
      const fix = await world.pushBranch(builder.branch, { 'kortix.yaml': MANIFEST, 'notes/fix.md': 'fix\n' }, builder.branch);
      rowsOfFix = await afterPush(builder, fix);
      revoked = await revokeAccountToken(builder.tokenId, world.project.account_id);
    };

    const rows = await afterPush(builder, first);
    expect(rowsOfFix).toEqual([]);
    expect(revoked).toBe(true);
    // The first check stored its hold; the check of the fix never ran.
    expect(holds).toHaveLength(1);
    expect(rows.map((r) => r.status)).toEqual(['open']);
    const row = await world.row(cr.number);
    expect(row.status).toBe('open');
    expect(row.mergedBy).toBeNull();
    const metadata = row.metadata as Record<string, unknown>;
    expect(metadata.auto_merge).toEqual(holds[0]);
    expect(metadata.auto_merge).toMatchObject({ code: 'MANIFEST_INVALID', head_commit_sha: first });
    expect(metadata.auto_merge_lease).toBeUndefined();
    expect(world.tip('main')).toBe(mainBefore);
  });

  test("another session's token: nothing is written", async () => {
    const builder = await world.session('builder', world.MANAGER);
    const other = await world.session('builder', world.MANAGER);
    const cr = await openBroken(builder);
    const before = await metadataOf(cr.number);
    const mainBefore = world.tip('main');
    const fix = await world.pushBranch(builder.branch, { 'kortix.yaml': MANIFEST, 'notes/other-token.md': 'x\n' }, builder.branch);
    holds.splice(0);

    expect(await afterPush(builder, fix, { tokenId: other.tokenId })).toEqual([]);
    expect(holds).toEqual([]);
    const row = await world.row(cr.number);
    expect(row.status).toBe('open');
    expect(row.metadata).toEqual(before);
    expect(world.tip('main')).toBe(mainBefore);
  });

  test("a project of another account than the token's: nothing is written", async () => {
    const builder = await world.session('builder', world.MANAGER);
    const cr = await openBroken(builder);
    const before = await metadataOf(cr.number);
    const mainBefore = world.tip('main');
    const fix = await world.pushBranch(builder.branch, { 'kortix.yaml': MANIFEST, 'notes/other-account.md': 'x\n' }, builder.branch);
    // The proxy passes the project the token was authorized for. This row
    // names another account, so the token's account is not the project's.
    const project = { ...(await loadProjectRow(world.project.project_id))!, accountId: crypto.randomUUID() };
    holds.splice(0);

    expect(await afterPush(builder, fix, { project })).toEqual([]);
    expect(holds).toEqual([]);
    const row = await world.row(cr.number);
    expect(row.status).toBe('open');
    expect(row.metadata).toEqual(before);
    expect(world.tip('main')).toBe(mainBefore);
  });
});
