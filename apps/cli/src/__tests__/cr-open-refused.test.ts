import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// An agent session's `kortix cr open` can be refused before the request is
// written (project flag `change_request_lifecycle`, Config Volume P1.4): 409
// MERGE_CONFLICT lists the conflicting files, 422 MANIFEST_INVALID lists the
// kortix.yaml issues. The agent reads only what the command prints, so the
// command prints the API's sentence and the list, at most 20 entries, then
// how many more, and exits non-zero. The real CLI process runs against a stub
// API that answers the create with each refusal.

const CLI_ENTRY = join(resolve(import.meta.dir, '..', '..'), 'src', 'index.ts');
const PROJECT = 'proj_cr_refused';
const ORIGINAL_ENV = { ...process.env };
const HEAD = 'agent/rename-flag';

const CONFLICT_SENTENCE = `Branch "${HEAD}" conflicts with "main": merge "main" into your branch, resolve these files, push, and open the change request again.`;
const MANIFEST_SENTENCE =
  'The kortix.yaml this change request would merge does not validate: fix it on your branch, push, and open the change request again.';

let tmp: string;
let server: ReturnType<typeof Bun.serve> | null = null;
let refusal: { status: number; body: Record<string, unknown> } = { status: 500, body: {} };
let creates = 0;

function startServer(): string {
  server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const url = new URL(req.url);
      const base = `/v1/workspaces/${PROJECT}`;
      if (url.pathname === base) return Response.json({});
      if (url.pathname === `${base}/change-requests` && req.method === 'POST') {
        creates += 1;
        return Response.json(refusal.body, { status: refusal.status });
      }
      return Response.json({ error: 'not found' }, { status: 404 });
    },
  });
  return `http://127.0.0.1:${server.port}`;
}

function writeConfig(apiBase: string): string {
  const path = join(tmp, 'config.json');
  writeFileSync(
    path,
    JSON.stringify({
      active: 'test',
      hosts: {
        test: {
          url: apiBase,
          token: 'tok_cr',
          user_id: 'user_1',
          user_email: 'user@example.test',
          account_id: 'account_1',
          logged_in_at: '2026-01-01T00:00:00.000Z',
        },
      },
    }),
    'utf8',
  );
  return path;
}

async function runCli(args: string[], configFile: string) {
  const env: Record<string, string | undefined> = {
    ...process.env,
    KORTIX_NO_UPDATE_CHECK: '1',
    NO_COLOR: '1',
    FORCE_COLOR: '0',
    KORTIX_DISABLE_SANDBOX_ENV_FILE: '1',
    KORTIX_CONFIG_FILE: configFile,
  };
  for (const key of [
    'KORTIX_API_URL',
    'KORTIX_CLI_TOKEN',
    'KORTIX_ERROR_FORMAT',
    'KORTIX_FRONTEND_URL',
    'KORTIX_PROJECT_ID',
    'KORTIX_TOKEN',
    'KORTIX_BRANCH_NAME',
    'KORTIX_HEAD_REF',
    'KORTIX_SESSION_ID',
    'BASH_ENV',
  ]) {
    delete env[key];
  }
  const proc = Bun.spawn({ cmd: [process.execPath, CLI_ENTRY, ...args], cwd: tmp, env, stdout: 'pipe', stderr: 'pipe' });
  const timeout = setTimeout(() => proc.kill(), 15_000);
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]).finally(() => clearTimeout(timeout));
  return { code, stdout, stderr };
}

const OPEN = ['cr', 'open', '--head', HEAD, '--title', 'Rename the flag', '--workspace', PROJECT];

/**
 * What stderr says about the refusal: the status line without its mark, then
 * each line under it, trimmed. The host and workspace line before it is not
 * part of the refusal.
 */
function refusalLines(stderr: string): string[] {
  const all = stderr
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  const at = all.findIndex((line) => /HTTP \d{3}: /.test(line));
  if (at < 0) return all;
  return [all[at]!.replace(/^.*?(HTTP \d{3}: )/, '$1'), ...all.slice(at + 1)];
}

const paths = (n: number) => Array.from({ length: n }, (_, i) => `agents/agent-${String(i + 1).padStart(2, '0')}.md`);

describe('kortix cr open prints a refused create and exits 1', () => {
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'kortix-cr-refused-'));
    process.env = { ...ORIGINAL_ENV };
    creates = 0;
  });
  afterEach(() => {
    server?.stop(true);
    server = null;
    rmSync(tmp, { recursive: true, force: true });
    process.env = { ...ORIGINAL_ENV };
  });

  test('409 MERGE_CONFLICT: the sentence, then each conflicting file', async () => {
    refusal = { status: 409, body: { error: CONFLICT_SENTENCE, code: 'MERGE_CONFLICT', conflicts: ['kortix.yaml', 'notes.md'] } };
    const run = await runCli(OPEN, writeConfig(startServer()));
    expect(run.code).toBe(1);
    expect(creates).toBe(1);
    expect(run.stdout).toBe('');
    expect(refusalLines(run.stderr)).toEqual([`HTTP 409: ${CONFLICT_SENTENCE}`, 'kortix.yaml', 'notes.md']);
  });

  test('409 MERGE_CONFLICT with 25 files: the first 20, then how many more', async () => {
    refusal = { status: 409, body: { error: CONFLICT_SENTENCE, code: 'MERGE_CONFLICT', conflicts: paths(25) } };
    const run = await runCli(OPEN, writeConfig(startServer()));
    expect(run.code).toBe(1);
    expect(refusalLines(run.stderr)).toEqual([`HTTP 409: ${CONFLICT_SENTENCE}`, ...paths(20), '… 5 more']);
  });

  test('422 MANIFEST_INVALID: the sentence, then each issue the API kept with its severity, then how many more', async () => {
    // The API sends the errors first, then the warnings (Config Volume P1.5).
    const issues = Array.from({ length: 20 }, (_, i) => ({
      path: `agents.agent-${i + 1}.model`,
      message: i < 18 ? 'Expected string, received number' : 'Unknown key: the running project ignores it',
      severity: i < 18 ? 'error' : 'warning',
    }));
    refusal = { status: 422, body: { error: MANIFEST_SENTENCE, code: 'MANIFEST_INVALID', issues, issue_count: 23 } };
    const run = await runCli(OPEN, writeConfig(startServer()));
    expect(run.code).toBe(1);
    expect(creates).toBe(1);
    expect(run.stdout).toBe('');
    expect(refusalLines(run.stderr)).toEqual([
      `HTTP 422: ${MANIFEST_SENTENCE}`,
      ...issues.map((issue) => `${issue.severity}  ${issue.path}: ${issue.message}`),
      '… 3 more',
    ]);
  });
});
