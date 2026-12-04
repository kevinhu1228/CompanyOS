// Which failures of a Platinum call the drive client reads as an outage
// (Config Volume Plan P3.7 follow-up 2). An outage is a failure of the call
// itself (the network, a timeout, an abort) or a Platinum 503/429: a typed
// 503 (429) that callers retry, logged at warn. Bun's fetch throws a network
// error as a TypeError WITH a system code (ECONNREFUSED, ENOTFOUND,
// ECONNRESET): that one is an outage too. A TypeError without one (or an
// invalid URL) is a bug in this process: it propagates, so the request
// answers 500 and error tracking sees it. A Platinum 401/403/500 answers as
// before (a typed 503) and logs at error, with the status, Platinum's error
// code and the route, never an id.
import { afterAll, afterEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { logger } from '../lib/logger';

/** What the next Platinum call does: throw this, or answer this status and code. */
let next: { throws: unknown } | { status: number; code: string } = { status: 200, code: 'ok' };
let calls = 0;
mock.module('../shared/platinum', () => ({
  isPlatinumConfigured: () => true,
  platinumRegionControlPlane: () => null,
  platinumFetch: async (_path: string, init: RequestInit = {}): Promise<Response> => {
    calls++;
    // As fetch: an aborted signal rejects with its reason.
    if (init.signal?.aborted) throw init.signal.reason;
    if ('throws' in next) throw next.throws;
    return Response.json({ error: next.code, code: next.code }, { status: next.status });
  },
}));

const { DriveStorageError, getDriveVolume } = await import('./volumes');

const VOLUME_NAME = 'kc-synthetic-failure-classes-0001';
const VOLUME = { name: VOLUME_NAME, region: null, unfenced: true as const };
const sleep = spyOn(Bun, 'sleep').mockResolvedValue(undefined);
const warn = spyOn(logger, 'warn').mockImplementation(() => {});
const error = spyOn(logger, 'error').mockImplementation(() => {});
afterEach(() => {
  calls = 0;
  warn.mockClear();
  error.mockClear();
});
afterAll(() => {
  sleep.mockRestore();
  warn.mockRestore();
  error.mockRestore();
});

/** What a read of the volume rejects with. */
const failure = (signal?: AbortSignal): Promise<unknown> => getDriveVolume(VOLUME, signal).then(() => 'answered', (e: unknown) => e);
/** Status and code of a typed drive error, or the thrown value itself. */
const typed = (e: unknown) => (e instanceof DriveStorageError ? { status: e.status, code: e.code } : e);

describe('an outage: a typed 503 (or 429) and a warn line', () => {
  test('a network error (a fetch TypeError with a system code)', async () => {
    next = { throws: Object.assign(new TypeError('ECONNREFUSED: Unable to connect.'), { code: 'ECONNREFUSED' }) };
    expect(typed(await failure())).toEqual({ status: 503, code: 'drive_storage_unavailable' });
    expect(error).not.toHaveBeenCalled();
  });

  test('a timeout', async () => {
    next = { throws: Object.assign(new Error('platinum GET timed out after caller-provided budget'), { name: 'TimeoutError' }) };
    expect(typed(await failure())).toEqual({ status: 503, code: 'drive_storage_unavailable' });
    expect(error).not.toHaveBeenCalled();
  });

  test("an abort: the caller's signal rejects the call with its reason", async () => {
    const controller = new AbortController();
    controller.abort(new Error('synthetic: the request deadline passed'));
    expect(typed(await failure(controller.signal))).toEqual({ status: 503, code: 'drive_storage_unavailable' });
    expect(error).not.toHaveBeenCalled();
  });

  test('Platinum 503: retried twice, then 503', async () => {
    next = { status: 503, code: 'unavailable' };
    expect(typed(await failure())).toEqual({ status: 503, code: 'unavailable' });
    expect(calls).toBe(3);
    expect(error).not.toHaveBeenCalled();
  });

  test('Platinum 429: resent, then 429', async () => {
    next = { status: 429, code: 'rate_limited' };
    expect(typed(await failure())).toEqual({ status: 429, code: 'rate_limited' });
    expect(error).not.toHaveBeenCalled();
  });
});

describe('a bug in this process propagates: no typed 503', () => {
  test('a TypeError without a system code', async () => {
    const bug = new TypeError("undefined is not an object (evaluating 'x.y')");
    next = { throws: bug };
    expect(await failure()).toBe(bug);
  });

  test('an invalid URL (ERR_INVALID_URL)', async () => {
    const bug = Object.assign(new TypeError('fetch() URL is invalid'), { code: 'ERR_INVALID_URL' });
    next = { throws: bug };
    expect(await failure()).toBe(bug);
  });
});

describe('Platinum 401, 403 and 500: a typed 503 as before, and an error line with no id', () => {
  for (const [status, code] of [[401, 'unauthorized'], [403, 'forbidden'], [500, 'internal_error']] as const) {
    test(`${status} ${code}`, async () => {
      next = { status, code };
      expect(typed(await failure())).toEqual({ status: 503, code });
      expect(error.mock.calls).toEqual([['[drives] Platinum refused a call', { status, code, route: 'GET /v1/volumes/:id', suppressed: 0 }]]);
      expect(JSON.stringify([...error.mock.calls, ...warn.mock.calls])).not.toContain(VOLUME_NAME);
    });
  }
});
