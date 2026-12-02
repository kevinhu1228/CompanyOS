import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// `kortix cr open` tells the agent what happens next. An agent that reads only
// "Opened CR #N" cannot tell a request that merged by itself from one that waits
// for a person, so it waits, polls or asks a person to approve a merged change.
// The real CLI process runs against a stub API; the stub answers the create
// call with each of the four shapes the API can send.

const CLI_ENTRY = join(resolve(import.meta.dir, '..', '..'), 'src', 'index.ts');
const PROJECT = 'proj_cr_outcome';
const CR_ID = '11111111-2222-4333-8444-555555555555';
const ORIGINAL_ENV = { ...process.env };

let tmp: string;
let server: ReturnType<typeof Bun.serve> | null = null;
let created: Record<string, unknown> = {};

function changeRequest(extra: Record<string, unknown>) {
  return {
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
    ...extra,
  };
}

function startServer(): string {
  server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const url = new URL(req.url);
      const base = `/v1/workspaces/${PROJECT}`;
      if (url.pathname === base) return Response.json({});
      if (url.pathname === `${base}/change-requests` && req.method === 'POST') {
        return Response.json(changeRequest(created), { status: 201 });
      }
      if (url.pathname === `${base}/change-requests/${CR_ID}/diff`) {
        return Response.json({ files_changed: 1, files: [], additions: 1, deletions: 0 });
      }
      if (url.pathname === `${base}/change-requests/${CR_ID}` && req.method === 'GET') {
        return Response.json({ change_request: changeRequest(created) });
      }
      if (url.pathname === `${base}/change-requests/${CR_ID}/merge-preview`) {
        return Response.json({
          base_sha: 'b',
          head_sha: 'h',
          merge_base: 'm',
          can_fast_forward: true,
          can_merge: true,
          conflicts: [],
          is_up_to_date: false,
        });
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

/** The lines the command prints about what happens next, not the opened line, branch or URL. */
function outcomeLines(stdout: string): string[] {
  return stdout
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('✓ Opened') && !l.includes('→') && !l.startsWith('http'));
}

describe('kortix cr open prints what happens next', () => {
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'kortix-cr-outcome-'));
    process.env = { ...ORIGINAL_ENV };
    created = {};
  });
  afterEach(() => {
    server?.stop(true);
    server = null;
    rmSync(tmp, { recursive: true, force: true });
    process.env = { ...ORIGINAL_ENV };
  });

  test('a request that merged by itself says so and names the base', async () => {
    created = {
      status: 'merged',
      merge_mode: 'auto',
      merged_at: '2026-01-01T00:00:01.000Z',
      auto_merge: { status: 'merged', code: null, reason: null, agent: 'worker', head_commit_sha: null, checked_at: '2026-01-01T00:00:01.000Z' },
    };
    const r = await runCli(OPEN, writeConfig(startServer()));
    expect(r.code).toBe(0);
    expect(outcomeLines(r.stdout)).toEqual(['Merged automatically into main.']);
  });

  test('a hold for a person prints the reason', async () => {
    created = {
      auto_merge: {
        status: 'held',
        code: 'CR_AUTOMERGE_NOT_PERMITTED',
        reason: 'Agent "worker" is not granted "project.config.automerge" in kortix.yaml.',
        agent: 'worker',
        head_commit_sha: 'aaaaaaa1111',
        checked_at: '2026-01-01T00:00:01.000Z',
      },
    };
    const r = await runCli(OPEN, writeConfig(startServer()));
    expect(r.code).toBe(0);
    expect(outcomeLines(r.stdout)).toEqual([
      'Waits for a person to review and merge it. Agent "worker" is not granted "project.config.automerge" in kortix.yaml.',
    ]);
  });

  test('a hold that is checked again prints the reason and the next push', async () => {
    created = {
      auto_merge: {
        status: 'held',
        code: 'CR_HEAD_MOVED',
        reason: 'The branch moved during the check.',
        agent: 'worker',
        head_commit_sha: 'aaaaaaa1111',
        checked_at: '2026-01-01T00:00:01.000Z',
        retryable: true,
      },
    };
    const r = await runCli(OPEN, writeConfig(startServer()));
    expect(r.code).toBe(0);
    expect(outcomeLines(r.stdout)).toEqual([
      'Not merged yet. The branch moved during the check. It is checked again on the next push.',
    ]);
  });

  test('a request auto-merge never ran for says it waits for a person', async () => {
    const r = await runCli(OPEN, writeConfig(startServer()));
    expect(r.code).toBe(0);
    expect(outcomeLines(r.stdout)).toEqual(['Waits for a person to review and merge it.']);
  });

  test('cr show prints the same line for a request that has auto_merge, and none otherwise', async () => {
    created = {
      auto_merge: { status: 'held', code: 'CR_AUTOMERGE_NOT_PERMITTED', reason: 'Not granted.', agent: 'worker', head_commit_sha: 'a', checked_at: '2026-01-01T00:00:01.000Z' },
    };
    const config = writeConfig(startServer());
    const held = await runCli(['cr', 'show', CR_ID, '--workspace', PROJECT], config);
    expect(held.code).toBe(0);
    expect(held.stdout).toContain('Waits for a person to review and merge it. Not granted.');
    created = {};
    const plain = await runCli(['cr', 'show', CR_ID, '--workspace', PROJECT], config);
    expect(plain.code).toBe(0);
    expect(plain.stdout).not.toContain('Waits for a person');
  });
});
