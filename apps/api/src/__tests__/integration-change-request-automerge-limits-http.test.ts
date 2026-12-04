/**
 * Auto-merge limits (fix round 1 of the auto-merge pull request):
 *
 *   - the create route waits for its run only within its budget; past it the
 *     answer is the row as it stands, and the run merges in the background;
 *   - a hold a person resolved by merging is not served afterwards, and the
 *     internal metadata keys are never served;
 *   - at most AUTOMERGE_DAILY_LIMIT automatic merges per project in 24 hours.
 *
 * Real HTTP routes, real PostgreSQL, a real local git upstream, and session
 * tokens minted by the production mint.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { changeRequests } from '@kortix/db';
import { AUTOMERGE_DAILY_LIMIT, setCreateAutomergeBudgetForTests } from '../projects/change-request-automerge';
import { db } from '../shared/db';
import { createAutomergeWorld, type AutomergeWorld } from './helpers/automerge-world';

let world: AutomergeWorld;
const crs = () => `/v1/projects/${world.project.project_id}/change-requests`;

interface CrBody {
  cr_id: string;
  number: number;
  status: string;
  merge_mode?: string;
  auto_merge?: { status: string; code: string | null; reason: string | null };
}

async function open(token: string, branch: string): Promise<CrBody> {
  const res = await world.post(crs(), token, { title: `Change on ${branch}`, head_ref: branch });
  const json = (await res.json()) as CrBody;
  expect(res.status, JSON.stringify(json)).toBe(201);
  return json;
}

beforeAll(async () => {
  world = await createAutomergeWorld('cr-automerge-limits');
  await world.setFlag(true);
});

afterEach(() => setCreateAutomergeBudgetForTests(null));

afterAll(async () => {
  await world.remove();
});

describe('the create route budget', () => {
  test('past the budget the answer is the row as it stands, checking; the run merges it in the background', async () => {
    const builder = await world.session('builder', world.MANAGER);
    expect(builder.credential.kind).toBe('agent_session');
    await world.pushBranch(builder.branch, { 'notes/budget.md': 'background\n' });
    setCreateAutomergeBudgetForTests(0);

    const body = await open(builder.secret, builder.branch);
    expect(body.status).toBe('open');
    expect(body.auto_merge).toMatchObject({ status: 'checking', code: null, reason: null });
    const deadline = Date.now() + 8_000;
    while ((await world.row(body.number)).status !== 'merged' && Date.now() < deadline) await Bun.sleep(100);
    const row = await world.row(body.number);
    expect(row.status).toBe('merged');
    expect(world.tip('main')).toBe(row.mergeCommitSha!);
    expect(world.fileOnMain('notes/budget.md')).toBe('background\n');
  });
});

describe('a hold a person resolved', () => {
  test('held, then merged by a person: no auto_merge and no merge_mode served', async () => {
    const reviewer = await world.session('reviewer', world.MANAGER);
    await world.pushBranch(reviewer.branch, { 'notes/person-merged.md': 'reviewed\n' });
    const body = await open(reviewer.secret, reviewer.branch);
    expect(body.auto_merge?.code).toBe('CR_AUTOMERGE_NOT_PERMITTED');

    const manager = await world.personToken(world.MANAGER);
    // The internal keys stay internal: the hold is the top-level field only.
    // The session's create marks the request as its own, and the hold is activity.
    const held = (await world.get(`${crs()}/${body.cr_id}`, manager)) as { change_request: { metadata: Record<string, unknown>; auto_merge?: unknown } };
    expect(Object.keys((await world.row(body.number)).metadata as object)).toEqual(
      expect.arrayContaining(['auto_merge', 'auto_merge_origin', 'opened_by_session', 'last_activity_at']),
    );
    for (const key of ['auto_merge', 'auto_merge_lease', 'auto_merge_origin', 'opened_by_session', 'last_activity_at']) {
      expect(Object.keys(held.change_request.metadata)).not.toContain(key);
    }
    expect(held.change_request.auto_merge).toMatchObject({ status: 'held', code: 'CR_AUTOMERGE_NOT_PERMITTED' });

    const merged = await world.post(`${crs()}/${body.number}/merge`, manager, {});
    expect(merged.status, await merged.clone().text()).toBe(200);
    const read = (await world.get(`${crs()}/${body.cr_id}`, manager)) as { change_request: Record<string, unknown> };
    expect(read.change_request.status).toBe('merged');
    expect(Object.keys(read.change_request)).not.toContain('auto_merge');
    expect(Object.keys(read.change_request)).not.toContain('merge_mode');
    expect((read.change_request.metadata as Record<string, unknown>).auto_merge).toBeUndefined();
  });

  test("a person's request serves its stored metadata without the internal keys", async () => {
    const manager = await world.personToken(world.MANAGER);
    const branch = `person-${crypto.randomUUID().slice(0, 8)}`;
    await world.pushBranch(branch, { 'notes/person.md': 'person\n' });
    const body = await open(manager, branch);
    const asked = await world.post(`${crs()}/${body.cr_id}/request-changes`, manager, { feedback: 'Name the file.' });
    expect(asked.status, await asked.clone().text()).toBe(200);
    // The request for changes is activity: its time is stored, never served.
    const { last_activity_at: activity, ...visible } = (await world.row(body.number)).metadata as Record<string, unknown>;
    expect(typeof activity).toBe('string');
    const read = (await world.get(`${crs()}/${body.cr_id}`, manager)) as { change_request: { metadata: unknown } };
    expect(read.change_request.metadata).toEqual(visible);
    expect(read.change_request.metadata).toHaveProperty('requested_changes');
  });
});

describe('the daily brake', () => {
  test(`after ${AUTOMERGE_DAILY_LIMIT} automatic merges in 24 hours the next request is held for a person`, async () => {
    const at = new Date(Date.now() - 60 * 60 * 1000);
    const record = { auto_merge: { status: 'merged', code: null, reason: null, agent: 'builder', head_commit_sha: null, checked_at: at.toISOString() } };
    const filler = Array.from({ length: AUTOMERGE_DAILY_LIMIT }, (_, i) => ({
      accountId: world.project.account_id,
      projectId: world.project.project_id,
      number: 1_000 + i,
      title: `synthetic automatic merge ${i}`,
      description: '',
      baseRef: 'main',
      headRef: `synthetic-${i}`,
      status: 'merged' as const,
      mergedAt: at,
      mergedBy: world.MANAGER,
      createdBy: world.MANAGER,
      metadata: record,
    }));
    await db.insert(changeRequests).values(filler);
    const builder = await world.session('builder', world.MANAGER);
    await world.pushBranch(builder.branch, { 'notes/over-the-limit.md': 'one too many\n' });
    const mainBefore = world.tip('main');

    const body = await open(builder.secret, builder.branch);
    expect(body.status).toBe('open');
    expect(body.auto_merge).toMatchObject({ status: 'held', code: 'CR_AUTOMERGE_DAILY_LIMIT' });
    expect((body.auto_merge as { retryable?: boolean }).retryable).toBe(false);
    expect(world.tip('main')).toBe(mainBefore);
  });
});
