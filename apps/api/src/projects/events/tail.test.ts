import { expect, test } from 'bun:test';
import { waitForRoom } from './tail';

/** A fake clock: each sleep advances it, nothing waits on real time. */
function clock() {
  let t = 0;
  return { now: () => t, sleep: async (ms: number) => { t += ms; } };
}

test('a client with room is written to at once', async () => {
  const c = clock();
  expect(await waitForRoom({ desiredSize: () => 1024, closed: () => false, stallMs: 30_000, ...c })).toBe(true);
  expect(c.now()).toBe(0);
});

test('a full queue waits until the client reads, then writes again', async () => {
  const c = clock();
  let size = -10;
  const done = waitForRoom({ desiredSize: () => (c.now() >= 1_000 ? (size = 512) : size), closed: () => false, stallMs: 30_000, ...c });
  expect(await done).toBe(true);
  expect(c.now()).toBe(1_000);
});

test('a client that reads nothing for the stall window is given up', async () => {
  const c = clock();
  expect(await waitForRoom({ desiredSize: () => 0, closed: () => false, stallMs: 30_000, ...c })).toBe(false);
  expect(c.now()).toBe(30_000);
});

test('a closed tail never waits', async () => {
  const c = clock();
  expect(await waitForRoom({ desiredSize: () => 0, closed: () => true, stallMs: 30_000, ...c })).toBe(false);
});
