/**
 * The create checks of an agent's change request fail open (project flag
 * `change_request_lifecycle`, Config Volume P1.4): a refusal needs a positive
 * finding. A check that throws, a manifest that cannot be read for a reason
 * that is not its content (502 `MANIFEST_UNREADABLE`) and a check that does not
 * answer within its budget each create the request, as with the flag off. A
 * person's create never runs the checks. The refusals themselves and the flag
 * off are the REST flow CR-19.
 *
 * Real HTTP route, real PostgreSQL and a real local git upstream. Each case
 * opens a branch whose kortix.yaml does not validate, so a create that runs
 * the real checks is refused: the control case proves it.
 */
import { afterAll, afterEach, beforeAll, expect, spyOn, test } from 'bun:test';
import { changeRequests, projects } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import { logger } from '../lib/logger';
import { setCreateCheckBudgetForTests, setCreateChecksForTests } from '../projects/change-request-lifecycle';
import { db } from '../shared/db';
import { createAutomergeWorld, MANIFEST, type AutomergeWorld } from './helpers/automerge-world';

let world: AutomergeWorld;
const crs = () => `/v1/projects/${world.project.project_id}/change-requests`;
const INVALID = MANIFEST.replace('  reviewer:\n', '  reviewer:\n    model: 42\n');

async function setLifecycle(on: boolean): Promise<void> {
  await db
    .update(projects)
    .set({ metadata: sql`coalesce(${projects.metadata}, '{}'::jsonb) || ${JSON.stringify({ experimental: { change_request_lifecycle: on } })}::jsonb` })
    .where(eq(projects.projectId, world.project.project_id));
}

/** A builder session whose branch carries an invalid kortix.yaml. */
async function brokenSession() {
  const session = await world.session('builder', world.MANAGER);
  await world.pushBranch(session.branch, { 'kortix.yaml': INVALID, 'notes.md': 'one\n' });
  return session;
}

async function open(token: string, branch: string) {
  const res = await world.post(crs(), token, { title: `Change on ${branch}`, head_ref: branch });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

/** The `[cr-create]` warnings logged while `run` runs. */
async function createWarnings(run: () => Promise<void>): Promise<string[]> {
  const warn = spyOn(logger, 'warn');
  try {
    await run();
    return warn.mock.calls.map((call) => String(call[0])).filter((message) => message.startsWith('[cr-create]'));
  } finally {
    warn.mockRestore();
  }
}

beforeAll(async () => {
  world = await createAutomergeWorld('cr-lifecycle-create');
  await setLifecycle(true);
});

afterEach(() => {
  setCreateChecksForTests(null);
  setCreateCheckBudgetForTests(null);
});

afterAll(async () => {
  await world.remove();
});

test('control: the real checks refuse the session request with 422 MANIFEST_INVALID; no request is written', async () => {
  const session = await brokenSession();
  const refused = await open(session.secret, session.branch);
  expect(refused.status, JSON.stringify(refused.body)).toBe(422);
  expect(refused.body.code).toBe('MANIFEST_INVALID');
  expect(refused.body.issues).toEqual(expect.arrayContaining([expect.objectContaining({ path: expect.stringContaining('reviewer') })]));
  expect(await db.select().from(changeRequests).where(eq(changeRequests.headRef, session.branch))).toEqual([]);
});

test('a check that throws creates the request (201), and logs one warning', async () => {
  const session = await brokenSession();
  setCreateChecksForTests({
    wouldBeMergeCommit: async () => {
      throw new Error('synthetic git failure');
    },
  });
  let created: { status: number; body: Record<string, unknown> } | null = null;
  const warnings = await createWarnings(async () => {
    created = await open(session.secret, session.branch);
  });
  expect(created!.status, JSON.stringify(created!.body)).toBe(201);
  expect((await world.row(Number(created!.body.number))).status).toBe('open');
  expect(warnings).toHaveLength(1);
});

test('a manifest that cannot be read for a reason other than its content (502 MANIFEST_UNREADABLE) creates the request', async () => {
  const session = await brokenSession();
  setCreateChecksForTests({
    manifestRefusal: async () => ({
      ok: false,
      status: 502,
      code: 'MANIFEST_UNREADABLE',
      body: { error: 'Failed to read the manifest from head branch: synthetic' },
    }),
  });
  let created: { status: number; body: Record<string, unknown> } | null = null;
  const warnings = await createWarnings(async () => {
    created = await open(session.secret, session.branch);
  });
  expect(created!.status, JSON.stringify(created!.body)).toBe(201);
  expect((await world.row(Number(created!.body.number))).status).toBe('open');
  expect(warnings).toHaveLength(1);
});

test('a check that does not answer within its budget creates the request', async () => {
  const session = await brokenSession();
  setCreateCheckBudgetForTests(20);
  setCreateChecksForTests({ wouldBeMergeCommit: () => new Promise<string | null>(() => {}) });
  const started = performance.now();
  const created = await open(session.secret, session.branch);
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  expect((await world.row(Number(created.body.number))).status).toBe('open');
  // The route waited for the budget, not for the check.
  expect(performance.now() - started).toBeLessThan(10_000);
});

test("a person's create runs no check: the same branch opens (201) with the flag on", async () => {
  const session = await brokenSession();
  const person = await world.personToken(world.MANAGER);
  const created = await open(person, session.branch);
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  expect(created.body.status).toBe('open');
});
