/**
 * Shared fixtures of the config import tests (Config Volume Plan P3.2): a
 * fake Platinum at `fetch` (block volumes, one commit per upload, modes kept),
 * and workspaces backed by a local partial-store git repository.
 *
 * Knobs of the fake (`platinum.reset()` sets each back): `listModes` false
 * lists files without `mode` (an older host); `pendingAfterCommit` reads
 * answer `409 index_pending` right after each commit; `extraOnCommit` adds a
 * file to each commit (a store that holds more than the upload sent).
 * `limits` is what `GET /v1/volumes/limits` answers; `reset()` keeps it,
 * because the API caches the first answer for 10 minutes.
 *
 * A listing lists under its `path`: with `recursive`, every file; without,
 * the folder's own files and a `dir` entry per subfolder. A single-file
 * write (`PUT files/content`), a delete (`DELETE files`), a move
 * (`POST files/move`) and a restore (`POST restore`) are one commit each, as
 * on a block volume.
 *
 * A running sandbox a test registers (`platinum.sandboxes`) answers its
 * volume mounts (`GET /v1/sandboxes/:id`), a hot attach and detach
 * (`POST`/`DELETE /v1/sandboxes/:id/volumes/:mount_path`) and an exec (exit 0).
 * `onSandboxRequest` runs before each of those is answered. `unlistedMounts`
 * leaves guest paths out of the mount list while the sandbox still holds them,
 * and `refusedAttaches` answers a hot attach at a guest path with a refusal;
 * `reset()` clears both.
 */
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { projects } from '@kortix/db';
import { config } from '../../config';
import { db } from '../../shared/db';
import { createPartialStoreFixture } from '../../projects/git/__tests__/partial-store-fixture';
import { seedProject } from './integration-fixtures';

export type Fixture = Awaited<ReturnType<typeof createPartialStoreFixture>>;

// ─── fake Platinum ───────────────────────────────────────────────────────────

export const PT = 'https://api.platinum.test';
export interface FakeFile {
  bytes: Uint8Array;
  mode: number;
}
export interface FakeCommit {
  id: string;
  files: Map<string, FakeFile>;
  on_behalf_of: unknown;
  message: string | null;
}
export interface FakeVolume {
  id: string;
  name: string;
  commits: FakeCommit[];
}
/** One volume mount of a fake sandbox, by its guest path. */
export interface FakeSandboxMount {
  volume: string;
  read_only: boolean;
  subdir: string;
}
export interface FakePlan {
  files: Array<{ path: string; size: number; blocks: string[]; mode?: number }>;
  on_behalf_of?: unknown;
  message?: string;
}

export const platinum = {
  volumes: new Map<string, FakeVolume>(),
  requests: [] as string[],
  plans: [] as FakePlan[],
  /** When set, a content read of this path answers other bytes (a store that changed a file). */
  tamper: null as string | null,
  /** False: a listing names no `mode` (a host older than the mode field). */
  listModes: true,
  /** The reads (listing or content) that answer `409 index_pending` after each commit. */
  pendingAfterCommit: 0,
  pending: 0,
  /** When set, each commit also holds this file (a volume path), which no upload sent. */
  extraOnCommit: null as string | null,
  /** Every listing: the version it asked for (`at`) and its status. */
  listings: [] as Array<{ at: string | null; status: number }>,
  /** What `GET /v1/volumes/limits` answers; null answers 404 (a host without the route). */
  limits: null as Record<string, number> | null,
  /** Running sandboxes by id, each with its mounts by guest path. Kept by `reset()`. */
  sandboxes: new Map<string, Map<string, FakeSandboxMount>>(),
  /** When set, awaited before a sandbox request (`/v1/sandboxes/…`) is answered: a test looks at the world at that moment. */
  onSandboxRequest: null as ((method: string, path: string) => Promise<void>) | null,
  /** Guest paths the mount list leaves out, though the sandbox holds them (a list that lags the box). */
  unlistedMounts: new Set<string>(),
  /** Guest paths whose hot attach answers this refusal instead of mounting. */
  refusedAttaches: new Map<string, { status: number; code: string }>(),
  reset() {
    this.onSandboxRequest = null;
    this.unlistedMounts = new Set();
    this.refusedAttaches = new Map();
    this.requests = [];
    this.plans = [];
    this.tamper = null;
    this.listModes = true;
    this.pendingAfterCommit = 0;
    this.pending = 0;
    this.extraOnCommit = null;
    this.listings = [];
  },
  writes() {
    return this.requests.filter((r) => /^(POST|PUT|DELETE) /.test(r));
  },
};
const uploads = new Map<string, { vol: FakeVolume; plan: FakePlan }>();
const blocks = new Map<string, Uint8Array>();
let seq = 0;

const answer = (body: unknown, status = 200) => Response.json(body, { status });
const refuse = (status: number, code: string) => answer({ error: code, code }, status);
export const headOf = (vol: FakeVolume) => vol.commits.at(-1)!;

function serve(method: string, url: URL, body: Uint8Array | string | undefined): Response {
  const parts = url.pathname.split('/').slice(3).map(decodeURIComponent); // after /v1/volumes
  if (method === 'GET' && parts.length === 1 && parts[0] === 'limits' && platinum.limits) return answer(platinum.limits);
  const vol = platinum.volumes.get(parts[0]!) ?? [...platinum.volumes.values()].find((v) => v.id === parts[0]);
  const rest = parts.slice(1).join('/');
  if (method === 'PUT' && parts.length === 1) {
    if (vol) return answer({ id: vol.id, type: 'block', head_commit_id: headOf(vol).id });
    const created: FakeVolume = { id: `vol_${++seq}`, name: parts[0]!, commits: [{ id: `vc_${++seq}`, files: new Map(), on_behalf_of: null, message: null }] };
    platinum.volumes.set(created.name, created);
    return answer({ id: created.id, type: 'block', head_commit_id: headOf(created).id }, 201);
  }
  if (!vol) return refuse(404, 'volume_not_found');
  const at = url.searchParams.get('at');
  const version = at ? vol.commits.find((c) => c.id === at) : headOf(vol);
  if (method === 'GET' && parts.length === 1) return answer({ id: vol.id, type: 'block', head_commit_id: headOf(vol).id });
  if (method === 'POST' && rest === 'files/upload') {
    const plan = JSON.parse(String(body)) as FakePlan;
    platinum.plans.push(plan);
    const id = `up_${++seq}`;
    uploads.set(id, { vol, plan });
    return answer({ upload_id: id, missing: [...new Set(plan.files.flatMap((f) => f.blocks))].filter((b) => !blocks.has(b)) });
  }
  if (method === 'PUT' && /^files\/upload\/[^/]+\/blocks\//.test(rest)) {
    blocks.set(parts[5]!, new Uint8Array(body as Uint8Array));
    return new Response(null, { status: 204 });
  }
  if (method === 'POST' && /^files\/upload\/[^/]+\/commit$/.test(rest)) {
    const upload = uploads.get(parts[3]!);
    if (!upload) return refuse(404, 'not_found');
    uploads.delete(parts[3]!);
    const files = new Map(headOf(vol).files);
    for (const f of upload.plan.files) files.set(f.path, { bytes: new Uint8Array(Buffer.concat(f.blocks.map((b) => blocks.get(b)!))), mode: f.mode ?? 0o644 });
    if (platinum.extraOnCommit) files.set(platinum.extraOnCommit, { bytes: new TextEncoder().encode('Not from the upload.\n'), mode: 0o644 });
    // Production Platinum makes a new commit also for bytes equal to the head.
    const c: FakeCommit = { id: `vc_${++seq}`, files, on_behalf_of: upload.plan.on_behalf_of ?? null, message: upload.plan.message ?? null };
    vol.commits.push(c);
    platinum.pending = platinum.pendingAfterCommit;
    return answer({ commit_id: c.id, outcome: 'fast', head_commit_id: c.id });
  }
  if (!version) return refuse(404, 'commit_not_found');
  const pending = method === 'GET' && (rest === 'files' || rest === 'files/content') && platinum.pending > 0;
  if (pending) platinum.pending -= 1;
  if (method === 'GET' && rest === 'files/content') {
    if (pending) return refuse(409, 'index_pending');
    const path = url.searchParams.get('path')!;
    const file = version.files.get(path);
    if (!file) return refuse(404, 'path_not_found');
    return new Response(platinum.tamper === path ? Buffer.from('tampered') : Buffer.from(file.bytes));
  }
  if (method === 'GET' && rest === 'files/stat') {
    const path = url.searchParams.get('path')!;
    const file = version.files.get(path);
    if (file) return answer({ path, type: 'file', size: file.bytes.byteLength, mtime: 0, version: version.id });
    if ([...version.files.keys()].some((p) => p.startsWith(`${path}/`))) return answer({ path, type: 'dir', size: 0, mtime: 0 });
    return refuse(404, 'path_not_found');
  }
  if (method === 'PUT' && rest === 'files/content') {
    const path = url.searchParams.get('path')!;
    const files = new Map(headOf(vol).files);
    if (url.searchParams.get('overwrite') === 'false' && files.has(path)) return refuse(409, 'path_exists');
    const mode = url.searchParams.get('mode');
    files.set(path, { bytes: new Uint8Array(body as Uint8Array), mode: mode ? Number.parseInt(mode, 8) : (files.get(path)?.mode ?? 0o644) });
    const c: FakeCommit = { id: `vc_${++seq}`, files, on_behalf_of: null, message: null };
    vol.commits.push(c);
    return answer({ path, size: files.get(path)!.bytes.byteLength, version: c.id });
  }
  if (method === 'DELETE' && rest === 'files') {
    const path = url.searchParams.get('path')!;
    const files = new Map(headOf(vol).files);
    const under = [...files.keys()].filter((p) => p.startsWith(`${path}/`));
    if (files.has(path)) files.delete(path);
    else if (!under.length) return refuse(404, 'path_not_found');
    else if (url.searchParams.get('recursive') !== 'true') return refuse(409, 'directory_not_empty');
    else for (const p of under) files.delete(p);
    vol.commits.push({ id: `vc_${++seq}`, files, on_behalf_of: null, message: null });
    return new Response(null, { status: 204 });
  }
  if (method === 'POST' && rest === 'files/move') {
    const { src, dst } = JSON.parse(String(body)) as { src: string; dst: string };
    const files = new Map(headOf(vol).files);
    const moved = [...files].filter(([p]) => p === src || p.startsWith(`${src}/`));
    if (!moved.length) return refuse(404, 'path_not_found');
    if ([...files.keys()].some((p) => p === dst || p.startsWith(`${dst}/`))) return refuse(409, 'path_exists');
    for (const [p, f] of moved) {
      files.delete(p);
      files.set(`${dst}${p.slice(src.length)}`, f);
    }
    vol.commits.push({ id: `vc_${++seq}`, files, on_behalf_of: null, message: null });
    return answer({ src, dst });
  }
  if (method === 'POST' && rest === 'restore') {
    const { to } = JSON.parse(String(body)) as { to: string };
    const target = vol.commits.find((c) => c.id === to);
    if (!target) return refuse(404, 'commit_not_found');
    const c: FakeCommit = { id: `vc_${++seq}`, files: new Map(target.files), on_behalf_of: null, message: null };
    vol.commits.push(c);
    return answer({ id: c.id });
  }
  if (method === 'GET' && rest === 'files') {
    platinum.listings.push({ at, status: pending ? 409 : 200 });
    if (pending) return refuse(409, 'index_pending');
    const root = (url.searchParams.get('path') ?? '/').replace(/^\/+|\/+$/g, '');
    const under = [...version.files].filter(([path]) => !root || path.replace(/^\/+/, '').startsWith(`${root}/`));
    if (root && !under.length) return refuse(404, 'path_not_found');
    const fileEntry = (path: string, f: FakeFile) => ({ path, type: 'file', size: f.bytes.byteLength, mtime: 0, uid: 0, gid: 0, ...(platinum.listModes ? { mode: f.mode } : {}) });
    if (url.searchParams.get('recursive') !== 'false') return answer({ entries: under.map(([path, f]) => fileEntry(path, f)), next_cursor: null });
    const entries: Array<Record<string, unknown>> = [];
    const dirs = new Set<string>();
    for (const [path, f] of under) {
      const rel = path.replace(/^\/+/, '').slice(root ? root.length + 1 : 0);
      if (!rel.includes('/')) entries.push(fileEntry(path, f));
      else dirs.add(`/${root ? `${root}/` : ''}${rel.split('/')[0]}`);
    }
    for (const dir of dirs) entries.push({ path: dir, type: 'dir', size: 0, mtime: 0, uid: 0, gid: 0 });
    return answer({ entries, next_cursor: null });
  }
  return refuse(400, 'unhandled');
}

/** A registered sandbox: its mounts, a hot attach or detach, an exec. Any other sandbox: 404. */
function serveSandbox(method: string, url: URL, body: Uint8Array | string | undefined): Response {
  const [id, what, mountPath] = url.pathname.split('/').slice(3).map(decodeURIComponent); // after /v1/sandboxes
  const mounts = platinum.sandboxes.get(id!);
  if (!mounts) return refuse(404, 'sandbox_not_found');
  if (method === 'GET' && what === undefined) {
    const volume_mounts = [...mounts]
      .filter(([mount_path]) => !platinum.unlistedMounts.has(mount_path))
      .map(([mount_path, m]) => ({ mount_path, volume_name: m.volume, read_only: m.read_only, subdir: m.subdir }));
    return answer({ id, status: 'running', volume_mounts });
  }
  if (what === 'volumes' && mountPath) {
    if (method === 'POST') {
      const refusal = platinum.refusedAttaches.get(mountPath);
      if (refusal) return refuse(refusal.status, refusal.code);
      if (mounts.has(mountPath)) return refuse(409, 'path_exists');
      const plan = JSON.parse(String(body)) as { volume: string; read_only?: boolean; subdir?: string };
      mounts.set(mountPath, { volume: plan.volume, read_only: plan.read_only === true, subdir: plan.subdir ?? '/' });
      return answer({ mount_path: mountPath }, 201);
    }
    if (method === 'DELETE') return mounts.delete(mountPath) ? new Response(null, { status: 204 }) : refuse(404, 'mount_not_found');
  }
  if (method === 'POST' && what === 'exec') return answer({ result: { exit_code: 0, stdout: '', stderr: '' } });
  return refuse(400, 'unhandled');
}

/** A write to a volume that the code under test did not make (a person's edit): one commit, like a block volume. */
export function putFakeFile(volumeName: string, path: string, bytes: Uint8Array, mode = 0o644): void {
  const vol = platinum.volumes.get(volumeName)!;
  const files = new Map(headOf(vol).files);
  files.set(path, { bytes: new Uint8Array(bytes), mode });
  vol.commits.push({ id: `vc_${++seq}`, files, on_behalf_of: null, message: null });
}

const realFetch = globalThis.fetch;
const original = { PLATINUM_API_URL: config.PLATINUM_API_URL, PLATINUM_API_KEY: config.PLATINUM_API_KEY };

export function installFakePlatinum(): void {
  config.PLATINUM_API_URL = PT;
  config.PLATINUM_API_KEY = 'pt_synthetic_config_import';
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (url.origin !== PT) return realFetch(input, init);
    const method = (init?.method ?? 'GET').toUpperCase();
    platinum.requests.push(`${method} ${url.pathname}`);
    const body = init?.body as Uint8Array | string | undefined;
    if (!url.pathname.startsWith('/v1/sandboxes/')) return serve(method, url, body);
    if (platinum.onSandboxRequest) await platinum.onSandboxRequest(method, url.pathname);
    return serveSandbox(method, url, body);
  }) as typeof fetch;
}

export function removeFakePlatinum(): void {
  globalThis.fetch = realFetch;
  config.PLATINUM_API_URL = original.PLATINUM_API_URL;
  config.PLATINUM_API_KEY = original.PLATINUM_API_KEY;
}

// ─── workspaces ──────────────────────────────────────────────────────────────

export const fixtures: Fixture[] = [];

export async function cleanupFixtures(): Promise<void> {
  while (fixtures.length) await fixtures.pop()!.cleanup();
}

/** A project whose repository holds `files` on `main`. */
export async function workspace(label: string, files: Record<string, string | Buffer>, opts: { manifestPath?: string; metadata?: Record<string, unknown> } = {}) {
  const p = await seedProject(label, opts.metadata ? { metadata: opts.metadata } : {});
  const repo = await createPartialStoreFixture(files, { projectId: p.project_id });
  fixtures.push(repo);
  await db.update(projects).set({ repoUrl: repo.project.repoUrl, defaultBranch: 'main', manifestPath: opts.manifestPath ?? 'kortix.yaml' }).where(eq(projects.projectId, p.project_id));
  return { projectId: p.project_id as string, accountId: p.account_id as string, repo };
}

/** Run `commands` in the fixture's working copy, then commit and push: for symlinks and modes. Returns the new commit. */
export function pushRaw(repo: Fixture, commands: string[][]): string {
  const seed = join(repo.root, 'seed');
  const env = { ...process.env, GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@kortix.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@kortix.invalid' };
  for (const [cmd, ...args] of commands) execFileSync(cmd!, args, { cwd: seed, env });
  execFileSync('git', ['add', '-A'], { cwd: seed, env });
  execFileSync('git', ['commit', '--quiet', '-m', 'raw'], { cwd: seed, env });
  execFileSync('git', ['push', '--quiet', 'origin', 'HEAD:refs/heads/main'], { cwd: seed, env });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: seed }).toString().trim();
}

export const tipSha = (repo: Fixture) => execFileSync('git', ['rev-parse', 'refs/heads/main'], { cwd: repo.upstream }).toString().trim();

export const refusalOf = (promise: Promise<unknown>) =>
  promise.then(
    () => null,
    (err: unknown) => err as Error & { code?: string; status?: number; detail?: Record<string, unknown>; paths?: string[] },
  );
