/**
 * The fixture of the git file-list bound suites (`agent-release-bounds*.test.ts`):
 * a bare upstream per test that `commit` fills through one `git fast-import`
 * per commit (thousands of files, and paths longer than a filesystem allows,
 * cost one process), a git cache in a temporary folder, and `longestStall`.
 * Test-only.
 */
import { afterAll, beforeAll, beforeEach } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GitBackedProject } from '../../projects/git/types';
import { __clearConfigReleaseCachesForTests } from '../builder';
import { __clearReleaseTreeMemosForTests } from '../release-tree';
import { MemoryConfigArchiveStore } from './fakes';

let root = '';
let work = '';
export let project: GitBackedProject;
export let store: MemoryConfigArchiveStore;
let tip: string | null = null;
const previousCache = process.env.KORTIX_GIT_CACHE_DIR;

function run(cmd: string, args: string[], cwd: string, input?: string | Buffer): string {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', input, maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}

/** Commit `files` on top of the previous commit with one `git fast-import`, and push it. Each distinct body is written once. */
export function commit(files: Record<string, string>, message: string): string {
  const chunks: Buffer[] = [];
  const data = (body: string | Buffer) => {
    const bytes = Buffer.isBuffer(body) ? body : Buffer.from(body);
    chunks.push(Buffer.from(`data ${bytes.length}\n`), bytes, Buffer.from('\n'));
  };
  const marks = new Map<string, number>();
  for (const body of Object.values(files)) {
    if (marks.has(body)) continue;
    marks.set(body, marks.size + 1);
    chunks.push(Buffer.from(`blob\nmark :${marks.size}\n`));
    data(body);
  }
  chunks.push(Buffer.from('commit refs/heads/main\ncommitter T <t@kortix.invalid> 0 +0000\n'));
  data(message);
  if (tip) chunks.push(Buffer.from(`from ${tip}\n`));
  for (const [path, body] of Object.entries(files)) chunks.push(Buffer.from(`M 100644 :${marks.get(body)} ${path}\n`));
  run('git', ['fast-import', '--quiet'], work, Buffer.concat(chunks));
  tip = run('git', ['rev-parse', 'refs/heads/main'], work);
  run('git', ['push', '-q', '--force', 'origin', 'main'], work);
  return tip;
}

/** Run `fn` and return the longest time, in ms, the event loop could not run a 5 ms timer. */
export async function longestStall<T>(fn: () => Promise<T>): Promise<{ result: T; stallMs: number }> {
  let last = performance.now();
  let stallMs = 0;
  const timer = setInterval(() => {
    const now = performance.now();
    stallMs = Math.max(stallMs, now - last);
    last = now;
  }, 5);
  try {
    const result = await fn();
    stallMs = Math.max(stallMs, performance.now() - last);
    return { result, stallMs };
  } finally {
    clearInterval(timer);
  }
}

/** Register the hooks: a git cache for the suite, a new upstream, project and store per test. */
export function useGitBoundsFixture(): void {
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'kortix-agent-release-bounds-'));
    process.env.KORTIX_GIT_CACHE_DIR = join(root, 'git-cache');
  });

  afterAll(() => {
    if (previousCache === undefined) delete process.env.KORTIX_GIT_CACHE_DIR;
    else process.env.KORTIX_GIT_CACHE_DIR = previousCache;
    rmSync(root, { recursive: true, force: true });
  });

  beforeEach(() => {
    __clearConfigReleaseCachesForTests();
    __clearReleaseTreeMemosForTests();
    const id = crypto.randomUUID();
    work = join(root, `work-${id}.git`);
    const remote = join(root, `remote-${id}.git`);
    run('git', ['init', '-q', '--bare', '--initial-branch=main', remote], root);
    run('git', ['init', '-q', '--bare', '--initial-branch=main', work], root);
    run('git', ['remote', 'add', 'origin', remote], work);
    tip = null;
    project = { projectId: id, repoUrl: remote, defaultBranch: 'main', manifestPath: 'kortix.yaml', gitAuthToken: 'local-test' };
    store = new MemoryConfigArchiveStore();
  });
}
