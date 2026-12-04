/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`,
 * git from a local bare repository): with the flag `config_volume` on and a
 * volume head, the routes whose config reads moved onto the config source in
 * Config Volume Plan P3.7 read the config volume, and the API starts no git
 * process (`KORTIX_GIT_TRACE`). Flag off and no head:
 * `integration-config-volume-readers-git.test.ts`. The volume archive's
 * bounds (one per workspace, one per caller, two per process, each until its
 * body is sent; the paths, files and bytes one zip takes; the request
 * deadline) are tested here too.
 *
 * The fixtures are `helpers/config-volume-readers.ts`: each workspace's git
 * and config volume hold different config, so every answer names its store.
 */
import { afterAll, beforeAll, describe, expect, jest, spyOn, test } from 'bun:test';

const { READER_ROUTES, V1, answer, files, readerFixtures, sideOf } = await import('./helpers/config-volume-readers');
const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { eq } = await import('drizzle-orm');
const { projects } = await import('@kortix/db');
const { db } = await import('../shared/db');
const gitAuth = await import('../projects/lib/git');
const { ZIP_MAX_ENTRIES } = await import('../shared/zip');
const { buildConfigSummary, readConfigSummary } = await import('../projects/config-summary/service');
const { ARCHIVE_READ_CONCURRENCY, VOLUME_ARCHIVE_MAX_BUILDS, __setArchiveDeadlineForTests } = await import('../projects/lib/config-volume-files');

/** The request deadline with `REQUEST_DEADLINE_MS` unset (`middleware/request-deadline.ts`). */
const REQUEST_DEADLINE_MS = 25_000;

const fake = fakePlatinum();
const fx = readerFixtures(fake, 'kortix-cv-readers-');

/** Yields an immediate at a time (no clock) until the gate holds `n` Platinum calls, or a request answered without waiting. */
async function untilHeld(gate: { pending: () => number }, n: number, requests: Array<Promise<unknown>>): Promise<void> {
  let answered = false;
  const done = () => {
    answered = true;
  };
  for (const request of requests) void request.then(done, done);
  while (gate.pending() < n && !answered) await new Promise((resolve) => setImmediate(resolve));
  expect(gate.pending()).toBe(n);
}

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-config-volume-readers');
  fx.install();
});
afterAll(() => fx.remove());

describe('flag on and a volume head: the volume, and no git process', () => {
  for (const [name, path] of READER_ROUTES) {
    test(name, async () => {
      const w = await fx.workspace('on');
      const got = await fx.request(w, 'GET', path(w));
      expect(answer(got)).toEqual({ status: 200, side: 'volside' });
      expect(got.platinum).toBeGreaterThan(0);
      expect(fx.gitCalls()).toBe(0);
    });
  }

  test('GET /files/archive: a zip of the folder on the volume, with names relative to it', async () => {
    const w = await fx.workspace('on');
    const got = await fx.request(w, 'GET', `/v1/projects/${w.projectId}/files/archive?path=skills`);
    expect(got.status).toBe(200);
    expect(got.headers.get('Content-Type')).toBe('application/zip');
    expect(fx.unzipped(got.bytes)).toEqual({ 'volside-skill/SKILL.md': files('volside')['skills/volside-skill/SKILL.md']! });
    expect(fx.gitCalls()).toBe(0);
    const missing = await fx.request(w, 'GET', `/v1/projects/${w.projectId}/files/archive?path=gitside-only`);
    expect(missing.status).toBe(404);
  });

  test('GET /files/archive: one build per workspace at a time; another caller of it gets 429 with Retry-After and reads nothing, a retry after it 200', async () => {
    const w = await fx.workspace('on');
    const other = await fx.colleague(w);
    const path = `/v1/projects/${w.projectId}/files/archive?path=skills`;
    const gate = fake.gate();
    try {
      const first = fx.request(w, 'GET', path);
      await untilHeld(gate, 1, [first]);
      const second = await fx.request(other, 'GET', path);
      expect(second.status).toBe(429);
      expect(second.headers.get('Retry-After')).toBe('5');
      expect(JSON.parse(second.text).code).toBe('config_archive_busy');
      expect(second.platinum).toBe(0);
      gate.release();
      expect((await first).status).toBe(200);
      expect((await fx.request(other, 'GET', path)).status).toBe(200);
    } finally {
      gate.release();
    }
    expect(fx.gitCalls()).toBe(0);
  });

  test('GET /files/archive: one caller holds one slot; its next archive of another workspace answers 429, another caller still gets 200', async () => {
    const a = await fx.workspace('on');
    const b = await fx.workspace('on', { owner: a.userId });
    const c = await fx.workspace('on');
    const path = (w: typeof a) => `/v1/projects/${w.projectId}/files/archive?path=skills`;
    const held = await fx.open(a, 'GET', path(a));
    expect(held.status).toBe(200);
    try {
      const refused = await fx.request(b, 'GET', path(b));
      expect(refused.status).toBe(429);
      expect(refused.platinum).toBe(0);
      expect((await fx.request(c, 'GET', path(c))).status).toBe(200);
    } finally {
      await held.body!.cancel();
    }
    expect((await fx.request(b, 'GET', path(b))).status).toBe(200);
    expect(fx.gitCalls()).toBe(0);
  });

  test('GET /files/archive: the slot stays taken until the body is sent; a read, a hang-up or the deadline frees it', async () => {
    const w = await fx.workspace('on');
    const path = `/v1/projects/${w.projectId}/files/archive?path=skills`;
    const deadlines: Array<() => void> = [];
    __setArchiveDeadlineForTests((run) => {
      deadlines.push(run);
      return () => {};
    });
    try {
      const unread = await fx.open(w, 'GET', path);
      expect(unread.status).toBe(200);
      expect((await fx.request(w, 'GET', path)).status).toBe(429);
      expect(fx.unzipped(new Uint8Array(await unread.arrayBuffer()))).toEqual({ 'volside-skill/SKILL.md': files('volside')['skills/volside-skill/SKILL.md']! });
      expect((await fx.request(w, 'GET', path)).status).toBe(200);

      const hungUp = await fx.open(w, 'GET', path);
      expect((await fx.request(w, 'GET', path)).status).toBe(429);
      await hungUp.body!.cancel();
      expect((await fx.request(w, 'GET', path)).status).toBe(200);

      const stalled = await fx.open(w, 'GET', path);
      const deadline = deadlines.at(-1)!;
      expect((await fx.request(w, 'GET', path)).status).toBe(429);
      deadline();
      await expect(stalled.arrayBuffer()).rejects.toThrow('The archive took too long to download.');
      expect((await fx.request(w, 'GET', path)).status).toBe(200);
    } finally {
      __setArchiveDeadlineForTests();
    }
    expect(fx.gitCalls()).toBe(0);
  });

  test(`GET /files/archive: at most ${VOLUME_ARCHIVE_MAX_BUILDS} builds at once in one process; past it 429, and after them 200`, async () => {
    const ws: Array<Awaited<ReturnType<typeof fx.workspace>>> = [];
    for (let i = 0; i <= VOLUME_ARCHIVE_MAX_BUILDS; i++) ws.push(await fx.workspace('on'));
    const path = (w: (typeof ws)[number]) => `/v1/projects/${w.projectId}/files/archive?path=skills`;
    const last = ws.pop()!;
    const gate = fake.gate();
    try {
      const running = ws.map((w) => fx.request(w, 'GET', path(w)));
      await untilHeld(gate, VOLUME_ARCHIVE_MAX_BUILDS, running);
      const refused = await fx.request(last, 'GET', path(last));
      expect(refused.status).toBe(429);
      expect(refused.headers.get('Retry-After')).toBe('5');
      expect(refused.platinum).toBe(0);
      gate.release();
      expect((await Promise.all(running)).map((got) => got.status)).toEqual(ws.map(() => 200));
      expect((await fx.request(last, 'GET', path(last))).status).toBe(200);
    } finally {
      gate.release();
    }
    expect(fx.gitCalls()).toBe(0);
  });

  test('GET /files/archive: a path git refuses (a leading /, ..) answers 400, as on git, before any read', async () => {
    const w = await fx.workspace('on');
    for (const path of ['/skills', '../skills', 'skills/../..']) {
      const got = await fx.request(w, 'GET', `/v1/projects/${w.projectId}/files/archive?path=${encodeURIComponent(path)}`);
      expect({ path, status: got.status, body: got.text, platinum: got.platinum }).toEqual({ path, status: 400, body: '{"error":"Invalid path"}', platinum: 0 });
    }
    expect(fx.gitCalls()).toBe(0);
  });

  test(`GET /files/archive: a folder of more than ${ZIP_MAX_ENTRIES} files answers 413 from the listing, before any file read`, async () => {
    const w = await fx.workspace('on');
    const onVolume = await fx.volumeFiles(w);
    for (let i = 0; i <= ZIP_MAX_ENTRIES; i++) onVolume.set(`bulk/f${i}.txt`, '');
    const calls0 = fake.calls.length;
    const got = await fx.request(w, 'GET', `/v1/projects/${w.projectId}/files/archive?path=bulk`);
    const fileReads = fake.calls.slice(calls0).filter((call) => call.startsWith('content '));
    expect({ status: got.status, body: got.status === 413 ? JSON.parse(got.text) : got.text.slice(0, 300), fileReads: fileReads.length }).toEqual({
      status: 413,
      body: { error: `The folder holds ${ZIP_MAX_ENTRIES + 1} files, more than the ${ZIP_MAX_ENTRIES} one archive holds. Download a narrower folder instead.` },
      fileReads: 0,
    });
    expect(fx.gitCalls()).toBe(0);
  });

  test('GET /files/archive: the request deadline stops the build; its slot is free at once and no file read starts after it', async () => {
    const w = await fx.workspace('on');
    const onVolume = await fx.volumeFiles(w);
    const count = ARCHIVE_READ_CONCURRENCY + 4;
    for (let i = 1; i <= count; i++) onVolume.set(`bulk/f${String(i).padStart(2, '0')}.txt`, `file ${i}\n`);
    const archive = (folder: string) => `/v1/projects/${w.projectId}/files/archive?path=${folder}`;
    const bulkReads = () => fake.calls.filter((call) => call.startsWith('content /bulk/')).length;
    // The fake clock runs the request's deadline; the gate holds every file read, so the build is slow.
    jest.useFakeTimers();
    const gate = fake.gate(/^content /);
    try {
      const first = fx.request(w, 'GET', archive('bulk'));
      await untilHeld(gate, ARCHIVE_READ_CONCURRENCY, [first]);
      const readsAtDeadline = bulkReads();
      jest.advanceTimersByTime(REQUEST_DEADLINE_MS);
      const answered = await first;
      expect({ status: answered.status, code: JSON.parse(answered.text).code }).toEqual({ status: 503, code: 'request_deadline' });
      // The reads in flight stopped with the answer. Opened now: a held read that did not stop goes on.
      const heldAfterDeadline = gate.pending();
      gate.release();
      // The same caller's next archive of the workspace takes its slot: a 429 means the stopped build still holds it.
      const next = await fx.request(w, 'GET', archive('skills'));
      const readsAfterDeadline = bulkReads() - readsAtDeadline;
      expect({ heldAfterDeadline, readsAfterDeadline, next: next.status }).toEqual({ heldAfterDeadline: 0, readsAfterDeadline: 0, next: 200 });
      expect(fx.unzipped(next.bytes)).toEqual({ 'volside-skill/SKILL.md': files('volside')['skills/volside-skill/SKILL.md']! });
    } finally {
      gate.release();
      jest.useRealTimers();
    }
    expect(fx.gitCalls()).toBe(0);
  });

  test('GET /files/archive: file reads that ignore the abort hold no slot past the request deadline', async () => {
    const w = await fx.workspace('on');
    const onVolume = await fx.volumeFiles(w);
    for (let i = 1; i <= ARCHIVE_READ_CONCURRENCY; i++) onVolume.set(`bulk/f${i}.txt`, `file ${i}\n`);
    const archive = (folder: string) => `/v1/projects/${w.projectId}/files/archive?path=${folder}`;
    jest.useFakeTimers();
    // The gate holds every file read under bulk/ and keeps holding it after the abort: reads that ignore their signal.
    const gate = fake.gate(/^content \/bulk\//, { ignoreAbort: true });
    try {
      const first = fx.request(w, 'GET', archive('bulk'));
      await untilHeld(gate, ARCHIVE_READ_CONCURRENCY, [first]);
      jest.advanceTimersByTime(REQUEST_DEADLINE_MS);
      const answered = await first;
      expect({ status: answered.status, code: JSON.parse(answered.text).code }).toEqual({ status: 503, code: 'request_deadline' });
      // The reads did not stop, and the build still waits on them. Its slot is free anyway: the same caller's next archive of the workspace takes it.
      const next = await fx.request(w, 'GET', archive('skills'));
      expect({ stillHeld: gate.pending(), next: next.status }).toEqual({ stillHeld: ARCHIVE_READ_CONCURRENCY, next: 200 });
    } finally {
      gate.release();
      jest.useRealTimers();
    }
    expect(fx.gitCalls()).toBe(0);
  });

  test('a volume read needs no git credential: with its lookup failing, the agent config and the suites at a volume version answer from the volume', async () => {
    const w = await fx.workspace('on');
    const lookup = spyOn(gitAuth, 'withProjectGitAuth').mockRejectedValue(new Error('synthetic: the git credential lookup failed'));
    try {
      const agentConfig = await fx.request(w, 'GET', `/v1/projects/${w.projectId}/agents/${w.side}-agent/config`);
      const suites = await fx.request(w, 'GET', `/v1/projects/${w.projectId}/evals?ref=${V1}`);
      expect({ agentConfig: answer(agentConfig), suites: answer(suites) }).toEqual({ agentConfig: { status: 200, side: 'volside' }, suites: { status: 200, side: 'volside' } });
    } finally {
      lookup.mockRestore();
    }
    expect(fx.gitCalls()).toBe(0);
  });

  test('a default branch named like a commit id (7 to 40 hex) is a branch: a read at it serves the volume head', async () => {
    const w = await fx.workspace('on');
    await db.update(projects).set({ defaultBranch: 'deadbeef' }).where(eq(projects.projectId, w.projectId));
    const file = await fx.request(w, 'GET', `/v1/projects/${w.projectId}/files/content?path=kortix.yaml&ref=deadbeef`);
    const suites = await fx.request(w, 'GET', `/v1/projects/${w.projectId}/evals?ref=deadbeef`);
    expect({ file: answer(file), suites: answer(suites) }).toEqual({ file: { status: 200, side: 'volside' }, suites: { status: 200, side: 'volside' } });
    expect(fx.gitCalls()).toBe(0);
  });

  test('the saved summary is built at the volume head, and GET /detail serves it', async () => {
    const w = await fx.workspace('on');
    expect(await buildConfigSummary(await fx.rowOf(w), 'main')).toBe('built');
    expect((await readConfigSummary(w.projectId, 'main'))?.sourceCommit).toBe(V1);
    const got = await fx.request(w, 'GET', `/v1/projects/${w.projectId}/detail`);
    expect(answer(got)).toEqual({ status: 200, side: 'volside' });
    expect(got.headers.get('X-Kortix-Config-Source')).toBe(`snapshot; commit=${V1}`);
    expect(sideOf(JSON.stringify(await readConfigSummary(w.projectId, 'main')))).toBe('volside');
    expect(fx.gitCalls()).toBe(0);
  });
});
