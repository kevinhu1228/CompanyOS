/**
 * Shared fixtures of the config import tests (Config Volume Plan P3.2): a
 * fake Platinum at `fetch` (block volumes, one commit per upload, modes kept),
 * and workspaces backed by a local partial-store git repository.
 *
 * Knobs of the fake (`platinum.reset()` sets each back): `listModes` false
 * lists files without `mode` (an older host); `pendingAfterCommit` reads
 * answer `409 index_pending` right after each commit; `extraOnCommit` adds a
 * file to each commit (a store that holds more than the upload sent);
 * `legacy` answers a plan as a Platinum that predates the P2.3 contract: no
 * `base_id` echo (and no base check), no `removes` count.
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
export interface FakePlan {
  files: Array<{ path: string; size: number; blocks: string[]; mode?: number }>;
  on_behalf_of?: unknown;
  message?: string;
  /** The commit the save must land on (Platinum's P2.3 contract): echoed, and checked against the head. */
  base_id?: string;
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
  /** A Platinum that predates the P2.3 contract: the plan answer has no `base_id` echo (no base check) and no `removes` count. */
  legacy: { noBaseEcho: false, noRemovesCount: false },
  reset() {
    this.requests = [];
    this.plans = [];
    this.tamper = null;
    this.listModes = true;
    this.pendingAfterCommit = 0;
    this.pending = 0;
    this.extraOnCommit = null;
    this.listings = [];
    this.legacy = { noBaseEcho: false, noRemovesCount: false };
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
    const legacy = platinum.legacy;
    if (!legacy.noBaseEcho && plan.base_id !== undefined && plan.base_id !== headOf(vol).id) return refuse(409, 'head_moved');
    const id = `up_${++seq}`;
    uploads.set(id, { vol, plan: legacy.noBaseEcho ? { ...plan, base_id: undefined } : plan });
    return answer({
      upload_id: id,
      missing: [...new Set(plan.files.flatMap((f) => f.blocks))].filter((b) => !blocks.has(b)),
      ...(plan.base_id !== undefined && !legacy.noBaseEcho ? { base_id: plan.base_id } : {}),
      ...(legacy.noRemovesCount ? {} : { removes: 0 }),
    });
  }
  if (method === 'DELETE' && /^files\/upload\/[^/]+$/.test(rest)) {
    uploads.delete(parts[3]!);
    return answer({ upload_id: parts[3], cancelled: true });
  }
  if (method === 'PUT' && /^files\/upload\/[^/]+\/blocks\//.test(rest)) {
    blocks.set(parts[5]!, new Uint8Array(body as Uint8Array));
    return new Response(null, { status: 204 });
  }
  if (method === 'POST' && /^files\/upload\/[^/]+\/commit$/.test(rest)) {
    const upload = uploads.get(parts[3]!);
    if (!upload) return refuse(404, 'not_found');
    uploads.delete(parts[3]!);
    const { base_id } = (body ? JSON.parse(String(body)) : {}) as { base_id?: string };
    if (base_id !== undefined && base_id !== headOf(vol).id) return refuse(409, 'head_moved');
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
  if (method === 'GET' && rest === 'files') {
    platinum.listings.push({ at, status: pending ? 409 : 200 });
    if (pending) return refuse(409, 'index_pending');
    const entries = [...version.files].map(([path, f]) => ({ path, type: 'file', size: f.bytes.byteLength, mtime: 0, uid: 0, gid: 0, ...(platinum.listModes ? { mode: f.mode } : {}) }));
    return answer({ entries, next_cursor: null });
  }
  return refuse(400, 'unhandled');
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
    return serve(method, url, init?.body as Uint8Array | string | undefined);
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
