/**
 * The per-process memo of config version reads: bounded by entries AND bytes,
 * and a load settles on its own entry only.
 */
import { describe, expect, test } from 'bun:test';
import { VersionMemo } from './memo';

/** A load the test settles by hand. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

describe('VersionMemo', () => {
  test('the least recently used entries leave once the bytes kept pass the byte bound, whatever the entry bound', async () => {
    const memo = new VersionMemo<string>({ entries: 100, bytes: 100 }, (value) => value.length);
    await memo.get('a', async () => 'a'.repeat(40));
    await memo.get('b', async () => 'b'.repeat(40));
    await flush();
    expect([memo.size, memo.bytes]).toEqual([2, 80]);
    await memo.get('c', async () => 'c'.repeat(40));
    await flush();
    // 120 bytes passed 100: `a`, the least recently used, left.
    expect([memo.has('a'), memo.has('b'), memo.has('c'), memo.bytes]).toEqual([false, true, true, 80]);
    let loads = 0;
    await memo.get('b', async () => {
      loads++;
      return 'reloaded';
    });
    expect(loads).toBe(0);
  });

  test('a value heavier than the byte bound alone is never kept', async () => {
    const memo = new VersionMemo<string>({ entries: 100, bytes: 100 }, (value) => value.length);
    await memo.get('small', async () => 'x');
    expect(await memo.get('huge', async () => 'h'.repeat(101))).toHaveLength(101);
    await flush();
    expect([memo.has('huge'), memo.has('small'), memo.bytes]).toEqual([false, true, 1]);
  });

  test('a value `keep` refuses is not kept: the next request loads again', async () => {
    const memo = new VersionMemo<{ complete: boolean }>({ entries: 10, bytes: 1_000 }, () => 1);
    let loads = 0;
    const load = async () => {
      loads++;
      return { complete: false };
    };
    await memo.get('v', load, (value) => value.complete);
    await flush();
    await memo.get('v', load, (value) => value.complete);
    expect(loads).toBe(2);
    expect(memo.has('v')).toBe(false);
  });

  test('the entry bound evicts least recently used first, and a hit counts as a use', async () => {
    const memo = new VersionMemo<number>({ entries: 2, bytes: 1_000 }, () => 1);
    await memo.get('a', async () => 1);
    await memo.get('b', async () => 2);
    await memo.get('a', async () => -1);
    await memo.get('c', async () => 3);
    await flush();
    expect([memo.has('a'), memo.has('b'), memo.has('c')]).toEqual([true, false, true]);
  });

  test('a load that rejects after its key was evicted and loaded again leaves the newer load in place', async () => {
    const memo = new VersionMemo<string>({ entries: 1, bytes: 1_000 }, (value) => value.length);
    const first = deferred<string>();
    const firstGet = memo.get('k', () => first.promise);
    // `other` evicts `k` (one entry at most); `k` loads again, and `other` leaves in turn.
    await memo.get('other', async () => 'o');
    const second = deferred<string>();
    const secondGet = memo.get('k', () => second.promise);
    first.reject(new Error('the first read failed'));
    await expect(firstGet).rejects.toThrow('the first read failed');
    await flush();
    expect(memo.has('k')).toBe(true);
    second.resolve('second');
    expect(await secondGet).toBe('second');
    await flush();
    let loads = 0;
    expect(
      await memo.get('k', async () => {
        loads++;
        return 'third';
      }),
    ).toBe('second');
    expect(loads).toBe(0);
  });

  test('a load that resolves after its key was evicted and loaded again does not count its bytes', async () => {
    const memo = new VersionMemo<string>({ entries: 1, bytes: 1_000 }, (value) => value.length);
    const first = deferred<string>();
    memo.get('k', () => first.promise);
    await memo.get('other', async () => 'o');
    await memo.get('k', async () => 'second');
    await flush();
    first.resolve('first, resolved late');
    await flush();
    expect(memo.bytes).toBe('second'.length);
    expect(await memo.get('k', async () => 'third')).toBe('second');
  });
});
