/**
 * A revert keeps the guards of a merge (Config Volume P1.6): a caller who may
 * not merge a request may not revert it either.
 *
 *  - An agent session whose kortix_permissions lack project.gitops.merge: 403
 *    `agent_scope_insufficient` on the merge and on the revert.
 *  - An ungoverned session (a token with no agent grant) and the request it
 *    opened: 403 `CR_SELF_MERGE_REFUSED` on the merge and on the revert.
 *  - A person whose role lacks project.agent.write, and a revert that changes
 *    kortix.yaml `agents:`: 403 naming project.agent.write, as that merge.
 *
 * A refused revert leaves `main` and the request's record as they were. Real
 * HTTP routes, real PostgreSQL, a real local git upstream, and session tokens
 * minted by the production mint.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { clearAuthorizeCaches } from '../iam/authorize';
import { createAccountToken } from '../repositories/account-tokens';
import { db } from '../shared/db';
import { createAutomergeWorld, type AutomergeWorld } from './helpers/automerge-world';

let world: AutomergeWorld;
/** The manager's personal key: may merge and revert everything here. */
let manager = '';
const crs = () => `/v1/projects/${world.project.project_id}/change-requests`;

interface Answer {
  status: number;
  body: { code?: string; action?: string; origin_session_id?: string | null; number?: number };
}

async function call(path: string, token: string, body: unknown): Promise<Answer> {
  const res = await world.post(path, token, body);
  return { status: res.status, body: (await res.json()) as Answer['body'] };
}

/** Opens a request for `branch` as `token`; its number. */
async function open(token: string, branch: string): Promise<Answer['body'] & { number: number }> {
  const opened = await call(crs(), token, { title: `Change on ${branch}`, head_ref: branch });
  expect(opened.status, JSON.stringify(opened.body)).toBe(201);
  return opened.body as Answer['body'] & { number: number };
}

const merge = (number: number, token: string) => call(`${crs()}/${number}/merge`, token, {});
const revert = (number: number, token: string) => call(`${crs()}/${number}/revert`, token, {});

/** A refused revert moved nothing and wrote no record. */
async function nothingReverted(number: number, mainBefore: string): Promise<void> {
  expect(world.tip('main')).toBe(mainBefore);
  expect((await world.row(number)).revertCommitSha).toBeNull();
}

beforeAll(async () => {
  world = await createAutomergeWorld('cr-revert-guards');
  manager = await world.personToken(world.MANAGER);
});

afterAll(async () => {
  await world.remove();
});

describe('who may not merge a request may not revert it', () => {
  test('an agent session without project.gitops.merge: 403 agent_scope_insufficient on the merge and on the revert', async () => {
    const reviewer = await world.session('reviewer', world.MANAGER);
    world.providerPush('scope-change', { 'scope.txt': 'scope\n' });
    const cr = await open(manager, 'scope-change');
    const mergeRefused = await merge(cr.number, reviewer.secret);
    expect(mergeRefused.status, JSON.stringify(mergeRefused.body)).toBe(403);
    expect(mergeRefused.body.code).toBe('agent_scope_insufficient');
    expect((await merge(cr.number, manager)).status).toBe(200);

    const mainBefore = world.tip('main');
    const refused = await revert(cr.number, reviewer.secret);
    expect(refused.status, JSON.stringify(refused.body)).toBe(403);
    expect(refused.body.code).toBe('agent_scope_insufficient');
    expect(refused.body.action).toBe('project.gitops.merge');
    await nothingReverted(cr.number, mainBefore);
  });

  test('an ungoverned session: 403 CR_SELF_MERGE_REFUSED on the merge and on the revert of the request it opened', async () => {
    const session = await world.session('builder', world.MANAGER);
    // The same session with a token that carries no agent grant: an ungoverned session.
    const ungoverned = (
      await createAccountToken({
        accountId: world.project.account_id,
        userId: world.MANAGER,
        projectId: world.project.project_id,
        sessionId: session.sessionId,
        name: 'cr-revert-guards-ungoverned',
      })
    ).secretKey;
    await world.pushBranch(session.branch, { 'self.txt': 'self\n' });
    const cr = await open(ungoverned, session.branch);
    expect(cr.origin_session_id).toBe(session.sessionId);
    const mergeRefused = await merge(cr.number, ungoverned);
    expect(mergeRefused.status, JSON.stringify(mergeRefused.body)).toBe(403);
    expect(mergeRefused.body.code).toBe('CR_SELF_MERGE_REFUSED');
    expect((await merge(cr.number, manager)).status).toBe(200);

    const mainBefore = world.tip('main');
    const refused = await revert(cr.number, ungoverned);
    expect(refused.status, JSON.stringify(refused.body)).toBe(403);
    expect(refused.body.code).toBe('CR_SELF_MERGE_REFUSED');
    await nothingReverted(cr.number, mainBefore);
  });

  test('a person without project.agent.write: 403 on the merge and on the revert of a change to kortix.yaml agents', async () => {
    // EDITOR's role loses project.agent.write and keeps project.gitops.merge.
    await db.execute(sql`
      delete from kortix.role_permissions
       where action = 'project.agent.write'
         and role_id in (select role_id from kortix.role_assignments where principal_id = ${world.EDITOR})`);
    clearAuthorizeCaches();
    const editor = await world.personToken(world.EDITOR);
    const manifest = world.fileOnMain('kortix.yaml')!;
    const withPrompt = manifest.replace('    kortix_permissions: [project.gitops.push]\n', '    kortix_permissions: [project.gitops.push]\n    prompt: Review.\n');
    expect(withPrompt).not.toBe(manifest);
    world.providerPush('agents-change', { 'kortix.yaml': withPrompt });
    const cr = await open(manager, 'agents-change');
    const mergeRefused = await merge(cr.number, editor);
    expect(mergeRefused.status, JSON.stringify(mergeRefused.body)).toBe(403);
    expect(mergeRefused.body.action).toBe('project.agent.write');
    expect((await merge(cr.number, manager)).status).toBe(200);

    const mainBefore = world.tip('main');
    const refused = await revert(cr.number, editor);
    expect(refused.status, JSON.stringify(refused.body)).toBe(403);
    expect(refused.body.action).toBe('project.agent.write');
    expect(refused.body.code).toBe(mergeRefused.body.code);
    await nothingReverted(cr.number, mainBefore);
    // The manager holds project.agent.write: the same revert lands.
    expect((await revert(cr.number, manager)).status).toBe(200);
    expect(world.fileOnMain('kortix.yaml')).toBe(manifest);
  });
});
