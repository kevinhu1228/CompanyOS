import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import {
  MISSING_FILE_SUPPRESS_MS,
  clearMissingFileRead,
  clearMissingFileReadsForTests,
  clearMissingFileReadsUnder,
  missingFileReadEpoch,
  missingFileSuppressed,
  noteMissingFileRead,
  setMissingFileClockForTests,
  IMAGE_WAKING_ATTEMPTS,
  imageWaitedOut,
  imageWakingRefetchInterval,
  UPLOADED_FILE_READ_MAX_RETRIES,
  UPLOADED_FILE_READ_RETRY_DELAY_MS,
  fileReadRetryDelayMs,
  isUploadedWorkspacePath,
  sandboxWakingRefetchInterval,
  shouldRetryFileRead,
  SANDBOX_PARKED_REFETCH_INTERVAL_MS,
  SANDBOX_WAKING_REFETCH_INTERVAL_MS,
} from './file-read-retry';

/**
 * The missing-file gate's registry, unit-pinned: both file hooks call these
 * with the same `<serverUrl>|<path>` key, so this block is the contract a
 * refactor of either hook must keep — a miss marks only when the failure is
 * missing-shaped, a found file clears the mark while fresh, an expired mark
 * evicts on its next read (no sweeper).
 */
describe('missing-file gate registry', () => {
  let now = 1_000_000;

  beforeEach(() => {
    now = 1_000_000;
    setMissingFileClockForTests(() => now);
    clearMissingFileReadsForTests();
  });

  test('a 404 read marks only its own path, and never a non-missing failure', () => {
    noteMissingFileRead(null, '/drives/me/dead.png', { status: 404 });
    expect(missingFileSuppressed(null, '/drives/me/dead.png')).toBe(true);
    expect(missingFileSuppressed(null, '/drives/me/live.png')).toBe(false);
    noteMissingFileRead(null, '/drives/me/other.png', { status: 403 });
    expect(missingFileSuppressed(null, '/drives/me/other.png')).toBe(false);
  });

  test('a found file clears the mark while the mark is still fresh', () => {
    noteMissingFileRead('https://srv-1', '/a.png', { status: 404 });
    expect(missingFileSuppressed('https://srv-1', '/a.png')).toBe(true);
    clearMissingFileRead('https://srv-1', '/a.png');
    expect(missingFileSuppressed('https://srv-1', '/a.png')).toBe(false);
  });

  test('a different server URL does not share the mark', () => {
    noteMissingFileRead('https://srv-1', '/a.png', { status: 404 });
    expect(missingFileSuppressed('https://srv-2', '/a.png')).toBe(false);
  });

  test('no sweeper: an expired mark evicts on its next read', () => {
    noteMissingFileRead(null, '/dead.png', { status: 404 });
    expect(missingFileSuppressed(null, '/dead.png')).toBe(true);
    expect(MISSING_FILE_SUPPRESS_MS).toBe(5 * 60_000);
    now += MISSING_FILE_SUPPRESS_MS + 1;
    expect(missingFileSuppressed(null, '/dead.png')).toBe(false);
    // Evicted, not just expired: the mark is gone, not refreshed.
    expect(missingFileSuppressed(null, '/dead.png')).toBe(false);
  });

  // D-08: a write (New file, upload, copy, rename, mkdir) brings a path into
  // existence. A miss noted before the write must not keep the new file's
  // card and viewer on "File not found" for the whole window.
  test('a write clears the mark of its own path and of every path under it', () => {
    noteMissingFileRead('https://srv-1', 'notes/new.md', { status: 404 });
    noteMissingFileRead('https://srv-1', 'notes/deep/a.md', { status: 404 });
    noteMissingFileRead('https://srv-1', 'notes-other.md', { status: 404 });
    noteMissingFileRead('https://srv-2', 'notes/new.md', { status: 404 });
    clearMissingFileReadsUnder('https://srv-1', 'notes');
    expect(missingFileSuppressed('https://srv-1', 'notes/new.md')).toBe(false);
    expect(missingFileSuppressed('https://srv-1', 'notes/deep/a.md')).toBe(false);
    // A sibling that only shares the prefix keeps its mark, as does another server.
    expect(missingFileSuppressed('https://srv-1', 'notes-other.md')).toBe(true);
    expect(missingFileSuppressed('https://srv-2', 'notes/new.md')).toBe(true);
  });

  test('the mark is keyed by the daemon path: relative, /workspace and leading-slash spellings match', () => {
    noteMissingFileRead(null, 'src/new.md', { status: 404 });
    expect(missingFileSuppressed(null, '/workspace/src/new.md')).toBe(true);
    clearMissingFileReadsUnder(null, '/workspace/src/new.md');
    expect(missingFileSuppressed(null, 'src/new.md')).toBe(false);

    noteMissingFileRead(null, '/workspace/x.md', { status: 404 });
    clearMissingFileRead(null, 'x.md');
    expect(missingFileSuppressed(null, '/workspace/x.md')).toBe(false);
  });

  // Council C1: a read that started before a write and answers 404 after it
  // raced the create; its miss is stale and must not re-mark the new file.
  test('a 404 from a read that began before a write is not remembered', () => {
    const before = missingFileReadEpoch();
    clearMissingFileReadsUnder('https://srv-1', 'notes/new.md');
    noteMissingFileRead('https://srv-1', 'notes/new.md', { status: 404 }, before);
    expect(missingFileSuppressed('https://srv-1', 'notes/new.md')).toBe(false);

    const after = missingFileReadEpoch();
    noteMissingFileRead('https://srv-1', 'notes/new.md', { status: 404 }, after);
    expect(missingFileSuppressed('https://srv-1', 'notes/new.md')).toBe(true);
  });

  afterEach(clearMissingFileReadsForTests);
});

describe('file read retry policy', () => {
  test('detects uploaded workspace paths', () => {
    expect(isUploadedWorkspacePath('/workspace/uploads/report.pdf')).toBe(true);
    expect(isUploadedWorkspacePath('workspace/uploads/report.pdf')).toBe(true);
    expect(isUploadedWorkspacePath('uploads/report.pdf')).toBe(true);
    expect(isUploadedWorkspacePath('/workspace/src/report.pdf')).toBe(false);
    expect(isUploadedWorkspacePath(null)).toBe(false);
  });

  test('keeps uploaded file reads retrying through the startup grace window', () => {
    const err = new Error('File not found');

    expect(UPLOADED_FILE_READ_MAX_RETRIES).toBe(30);
    expect(shouldRetryFileRead('/workspace/uploads/report.pdf', 0, err)).toBe(true);
    expect(
      shouldRetryFileRead('/workspace/uploads/report.pdf', UPLOADED_FILE_READ_MAX_RETRIES - 1, err),
    ).toBe(true);
    expect(
      shouldRetryFileRead('/workspace/uploads/report.pdf', UPLOADED_FILE_READ_MAX_RETRIES, err),
    ).toBe(false);
  });

  test('does not retry ordinary permanent missing-file reads', () => {
    expect(shouldRetryFileRead('/workspace/src/missing.ts', 0, new Error('File not found'))).toBe(
      false,
    );
  });

  test('does not retry a directory read (400 "Path is a directory")', () => {
    // Reading a directory like `.kortix` as a file returns 400; it must fail
    // fast, not retry on a loop.
    expect(shouldRetryFileRead('.kortix', 0, new Error('Path is a directory'))).toBe(false);
    expect(shouldRetryFileRead('.kortix', 0, new Error('HTTP 400: Bad Request'))).toBe(false);
    const eisdir = new Error('EISDIR: illegal operation on a directory');
    expect(shouldRetryFileRead('.kortix', 0, eisdir)).toBe(false);
  });

  test('does not retry when the error carries a 4xx HTTP status', () => {
    const err = Object.assign(new Error('nope'), { status: 400 });
    expect(shouldRetryFileRead('/workspace/src/x.ts', 0, err)).toBe(false);
    const forbidden = Object.assign(new Error('nope'), { status: 403 });
    expect(shouldRetryFileRead('/workspace/src/x.ts', 0, forbidden)).toBe(false);
  });

  test('only retries missing-file 4xx errors for uploaded paths', () => {
    const missing = Object.assign(new Error('not found'), { status: 404 });
    expect(shouldRetryFileRead('/workspace/uploads/report.pdf', 0, missing)).toBe(true);
    const forbidden = Object.assign(new Error('forbidden'), { status: 403 });
    expect(shouldRetryFileRead('/workspace/uploads/report.pdf', 0, forbidden)).toBe(false);
    const badRequest = Object.assign(new Error('bad request'), { status: 400 });
    expect(shouldRetryFileRead('/workspace/uploads/report.pdf', 0, badRequest)).toBe(false);
    const conflicting = Object.assign(new Error('File not found'), { status: 403 });
    expect(shouldRetryFileRead('/workspace/uploads/report.pdf', 0, conflicting)).toBe(false);
    expect(shouldRetryFileRead('/workspace/uploads/report.pdf', 0, new Error('Forbidden'))).toBe(
      false,
    );
  });

  test('still retries a transient 5xx / 408 / 429', () => {
    const server = Object.assign(new Error('boom'), { status: 500 });
    expect(shouldRetryFileRead('/workspace/src/x.ts', 0, server)).toBe(true);
    const timeout = Object.assign(new Error('timeout'), { status: 408 });
    expect(shouldRetryFileRead('/workspace/src/x.ts', 0, timeout)).toBe(true);
    const rateLimited = Object.assign(new Error('slow down'), { status: 429 });
    expect(shouldRetryFileRead('/workspace/src/x.ts', 0, rateLimited)).toBe(true);
  });

  test('fails fast on a sandbox readiness 503 — the waking state owns the retry', () => {
    // The viewer renders "waking up" and the query-level poll re-reads; the
    // inline loop must not sit on the error burning its retry budget first.
    const parked = Object.assign(new Error('sandbox not ready (status: stopped)'), {
      status: 503,
    });
    expect(shouldRetryFileRead('/workspace/src/x.ts', 0, parked)).toBe(false);
    expect(shouldRetryFileRead('/workspace/uploads/report.pdf', 0, parked)).toBe(false);
    expect(shouldRetryFileRead('/workspace/src/x.ts', 0, new Error('Sandbox is not ready'))).toBe(
      false,
    );
  });

  test('uses a fixed uploaded-file retry delay without changing normal backoff', () => {
    expect(fileReadRetryDelayMs(4, '/workspace/uploads/report.pdf')).toBe(
      UPLOADED_FILE_READ_RETRY_DELAY_MS,
    );
    expect(fileReadRetryDelayMs(0, '/workspace/src/report.pdf')).toBe(1000);
    expect(fileReadRetryDelayMs(4, '/workspace/src/report.pdf')).toBe(5000);
  });
});

/**
 * The viewer's re-read poll had the same false premise the Files listing did:
 * "keep polling until the box is active and the file loads on its own". A
 * BOOTING box does come up on its own. A PARKED one resumes only on the next
 * SEND, and the API refuses every read meant to wake it — so against a parked
 * box this interval never ends.
 */
describe('sandboxWakingRefetchInterval', () => {
  const notReady = new Error('sandbox not ready (status: stopped)');
  const realFailure = new Error('ENOENT: no such file');

  test('a booting box keeps re-reading — the file really does arrive', () => {
    expect(sandboxWakingRefetchInterval(notReady, false)).toBe(
      SANDBOX_WAKING_REFETCH_INTERVAL_MS,
    );
  });

  test('a PARKED box takes the slow lane — it still recovers when a send wakes it', () => {
    expect(sandboxWakingRefetchInterval(notReady, true)).toBe(
      SANDBOX_PARKED_REFETCH_INTERVAL_MS,
    );
  });

  test('parked is slower than booting, and never off — a dead wait is not a fix', () => {
    expect(SANDBOX_PARKED_REFETCH_INTERVAL_MS).toBeGreaterThan(
      SANDBOX_WAKING_REFETCH_INTERVAL_MS,
    );
    expect(sandboxWakingRefetchInterval(notReady, true)).not.toBe(false);
  });

  test('an ordinary read failure never polls, parked or not', () => {
    expect(sandboxWakingRefetchInterval(realFailure, false)).toBe(false);
    expect(sandboxWakingRefetchInterval(realFailure, true)).toBe(false);
  });

  test('no error means nothing to poll for', () => {
    expect(sandboxWakingRefetchInterval(null, false)).toBe(false);
    expect(sandboxWakingRefetchInterval(undefined, true)).toBe(false);
  });
});

describe('the image wait backs off and gives up (R38)', () => {
  const notReady = new Error('[kortix-runtime] Server URL not ready — sandbox is still loading');
  test('a runtime still starting is polled at 1, 2, 4, 8, then every 10 s, and given up after about 2 min', () => {
    const intervals = Array.from({ length: 17 }, (_, i) => imageWakingRefetchInterval(notReady, i + 1));
    expect(intervals.slice(0, 6)).toEqual([1000, 2000, 4000, 8000, 10_000, 10_000]);
    const waited = intervals.filter((ms): ms is number => typeof ms === 'number').reduce((sum, ms) => sum + ms, 0);
    expect(waited).toBeGreaterThanOrEqual(120_000);
    expect(waited).toBeLessThanOrEqual(130_000);
    expect(intervals.at(-1)).toBe(false);
    expect(imageWaitedOut(notReady, IMAGE_WAKING_ATTEMPTS)).toBe(false);
    expect(imageWaitedOut(notReady, IMAGE_WAKING_ATTEMPTS + 1)).toBe(true);
  });
  test('any other error, or none, is never polled', () => {
    expect(imageWakingRefetchInterval(new Error('Failed to read file (500)'), 1)).toBe(false);
    expect(imageWakingRefetchInterval(null, 0)).toBe(false);
    expect(imageWaitedOut(new Error('Failed to read file (500)'), 99)).toBe(false);
  });
});

describe('a file in a session drive mount', () => {
  // A Bot shows a file it just wrote to /drives/bot; the box syncs it to Drive within
  // ~5-10 s, so the first reads 404. They must keep trying, as a fresh upload does.
  const missing = Object.assign(new Error('404 Not Found'), { status: 404 });
  test('a 404 is retried for the sync window, every 2 s', () => {
    expect(shouldRetryFileRead('/drives/bot/Files/a.pdf', 1, missing)).toBe(true);
    expect(shouldRetryFileRead('drives/bot/Files/a.csv', 10, missing)).toBe(true);
    expect(shouldRetryFileRead('/drives/bot/Files/a.pdf', UPLOADED_FILE_READ_MAX_RETRIES, missing)).toBe(false);
    expect(fileReadRetryDelayMs(5, '/drives/bot/Files/a.pdf')).toBe(UPLOADED_FILE_READ_RETRY_DELAY_MS);
  });
  test('a 403 in a drive mount is still final', () => {
    expect(shouldRetryFileRead('/drives/bot/a.pdf', 1, Object.assign(new Error('403 Forbidden'), { status: 403 }))).toBe(false);
  });
  test('a 404 elsewhere is still final', () => {
    expect(shouldRetryFileRead('/workspace/a.pdf', 1, missing)).toBe(false);
  });
});
