/**
 * The merge notice goes only to a session the merge may prompt.
 *
 * The `system:cr-merged` notice is a steer into the session that opened a
 * request. A manual merge by a session token sends it only to the token's own
 * session and to a session the token may message (`mergeNoticeFilterFor`, the
 * request-changes rule). Every merge sends it only to a session the request's
 * creator may prompt now: a row written before the create test may name any
 * session of the project. A skipped notice is no error: the merge answers as
 * before, and the skip is logged as a count.
 *
 * Real HTTP routes, real PostgreSQL, a real local git upstream, and session
 * tokens minted by the production mint.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { changeRequests } from '@kortix/db';
import { logger } from '../lib/logger';
import { createAccountToken } from '../repositories/account-tokens';
import { db } from '../shared/db';
import type { MintedSession } from './helpers/automerge-world';
import { createPersonWorld, type PersonWorld } from './helpers/session-token-person';

let w: PersonWorld;
let info: ReturnType<typeof spyOn<typeof logger, 'info'>>;
/** A My Kortix session of PERSON, the binding of `noPrompt`. */
let mine: MintedSession;
/** A session-bound PAT on `mine` whose agent grant merges but lacks project.session.start. */
let noPrompt = '';

/**
 * Wait (up to 5 s) for the skip log of a merge: counts only, nothing that names
 * a session, a request or a title. The notices are decided before any is sent,
 * so after this line no skipped notice can still arrive.
 */
async function awaitSkipped(counts: { caller: number; creator: number }): Promise<void> {
  const deadline = Date.now() + 5_000;
  const found = () => info.mock.calls.find((call) => call[0] === '[cr-merge] merge notices skipped');
  while (!found() && Date.now() < deadline) await Bun.sleep(50);
  expect(found()?.[1]).toEqual(counts);
}

beforeAll(async () => {
  w = await createPersonWorld('cr-notice-prompt');
  mine = await w.world.session('mykortix', w.PERSON);
  noPrompt = (await createAccountToken({
    accountId: w.world.project.account_id,
    userId: w.PERSON,
    projectId: w.world.project.project_id,
    sessionId: mine.sessionId,
    name: 'cr-notice-no-prompt',
    agentGrant: { agent: 'merger', permissions: ['project.gitops.read', 'project.gitops.merge', 'project.gitops.push'], connectors: [] },
  })).secretKey;
  info = spyOn(logger, 'info');
});

afterEach(() => info.mockClear());

afterAll(async () => {
  info.mockRestore();
  await w.remove();
});

describe('the merge notice follows the right to prompt', () => {
  test('a token without project.session.start merges a readable request of another session of its person: 200, no notice for that session; its own session still hears of its own merge', async () => {
    const other = await w.world.session('builder', w.PERSON);
    const req = await w.openedBy(other, 'no-prompt');
    const res = await w.send('POST', `${req.number}/merge`, noPrompt, {});
    expect(res.status, await res.clone().text()).toBe(200);
    expect((await w.world.row(req.number)).status).toBe('merged');
    await awaitSkipped({ caller: 1, creator: 0 });
    expect(await w.mergeNoticesFor(other.sessionId, req.crId)).toBe(0);

    info.mockClear();
    const own = await w.openedBy(mine, 'no-prompt-own');
    const self = await w.send('POST', `${own.number}/merge`, noPrompt, {});
    expect(self.status, await self.clone().text()).toBe(200);
    expect(await w.awaitNotice(mine.sessionId, own.crId)).toBe(1);
  });

  test('the same merge by a token with project.session.start: the notice is queued for that session', async () => {
    const other = await w.world.session('builder', w.PERSON);
    const req = await w.openedBy(other, 'with-prompt');
    const res = await w.send('POST', `${req.number}/merge`, w.token.secret, {});
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await w.awaitNotice(other.sessionId, req.crId)).toBe(1);
  });

  test("a merge that carries a request whose origin the caller may not prompt: no notice there, and the merged request's own notice goes out", async () => {
    const sibling = await w.backendSibling();
    const carried = await w.openedBy(sibling, 'carried');
    const other = await w.world.session('builder', w.PERSON);
    const top = await w.openedBy(other, 'carrier', sibling.branch);
    const res = await w.send('POST', `${top.number}/merge`, w.token.secret, {});
    const body = (await res.json()) as { also_merged: { number: number }[] };
    expect(res.status, JSON.stringify(body)).toBe(200);
    expect(body.also_merged.map((cr) => cr.number)).toEqual([carried.number]);
    expect(await w.awaitNotice(other.sessionId, top.crId)).toBe(1);
    await awaitSkipped({ caller: 1, creator: 0 });
    expect(await w.mergeNoticesFor(sibling.sessionId, carried.crId)).toBe(0);
  });

  test("an old row naming another member's private session (written before the create test): its merge queues no notice there", async () => {
    const managers = await w.world.session('builder', w.world.MANAGER);
    w.world.providerPush('cr-old-row', { 'notes/cr-old-row.md': 'old\n' });
    const [old] = await db.insert(changeRequests).values({
      accountId: w.world.project.account_id,
      projectId: w.world.project.project_id,
      number: await w.nextNumber(),
      title: 'Old row',
      baseRef: 'main',
      headRef: 'cr-old-row',
      createdBy: w.PERSON,
      originSessionId: managers.sessionId,
    }).returning({ crId: changeRequests.crId, number: changeRequests.number });
    const res = await w.send('POST', `${old!.number}/merge`, w.manager, {});
    expect(res.status, await res.clone().text()).toBe(200);
    await awaitSkipped({ caller: 0, creator: 1 });
    expect(await w.mergeNoticesFor(managers.sessionId, old!.crId)).toBe(0);
  });
});
