import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// `kortix cr open` and `kortix cr show` print one outcome line that tells the
// agent what to do next. An agent that reads only "Opened CR #N" cannot tell a
// request that merged from one that waits, so it waits, polls or asks a person
// to approve a merged change. The real CLI process runs against a stub API; the
// stub sends each response shape of the table, and the test reads stdout.

const CLI_ENTRY = join(resolve(import.meta.dir, '..', '..'), 'src', 'index.ts');
const PROJECT = 'proj_cr_outcome';
const CR_ID = '11111111-2222-4333-8444-555555555555';
const ORIGINAL_ENV = { ...process.env };

let tmp: string;
let server: ReturnType<typeof Bun.serve> | null = null;
let created: Record<string, unknown> = {};
/** The status of the create answer: 201 a new request, 200 the session's open request updated. */
let createStatus = 201;
/** The answers of GET <cr>, one per read; the last repeats. Empty: `created`. */
let reads: Array<Record<string, unknown>> = [];
let getCalls = 0;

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
        return Response.json(changeRequest(created), { status: createStatus });
      }
      if (url.pathname === `${base}/change-requests/${CR_ID}/diff`) {
        return Response.json({ files_changed: 1, files: [], additions: 1, deletions: 0 });
      }
      if (url.pathname === `${base}/change-requests/${CR_ID}` && req.method === 'GET') {
        getCalls += 1;
        const answer = reads.length > 0 ? reads[Math.min(getCalls - 1, reads.length - 1)] : created;
        return Response.json({ change_request: changeRequest(answer) });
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

async function runCli(args: string[], configFile: string, extraEnv: Record<string, string> = {}) {
  const env: Record<string, string | undefined> = {
    ...process.env,
    KORTIX_NO_UPDATE_CHECK: '1',
    NO_COLOR: '1',
    FORCE_COLOR: '0',
    KORTIX_DISABLE_SANDBOX_ENV_FILE: '1',
    KORTIX_CONFIG_FILE: configFile,
    ...extraEnv,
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

const AT = '2026-01-01T00:00:01.000Z';
const held = (code: string, reason: string, extra: Record<string, unknown> = {}) => ({
  auto_merge: { status: 'held', code, reason, agent: 'worker', head_commit_sha: 'aaaaaaa1111', checked_at: AT, ...extra },
});

// One row per response the API sends, with the line the CLI prints.
const ROWS: Array<{ name: string; response: Record<string, unknown>; line: string | null }> = [
  {
    name: 'merged by itself',
    response: { status: 'merged', merge_mode: 'auto', merged_at: AT, auto_merge: { status: 'merged', code: null, reason: null, agent: 'worker', head_commit_sha: null, checked_at: AT } },
    line: 'Merged automatically into main.',
  },
  { name: 'merged otherwise', response: { status: 'merged', merged_at: AT }, line: 'Merged into main.' },
  {
    name: 'held, checked again on the next push',
    response: { ...held('CR_HEAD_MOVED', 'The branch moved during the check.', { retryable: true }) },
    line: 'Not merged yet. The branch moved during the check. It is checked again on the next push.',
  },
  {
    name: 'held, the manifest is invalid',
    response: { ...held('MANIFEST_INVALID', 'kortix.yaml is invalid: agents.worker.model must be a string.') },
    line: 'Not merged. kortix.yaml is invalid: agents.worker.model must be a string. Fix it and push: the push checks it again.',
  },
  {
    name: 'held, a conflict with the default branch',
    response: { ...held('MERGE_CONFLICT', 'Merge conflicts detected.') },
    line: 'Not merged. Merge conflicts detected. Fix it and push: the push checks it again.',
  },
  {
    name: 'held, the agent lacks the permission',
    response: { ...held('CR_AUTOMERGE_NOT_PERMITTED', 'Agent "curator" does not hold "project.config.automerge".') },
    line: 'Waits for a person to review and merge it. Agent "curator" does not hold "project.config.automerge".',
  },
  {
    name: 'held, a detected key is fixed by the author',
    response: { ...held('CR_SECRET_DETECTED', 'notes.md:2 adds what looks like a key.') },
    line: 'Not merged. notes.md:2 adds what looks like a key. Fix it and push: the push checks it again.',
  },
  {
    name: 'held, the session branch moved outside its own pushes',
    response: { ...held('CR_AUTOMERGE_FOREIGN_PUSH', 'Branch "agent/rename-flag" moved outside this session\'s own pushes through Kortix.') },
    line: 'Waits for a person to review and merge it. Branch "agent/rename-flag" moved outside this session\'s own pushes through Kortix.',
  },
  { name: 'held with an unknown code and no reason', response: { ...held('SOMETHING_NEW', null as unknown as string) }, line: 'Waits for a person to review and merge it.' },
  { name: 'open, auto-merge never ran', response: {}, line: 'Waits for a person to review and merge it.' },
  { name: 'closed', response: { status: 'closed', closed_at: AT }, line: null },
];

describe('kortix cr open and cr show print what happens next', () => {
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'kortix-cr-outcome-'));
    process.env = { ...ORIGINAL_ENV };
    created = {};
    createStatus = 201;
    reads = [];
    getCalls = 0;
  });
  afterEach(() => {
    server?.stop(true);
    server = null;
    rmSync(tmp, { recursive: true, force: true });
    process.env = { ...ORIGINAL_ENV };
  });

  for (const row of ROWS) {
    test(`${row.name}: open and show print ${row.line ? 'the line' : 'no line'}, exit 0`, async () => {
      created = row.response;
      const config = writeConfig(startServer());
      const opened = await runCli(OPEN, config);
      expect(opened.code).toBe(0);
      expect(outcomeLines(opened.stdout)).toEqual(row.line ? [row.line] : []);
      const shown = await runCli(['cr', 'show', CR_ID, '--workspace', PROJECT], config);
      expect(shown.code).toBe(0);
      const lines = shown.stdout.split('\n').map((l) => l.trim());
      if (row.line) expect(lines).toContain(row.line);
      else expect(lines.some((l) => /^(Merged|Not merged|Waits for a person)/.test(l))).toBe(false);
    });
  }

  // A check of the request runs after a push. The CLI reads the request again until it ends, so the agent reads
  // the result of its own push. KORTIX_CLI_CR_CHECK_* shorten the 1 s interval and the 20 s deadline.
  const FAST = { KORTIX_CLI_CR_CHECK_POLL_MS: '20', KORTIX_CLI_CR_CHECK_DEADLINE_MS: '600' };
  const checking = { auto_merge: { status: 'checking', code: null, reason: null, agent: 'worker', head_commit_sha: null, checked_at: AT } };
  const mergedAuto = ROWS[0]!.response;

  test('show waits for a running check: checking twice, then merged', async () => {
    reads = [checking, checking, mergedAuto];
    const r = await runCli(['cr', 'show', CR_ID, '--workspace', PROJECT], writeConfig(startServer()), FAST);
    expect(r.code).toBe(0);
    expect(r.stdout.split('\n').map((l) => l.trim())).toContain('Merged automatically into main.');
    expect(getCalls).toBe(3);
  });

  test('show waits for a running check: checking, then a hold prints the hold line', async () => {
    reads = [checking, held('MANIFEST_INVALID', 'kortix.yaml is invalid.')];
    const r = await runCli(['cr', 'show', CR_ID, '--workspace', PROJECT], writeConfig(startServer()), FAST);
    expect(r.code).toBe(0);
    expect(r.stdout.split('\n').map((l) => l.trim())).toContain('Not merged. kortix.yaml is invalid. Fix it and push: the push checks it again.');
  });

  test('a check that never ends prints the still-being-checked line with the number after the deadline, exit 0', async () => {
    reads = [checking];
    const started = Date.now();
    const r = await runCli(['cr', 'show', CR_ID, '--workspace', PROJECT], writeConfig(startServer()), FAST);
    expect(r.code).toBe(0);
    expect(r.stdout.split('\n').map((l) => l.trim())).toContain('Not merged yet. It is still being checked: run kortix cr show 7 again.');
    expect(Date.now() - started).toBeGreaterThanOrEqual(600);
  });

  test('open waits the same way when the create answer says checking', async () => {
    created = checking;
    reads = [checking, mergedAuto];
    const r = await runCli(OPEN, writeConfig(startServer()), FAST);
    expect(r.code).toBe(0);
    expect(outcomeLines(r.stdout)).toEqual(['Merged automatically into main.']);
  });

  test('--json prints the last read of a request that was checking', async () => {
    reads = [checking, mergedAuto];
    const r = await runCli(['cr', 'show', CR_ID, '--workspace', PROJECT, '--json'], writeConfig(startServer()), FAST);
    expect(r.code).toBe(0);
    const payload = JSON.parse(r.stdout);
    expect(payload.change_request.status).toBe('merged');
    expect(payload.change_request.auto_merge.status).toBe('merged');
  });

  // Config Volume P1.5: a session that opens again while its request is open
  // updates that request; the API answers 200 with `updated: true`.
  const firstLine = (stdout: string) => stdout.split('\n').map((l) => l.trim()).find(Boolean);

  test('open of a request the API updated prints Updated, not Opened, then what happens next', async () => {
    createStatus = 200;
    created = { title: 'Second title', updated: true };
    const r = await runCli(OPEN, writeConfig(startServer()));
    expect(r.code).toBe(0);
    expect(firstLine(r.stdout)).toBe('✓ Updated CR #7: Second title');
    expect(r.stdout).not.toContain('Opened');
    expect(outcomeLines(r.stdout).filter((l) => !l.startsWith('✓ Updated'))).toEqual(['Waits for a person to review and merge it.']);
  });

  test('open of a new request prints Opened', async () => {
    const r = await runCli(OPEN, writeConfig(startServer()));
    expect(r.code).toBe(0);
    expect(firstLine(r.stdout)).toBe('✓ Opened CR #7: Rename the flag');
  });

  test('an update whose check runs says Updated after the reads, and --json keeps updated: true', async () => {
    createStatus = 200;
    created = { ...checking, updated: true };
    reads = [checking, mergedAuto];
    const config = writeConfig(startServer());
    const r = await runCli(OPEN, config, FAST);
    expect(r.code).toBe(0);
    expect(firstLine(r.stdout)).toBe('✓ Updated CR #7: Rename the flag');
    getCalls = 0;
    const j = await runCli([...OPEN, '--json'], config, FAST);
    expect(j.code).toBe(0);
    const payload = JSON.parse(j.stdout);
    expect(payload.change_request.updated).toBe(true);
    expect(payload.change_request.status).toBe('merged');
  });

  test('open --json prints the request in the shape show --json prints', async () => {
    created = { ...held('MANIFEST_INVALID', 'kortix.yaml is invalid.') };
    const config = writeConfig(startServer());
    const opened = await runCli([...OPEN, '--json'], config);
    expect(opened.code).toBe(0);
    const shown = await runCli(['cr', 'show', CR_ID, '--workspace', PROJECT, '--json'], config);
    const payload = JSON.parse(opened.stdout);
    expect(Object.keys(payload).sort()).toEqual(Object.keys(JSON.parse(shown.stdout)).sort());
    expect(payload.change_request.number).toBe(7);
    expect(payload.change_request.auto_merge.code).toBe('MANIFEST_INVALID');
    expect(payload.url).toContain(CR_ID);
  });
});
