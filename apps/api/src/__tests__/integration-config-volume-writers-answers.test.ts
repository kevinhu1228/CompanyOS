/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`,
 * git from local bare repositories): what a config writer answers, flag
 * `config_volume` on, when its manifest read or its save does not go through
 * (Config Volume Plan P4.2):
 *
 * - a manifest read that fails (Platinum 400, Platinum 500, a version with
 *   no kortix.yaml, a database error, a version that stays uncompiled):
 *   never the blank manifest, nothing saved, the error's own status and code
 *   (`loadManifestForEdit`, `manifestReadRefusal`), a database error as the
 *   generic 500 without its statement, through the retrying funnel
 *   (connector create) and an agent-config route (the default agent);
 * - the store answers that read as today's revision conflict
 *   (`config_conflict`, a git `head_moved`, `config_base_invalid`,
 *   `config_base_unknown`): 409 `{ error }`, the base errors logged at warn;
 *   the retrying funnel stops after 4 saves on a base error that persists.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { call, writeRefusalFixtures } = await import('./helpers/config-volume-write-refusal');
const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { createLocalGitUpstream } = await import('./helpers/local-git-upstream');
const applyChange = await import('../projects/config-source/apply-change');
const compiled = await import('../projects/config-volume/compiled');
const { manifestRetry } = await import('../connectors/manifest-mutation');
const { logger } = await import('../lib/logger');
const { sql } = await import('drizzle-orm');
const { db } = await import('../shared/db');

const fake = fakePlatinum();
const cache = createLocalGitUpstream('config-volume-writers-answers');
const { tipOf, workspace, remove } = writeRefusalFixtures(fake, { prefix: 'kortix-cv-writers-answers-' });
const previousLocalDev = process.env.KORTIX_LOCAL_DEV;
// The save retries wait 0.5 s and 1 s: a fake clock, no real sleep.
const sleep = spyOn(Bun, 'sleep').mockImplementation(async () => undefined);
// The retrying funnel waits 50–100 ms × the attempt between its attempts: no real wait either.
const retryWait = spyOn(manifestRetry, 'sleep').mockImplementation(async () => undefined);
/** The spies one test installs, restored after it. */
const testSpies: Array<{ mockRestore(): void }> = [];

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-config-volume-writers-answers');
  fake.install();
  process.env.KORTIX_LOCAL_DEV = '1';
});
afterEach(() => {
  fake.beforeCommit = null;
  fake.clearFaults();
  for (const spy of testSpies.splice(0)) spy.mockRestore();
});
afterAll(() => {
  if (previousLocalDev === undefined) delete process.env.KORTIX_LOCAL_DEV;
  else process.env.KORTIX_LOCAL_DEV = previousLocalDev;
  sleep.mockRestore();
  retryWait.mockRestore();
  fake.uninstall();
  cache.remove();
  remove();
});

/** Text of a real driver error: Postgres refuses the cast, and the error carries the statement and this parameter. */
const DB_MARKER = 'synthetic-db-marker';
/** A compiled read that meets a real database error (`DrizzleQueryError`, its cause a `PostgresError`). */
async function failingQuery(): Promise<never> {
  await db.execute(sql`select ${DB_MARKER}::uuid`);
  throw new Error('the failing query answered');
}

const volumeOf = (w: Workspace) => fake.volumes.get(`vol_${w.label.replace(/[^a-z0-9]/g, '')}`)!;
const headOf = (w: Workspace) => [...volumeOf(w).keys()].at(-1)!;
const CONNECTOR_CREATE = { slug: 'side-two', provider: 'mcp', url: 'http://127.0.0.1:9/two', auth: { type: 'none' } };

describe('a manifest read that fails on the volume: no blank manifest, nothing saved, the error reaches the client', () => {
  const READERS: Array<{ name: string; run: (w: Workspace) => ReturnType<typeof call> }> = [
    {
      name: 'connector create (the retrying funnel)',
      run: (w) => call(w, 'POST', `/v1/connectors/projects/${w.projectId}/connectors`, CONNECTOR_CREATE),
    },
    { name: 'the default agent (agent config)', run: (w) => call(w, 'PUT', `/v1/projects/${w.projectId}/default-agent`, { agent: 'worker' }) },
  ];
  const CASES: Array<{ name: string; arrange: (w: Workspace) => void; answer: { status: number; body: Record<string, unknown> } }> = [
    { name: 'Platinum refuses the read with 400', arrange: () => fake.inject(/kortix\.yaml/, 400, 'bad_request', 1000), answer: { status: 400, body: { code: 'bad_request' } } },
    { name: 'Platinum fails the read with 500', arrange: () => fake.inject(/kortix\.yaml/, 500, 'internal', 1000), answer: { status: 503, body: { code: 'config_volume_unavailable' } } },
    {
      name: 'the head version holds no kortix.yaml',
      arrange: (w) => volumeOf(w).get(headOf(w))!.delete('kortix.yaml'),
      answer: { status: 409, body: { error: 'The workspace config has no kortix.yaml.', code: 'config_volume_no_manifest' } },
    },
    {
      name: 'the compiled read meets a database error',
      arrange: () => void testSpies.push(spyOn(compiled, 'readCompiledConfig').mockImplementation(failingQuery)),
      answer: { status: 500, body: { error: true, message: 'Internal server error', status: 500 } },
    },
    {
      name: 'the head version stays uncompiled (each compile stores nothing)',
      arrange: () => void testSpies.push(spyOn(compiled, 'compileConfigVersion').mockImplementation(async () => undefined as never)),
      answer: { status: 503, body: { error: 'The config volume is temporarily unavailable. Try again.', code: 'config_volume_unavailable' } },
    },
  ];
  for (const reader of READERS) {
    for (const c of CASES) {
      test(`${reader.name}: ${c.name}: ${c.answer.status}, nothing planned, git unchanged`, async () => {
        const w = await workspace('on');
        const gitBefore = tipOf(w.bare);
        const base = headOf(w);
        c.arrange(w);
        const mark = fake.writes.length;
        const r = await reader.run(w);
        expect(r).toMatchObject(c.answer);
        // No answer carries a statement or its parameters (KRTX-3422).
        expect(JSON.stringify(r.body)).not.toMatch(/Failed query|synthetic-db-marker/);
        expect(fake.writes.slice(mark)).toEqual([]);
        expect(headOf(w)).toBe(base);
        expect(tipOf(w.bare)).toBe(gitBefore);
      });
    }
  }
});

describe('the answers that read as today\'s revision conflict', () => {
  const OUTCOMES = [
    { name: 'config_conflict', outcome: { status: 'refused', http_status: 409, code: 'config_conflict', error: 'synthetic' }, warns: false },
    { name: 'a git head_moved', outcome: { status: 'head_moved' }, warns: false },
    { name: 'config_base_invalid', outcome: { status: 'refused', http_status: 400, code: 'config_base_invalid', error: 'synthetic' }, warns: true },
    { name: 'config_base_unknown', outcome: { status: 'refused', http_status: 400, code: 'config_base_unknown', error: 'synthetic' }, warns: true },
  ] as const;

  for (const c of OUTCOMES) {
    test(`${c.name}: 409 { error: 'File "kortix.yaml" changed since it was read' }${c.warns ? ', the store code logged at warn' : ''}`, async () => {
      const w = await workspace('on');
      const apply = spyOn(applyChange, 'applyConfigChange').mockImplementation(async () => c.outcome as never);
      const warn = spyOn(logger, 'warn');
      try {
        const r = await call(w, 'PUT', `/v1/projects/${w.projectId}/agents/worker/scope`, { env: [] });
        expect(r).toEqual({ status: 409, body: { error: 'File "kortix.yaml" changed since it was read' } });
        const logged = warn.mock.calls.filter(([line]) => String(line).startsWith('[config-save] the save base'));
        expect(logged.map(([, meta]) => (meta as { code?: string }).code)).toEqual(c.warns ? [c.name] : []);
      } finally {
        apply.mockRestore();
        warn.mockRestore();
      }
    });
  }

  test('the retrying funnel on a base error that persists: stops after 4 saves with its 409, nothing saved, 3 waits on the fake clock', async () => {
    const w = await workspace('on');
    const base = headOf(w);
    const apply = spyOn(applyChange, 'applyConfigChange').mockImplementation(
      async () => ({ status: 'refused', http_status: 400, code: 'config_base_unknown', error: 'synthetic' }) as never,
    );
    retryWait.mockClear();
    try {
      const r = await call(w, 'POST', `/v1/connectors/projects/${w.projectId}/connectors`, CONNECTOR_CREATE);
      expect(r.status).toBe(409);
      expect(String(r.body.error)).toContain('kortix.yaml changed 4 times');
      expect(apply).toHaveBeenCalledTimes(4);
      // One wait between two attempts, each on the replaced clock.
      expect(retryWait).toHaveBeenCalledTimes(3);
      expect(headOf(w)).toBe(base);
    } finally {
      apply.mockRestore();
    }
  });
});
