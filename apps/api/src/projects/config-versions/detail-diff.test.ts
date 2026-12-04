/**
 * The text diffs of one config version detail: one file at a time after a
 * macrotask, each file's line diff bounded by jsdiff's own timeout, all files
 * bounded by a total diff budget and a patch byte budget. Clocks are injected;
 * nothing sleeps.
 */
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { CONFIG_VERSION_DIFF_MAX_BYTES } from '@kortix/api-contract';
import { DETAIL_DIFF_BUDGET_MS, __setDetailDiffClockForTests, diffVersionFiles, type DetailDiffInput } from './detail-diff';

const bytes = (text: string) => new TextEncoder().encode(text);
const lines = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix} line ${i}`).join('\n') + '\n';

/** A changed text file: every line differs, so the line diff needs many edit steps. */
const changed = (path: string): DetailDiffInput => ({ path, before: bytes(lines('old', 50)), after: bytes(lines('new', 50)), modes: [0o644, 0o644] });

/** Reads `inputs` by path, as a version read does. */
const reader = (inputs: DetailDiffInput[]) => {
  const byPath = new Map(inputs.map((input) => [input.path, input]));
  return async (path: string) => byPath.get(path)!;
};

const run = (inputs: DetailDiffInput[], window = 8) => diffVersionFiles(inputs.map((input) => input.path), window, reader(inputs));

/** jsdiff's clock frozen: its own timeout never fires. */
const freezeJsdiffClock = () => spyOn(Date, 'now').mockImplementation(() => 1_000_000);

afterEach(() => {
  __setDetailDiffClockForTests();
});

describe('diffVersionFiles', () => {
  test('a macrotask runs between two files: the event loop serves other work while one detail diffs', async () => {
    const log: string[] = [];
    __setDetailDiffClockForTests(() => {
      log.push('diff');
      return 0;
    });
    let done = false;
    const tick = () => {
      log.push('tick');
      if (!done) setImmediate(tick);
    };
    setImmediate(tick);
    const { diff } = await run([changed('a.md'), changed('b.md'), changed('c.md')]);
    done = true;
    expect(diff.map((d) => d.patch_omitted)).toEqual([null, null, null]);
    // The clock is read twice per file (start, end): files are log slices between pairs of `diff`.
    const at = log.flatMap((entry, i) => (entry === 'diff' ? [i] : []));
    expect(at).toHaveLength(6);
    for (const [end, nextStart] of [
      [at[1]!, at[2]!],
      [at[3]!, at[4]!],
    ]) {
      expect(log.slice(end + 1, nextStart)).toContain('tick');
    }
  });

  test("one file's line diff stops at jsdiff's own timeout: the file has `too_large`, and the detail says a time bound hit", async () => {
    // Each Date.now read is one second after the one before: jsdiff's deadline passes before its first edit step.
    let t = 0;
    const clock = spyOn(Date, 'now').mockImplementation(() => (t += 1_000));
    try {
      __setDetailDiffClockForTests(() => 0);
      const { diff, timeBound } = await run([changed('a.md'), changed('b.md')]);
      expect(diff).toEqual([
        { path: 'a.md', status: 'changed', patch: null, patch_omitted: 'too_large' },
        { path: 'b.md', status: 'changed', patch: null, patch_omitted: 'too_large' },
      ]);
      expect(timeBound).toBe(true);
    } finally {
      clock.mockRestore();
    }
  });

  test(`all files of one detail spend at most ${DETAIL_DIFF_BUDGET_MS} ms of line diffing: past it, the rest have \`too_large\``, async () => {
    const clock = freezeJsdiffClock();
    try {
      // The clock is read at the start and the end of each file, 100 ms apart: 3 files spend 300 ms, so the fourth finds no budget left.
      let t = 0;
      __setDetailDiffClockForTests(() => (t += 100));
      const { diff, timeBound } = await run(['a.md', 'b.md', 'c.md', 'd.md', 'e.md'].map(changed));
      expect(diff.map((d) => [d.path, d.patch_omitted])).toEqual([
        ['a.md', null],
        ['b.md', null],
        ['c.md', null],
        ['d.md', 'too_large'],
        ['e.md', 'too_large'],
      ]);
      expect(timeBound).toBe(true);
    } finally {
      clock.mockRestore();
    }
  });

  test(`the patches of one detail hold at most ${CONFIG_VERSION_DIFF_MAX_BYTES} bytes: a file that does not fit has \`too_large\`, a later one that fits keeps its patch`, async () => {
    const clock = freezeJsdiffClock();
    try {
      __setDetailDiffClockForTests(() => 0);
      // Three added files of 700 KiB: two patches fit in 2 MiB, the third does not; a small fourth still does.
      const big = (path: string): DetailDiffInput => ({ path, before: null, after: bytes(`${'x'.repeat(69)}\n`.repeat(10_240)), modes: [undefined, 0o644] });
      const { diff, timeBound } = await run([big('a.md'), big('b.md'), big('c.md'), changed('d.md')]);
      expect(diff.map((d) => [d.path, d.status, d.patch_omitted])).toEqual([
        ['a.md', 'added', null],
        ['b.md', 'added', null],
        ['c.md', 'added', 'too_large'],
        ['d.md', 'changed', null],
      ]);
      const total = diff.reduce((n, d) => n + Buffer.byteLength(d.patch ?? ''), 0);
      expect(total).toBeLessThanOrEqual(CONFIG_VERSION_DIFF_MAX_BYTES);
      // A byte bound depends on the content only: the detail may be kept.
      expect(timeBound).toBe(false);
    } finally {
      clock.mockRestore();
    }
  });

  test('a path with the same bytes and the same git mode on both sides is left out; a mode change alone is listed', async () => {
    const same = bytes('same\n');
    const { diff } = await run([
      { path: 'equal.md', before: same, after: same, modes: [0o644, 0o600] },
      { path: 'run.sh', before: same, after: same, modes: [0o644, 0o755] },
    ]);
    expect(diff).toHaveLength(1);
    expect(diff[0]).toMatchObject({ path: 'run.sh', status: 'changed', patch_omitted: null });
    expect(diff[0]!.patch).toContain('new mode 100755');
  });
});
