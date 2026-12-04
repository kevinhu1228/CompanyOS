/**
 * Git over smart HTTP for the auto-merge suites that push through the real git
 * proxy route (`/v1/git/<project>.git`) of the API app: the workspace's bare
 * repository served by `git http-backend`, as a git host serves it, and the
 * git client the suites push with.
 *
 * No import from the API: a suite replaces modules with `mock.module` before
 * it loads the app, and imports this file statically.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';

type Server = ReturnType<typeof Bun.serve>;

export interface BareRepositoryServer {
  server: Server;
  /** The URL the git proxy forwards to. */
  url: string;
  /**
   * Runs `hook` once, when the upstream receives the next push: after the
   * proxy authorized it, before the upstream answers. A merge pushes too, so
   * the hook is cleared after one call.
   */
  onNextPush(hook: (() => Promise<void>) | null): void;
  /** The body of the last receive-pack answer the upstream sent, or null before the first push. */
  lastPushAnswer(): Uint8Array | null;
}

/** The bare repository at `repo`, served over smart HTTP on a local port. */
export function serveBareRepository(repo: string): BareRepositoryServer {
  let nextPush: (() => Promise<void>) | null = null;
  let lastAnswer: Uint8Array | null = null;
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const body = req.method === 'POST' ? new Uint8Array(await req.arrayBuffer()) : null;
      if (body && url.pathname.endsWith('/git-receive-pack')) {
        const hook = nextPush;
        nextPush = null;
        await hook?.();
      }
      const child = Bun.spawn(['git', 'http-backend'], {
        env: {
          ...process.env,
          GIT_PROJECT_ROOT: dirname(repo),
          GIT_HTTP_EXPORT_ALL: '1',
          PATH_INFO: url.pathname,
          QUERY_STRING: url.search.slice(1),
          REQUEST_METHOD: req.method,
          CONTENT_TYPE: req.headers.get('content-type') ?? '',
          ...(body ? { CONTENT_LENGTH: String(body.length) } : {}),
          REMOTE_USER: 'automerge-test',
          REMOTE_ADDR: '127.0.0.1',
        },
        stdin: body ?? 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const [out, err] = await Promise.all([
        new Response(child.stdout).arrayBuffer(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      const bytes = Buffer.from(out);
      const split = bytes.indexOf('\r\n\r\n');
      if (split < 0) return new Response(`git http-backend answered no headers: ${err}`, { status: 502 });
      const headers = new Headers();
      let status = 200;
      for (const line of bytes.subarray(0, split).toString().split('\r\n')) {
        const colon = line.indexOf(':');
        if (colon < 0) continue;
        const name = line.slice(0, colon);
        const value = line.slice(colon + 1).trim();
        if (name.toLowerCase() === 'status') status = Number(value.split(' ')[0]);
        else headers.set(name, value);
      }
      if (body && url.pathname.endsWith('/git-receive-pack')) lastAnswer = new Uint8Array(bytes.subarray(split + 4));
      return new Response(bytes.subarray(split + 4), { status, headers });
    },
  });
  return {
    server,
    url: `http://127.0.0.1:${server.port}/${basename(repo)}`,
    onNextPush(hook) {
      nextPush = hook;
    },
    lastPushAnswer: () => lastAnswer,
  };
}

/**
 * The API app on a local port, for git to push to. A push answer is read
 * whole before git gets it: its end starts the after-push run, so the run is
 * scheduled when the push returns. `onPushAnswer` gets the bytes git gets.
 */
export function serveApi(
  fetch: (req: Request, server: Server) => Response | Promise<Response>,
  onPushAnswer?: (bytes: Uint8Array) => void,
): Server {
  return Bun.serve({
    port: 0,
    async fetch(req, server) {
      const res = await fetch(req, server);
      if (!new URL(req.url).pathname.endsWith('/git-receive-pack')) return res;
      const bytes = new Uint8Array(await res.arrayBuffer());
      onPushAnswer?.(bytes);
      return new Response(bytes, { status: res.status, headers: res.headers });
    },
  });
}

/** Runs git in `cwd` with a fixed identity. Throws with git's output on a non-zero exit. */
export async function git(cwd: string, args: string[]): Promise<string> {
  const child = Bun.spawn(['git', '-c', 'user.name=Kortix Test', '-c', 'user.email=test@kortix.invalid', ...args], {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw new Error(`git ${args[0]} exited ${code}: ${stderr || stdout}`);
  return stdout;
}

/**
 * Commits `files` on top of `from` in a fresh clone of `repo`, and pushes the
 * commit to `branch` through the git proxy at `remote`, authenticated with
 * `secret`. Returns the commit. The clone is added to `workDirs` for cleanup.
 */
export async function commitAndPushThroughProxy(input: {
  repo: string;
  remote: string;
  secret: string;
  branch: string;
  files: Record<string, string>;
  from: string;
  workDirs: string[];
}): Promise<string> {
  const work = mkdtempSync(join(tmpdir(), 'kortix-automerge-proxy-'));
  input.workDirs.push(work);
  await git(work, ['clone', '-q', input.repo, '.']);
  await git(work, ['checkout', '-q', '-B', input.branch, `origin/${input.from}`]);
  for (const [path, content] of Object.entries(input.files)) {
    mkdirSync(dirname(join(work, path)), { recursive: true });
    writeFileSync(join(work, path), content);
  }
  await git(work, ['add', '-A']);
  await git(work, ['commit', '-q', '-m', `change on ${input.branch}`]);
  const basic = Buffer.from(`x-access-token:${input.secret}`).toString('base64');
  await git(work, ['-c', `http.extraHeader=Authorization: Basic ${basic}`, 'push', '-q', input.remote, `HEAD:refs/heads/${input.branch}`]);
  return (await git(work, ['rev-parse', 'HEAD'])).trim();
}
