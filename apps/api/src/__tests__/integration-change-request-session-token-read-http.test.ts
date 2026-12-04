/**
 * A session token reads, and acts on, only rows of the sessions it may read.
 *
 * A session-bound credential (a sandbox token, a session-bound PAT) acts for
 * one session of its person. Its person opened the rows of their other
 * sessions too, but the session rules refuse some of those sessions to the
 * token: another end user's backend session, a private channel its own thread
 * is not in. A row that names a session is readable by the token only when
 * that session is (`projectReadView`); "its person created it" counts only for
 * a row with no session. The person themself, unbound, and a manager read as
 * before. Change requests and gateway logs ask the same question.
 *
 * Real HTTP routes, real PostgreSQL, a real local git upstream, and session
 * tokens minted by the production mint.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { changeRequests, gatewayRequestLogs, projectSessions, projectSpaceMembers, projectSpaces } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { app } from '../index';
import { db } from '../shared/db';
import { bustSpaceAccess } from '../shared/space-access';
import { createPersonWorld, type PersonWorld } from './helpers/session-token-person';

let w: PersonWorld;

beforeAll(async () => {
  w = await createPersonWorld('cr-token-read');
});

afterAll(async () => {
  await db.delete(gatewayRequestLogs).where(eq(gatewayRequestLogs.projectId, w.world.project.project_id));
  await w.remove();
});

describe("a session token reads a request only through the request's session", () => {
  test('a token bound to session A: GET, PATCH, close, merge and revert of a request from backend session B of its person answer 404, the list omits it, and no notice goes to B', async () => {
    const sibling = await w.backendSibling();
    const open = await w.openedBy(sibling, 'b-open');
    const mergedSibling = await w.backendSibling();
    const merged = await w.openedBy(mergedSibling, 'b-merged');
    // The person merges the second one: its notice goes to its session.
    const byPerson = await w.send('POST', `${merged.number}/merge`, w.person, {});
    expect(byPerson.status, await byPerson.clone().text()).toBe(200);
    expect(await w.awaitNotice(mergedSibling.sessionId, merged.crId)).toBe(1);
    const tip = w.world.tip('main');

    for (const [method, path, body] of [
      ['GET', `${open.number}`, undefined],
      ['PATCH', `${open.number}`, { title: 'Renamed by a sibling token' }],
      ['POST', `${open.number}/close`, undefined],
      ['POST', `${open.number}/merge`, {}],
      ['POST', `${merged.number}/revert`, {}],
      ['GET', `${merged.number}`, undefined],
    ] as const) {
      const res = await w.send(method, path, w.token.secret, body);
      expect(res.status, `${method} ${path}: ${await res.clone().text()}`).toBe(404);
    }
    const numbers = await w.listed(w.token.secret);
    expect(numbers).not.toContain(open.number);
    expect(numbers).not.toContain(merged.number);

    const row = await w.world.row(open.number);
    expect(row.status).toBe('open');
    expect(row.title).toBe('Change b-open');
    expect((await w.world.row(merged.number)).revertCommitSha).toBeNull();
    expect(w.world.tip('main')).toBe(tip);
    expect(await w.mergeNoticesFor(sibling.sessionId, open.crId)).toBe(0);
  });

  test("the same token still reads its own session's request and a request with no session that its person opened", async () => {
    const own = await w.openedBy(w.token, 'a-own');
    w.world.providerPush('cr-no-session', { 'notes/cr-no-session.md': 'web\n' });
    const [noSession] = await db.insert(changeRequests).values({
      accountId: w.world.project.account_id,
      projectId: w.world.project.project_id,
      number: await w.nextNumber(),
      title: 'Opened from the web',
      baseRef: 'main',
      headRef: 'cr-no-session',
      createdBy: w.PERSON,
      originSessionId: null,
    }).returning({ number: changeRequests.number });
    for (const number of [own.number, noSession!.number]) {
      const res = await w.send('GET', `${number}`, w.token.secret);
      expect(res.status, await res.clone().text()).toBe(200);
    }
    const numbers = await w.listed(w.token.secret);
    expect(numbers).toContain(own.number);
    expect(numbers).toContain(noSession!.number);
  });

  test("the person, unbound, and a manager still read A's and B's requests; a manager's merge of the person's request still notifies its session", async () => {
    const sibling = await w.backendSibling();
    const fromB = await w.openedBy(sibling, 'b-person');
    // A request of session A, as its token opens it (A's branch already has one).
    w.world.providerPush('cr-a-person', { 'notes/cr-a-person.md': 'a\n' });
    const [fromA] = await db.insert(changeRequests).values({
      accountId: w.world.project.account_id,
      projectId: w.world.project.project_id,
      number: await w.nextNumber(),
      title: 'From session A',
      baseRef: 'main',
      headRef: 'cr-a-person',
      createdBy: w.PERSON,
      originSessionId: w.token.sessionId,
    }).returning({ number: changeRequests.number });
    for (const secret of [w.person, w.manager]) {
      for (const number of [fromA!.number, fromB.number]) {
        const res = await w.send('GET', `${number}`, secret);
        expect(res.status, await res.clone().text()).toBe(200);
      }
      const numbers = await w.listed(secret);
      expect(numbers).toContain(fromA!.number);
      expect(numbers).toContain(fromB.number);
    }
    const merged = await w.send('POST', `${fromB.number}/merge`, w.manager, {});
    expect(merged.status, await merged.clone().text()).toBe(200);
    expect(await w.awaitNotice(sibling.sessionId, fromB.crId)).toBe(1);
  });

  test('a request from a private channel the token may not see answers 404 to the token, and the person, a member, reads it', async () => {
    const [channel] = await db.insert(projectSpaces).values({
      accountId: w.world.project.account_id,
      projectId: w.world.project.project_id,
      kind: 'channel',
      slug: `private-${w.PERSON.slice(0, 8)}`,
      name: 'Private channel',
      visibility: 'private',
      createdBy: w.PERSON,
    }).returning({ spaceId: projectSpaces.spaceId });
    await db.insert(projectSpaceMembers).values({ spaceId: channel!.spaceId, userId: w.PERSON, addedBy: w.PERSON });
    const inChannel = await w.world.session('builder', w.PERSON);
    await db.update(projectSessions).set({ spaceId: channel!.spaceId }).where(eq(projectSessions.sessionId, inChannel.sessionId));
    bustSpaceAccess(w.world.project.project_id);
    const req = await w.openedBy(inChannel, 'channel');

    const hidden = await w.send('GET', `${req.number}`, w.token.secret);
    expect(hidden.status, await hidden.clone().text()).toBe(404);
    expect(await w.listed(w.token.secret)).not.toContain(req.number);
    const shown = await w.send('GET', `${req.number}`, w.person);
    expect(shown.status, await shown.clone().text()).toBe(200);
  });
});

describe('gateway logs', () => {
  test("a token bound to session A lists A's logs and its person's logs with no session, never backend session B's", async () => {
    const sibling = await w.backendSibling();
    const row = (sessionId: string | null, requestId: string) => ({
      requestId,
      accountId: w.world.project.account_id,
      projectId: w.world.project.project_id,
      actorUserId: w.PERSON,
      sessionId,
      requestedModel: 'synthetic-model',
      resolvedModel: 'synthetic-model',
      provider: 'synthetic',
      status: 200,
      ok: true,
    });
    await db.insert(gatewayRequestLogs).values([
      row(w.token.sessionId, 'req-token-a'),
      row(sibling.sessionId, 'req-sibling-b'),
      row(null, 'req-no-session'),
    ]);
    const read = async (secret: string) => {
      const res = await app.request(`/v1/projects/${w.world.project.project_id}/gateway/logs?limit=100`, {
        headers: { Authorization: `Bearer ${secret}` },
      });
      const body = (await res.json()) as { logs: { request_id: string }[] };
      expect(res.status, JSON.stringify(body)).toBe(200);
      return body.logs.map((log) => log.request_id).sort();
    };
    expect(await read(w.token.secret)).toEqual(['req-no-session', 'req-token-a']);
    expect(await read(w.person)).toEqual(['req-no-session', 'req-sibling-b', 'req-token-a']);
  });
});
