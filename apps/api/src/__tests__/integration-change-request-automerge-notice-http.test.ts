/**
 * The merge notice of auto-merge: the origin session gets none when the
 * create answer already says `merged`, and one for a merge after a push.
 *
 * Real HTTP routes, real PostgreSQL, a real local git upstream, and session
 * tokens minted by the production mint.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { accountTokens, readStoredAgentGrant, sessionLifecycleCommands } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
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
  const [token] = await db.select().from(accountTokens).where(eq(accountTokens.tokenId, session.tokenId));
  return autoMergeAfterPush({
    project: (await loadProjectRow(world.project.project_id))!,
    sessionId: session.sessionId,
    userId: token!.userId,
    tokenId: session.tokenId,
    agentGrant: readStoredAgentGrant(token!.agentGrant),
    updates: [{ ref: `refs/heads/${branch}`, newSha }],
  });
}

const noticesFor = async (sessionId: string) =>
  (await db.select({ id: sessionLifecycleCommands.idempotencyKey }).from(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.sessionId, sessionId))).length;

beforeAll(async () => {
  world = await createAutomergeWorld('cr-automerge-notice');
  await world.setFlag(true);
});

afterEach(() => setAutoMergeSleepForTests(null));

afterAll(async () => {
  await db.delete(sessionLifecycleCommands).where(sql`${sessionLifecycleCommands.projectId} = ${world.project.project_id}`);
  await world.remove();
});

describe('the merge notice', () => {
  test('no notice when the create answer says merged; one notice for a merge after a push', async () => {
    const created = await world.session('builder', world.MANAGER);
    world.pushBranch(created.branch, { 'notes/notice-create.md': 'create\n' });
    expect((await open(created.secret, { head_ref: created.branch })).status).toBe('merged');

    const pushed = await world.session('builder', world.MANAGER);
    world.pushBranch(pushed.branch, { 'kortix.yaml': BROKEN, 'notes/notice-push.md': 'push\n' });
    const cr = await open(pushed.secret, { head_ref: pushed.branch });
    expect(cr.status).toBe('open');
    const fixed = world.pushBranch(pushed.branch, { 'kortix.yaml': MANIFEST }, pushed.branch);
    expect((await afterPush(pushed, pushed.branch, fixed)).map((r) => r.status)).toEqual(['merged']);

    const deadline = Date.now() + 5_000;
    while ((await noticesFor(pushed.sessionId)) === 0 && Date.now() < deadline) await Bun.sleep(100);
    expect(await noticesFor(pushed.sessionId)).toBe(1);
    expect(await noticesFor(created.sessionId)).toBe(0);
  });
});
