/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`,
 * git from local bare repositories): what the skill writers (`POST /skills`,
 * `POST /skills/remove`) answer, flag `config_volume` on, when a read of
 * their save fails (Config Volume Plan P4.2). The manifest read answers as
 * the agent routes answer it, and nothing is saved:
 *
 * - a version with no kortix.yaml: 409 `config_volume_no_manifest`;
 * - Platinum refuses the read (400): that status and code;
 * - Platinum fails the read (500), or the version stays uncompiled: 503
 *   `config_volume_unavailable`;
 * - a database error: the generic 500, never its statement or parameters;
 *   the create's check that the skill folder is free answers the same.
 *
 * The skill writers that save have their tests in
 * `integration-config-volume-writers-direct.test.ts`.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { MANIFEST, call, writeRefusalFixtures } = await import('./helpers/config-volume-write-refusal');
const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { createLocalGitUpstream } = await import('./helpers/local-git-upstream');
const compiled = await import('../projects/config-volume/compiled');
const volumeFiles = await import('../projects/config-volume/index');
const { sql } = await import('drizzle-orm');
const { db } = await import('../shared/db');

const fake = fakePlatinum();
const cache = createLocalGitUpstream('config-volume-writers-skills');
const { tipOf, workspace, remove } = writeRefusalFixtures(fake, { prefix: 'kortix-cv-writers-skills-' });
const previousLocalDev = process.env.KORTIX_LOCAL_DEV;
// The save retries wait 0.5 s and 1 s: a fake clock, no real sleep.
const sleep = spyOn(Bun, 'sleep').mockImplementation(async () => undefined);
/** The spies one test installs, restored after it. */
const testSpies: Array<{ mockRestore(): void }> = [];

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-config-volume-writers-skills');
  fake.install();
  process.env.KORTIX_LOCAL_DEV = '1';
});
afterEach(() => {
  fake.clearFaults();
  for (const spy of testSpies.splice(0)) spy.mockRestore();
});
afterAll(() => {
  if (previousLocalDev === undefined) delete process.env.KORTIX_LOCAL_DEV;
  else process.env.KORTIX_LOCAL_DEV = previousLocalDev;
  sleep.mockRestore();
  fake.uninstall();
  cache.remove();
  remove();
});

const volumeOf = (w: Workspace) => fake.volumes.get(`vol_${w.label.replace(/[^a-z0-9]/g, '')}`)!;
const headOf = (w: Workspace) => [...volumeOf(w).keys()].at(-1)!;

/** Text of a real driver error: Postgres refuses the cast, and the error carries the statement and this parameter. */
const DB_MARKER = 'synthetic-db-marker';
/** A read that meets a real database error (`DrizzleQueryError`, its cause a `PostgresError`). */
async function failingQuery(): Promise<never> {
  await db.execute(sql`select ${DB_MARKER}::uuid`);
  throw new Error('the failing query answered');
}

const DATABASE_ERROR = { status: 500, body: { error: true, message: 'Internal server error', status: 500 } };
const REGISTERED = {
  'kortix.yaml': `${MANIFEST}skills:\n  side-skill: skills/side-skill\n`,
  'skills/side-skill/SKILL.md': '---\nname: side-skill\ndescription: synthetic\n---\n\n# side-skill\n',
};

const WRITERS: Array<{ name: string; volume: Record<string, string>; run: (w: Workspace) => ReturnType<typeof call> }> = [
  { name: 'skill create', volume: {}, run: (w) => call(w, 'POST', `/v1/projects/${w.projectId}/skills`, { name: 'Side Two', description: 'synthetic' }) },
  { name: 'skill removal', volume: REGISTERED, run: (w) => call(w, 'POST', `/v1/projects/${w.projectId}/skills/remove`, { folder: 'skills/side-skill', confirm: true }) },
];

const CASES: Array<{ name: string; arrange: (w: Workspace) => void; answer: { status: number; body: Record<string, unknown> } }> = [
  {
    name: 'the head version holds no kortix.yaml',
    arrange: (w) => volumeOf(w).get(headOf(w))!.delete('kortix.yaml'),
    answer: { status: 409, body: { error: 'The workspace config has no kortix.yaml.', code: 'config_volume_no_manifest' } },
  },
  { name: 'Platinum refuses the read with 400', arrange: () => fake.inject(/kortix\.yaml/, 400, 'bad_request', 1000), answer: { status: 400, body: { code: 'bad_request' } } },
  { name: 'Platinum fails the read with 500', arrange: () => fake.inject(/kortix\.yaml/, 500, 'internal', 1000), answer: { status: 503, body: { code: 'config_volume_unavailable' } } },
  {
    name: 'the head version stays uncompiled (each compile stores nothing)',
    arrange: () => void testSpies.push(spyOn(compiled, 'compileConfigVersion').mockImplementation(async () => undefined as never)),
    answer: { status: 503, body: { error: 'The config volume is temporarily unavailable. Try again.', code: 'config_volume_unavailable' } },
  },
  {
    name: 'the compiled read meets a database error',
    arrange: () => void testSpies.push(spyOn(compiled, 'readCompiledConfig').mockImplementation(failingQuery)),
    answer: DATABASE_ERROR,
  },
];

describe('a skill writer whose manifest read fails on the volume: the agent routes\' answer, nothing saved', () => {
  for (const writer of WRITERS) {
    for (const c of CASES) {
      test(`${writer.name}: ${c.name}: ${c.answer.status}, nothing planned, git unchanged`, async () => {
        const w = await workspace('on', { volume: writer.volume });
        const gitBefore = tipOf(w.bare);
        const base = headOf(w);
        c.arrange(w);
        const mark = fake.writes.length;
        const r = await writer.run(w);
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

describe('skill create: the check that the skill folder is free', () => {
  test('the read meets a database error: the generic 500, never the statement, nothing planned', async () => {
    const w = await workspace('on');
    const base = headOf(w);
    testSpies.push(spyOn(volumeFiles, 'readConfigFile').mockImplementation(failingQuery));
    const mark = fake.writes.length;
    const r = await call(w, 'POST', `/v1/projects/${w.projectId}/skills`, { name: 'Side Two', description: 'synthetic' });
    expect(r).toMatchObject(DATABASE_ERROR);
    expect(JSON.stringify(r.body)).not.toMatch(/Failed query|synthetic-db-marker/);
    expect(fake.writes.slice(mark)).toEqual([]);
    expect(headOf(w)).toBe(base);
  });
});
