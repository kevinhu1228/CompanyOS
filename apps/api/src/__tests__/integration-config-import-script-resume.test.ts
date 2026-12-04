/**
 * Integration test (the batch script as a real process, real Postgres, local
 * git repositories): the result file of `src/scripts/config-volume-import.ts`
 * (Config Volume Plan P3.2).
 *
 * - A run stopped while writing a record leaves a partial last line: the next
 *   run warns on standard error with the line number, skips that line, runs
 *   its workspace again, starts its own record on a new line, and a third run
 *   finds every workspace done.
 * - A failure that is no refusal is recorded with the error class and a stable
 *   code (here a git fetch that fails: `git_failed`), never a path, the
 *   repository URL or the error's message.
 */
import { afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { eq } = await import('drizzle-orm');
const { projects } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { cleanupFixtures, workspace } = await import('./helpers/config-import');

const API = new URL('../..', import.meta.url).pathname;
let dir = '';
beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only config-import-script-resume');
});
afterEach(async () => {
  await cleanupFixtures();
  if (dir) await rm(dir, { recursive: true, force: true });
});

function script(args: string[]) {
  const run = Bun.spawnSync(['bun', '--no-env-file', 'run', 'src/scripts/config-volume-import.ts', ...args], { cwd: API, env: { ...process.env }, stdout: 'pipe', stderr: 'pipe' });
  return { code: run.exitCode, stdout: run.stdout.toString(), stderr: run.stderr.toString() };
}

describe('config-volume-import script: the result file', () => {
  test('a partial last line is skipped with a warning, its workspace runs again, and the run resumes', async () => {
    dir = await mkdtemp(join(tmpdir(), 'config-import-resume-'));
    const out = join(dir, 'result.jsonl');
    const done = await workspace('config-import-resume-done', { 'kortix.yaml': 'kortix_version: 3\n', 'agents/a.md': 'A.\n' });
    const cut = await workspace('config-import-resume-cut', { 'kortix.yaml': 'kortix_version: 3\n', 'agents/b.md': 'B.\n' });
    const partial = `{"project_id":"${cut.projectId}","dry_run":true,"state":"would_im`;
    await writeFile(out, `${JSON.stringify({ project_id: done.projectId, dry_run: true, state: 'would_import' })}\n${partial}`);

    const resumed = script(['--dry-run', '--out', out, done.projectId, cut.projectId]);
    expect(resumed.code).toBe(0);
    expect(resumed.stderr).toContain(`${out}: line 2 is not a whole record (a run stopped while writing it); skipped, its workspace runs again`);
    expect(resumed.stdout).toContain(`${done.projectId}  skipped`);
    expect(resumed.stdout).toMatch(new RegExp(`^${cut.projectId}  would_import  files 2 `, 'm'));
    const lines = (await readFile(out, 'utf8')).split('\n');
    expect(lines).toHaveLength(4);
    expect(lines[1]).toBe(partial);
    expect(JSON.parse(lines[2]!)).toMatchObject({ project_id: cut.projectId, dry_run: true, state: 'would_import', files: 2 });
    expect(lines[3]).toBe('');

    const again = script(['--dry-run', '--out', out, done.projectId, cut.projectId]);
    expect(again.code).toBe(0);
    expect(again.stdout).toContain(`${done.projectId}  skipped`);
    expect(again.stdout).toContain(`${cut.projectId}  skipped`);
    expect(again.stdout).toContain('total 2 (dry run): skipped 2');
  });

  test('a failure is recorded with its error class and a stable code, and no path, URL or message', async () => {
    dir = await mkdtemp(join(tmpdir(), 'config-import-failed-'));
    const out = join(dir, 'result.jsonl');
    const ws = await workspace('config-import-failed', { 'kortix.yaml': 'kortix_version: 3\n', 'agents/a.md': 'A.\n' });
    const gone = join(dir, 'gone-upstream.git');
    await db.update(projects).set({ repoUrl: gone }).where(eq(projects.projectId, ws.projectId));

    const run = script(['--dry-run', '--out', out, ws.projectId]);
    expect(run.code).toBe(1);
    expect(run.stdout).toMatch(new RegExp(`^${ws.projectId}  failed  git_failed  \\d+ ms$`, 'm'));
    expect(run.stdout).toContain('codes: git_failed 1');
    const text = await readFile(out, 'utf8');
    const record = JSON.parse(text);
    expect(Object.keys(record).sort()).toEqual(['at', 'code', 'dry_run', 'duration_ms', 'error', 'project_id', 'state']);
    expect(record).toMatchObject({ project_id: ws.projectId, state: 'failed', error: 'GitOperationError', code: 'git_failed' });
    for (const secret of [gone, 'gone-upstream', ws.repo.upstream, 'fatal']) {
      expect(text).not.toContain(secret);
      expect(run.stdout).not.toContain(secret);
    }
  });
});
