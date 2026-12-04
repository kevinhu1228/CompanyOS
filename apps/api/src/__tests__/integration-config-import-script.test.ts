/**
 * Integration test (the batch script as a real process, real Postgres, local
 * git repositories): `src/scripts/config-volume-import.ts` of Config Volume
 * Plan P3.2.
 *
 * - `--dry-run --out <file>` over four workspaces: one would import, one with
 *   two config symlinks into `memory/` and `apps/<slug>/` would import and
 *   counts them as content links, two are refused (a path under
 *   `apps/<slug>/`; a manifest that does not parse, whose broken line holds a
 *   synthetic value). Standard output names ids, states, codes and counts only
 *   (no file path, no repository URL, no file text); the result file holds
 *   one record each, a refusal with its paths and parse error and no file
 *   text; no volume is created; exit code 1.
 * - A second run with the same result file skips the workspaces that are done.
 * - No workspace id is a usage error: exit code 2.
 * The resume after a partial record and the record of a failure are
 * `integration-config-import-script-resume.test.ts`.
 */
import { afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { findConfigVolume } = await import('../projects/config-volume');
const { cleanupFixtures, pushRaw, tipSha, workspace } = await import('./helpers/config-import');

const API = new URL('../..', import.meta.url).pathname;
let dir = '';
beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only config-import-script');
});
afterEach(async () => {
  await cleanupFixtures();
  if (dir) await rm(dir, { recursive: true, force: true });
});

function script(args: string[]) {
  const run = Bun.spawnSync(['bun', '--no-env-file', 'run', 'src/scripts/config-volume-import.ts', ...args], { cwd: API, env: { ...process.env }, stdout: 'pipe', stderr: 'pipe' });
  return { code: run.exitCode, stdout: run.stdout.toString(), stderr: run.stderr.toString() };
}

/** A value only the broken manifest line holds: no output may hold it. */
const TOKEN = 'SYNTHETIC_TOKEN_b47e19d2';

describe('config-volume-import script', () => {
  test('a dry run writes nothing and prints no path or file text; a second run with the result file skips the workspaces that are done', async () => {
    dir = await mkdtemp(join(tmpdir(), 'config-import-script-'));
    const out = join(dir, 'result.jsonl');
    const good = await workspace('config-import-script-good', { 'kortix.yaml': 'kortix_version: 3\n', 'agents/secret-name.md': 'A.\n', 'README.md': '# W\n' });
    const linked = await workspace('config-import-script-links', { 'kortix.yaml': 'kortix_version: 3\n', 'memory/notes.md': 'Notes.\n', 'apps/site/prompt.md': 'The site.\n' });
    pushRaw(linked.repo, [['ln', '-s', 'memory/notes.md', 'AGENTS.md'], ['mkdir', '-p', 'prompts'], ['ln', '-s', '../apps/site/prompt.md', 'prompts/site.md']]);
    const bad = await workspace('config-import-script-bad', {
      'kortix.yaml': 'kortix_version: 3\nagents:\n  helper:\n    prompt_file: apps/site/private-prompt.md\n',
      'apps/site/private-prompt.md': 'You help.\n',
    });
    const invalid = await workspace('config-import-script-invalid', { 'kortix.yaml': 'kortix_version: 3\n' });
    const lastGood = tipSha(invalid.repo);
    // A bare `*` makes the manifest reader quote the line back in its message.
    await invalid.repo.push({ 'kortix.yaml': `kortix_version: 3\nagents:\n  writer:\n    prompt: Write.\n    tools: * ${TOKEN}\n` });
    const ids = [good.projectId, linked.projectId, bad.projectId, invalid.projectId];

    const first = script(['--dry-run', '--out', out, ...ids]);
    expect(first.code).toBe(1);
    const lines = first.stdout.trim().split('\n');
    expect(lines.find((l) => l.startsWith(good.projectId))).toMatch(
      new RegExp(`^${good.projectId}  would_import  files 2  bytes \\d+  changed 0  manifest 1  convention 1  reference 0  closure 0  content_links 0  modes_unconfirmed 0  \\d+ ms$`),
    );
    expect(lines.find((l) => l.startsWith(linked.projectId))).toMatch(
      new RegExp(`^${linked.projectId}  would_import  files 3  bytes \\d+  changed 0  manifest 1  convention 2  reference 0  closure 0  content_links 2  modes_unconfirmed 0  \\d+ ms$`),
    );
    expect(lines.find((l) => l.startsWith(bad.projectId))).toMatch(new RegExp(`^${bad.projectId}  refused  config_import_content_conflict  \\d+ ms$`));
    expect(lines.find((l) => l.startsWith(invalid.projectId))).toMatch(new RegExp(`^${invalid.projectId}  refused  config_import_manifest_invalid  \\d+ ms$`));
    expect(first.stdout).toContain('codes: config_import_content_conflict 1, config_import_manifest_invalid 1');
    expect(first.stdout).toContain('content links: 2, modes unconfirmed: 0');
    for (const secret of ['secret-name', 'private-prompt', 'apps/site', 'memory/', 'file://', good.repo.upstream, TOKEN]) expect(first.stdout).not.toContain(secret);
    expect(first.stderr).not.toContain(TOKEN);
    expect(await findConfigVolume(good.projectId)).toBeNull();

    const text = await readFile(out, 'utf8');
    expect(text).not.toContain(TOKEN);
    const records = text.trim().split('\n').map((l) => JSON.parse(l));
    expect(records).toHaveLength(4);
    expect(records.find((r) => r.project_id === good.projectId)).toMatchObject({ dry_run: true, state: 'would_import', files: 2, classes: { manifest: 1, convention: 1 }, content_links: 0 });
    expect(records.find((r) => r.project_id === linked.projectId)).toMatchObject({ dry_run: true, state: 'would_import', files: 3, links: 2, content_links: 2, modes_unconfirmed: 0 });
    expect(records.find((r) => r.project_id === bad.projectId)).toMatchObject({ dry_run: true, state: 'refused', code: 'config_import_content_conflict', paths: ['apps/site/private-prompt.md'] });
    expect(records.find((r) => r.project_id === invalid.projectId)).toMatchObject({
      dry_run: true,
      state: 'refused',
      code: 'config_import_manifest_invalid',
      last_good_commit: lastGood,
      paths: ['kortix.yaml'],
      parse_error: { format: 'yaml', kind: 'BAD_ALIAS', line: 5, column: 12 },
    });

    const second = script(['--dry-run', '--out', out, ...ids]);
    expect(second.code).toBe(1);
    expect(second.stdout).toContain(`${good.projectId}  skipped`);
    expect(second.stdout).toContain(`${linked.projectId}  skipped`);
    expect(second.stdout).toMatch(new RegExp(`${bad.projectId}  refused`));
    expect((await readFile(out, 'utf8')).trim().split('\n')).toHaveLength(6);

    expect(script([]).code).toBe(2);
    expect(script(['--max-failures', 'x', good.projectId]).code).toBe(2);
  });
});
