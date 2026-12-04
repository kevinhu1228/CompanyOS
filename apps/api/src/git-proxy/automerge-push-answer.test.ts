/**
 * The push answer, the pushed-tip record and the auto-merge hook, driven by a
 * real `git push` through the real Hono proxy app to a fake upstream (as in
 * receive-pack-gate.test.ts). With the project flag `change_request_automerge`
 * off, a session's push passes the upstream answer through untouched, records
 * nothing and calls no hook. With it on, a ref the upstream reports `ok` is
 * recorded on the session before the answer ends, then the hook runs; a ref
 * it refuses records nothing and calls no hook, and so does a record that
 * fails. In every case the client gets the upstream's bytes.
 */
import { afterAll, beforeAll, beforeEach, expect, mock, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';

const PROJECT_ID = '2f0c6a8e-5b1d-4c3e-9a7f-0d1e2f3a4b5c';
const SESSION_ID = '7c1d2e3f-4a5b-4c6d-8e9f-a0b1c2d3e4f5';
const REMOTE_SHA = 'c'.repeat(39) + '7';

let projectMetadata: Record<string, unknown> = {};
let hookCalls = 0;
let upstreamAnswer: Uint8Array<ArrayBuffer> | null = null;
let proxyAnswer: Uint8Array<ArrayBuffer> | null = null;
/** The upstream refuses every ref (`ng`), as a hook or a lost race would. */
let upstreamRefuses = false;
/** Each record the proxy wrote, and whether the hook had run when it did. */
let records: Array<{ sessionId: string; branch: string; oldSha: string; newSha: string; hookCallsBefore: number }> = [];
let recordFails = false;

// The transport fixture has no database. Writer serialization and stale
// authorization are exercised against PostgreSQL in git-migration-lock.integration.test.ts.
mock.module('../projects/lib/git-migration-lock', () => ({
  withProjectGitWrite: async (_projectId: string, action: () => Promise<unknown>) => action(),
  GitMigrationBusyError: class GitMigrationBusyError extends Error {},
}));
const realDb = await import('../shared/db');
mock.module('../shared/db', () => ({ ...realDb, db: {
  select: () => ({ from: () => ({ where: async () => [{ repoUrl: undefined, metadata: typeof projectMetadata === 'undefined' ? {} : projectMetadata }] }) }),
} }));

const realProjects = await import('../projects');
mock.module('../projects', () => ({
  ...realProjects,
  authorizeGitProxy: async () => ({
    ok: true,
    principal: { kind: 'session', sessionId: SESSION_ID, branch: SESSION_ID, userId: 'user-1', tokenId: 'tok-1' },
    agentGrant: null,
    project: { projectId: PROJECT_ID, accountId: 'acc-1', defaultBranch: 'main', metadata: projectMetadata },
  }),
  resolveProjectUpstream: async () => ({ url: upstreamUrl, headers: {} }),
}));
const realSurface = await import('../projects/surface');
mock.module('../projects/surface', () => ({
  ...realSurface,
  autoMergeAfterPush: async () => {
    hookCalls += 1;
    return [];
  },
  recordSessionBranchMove: async (input: { sessionId: string; branch: string; oldSha: string; newSha: string }) => {
    if (recordFails) throw new Error('the record write failed');
    records.push({ sessionId: input.sessionId, branch: input.branch, oldSha: input.oldSha, newSha: input.newSha, hookCallsBefore: hookCalls });
    return { recorded: true, marked: false };
  },
}));
const realActor = await import('../iam/actor');
mock.module('../iam/actor', () => ({ ...realActor, actorForToken: async () => ({ userId: 'u1' }) }));
const realAuthorize = await import('../iam/authorize');
mock.module('../iam/authorize', () => ({ ...realAuthorize, authorize: async () => ({ allowed: true }) }));

const { gitProxyApp, __resetGitProxyMemosForTests } = await import('./index');

const pkt = (s: string) => (Buffer.byteLength(s, 'utf8') + 4).toString(16).padStart(4, '0') + s;
let upstreamServer: ReturnType<typeof Bun.serve>;
let proxyServer: ReturnType<typeof Bun.serve>;
let upstreamUrl = '';
let workdir = '';

beforeAll(async () => {
  upstreamServer = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname.endsWith('/info/refs')) {
        const caps = 'report-status report-status-v2 delete-refs side-band-64k ofs-delta object-format=sha1';
        const body = pkt('# service=git-receive-pack\n') + '0000' + pkt(`${REMOTE_SHA} refs/heads/main\0${caps}\n`) + '0000';
        return new Response(body, { headers: { 'content-type': 'application/x-git-receive-pack-advertisement' } });
      }
      const body = Buffer.from(await req.arrayBuffer()).toString('latin1');
      const refs = [...body.matchAll(/[0-9a-f]{40} [0-9a-f]{40} (refs\/[^\0\n]+)/g)].map((m) => m[1]!);
      const inner = pkt('unpack ok\n') + refs.map((r) => pkt(upstreamRefuses ? `ng ${r} declined\n` : `ok ${r}\n`)).join('') + '0000';
      upstreamAnswer = new Uint8Array(
        Buffer.concat([
          Buffer.from((Buffer.byteLength(inner) + 5).toString(16).padStart(4, '0') + '\x01', 'latin1'),
          Buffer.from(inner, 'latin1'),
          Buffer.from('0000', 'latin1'),
        ]),
      );
      return new Response(upstreamAnswer, { headers: { 'content-type': 'application/x-git-receive-pack-result' } });
    },
  });
  upstreamUrl = `http://127.0.0.1:${upstreamServer.port}/upstream.git`;
  const host = new Hono();
  host.route('/', gitProxyApp);
  proxyServer = Bun.serve({
    port: 0,
    async fetch(req) {
      const res = await host.fetch(req);
      if (!new URL(req.url).pathname.endsWith('/git-receive-pack')) return res;
      // Read the proxy's answer whole, as git does, and hand git the same bytes.
      proxyAnswer = new Uint8Array(await res.arrayBuffer());
      return new Response(proxyAnswer, { status: res.status, headers: res.headers });
    },
  });
  workdir = mkdtempSync(join(tmpdir(), 'kortix-automerge-answer-'));
  await git(['init', '-q', '-b', 'main', '.']);
  await Bun.write(join(workdir, 'f.txt'), 'line\n');
  await git(['add', '-A']);
  await git(['-c', 'user.email=t@example.test', '-c', 'user.name=t', 'commit', '-qm', 'c1']);
  await git(['remote', 'add', 'origin', `http://127.0.0.1:${proxyServer.port}/${PROJECT_ID}.git`]);
});

afterAll(() => {
  proxyServer?.stop(true);
  upstreamServer?.stop(true);
  if (workdir) rmSync(workdir, { recursive: true, force: true });
});

beforeEach(() => {
  hookCalls = 0;
  upstreamAnswer = null;
  proxyAnswer = null;
  upstreamRefuses = false;
  records = [];
  recordFails = false;
  __resetGitProxyMemosForTests();
});

async function git(args: string[]): Promise<{ code: number; output: string }> {
  const proc = Bun.spawn(['git', ...args], {
    cwd: workdir,
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: 'echo' },
  });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, output: `${stdout}${stderr}` };
}

async function pushSessionBranch(): Promise<{ code: number; output: string }> {
  const basic = Buffer.from('x-access-token:kortix_test_token').toString('base64');
  return git(['-c', `http.extraHeader=Authorization: Basic ${basic}`, 'push', '--force', 'origin', `HEAD:refs/heads/${SESSION_ID}`]);
}

/** Lets a fire-and-forget hook started on the answer's end run. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

const FLAG_ON = { experimental: { change_request_automerge: true } };
const ZERO = '0'.repeat(40);

test('flag off: nothing is recorded, the hook is not called and the answer is the upstream bytes', async () => {
  projectMetadata = {};
  const { code, output } = await pushSessionBranch();
  expect(code, output).toBe(0);
  await settle();
  expect(records).toEqual([]);
  expect(hookCalls).toBe(0);
  expect(upstreamAnswer).not.toBeNull();
  expect(Buffer.from(proxyAnswer!).equals(Buffer.from(upstreamAnswer!))).toBe(true);
});

test('flag on: the accepted tip is recorded before the answer ends, then the hook runs once; the answer is the upstream bytes', async () => {
  projectMetadata = FLAG_ON;
  const { code, output } = await pushSessionBranch();
  expect(code, output).toBe(0);
  // Recorded before git got the answer's end: no wait needed.
  expect(records).toHaveLength(1);
  expect(records[0]).toMatchObject({ sessionId: SESSION_ID, branch: SESSION_ID, oldSha: ZERO, hookCallsBefore: 0 });
  expect(records[0]!.newSha).toMatch(/^[0-9a-f]{40}$/);
  await settle();
  expect(hookCalls).toBe(1);
  expect(Buffer.from(proxyAnswer!).equals(Buffer.from(upstreamAnswer!))).toBe(true);
});

test('flag on: a ref the upstream refuses records nothing and calls no hook; the answer is the upstream bytes', async () => {
  projectMetadata = FLAG_ON;
  upstreamRefuses = true;
  const { code, output } = await pushSessionBranch();
  expect(code).not.toBe(0);
  expect(output).toContain('declined');
  await settle();
  expect(records).toEqual([]);
  expect(hookCalls).toBe(0);
  expect(Buffer.from(proxyAnswer!).equals(Buffer.from(upstreamAnswer!))).toBe(true);
});

test('flag on: a record that fails calls no hook, and the push still answers with the upstream bytes', async () => {
  projectMetadata = FLAG_ON;
  recordFails = true;
  const { code, output } = await pushSessionBranch();
  expect(code, output).toBe(0);
  await settle();
  expect(hookCalls).toBe(0);
  expect(Buffer.from(proxyAnswer!).equals(Buffer.from(upstreamAnswer!))).toBe(true);
});
