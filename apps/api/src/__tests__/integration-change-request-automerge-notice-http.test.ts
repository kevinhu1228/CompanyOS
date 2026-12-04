/**
 * The merge notice of auto-merge: the origin session gets none when the
 * create answer already says `merged`, and one for a merge after a push.
 * A merge also tells the origin session of each request it carried, but an
 * automatic merge is a session token's merge: it tells only a session the
 * token may message (`sessionTokenNoticeFilter`), as a manual merge by the
 * same token. `builder`'s grant lacks project.session.start, so its token may
 * message no session but its own.
 *
 * Real HTTP routes, real PostgreSQL, a real local git upstream, and session
 * tokens minted by the production mint.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { sessionLifecycleCommands } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import { logger } from '../lib/logger';
import { autoMergeAfterPush, setAutoMergeSleepForTests } from '../projects/change-request-automerge';
import { loadProjectRow } from '../projects/lib/project-access';
import { db } from '../shared/db';
import { createAutomergeWorld, MANIFEST, type AutomergeWorld, type MintedSession } from './helpers/automerge-world';

let world: AutomergeWorld;
const crs = () => `/v1/projects/${world.project.project_id}/change-requests`;
const BROKEN = MANIFEST.replace('  reviewer:\n', '  reviewer:\n    model: 42\n');

interface CrBody {
  cr_id: string;
  number: number;
  status: string;
  origin_session_id: string | null;
  merge_mode?: string;
  auto_merge?: { status: string; code: string | null; reason: string | null; head_commit_sha: string | null; retryable?: boolean };
}

async function open(token: string, body: Record<string, unknown>): Promise<CrBody> {
  const res = await world.post(crs(), token, { title: 'Change', ...body });
  const json = (await res.json()) as CrBody;
  expect(res.status, JSON.stringify(json)).toBe(201);
  return json;
}

async function afterPush(session: MintedSession, branch: string, newSha: string) {
  return autoMergeAfterPush({
    project: (await loadProjectRow(world.project.project_id))!,
    sessionId: session.sessionId,
    tokenId: session.tokenId,
    updates: [{ ref: `refs/heads/${branch}`, newSha }],
  });
}

const noticesFor = async (sessionId: string) =>
  (await db.select({ id: sessionLifecycleCommands.idempotencyKey }).from(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.sessionId, sessionId))).length;

/** The text of every notice `sessionId` holds, awaited until it holds `count` (or 5 s). */
async function noticeTexts(sessionId: string, count: number): Promise<string[]> {
  const read = async () =>
    (await db.select({ payload: sessionLifecycleCommands.payload }).from(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.sessionId, sessionId))).map((row) =>
      JSON.stringify(row.payload),
    );
  const deadline = Date.now() + 5_000;
  while ((await read()).length < count && Date.now() < deadline) await Bun.sleep(100);
  return read();
}

let info: ReturnType<typeof spyOn<typeof logger, 'info'>>;
const SKIPPED = '[cr-merge] merge notices skipped';
/** Resolves the next `awaitSkipped` when the merge logs its skip line. */
let onSkipped: ((counts: unknown) => void) | null = null;

/**
 * The skip log of a merge: counts only. The notices are decided before any is
 * sent, so after this line no skipped notice can arrive. Awaits the log line
 * itself (the logger spy resolves it), never the clock.
 */
async function awaitSkipped(counts: { caller: number; creator: number }): Promise<void> {
  const logged = info.mock.calls.find((call) => call[0] === SKIPPED);
  const found = logged ? logged[1] : await new Promise<unknown>((resolve) => {
    onSkipped = resolve;
  });
  expect(found).toEqual(counts);
}

/** Session A opens request A; session B opens request B on top of A's head. Merging B carries A. */
async function stack(tag: string, flagForB: boolean) {
  await world.setFlag(false);
  const a = await world.session('builder', world.MANAGER);
  await world.pushBranch(a.branch, { [`notes/${tag}-a.md`]: 'a\n' });
  const reqA = await open(a.secret, { head_ref: a.branch });
  await world.setFlag(flagForB);
  const b = await world.session('builder', world.MANAGER);
  await world.pushBranch(b.branch, { [`notes/${tag}-b.md`]: 'b\n' }, a.branch);
  return { a, b, reqA };
}

beforeAll(async () => {
  world = await createAutomergeWorld('cr-automerge-notice');
  await world.setFlag(true);
  const realInfo = logger.info.bind(logger);
  info = spyOn(logger, 'info').mockImplementation((message: string, ...rest: unknown[]) => {
    if (message === SKIPPED && onSkipped) {
      const resolve = onSkipped;
      onSkipped = null;
      resolve(rest[0]);
    }
    return (realInfo as (...args: unknown[]) => void)(message, ...rest);
  });
});

afterEach(() => {
  setAutoMergeSleepForTests(null);
  onSkipped = null;
  info.mockClear();
});

afterAll(async () => {
  info.mockRestore();
  await db.delete(sessionLifecycleCommands).where(sql`${sessionLifecycleCommands.projectId} = ${world.project.project_id}`);
  await world.remove();
});

describe('the merge notice', () => {
  test('no notice when the create answer says merged; one notice for a merge after a push', async () => {
    const created = await world.session('builder', world.MANAGER);
    await world.pushBranch(created.branch, { 'notes/notice-create.md': 'create\n' });
    expect((await open(created.secret, { head_ref: created.branch })).status).toBe('merged');

    const pushed = await world.session('builder', world.MANAGER);
    await world.pushBranch(pushed.branch, { 'kortix.yaml': BROKEN, 'notes/notice-push.md': 'push\n' });
    const cr = await open(pushed.secret, { head_ref: pushed.branch });
    expect(cr.status).toBe('open');
    const fixed = await world.pushBranch(pushed.branch, { 'kortix.yaml': MANIFEST }, pushed.branch);
    expect((await afterPush(pushed, pushed.branch, fixed)).map((r) => r.status)).toEqual(['merged']);

    const deadline = Date.now() + 5_000;
    while ((await noticesFor(pushed.sessionId)) === 0 && Date.now() < deadline) await Bun.sleep(100);
    expect(await noticesFor(pushed.sessionId)).toBe(1);
    expect(await noticesFor(created.sessionId)).toBe(0);
  });

  test('a person merging request B tells the origin session of B and of the request A it carried', async () => {
    const { a, b, reqA } = await stack('carry-merge', false);
    const reqB = await open(b.secret, { head_ref: b.branch });
    expect([reqA.status, reqB.status]).toEqual(['open', 'open']);

    const merged = await world.post(`${crs()}/${reqB.number}/merge`, await world.personToken(world.MANAGER), {});
    expect(merged.status, await merged.clone().text()).toBe(200);
    expect(((await merged.json()) as { also_merged: { number: number }[] }).also_merged.map((cr) => cr.number)).toEqual([reqA.number]);

    const [forA, forB] = [await noticeTexts(a.sessionId, 1), await noticeTexts(b.sessionId, 1)];
    expect(forA).toHaveLength(1);
    expect(forA[0]).toContain(`CR #${reqA.number} `);
    expect(forB).toHaveLength(1);
    expect(forB[0]).toContain(`CR #${reqB.number} `);
  });

  test('B answered merged by the create auto-merge sends no notice for B, and none for A, which the token may not message', async () => {
    const { a, b, reqA } = await stack('carry-create', true);
    const reqB = await open(b.secret, { head_ref: b.branch });
    expect(reqB.status).toBe('merged');
    expect((await world.row(reqA.number)).status).toBe('merged');

    await awaitSkipped({ caller: 1, creator: 0 });
    expect(await noticesFor(a.sessionId)).toBe(0);
    expect(await noticesFor(b.sessionId)).toBe(0);
  });

  test("a token's auto-merge after a push carries A, whose session the token may not message: A gets no notice; B's own session gets its own", async () => {
    await world.setFlag(false);
    const a = await world.session('builder', world.MANAGER);
    await world.pushBranch(a.branch, { 'notes/carry-push-a.md': 'a\n' });
    const reqA = await open(a.secret, { head_ref: a.branch });
    await world.setFlag(true);
    const b = await world.session('builder', world.MANAGER);
    // A broken manifest holds B at create; the fix after it merges by itself.
    await world.pushBranch(b.branch, { 'kortix.yaml': BROKEN, 'notes/carry-push-b.md': 'b\n' }, a.branch);
    const reqB = await open(b.secret, { head_ref: b.branch });
    expect([reqA.status, reqB.status]).toEqual(['open', 'open']);
    const fixed = await world.pushBranch(b.branch, { 'kortix.yaml': MANIFEST }, b.branch);
    expect((await afterPush(b, b.branch, fixed)).map((r) => r.status)).toEqual(['merged']);
    expect((await world.row(reqA.number)).status).toBe('merged');

    const forB = await noticeTexts(b.sessionId, 1);
    expect(forB).toHaveLength(1);
    expect(forB[0]).toContain(`CR #${reqB.number} `);
    await awaitSkipped({ caller: 1, creator: 0 });
    expect(await noticesFor(a.sessionId)).toBe(0);
  });
});
