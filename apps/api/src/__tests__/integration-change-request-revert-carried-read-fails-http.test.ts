/**
 * The revert of a request another request's merge carried answers
 * `409 CR_REVERT_CARRIED`. The answer names the carrier only when the caller
 * may read it (`refsVisibleTo`). When that read fails, the answer is still the
 * 409 with its code, names no request, and main does not move: a failed read
 * never turns the refusal into a 500 (Config Volume P1 follow-up).
 *
 * Real HTTP routes, real PostgreSQL, a real local git upstream, and session
 * tokens minted by the production mint. Only the read-view filter is replaced:
 * while `failRead` is set it throws as a database error does.
 */
import { afterAll, beforeAll, describe, expect, mock, spyOn, test } from 'bun:test';

let failRead = false;

const realChangeRequests = { ...(await import('../projects/change-requests')) };
// Captured before mock.module: the module namespace is live.
const realRefsVisibleTo = realChangeRequests.refsVisibleTo;
mock.module('../projects/change-requests', () => ({
  ...realChangeRequests,
  refsVisibleTo: async (...args: Parameters<typeof realRefsVisibleTo>) => {
    if (failRead) throw Object.assign(new Error('synthetic: connection terminated'), { name: 'DatabaseError' });
    return realRefsVisibleTo(...args);
  },
}));

const { logger } = await import('../lib/logger');
const { createPersonWorld } = await import('./helpers/session-token-person');

interface Ref {
  cr_id: string;
  number: number;
}

let w: Awaited<ReturnType<typeof createPersonWorld>>;

beforeAll(async () => {
  w = await createPersonWorld('cr-revert-carried-read-fails');
});

afterAll(async () => {
  failRead = false;
  await w.remove();
});

describe('the read of the carrier fails during a carried revert', () => {
  test('the answer is still 409 CR_REVERT_CARRIED, names no request, main does not move, and one warning is logged', async () => {
    const own = await w.world.session('mykortix', w.PERSON);
    const low = await w.openedBy(own, 'member-low');
    const managers = await w.world.session('builder', w.world.MANAGER);
    const top = await w.openedBy(managers, 'hidden-top', own.branch);
    const merged = await w.send('POST', `${top.number}/merge`, w.manager, {});
    const mergeBody = (await merged.json()) as { also_merged: Ref[] };
    expect(merged.status, JSON.stringify(mergeBody)).toBe(200);
    expect(mergeBody.also_merged.map((cr) => cr.number)).toEqual([low.number]);

    const tip = w.world.tip('main');
    const warn = spyOn(logger, 'warn');
    failRead = true;
    try {
      const refused = await w.send('POST', `${low.number}/revert`, w.person, {});
      const body = (await refused.json()) as { code?: string; error?: string; carried_by?: Ref };
      expect(refused.status, JSON.stringify(body)).toBe(409);
      expect(body.code).toBe('CR_REVERT_CARRIED');
      expect(body.carried_by).toBeUndefined();
      expect(JSON.stringify(body)).not.toContain(top.crId);
      expect(w.world.tip('main')).toBe(tip);
      const warned = warn.mock.calls.filter((call) => String(call[0]).startsWith('[cr-revert] could not read'));
      expect(warned.map((call) => call[1])).toEqual([{ projectId: w.world.project.project_id, error: 'DatabaseError' }]);
    } finally {
      failRead = false;
      warn.mockRestore();
    }
  });
});
