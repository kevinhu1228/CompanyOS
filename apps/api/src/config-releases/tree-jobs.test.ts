/**
 * The tree threads' limits (`tree-jobs.ts`), with a thread that runs jobs
 * built for them (`__tests__/fixtures/test-tree-thread.ts`): a job that never
 * ends, a job that waits on a download, a thread that crashes.
 */
import { afterEach, describe, expect, jest, spyOn, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { ConfigArchiveTooLargeError } from './release-tree';
import type { ReleaseTreeObjects } from './release-tree-git';
import { TreeJobBusyError, TreeJobs, TreeJobTimeoutError, type TreeJobsOptions } from './tree-jobs';

const entry = new URL('./__tests__/fixtures/test-tree-thread.ts', import.meta.url);
let jobs: TreeJobs | null = null;

function start(options: Partial<TreeJobsOptions> = {}, objects: Partial<ReleaseTreeObjects> = {}) {
  jobs = new TreeJobs({
    entry,
    env: {},
    objects: { ensureObjects: async () => 0, ensureCommitTrees: async () => undefined, faultIn: async () => false, ...objects },
    ...options,
  });
  const pool = jobs;
  // The test thread runs its own ops, not `treeOps`.
  return (projectId: string, op: string, args: object = {}) =>
    (pool.run as unknown as (projectId: string, op: string, args: object) => Promise<unknown>).call(pool, projectId, op, args);
}

afterEach(async () => {
  await jobs?.close();
  jobs = null;
});

interface ProcessRow {
  pid: number;
  ppid: number;
  command: string;
}

/** The processes whose command line holds `marker`. */
function processesWith(marker: string): ProcessRow[] {
  const out = spawnSync('ps', ['-A', '-o', 'pid=,ppid=,command='], { encoding: 'utf8' }).stdout;
  return out
    .split('\n')
    .filter((line) => line.includes(marker))
    .map((line) => {
      const [pid, ppid, ...command] = line.trim().split(/\s+/);
      return { pid: Number(pid), ppid: Number(ppid), command: command.join(' ') };
    })
    .filter((row) => row.command.includes(`sleep ${marker}`));
}

/** A process's state (`S`, `R`, `Z`…), or null when no process has that ID. */
function processState(pid: number): string | null {
  return spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim() || null;
}

/** Run `fn` and return the longest time, in ms, the event loop could not run a 5 ms timer. */
async function longestStall<T>(fn: () => Promise<T>): Promise<{ result: T; stallMs: number }> {
  let last = performance.now();
  let stallMs = 0;
  const timer = setInterval(() => {
    const now = performance.now();
    stallMs = Math.max(stallMs, now - last);
    last = now;
  }, 5);
  try {
    const result = await fn();
    stallMs = Math.max(stallMs, performance.now() - last);
    return { result, stallMs };
  } finally {
    clearInterval(timer);
  }
}

describe('tree threads', () => {
  test('a job that never ends is stopped at its time, the event loop runs all along, and the same job then fails at once', async () => {
    const run = start({ jobMillis: 300 });
    const { result, stallMs } = await longestStall(() => run('p', 'spin').catch((error: unknown) => error));
    expect(result).toBeInstanceOf(TreeJobTimeoutError);
    expect(stallMs).toBeLessThan(100);

    const again = performance.now();
    await expect(run('p', 'spin')).rejects.toBeInstanceOf(TreeJobTimeoutError);
    expect(performance.now() - again).toBeLessThan(50);
    // Another job of the project runs, in a new thread.
    expect(await run('p', 'sleep', { ms: 1 })).toBe(1);
  });

  test('the time a job waits for a download the API process runs does not count against it; the wall bound does', async () => {
    jest.useFakeTimers();
    let now = 0;
    const clock = spyOn(performance, 'now').mockImplementation(() => now);
    const advance = (ms: number) => {
      now += ms;
      jest.advanceTimersByTime(ms);
    };
    const downloadStarted = Promise.withResolvers<void>();
    const download = Promise.withResolvers<number>();
    const slowDownload = {
      ensureObjects: async () => {
        downloadStarted.resolve();
        return download.promise;
      },
    };
    try {
      // Freeze startup time, but keep the real worker and request/response protocol.
      const result = start({ jobMillis: 200 }, slowDownload)('p', 'request', { text: 'x' });
      await downloadStarted.promise;
      advance(400);
      download.resolve(42);
      expect(await result).toBe(42);
      await jobs!.close();

      const wallDownloadStarted = Promise.withResolvers<void>();
      const wallDownload = Promise.withResolvers<number>();
      let settled = false;
      const bounded = start(
        { jobMillis: 200, wallMillis: 300 },
        { ensureObjects: async () => (wallDownloadStarted.resolve(), wallDownload.promise) },
      )('p', 'request', { text: 'y' });
      const outcome = bounded.catch((error: unknown) => error);
      void bounded.then(() => { settled = true; }, () => { settled = true; });
      await wallDownloadStarted.promise;
      advance(299);
      await Promise.resolve();
      expect(settled).toBe(false);
      advance(1);
      await Promise.resolve();
      expect(settled).toBe(true);
      expect(await outcome).toBeInstanceOf(TreeJobTimeoutError);
      wallDownload.resolve(42);
    } finally {
      await jobs?.close();
      clock.mockRestore();
      jest.useRealTimers();
    }
  });

  test('one job per project runs at a time; past the waiting bound a job answers busy; another project runs beside it', async () => {
    const run = start({ threads: 2, maxWaitingPerProject: 2 });
    const order: string[] = [];
    const done = (name: string) => () => void order.push(name);
    const a = [run('a', 'sleep', { ms: 200 }).then(done('a1')), run('a', 'sleep', { ms: 1 }).then(done('a2')), run('a', 'sleep', { ms: 2 }).then(done('a3'))];
    await expect(run('a', 'sleep', { ms: 3 })).rejects.toBeInstanceOf(TreeJobBusyError);
    const b = run('b', 'sleep', { ms: 1 }).then(done('b'));
    await Promise.all([...a, b]);
    expect(order).toEqual(['b', 'a1', 'a2', 'a3']);
  });

  test('a free thread goes to the project served least recently, not to the job that came first', async () => {
    const run = start({ threads: 1 });
    const order: string[] = [];
    const done = (name: string) => () => void order.push(name);
    const first = run('a', 'sleep', { ms: 100 }).then(done('a1'));
    const later = run('a', 'sleep', { ms: 1 }).then(done('a2'));
    const other = run('b', 'sleep', { ms: 1 }).then(done('b'));
    await Promise.all([first, later, other]);
    expect(order).toEqual(['a1', 'b', 'a2']);
  });

  // The check runs on every request of a project with a timed-out job. It is
  // proven by the entries it reads, never by a clock: a wall-clock bound failed
  // on a loaded CI runner (14 ms against 10).
  test('the timeout memo reads a bounded part of a job: a listing-sized argument costs its check a few entry reads', async () => {
    const run = start({ jobMillis: 200 });
    const listing = Array.from({ length: 200_000 }, (_, at) => [`folder/${at}/file.ts`, '100644', at.toString(16).padStart(40, '0')]);
    await expect(run('p', 'spin', { listing })).rejects.toBeInstanceOf(TreeJobTimeoutError);
    // The same listing, each entry read counted. The memo answers before the
    // job is sent to a thread, so the proxy is never cloned.
    let reads = 0;
    const counted = new Proxy(listing, {
      get(target, key, receiver) {
        if (typeof key === 'string' && /^\d+$/.test(key)) reads++;
        return Reflect.get(target, key, receiver);
      },
    });
    await expect(run('p', 'spin', { listing: counted })).rejects.toBeInstanceOf(TreeJobTimeoutError);
    expect(reads).toBeGreaterThan(0);
    expect(reads).toBeLessThanOrEqual(32);
  });

  test('a job that waits past the wait bound answers busy', async () => {
    const run = start({ maxWaitMillis: 100 });
    const first = run('a', 'sleep', { ms: 400 });
    await expect(run('a', 'sleep', { ms: 1 })).rejects.toBeInstanceOf(TreeJobBusyError);
    expect(await first).toBe(400);
  });

  test('errors keep their type: a too-large error is rebuilt, and a download error arrives as the very object thrown', async () => {
    class DownloadError extends Error {}
    const thrown = new DownloadError('remote is gone');
    const run = start({}, { ensureObjects: async () => Promise.reject(thrown) });
    const tooLarge = await run('p', 'tooLarge').catch((error: unknown) => error);
    expect(tooLarge).toBeInstanceOf(ConfigArchiveTooLargeError);
    expect(tooLarge).toMatchObject({ limit: 5, actualBytes: 9 });
    expect(await run('p', 'request', { text: 'z' }).catch((error: unknown) => error)).toBe(thrown);
  });

  test('a thread that crashes fails its job and is replaced', async () => {
    const run = start();
    await expect(run('p', 'crash')).rejects.toThrow('tree thread failed');
    expect(await run('p', 'sleep', { ms: 1 })).toBe(1);
  });

  test('a stopped thread takes its child processes along: each ends, and the API process reaps its own', async () => {
    const run = start({ jobMillis: 2_000, env: { PATH: process.env.PATH } });
    // A sleep length no other process on the machine uses.
    const marker = `47.${process.pid}`;
    const job = run('p', 'hang', { text: marker });
    job.catch(() => undefined);
    let found: ProcessRow[] = [];
    for (let tries = 0; tries < 100 && found.length < 3; tries += 1) {
      await Bun.sleep(20);
      found = processesWith(marker);
    }
    const git = found.find((row) => row.ppid === process.pid);
    // git, the shell of its alias, and `sleep`; only git is a child of this process.
    expect(found.length).toBe(3);
    expect(git?.command).toContain('git');

    await expect(job).rejects.toBeInstanceOf(TreeJobTimeoutError);
    // git is gone, not a zombie: the stop killed its process group, and the API process reaped it.
    for (let tries = 0; tries < 50 && processState(git!.pid) !== null; tries += 1) await Bun.sleep(20);
    expect(processState(git!.pid)).toBeNull();
    // Its shell and `sleep` were killed with it.
    for (const row of found) expect(processState(row.pid) ?? 'gone').not.toMatch(/^[RSDTU]/);
  });

  test('archive bytes arrive as a Buffer', async () => {
    const bytes = await start()('p', 'archive');
    expect(Buffer.isBuffer(bytes)).toBe(true);
    expect([...(bytes as Buffer)]).toEqual([1, 2, 3]);
  });
});
