import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { fetchWithRecovery } from './public-proxy-handler';

let sleep: ReturnType<typeof spyOn<typeof Bun, 'sleep'>>;
beforeEach(() => { sleep = spyOn(Bun, 'sleep').mockResolvedValue(undefined); });
afterEach(() => { sleep.mockRestore(); });

const starting = async () => Response.json({ code: 'app_starting' }, { status: 503 });

for (const failures of [1, 2, 3]) {
  test(`a warm asset survives ${failures} transient connection failures without waking`, async () => {
    let attempts = 0;
    let wakes = 0;
    const result = await fetchWithRecovery(
      async () => {
        if (++attempts <= failures) throw new Error('connection reset');
        return new Response('asset', { status: 200 });
      },
      async () => { wakes++; throw new Error('running machine must not wake'); },
      starting, () => 'platinum', true, false,
    );
    expect(result.upstream?.status).toBe(200);
    expect(await result.upstream?.text()).toBe('asset');
    expect(wakes).toBe(0);
    expect(attempts).toBe(failures + 1);
  });
}

for (const replayable of [true, false]) {
  for (const status of ['running', 'unknown', 'stopped']) {
    test(`persistent failure: replayable=${replayable}, provider=${status}`, async () => {
      let attempts = 0;
      let wakes = 0;
      const result = await fetchWithRecovery(
        async () => { attempts++; throw new Error('connection refused'); },
        async () => { wakes++; },
        starting, () => 'platinum', replayable, false,
        async () => {
          if (status === 'unknown') throw new Error('provider unavailable');
          return status === 'stopped';
        },
      );
      expect(attempts).toBe((replayable ? 4 : 1) + (status === 'stopped' && replayable ? 1 : 0));
      expect(wakes).toBe(status === 'stopped' ? 1 : 0);
      if (status === 'stopped') {
        expect(result.starting?.status).toBe(503);
      } else {
        expect(result.upstream?.status).toBe(502);
        expect(await result.upstream?.json()).toEqual({ error: 'App upstream unavailable', code: 'app_upstream_unavailable' });
      }
    });
  }
}

test('cold failures still enter the wake path without warm retries', async () => {
  let attempts = 0;
  const result = await fetchWithRecovery(
    async () => { if (++attempts === 1) throw new Error('cold'); return new Response('ready'); },
    async () => {}, starting, () => 'platinum', true, true,
  );
  expect(result.upstream?.status).toBe(200);
  expect(result.recoveredProvider).toBe(true);
  expect(attempts).toBe(2);
  expect(sleep).not.toHaveBeenCalled();
});

test('a provider stopped response still forces recovery', async () => {
  let attempts = 0;
  const forces: boolean[] = [];
  const result = await fetchWithRecovery(
    async () => ++attempts === 1 ? new Response('no IP address found', { status: 400 }) : new Response('ready'),
    async (force) => { forces.push(force); }, starting, () => 'daytona', true, false,
  );
  expect(result.upstream?.status).toBe(200);
  expect(forces).toEqual([true]);
});

test('a 200-request warm asset burst survives two failed fetches per request', async () => {
  let wakes = 0;
  const results = await Promise.all(Array.from({ length: 200 }, async () => {
    let attempts = 0;
    return fetchWithRecovery(async () => {
      if (++attempts <= 2) throw new Error('connection reset');
      return new Response('chunk');
    }, async () => { wakes++; }, starting, () => 'platinum', true, false);
  }));
  expect(results.every(result => result.upstream?.status === 200)).toBe(true);
  expect(wakes).toBe(0);
});
