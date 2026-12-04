import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// A create while another create of the same agent session runs answers 429
// CR_OPEN_BUSY with Retry-After, and the API wrote nothing (project flag
// `change_request_lifecycle`, Config Volume P1.5). `kortix cr open` sends it
// again after that wait: at most 3 tries and about 5 s in total, then it
// prints the error. The real CLI process runs against a stub API that answers
// the first creates with 429.

const CLI_ENTRY = join(resolve(import.meta.dir, '..', '..'), 'src', 'index.ts');
const PROJECT = 'proj_cr_busy';
const CR_ID = '11111111-2222-4333-8444-666666666666';
const ORIGINAL_ENV = { ...process.env };
const BUSY_SENTENCE = 'This session is opening a change request in another request right now. Open it again in a moment.';

let tmp: string;
let server: ReturnType<typeof Bun.serve> | null = null;
/** The 429 answers the create sends before the request, one per call: the `Retry-After` header and the code. */
let busy: Array<{ retryAfter: string; code: string }> = [];
let creates = 0;

const changeRequest = {
  cr_id: CR_ID,
  account_id: 'account_1',
  project_id: PROJECT,
  number: 7,
  title: 'Rename the flag',
  description: '',
  base_ref: 'main',
  head_ref: 'agent/rename-flag',
  status: 'open',
  head_commit_sha: 'aaaaaaa1111',
  base_commit_sha: 'bbbbbbb2222',
  origin_session_id: 'sess_1',
  created_by: 'user_1',
  merged_at: null,
  merged_by: null,
  merge_commit_sha: null,
  closed_at: null,
  closed_by: null,
  metadata: {},
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:00:00.000Z',
};

function startServer(): string {
  server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const url = new URL(req.url);
      const base = `/v1/workspaces/${PROJECT}`;
      if (url.pathname === base) return Response.json({});
      if (url.pathname === `${base}/change-requests` && req.method === 'POST') {
        creates += 1;
        const refused = busy.shift();
        if (refused) {
          return Response.json({ error: BUSY_SENTENCE, code: refused.code }, { status: 429, headers: { 'Retry-After': refused.retryAfter } });
        }
        return Response.json(changeRequest, { status: 201 });
      }
      if (url.pathname === `${base}/change-requests/${CR_ID}/diff`) {
        return Response.json({ files_changed: 1, files: [], additions: 1, deletions: 0 });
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

const OPEN = ['cr', 'open', '--head', 'agent/rename-flag', '--title', 'Rename the flag', '--workspace', PROJECT];
const answer = (retryAfter: string, code = 'CR_OPEN_BUSY') => ({ retryAfter, code });
const firstLine = (stdout: string) => stdout.split('\n').map((l) => l.trim()).find(Boolean);

describe('kortix cr open sends a busy create again', () => {
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'kortix-cr-busy-'));
    process.env = { ...ORIGINAL_ENV };
    busy = [];
    creates = 0;
  });
  afterEach(() => {
    server?.stop(true);
    server = null;
    rmSync(tmp, { recursive: true, force: true });
    process.env = { ...ORIGINAL_ENV };
  });

  test('429 CR_OPEN_BUSY with Retry-After: 1, then 201: the second try comes after 1 s, prints Opened, exit 0', async () => {
    busy = [answer('1')];
    const started = Date.now();
    const run = await runCli(OPEN, writeConfig(startServer()));
    expect(run.code).toBe(0);
    expect(creates).toBe(2);
    expect(Date.now() - started).toBeGreaterThanOrEqual(1_000);
    expect(firstLine(run.stdout)).toBe('✓ Opened CR #7: Rename the flag');
  });

  test('the third try is the last: three 429 answers print the error, exit 1', async () => {
    busy = [answer('0'), answer('0'), answer('0'), answer('0')];
    const run = await runCli(OPEN, writeConfig(startServer()));
    expect(run.code).toBe(1);
    expect(creates).toBe(3);
    expect(run.stderr).toContain(`HTTP 429: ${BUSY_SENTENCE}`);
  });

  test('a Retry-After past the 5 s budget is not waited for: one try, the error, exit 1', async () => {
    busy = [answer('30')];
    const started = Date.now();
    const run = await runCli(OPEN, writeConfig(startServer()));
    expect(run.code).toBe(1);
    expect(creates).toBe(1);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(run.stderr).toContain(`HTTP 429: ${BUSY_SENTENCE}`);
  });

  test('a 429 with another code is not sent again', async () => {
    busy = [answer('0', 'rate_limit_exceeded')];
    const run = await runCli(OPEN, writeConfig(startServer()));
    expect(run.code).toBe(1);
    expect(creates).toBe(1);
  });
});
