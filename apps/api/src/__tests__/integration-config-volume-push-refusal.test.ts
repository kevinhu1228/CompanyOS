/**
 * Integration test (real Postgres, the real app over HTTP, Platinum faked at
 * `fetch`, `git http-backend` as the git proxy's upstream): a workspace
 * served from its config volume (flag `config_volume` on and a volume head)
 * refuses a push of its default branch through the git proxy that changes a
 * config path, with `served_from_config_volume` in the push report, until
 * plan task P4 writes to the volume. A push of another branch and a push that
 * changes only paths that are not config land.
 *
 * It fails closed: a push the proxy cannot check is refused. With the flag
 * off every push reaches git as before. The commit writer and the merge have
 * their own files: `integration-config-volume-write-refusal.test.ts` and
 * `integration-config-volume-merge-refusal.test.ts`.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { MANIFEST, SERVED, git, writeRefusalFixtures } = await import('./helpers/config-volume-write-refusal');
const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { createLocalGitUpstream } = await import('./helpers/local-git-upstream');
const { app } = await import('../index');

const fake = fakePlatinum();
// Points the API's mirror cache into a temporary directory for the whole file.
const cache = createLocalGitUpstream('config-volume-push-refusal');
let gitServer: ReturnType<typeof Bun.serve>;
let apiServer: ReturnType<typeof Bun.serve>;
const { root, tipOf, fileAt, workspace, remove } = writeRefusalFixtures(fake, {
  prefix: 'kortix-cv-push-refusal-',
  httpUpstream: (label) => `http://127.0.0.1:${gitServer.port}/${label}.git`,
});

/**
 * `git http-backend` behind a local HTTP server: the git proxy's upstream for
 * a push, and the mirror's remote for the push check. Serves every bare
 * repository under `root`.
 */
function startGitServer(): ReturnType<typeof Bun.serve> {
  return Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const body = req.method === 'POST' ? new Uint8Array(await req.arrayBuffer()) : null;
      const proc = Bun.spawn(['git', 'http-backend'], {
        env: {
          ...process.env,
          GIT_PROJECT_ROOT: root,
          GIT_HTTP_EXPORT_ALL: '1',
          PATH_INFO: decodeURIComponent(url.pathname),
          QUERY_STRING: url.search.slice(1),
          REQUEST_METHOD: req.method,
          CONTENT_TYPE: req.headers.get('content-type') ?? '',
          ...(body ? { CONTENT_LENGTH: String(body.length) } : {}),
          HTTP_CONTENT_ENCODING: req.headers.get('content-encoding') ?? '',
          GIT_PROTOCOL: req.headers.get('git-protocol') ?? '',
          // http-backend takes a push only from an authenticated user.
          REMOTE_USER: 'synthetic',
          REMOTE_ADDR: '127.0.0.1',
        },
        stdin: body ? new Blob([body]) : 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const out = Buffer.from(await new Response(proc.stdout).arrayBuffer());
      await proc.exited;
      const end = out.indexOf('\r\n\r\n');
      const headers = new Headers();
      let status = 200;
      for (const line of out.subarray(0, end).toString('latin1').split('\r\n')) {
        const at = line.indexOf(':');
        const name = line.slice(0, at).trim();
        const value = line.slice(at + 1).trim();
        if (name.toLowerCase() === 'status') status = Number(value.split(' ')[0]);
        else if (name) headers.set(name, value);
      }
      return new Response(out.subarray(end + 4), { status, headers });
    },
  });
}

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-config-volume-push-refusal');
  fake.install();
  gitServer = startGitServer();
  apiServer = Bun.serve({ port: 0, fetch: (req) => app.fetch(req) });
});
afterAll(() => {
  apiServer?.stop(true);
  gitServer?.stop(true);
  fake.uninstall();
  cache.remove();
  remove();
});

describe('the git proxy: a push through POST /v1/git/:project/git-receive-pack', () => {
  /**
   * A clone of `w`'s repository with `path` changed and committed; `git push`
   * of HEAD to `ref` through the proxy. Async: the API serves the push from
   * this process.
   */
  async function push(w: Workspace, path: string, ref: string): Promise<{ ok: boolean; output: string }> {
    const work = mkdtempSync(join(root, `${w.label}-client-`));
    git(root, 'clone', '-q', '--branch', 'main', w.bare, work);
    mkdirSync(dirname(join(work, path)), { recursive: true });
    // The manifest stays valid YAML: the push gate refuses one that is not.
    writeFileSync(join(work, path), path === 'kortix.yaml' ? `${MANIFEST}# synthetic ${ref}\n` : `synthetic ${ref}\n`);
    git(work, 'add', '.');
    git(work, 'commit', '-q', '-m', `synthetic ${path}`);
    const remote = `http://x-access-token:${w.token}@127.0.0.1:${apiServer.port}/v1/git/${w.projectId}.git`;
    const proc = Bun.spawn(['git', 'push', remote, `HEAD:${ref}`], {
      cwd: work,
      stdout: 'pipe',
      stderr: 'pipe',
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { ok: code === 0, output: `${stdout}${stderr}` };
  }

  test(`flag on: a push of main that changes kortix.yaml is refused (${SERVED}); a branch push and a plain-file push of main land`, async () => {
    const w = await workspace('on', { over: 'http' });
    const before = tipOf(w.bare);
    const refused = await push(w, 'kortix.yaml', 'refs/heads/main');
    expect(refused.ok).toBe(false);
    expect(refused.output).toContain(SERVED);
    expect(tipOf(w.bare)).toBe(before);

    const branch = await push(w, 'kortix.yaml', 'refs/heads/session-synthetic');
    expect(branch).toMatchObject({ ok: true });
    expect(fileAt(w.bare, 'kortix.yaml', 'session-synthetic')).toContain('# synthetic refs/heads/session-synthetic');

    const plain = await push(w, 'notes/plain.txt', 'refs/heads/main');
    expect(plain).toMatchObject({ ok: true });
    expect(fileAt(w.bare, 'notes/plain.txt')).toBe('synthetic refs/heads/main');
  });

  test('flag off: a push of main that changes kortix.yaml lands', async () => {
    const w = await workspace('off', { over: 'http' });
    const landed = await push(w, 'kortix.yaml', 'refs/heads/main');
    expect(landed).toMatchObject({ ok: true });
    expect(fileAt(w.bare, 'kortix.yaml')).toContain('# synthetic refs/heads/main');
  });

  /**
   * The receive-pack request of a push of `main` from its tip to a new
   * commit, whose pack names one object and holds none: it does not index,
   * so the proxy cannot read the paths the push changes. The report-status
   * text of the answer.
   */
  async function pushUncheckable(w: Workspace): Promise<{ status: number; report: string }> {
    const command = `${tipOf(w.bare)} ${'1'.repeat(40)} refs/heads/main\0report-status\n`;
    const commands = `${(command.length + 4).toString(16).padStart(4, '0')}${command}0000`;
    const pack = Buffer.from([...Buffer.from('PACK'), 0, 0, 0, 2, 0, 0, 0, 1]);
    const res = await app.request(`/v1/git/${w.projectId}.git/git-receive-pack`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${w.token}`, 'Content-Type': 'application/x-git-receive-pack-request' },
      body: Buffer.concat([Buffer.from(commands, 'latin1'), pack]),
    });
    return { status: res.status, report: await res.text() };
  }

  test(`flag on: a push of main the proxy cannot check (its pack does not index) is refused (${SERVED}); flag off forwards it to git`, async () => {
    const on = await workspace('on', { over: 'http' });
    const before = tipOf(on.bare);
    const refused = await pushUncheckable(on);
    expect(refused.status).toBe(200);
    expect(refused.report).toContain(`ng refs/heads/main ${SERVED}`);
    expect(refused.report).toContain('(the push could not be checked)');
    expect(tipOf(on.bare)).toBe(before);

    // The same push with the flag off reaches git, which refuses the pack itself.
    const off = await workspace('off', { over: 'http' });
    const offBefore = tipOf(off.bare);
    const forwarded = await pushUncheckable(off);
    expect(forwarded.report).not.toContain(SERVED);
    expect(forwarded.report).toContain('ng refs/heads/main');
    expect(tipOf(off.bare)).toBe(offBefore);
  });
});
