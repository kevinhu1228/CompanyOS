/**
 * `ListBudget`, the bounds of one file-list build: a stop on wall time has its
 * own class (`ConfigListTimeoutError`), so a volume build can answer it as
 * busy, and on git it stays a `ConfigArchiveTooLargeError`, also after it
 * crossed the tree thread.
 */
import { describe, expect, spyOn, test } from 'bun:test';
import { ConfigArchiveTooLargeError, ConfigListTimeoutError, ListBudget } from './release-tree';
import { deserializeError, serializeError } from './tree-protocol';

describe('ListBudget wall time', () => {
  test('a list past its wall time stops with ConfigListTimeoutError, a ConfigArchiveTooLargeError also across the tree thread', async () => {
    const budget = new ListBudget();
    const now = spyOn(performance, 'now').mockReturnValue(Number.MAX_SAFE_INTEGER);
    try {
      budget.spend('work', 1_000_000);
      const stopped = await budget.pace().then(() => null, (error: unknown) => error);
      expect(stopped).toBeInstanceOf(ConfigListTimeoutError);
      expect(stopped).toBeInstanceOf(ConfigArchiveTooLargeError);
    } finally {
      now.mockRestore();
    }
    const crossed = deserializeError(serializeError(new ConfigListTimeoutError()));
    expect(crossed).toBeInstanceOf(ConfigListTimeoutError);
    expect(crossed).toBeInstanceOf(ConfigArchiveTooLargeError);
    expect(crossed.message).toBe(new ConfigListTimeoutError().message);
  });
});

describe('ListBudget wall time counts only the selection own work', () => {
  test('time awaited in `outside` does not count, overlapping waits count once, and time outside it stops the list', async () => {
    let clock = 0;
    const budget = new ListBudget(() => clock);
    // A provider listing, then two reads at once that overlap for 25 s: 55 s of waiting in all.
    await budget.outside(async () => {
      clock += 30_000;
    });
    await Promise.all([
      budget.outside(async () => {
        clock += 25_000;
      }),
      // Starts while the first read waits: the wait still counts from the first start.
      budget.outside(async () => {}),
    ]);
    budget.spend('work', 1_000_000);
    await budget.pace();
    // 30 s of the selection's own work.
    clock += 30_000;
    budget.spend('work', 1_000_000);
    expect(await budget.pace().then(() => null, (error: unknown) => error)).toBeInstanceOf(ConfigListTimeoutError);
  });
});
