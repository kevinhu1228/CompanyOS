/**
 * The text diffs of one config version detail (`GET /config/versions/:id`),
 * bounded in event-loop time, in diff CPU and in patch bytes.
 *
 * - Files are read {@link diffVersionFiles}'s `window` at a time and diffed
 *   one at a time, in the order given, each after a macrotask
 *   (`setImmediate`): the event loop serves other requests between two files.
 * - One file's line diff runs at most {@link DETAIL_DIFF_SLICE_MS} (jsdiff's
 *   own `timeout`). With its tokenizing and patch building (at most
 *   `CONFIG_VERSION_DIFF_TEXT_MAX_BYTES` of text; measured at 3 to 12 ms with
 *   Bun 1.4.3 on an Apple M-series CPU), one file blocks the event loop for
 *   less than 50 ms.
 * - All files of one detail spend at most {@link DETAIL_DIFF_BUDGET_MS} of line
 *   diffing; past it, no file is diffed.
 * - The patches of one detail hold at most `CONFIG_VERSION_DIFF_MAX_BYTES` in
 *   all: a file whose patch does not fit in what is left gets no patch, and a
 *   later file that fits still gets its own.
 *
 * A file past a bound has `patch_omitted: 'too_large'`. `timeBound` says a
 * file hit a time bound: such a detail depends on how fast the machine was,
 * so its caller does not keep it. The byte bounds depend on the content only.
 */
import { CONFIG_VERSION_DIFF_MAX_BYTES, CONFIG_VERSION_DIFF_TEXT_MAX_BYTES, type ConfigVersionDiffFile } from '@kortix/api-contract';
import { fileChangePatch, gitFileMode, looksBinary } from '../git/commits';

/** The longest one file's line diff may run (jsdiff's `timeout`): the event-loop bound of one file, with room for its tokenizing and patch text. */
export const DETAIL_DIFF_SLICE_MS = 30;
/** The line diffing one detail spends at most, over all its files: as the volume diff route (`DIFF_LINE_BUDGET_MS`). */
export const DETAIL_DIFF_BUDGET_MS = 250;

const monotonicNow = () => performance.now();
let now = monotonicNow;

/** For tests: the clock the diff budget reads (milliseconds), or the real one. */
export function __setDetailDiffClockForTests(clock?: () => number): void {
  now = clock ?? monotonicNow;
}

/** One path a version changed: its bytes before (at the parent) and after (at the version), null where absent, and the two modes. */
export interface DetailDiffInput {
  path: string;
  before: Uint8Array | null;
  after: Uint8Array | null;
  modes: [number | undefined, number | undefined];
}

/** What one detail spent so far. */
interface Spent {
  ms: number;
  patchBytes: number;
  timeBound: boolean;
}

const nextMacrotask = () => new Promise<void>((resolve) => setImmediate(resolve));

const sameBytes = (a: Uint8Array | null, b: Uint8Array | null) => (a === null || b === null ? a === b : Buffer.compare(a, b) === 0);

/**
 * `read` each of `items`, at most `window` at once, and hand each value to
 * `use` in the order of `items`, one at a time: the reads overlap, the work on
 * them never does. A failed read stops the rest and throws.
 */
async function inOrder<T, R>(items: readonly T[], window: number, read: (item: T) => Promise<R>, use: (value: R) => Promise<void>): Promise<void> {
  const ahead: Array<Promise<R>> = [];
  let next = 0;
  const fill = () => {
    while (next < items.length && ahead.length < Math.max(1, window)) {
      const reading = read(items[next++]!);
      // Awaited in order below; this keeps a read that fails while an earlier one is used from going unhandled.
      reading.catch(() => {});
      ahead.push(reading);
    }
  };
  fill();
  while (ahead.length > 0) {
    const value = await ahead.shift()!;
    fill();
    await use(value);
  }
}

/** One changed file's entry: its unified diff, or the reason it has none. */
function diffOne(input: DetailDiffInput, spent: Spent): ConfigVersionDiffFile {
  const { path, before, after, modes } = input;
  const status = before === null ? 'added' : after === null ? 'removed' : 'changed';
  const omitted = (why: 'binary' | 'too_large'): ConfigVersionDiffFile => ({ path, status, patch: null, patch_omitted: why });
  if (looksBinary(before ?? new Uint8Array()) || looksBinary(after ?? new Uint8Array())) return omitted('binary');
  if ((before?.byteLength ?? 0) + (after?.byteLength ?? 0) > CONFIG_VERSION_DIFF_TEXT_MAX_BYTES) return omitted('too_large');
  if (spent.patchBytes >= CONFIG_VERSION_DIFF_MAX_BYTES) return omitted('too_large');
  const left = DETAIL_DIFF_BUDGET_MS - spent.ms;
  if (left <= 0) {
    spent.timeBound = true;
    return omitted('too_large');
  }
  const started = now();
  const change = fileChangePatch(path, before, after, {
    oldMode: gitFileMode(modes[0]),
    newMode: gitFileMode(modes[1]),
    maxTextBytes: CONFIG_VERSION_DIFF_TEXT_MAX_BYTES,
    timeoutMs: Math.min(DETAIL_DIFF_SLICE_MS, left),
  });
  spent.ms += now() - started;
  // Text under the size bound that comes back in git's binary form: the line diff ran out of time.
  if (/\nBinary files .* differ\n$/.test(change.patch)) {
    spent.timeBound = true;
    return omitted('too_large');
  }
  const bytes = Buffer.byteLength(change.patch);
  if (spent.patchBytes + bytes > CONFIG_VERSION_DIFF_MAX_BYTES) return omitted('too_large');
  spent.patchBytes += bytes;
  return { path, status, patch: change.patch, patch_omitted: null };
}

/**
 * The diff entries of `paths`, in their order: each read through `read`
 * (`window` reads at once), left out when its bytes and git mode are equal on
 * both sides, else diffed within the bounds of the header. `timeBound`: a file
 * hit a time bound.
 */
export async function diffVersionFiles(
  paths: readonly string[],
  window: number,
  read: (path: string) => Promise<DetailDiffInput>,
): Promise<{ diff: ConfigVersionDiffFile[]; timeBound: boolean }> {
  const spent: Spent = { ms: 0, patchBytes: 0, timeBound: false };
  const diff: ConfigVersionDiffFile[] = [];
  await inOrder(paths, window, read, async (input) => {
    if (sameBytes(input.before, input.after) && gitFileMode(input.modes[0]) === gitFileMode(input.modes[1])) return;
    await nextMacrotask();
    diff.push(diffOne(input, spent));
  });
  return { diff, timeBound: spent.timeBound };
}
