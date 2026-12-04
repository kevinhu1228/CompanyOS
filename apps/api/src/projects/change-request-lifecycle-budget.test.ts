/**
 * The create checks of an agent's change request answer before the request
 * deadline (Config Volume P1.5, from the review of P1.4). Their budget is 5 s,
 * or the time the deadline leaves minus a margin for the insert when that is
 * less, so a refused or failed-open create always answers in time. A fake
 * clock moves the time; nothing waits on the real one.
 */
import { afterEach, describe, expect, jest, spyOn, test } from 'bun:test';
import { logger } from '../lib/logger';
import {
  CREATE_INSERT_MARGIN_MS,
  changeRequestCreateRefusal,
  createCheckBudgetMs,
  setCreateChecksForTests,
} from './change-request-lifecycle';

const NOW = Date.parse('2026-12-01T00:00:00Z');
const project = {
  projectId: '00000000-0000-4000-a000-0000000000b1',
  repoUrl: 'https://git.example.test/budget.git',
  defaultBranch: 'main',
  manifestPath: 'kortix.yaml',
} as never;

function input(deadlineAt: number | null) {
  return { project, baseRef: 'main', headRef: 'session-budget', baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40), deadlineAt };
}

/** Let the promise chains that a fired timer resolved run. */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

afterEach(() => {
  setCreateChecksForTests(null);
  jest.useRealTimers();
});

describe('the create check budget', () => {
  test('5 s while the deadline leaves more than 5 s and the margin', () => {
    expect(createCheckBudgetMs(NOW + 25_000, NOW)).toBe(5_000);
  });

  test('the time the deadline leaves minus the margin, when that is less than 5 s', () => {
    expect(createCheckBudgetMs(NOW + 4_000, NOW)).toBe(4_000 - CREATE_INSERT_MARGIN_MS);
  });

  test('0 when only the margin is left, and when the deadline has passed', () => {
    expect(createCheckBudgetMs(NOW + CREATE_INSERT_MARGIN_MS, NOW)).toBe(0);
    expect(createCheckBudgetMs(NOW - 1_000, NOW)).toBe(0);
  });

  test('5 s when no deadline bounds the request', () => {
    expect(createCheckBudgetMs(null, NOW)).toBe(5_000);
  });
});

describe('a check that does not answer', () => {
  test('the create answers (null: created unchecked) when the time the deadline leaves runs out, not after 5 s', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date(NOW));
    const warn = spyOn(logger, 'warn').mockImplementation(() => {});
    setCreateChecksForTests({ mirrorPath: () => '/mirror.git', wouldBeMergeCommit: () => new Promise<string | null>(() => {}) });
    const budget = 3_000 - CREATE_INSERT_MARGIN_MS;
    let answer: unknown = 'pending';
    void changeRequestCreateRefusal(input(NOW + 3_000)).then((refusal) => {
      answer = refusal;
    });
    await settle();
    jest.advanceTimersByTime(budget - 1);
    await settle();
    expect(answer).toBe('pending');
    jest.advanceTimersByTime(1);
    await settle();
    expect(answer).toBeNull();
    expect(warn.mock.calls.map((call) => String(call[0]))).toEqual([
      '[cr-create] a create check could not run; the change request is created unchecked',
    ]);
    warn.mockRestore();
  });

  test('no time left: no check starts and the request is created unchecked', async () => {
    const warn = spyOn(logger, 'warn').mockImplementation(() => {});
    let started = false;
    setCreateChecksForTests({
      mirrorPath: () => {
        started = true;
        return '/mirror.git';
      },
    });
    expect(await changeRequestCreateRefusal(input(Date.now() + CREATE_INSERT_MARGIN_MS))).toBeNull();
    expect(started).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});
