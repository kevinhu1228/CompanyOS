/**
 * The config volume module against a fake Platinum (an in-memory block volume
 * store answering the volumes API) and an in-memory `config_volumes` row
 * store. No network, no key, no database, no real sleep: the table itself is
 * covered by src/__tests__/integration-config-volume-rows.test.ts.
 */
import { afterAll, afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';

// ─── fake Platinum ──────────────────────────────────────────────────────────

interface Commit {
  id: string;
  kind: string;
  files: Map<string, Uint8Array>;
  on_behalf_of: { kind: string; id: string; label: string } | null;
  message: string | null;
  created_at: string;
}
interface Volume { id: string; name: string; commits: Commit[] }
interface Upload {
  volume: Volume;
  files: Array<{ path: string; blocks: string[] }>;
  removes: string[];
  said: Pick<Commit, 'on_behalf_of' | 'message'>;
  done: boolean;
  /** What a repeated commit call answers once the upload ended (Platinum answers the first call's outcome). */
  answer?: { status: number; body: unknown };
}
type Plan = { files: Array<{ path: string; blocks: string[] }>; removes?: string[]; on_behalf_of?: Commit['on_behalf_of']; message?: string; base?: string; base_id?: string };

let volumes = new Map<string, Volume>();
let uploads = new Map<string, Upload>();
let blocks = new Map<string, Uint8Array>();
let seq = 0;
let requests: string[] = [];
let plans: Plan[] = [];
/** Answer a request before the fake handles it; `land` handles it first and answers the fault after. */
let faults: Array<{ match: RegExp; status: number; code: string; land?: boolean }> = [];
/** The outcome the next commit reports instead of `fast` (Platinum merges or queues behind another writer). */
let nextOutcome: 'queued' | 'merged' | null = null;
/** Runs after a commit landed, before its answer: another writer acting in between. */
let afterCommit: (() => void) | null = null;
/** Restore answers 200 with a body that is not JSON. */
let restorePlain = false;
/** Bytes equal to the head commit anyway and answer `fast`, as production Platinum does today. */
let equalBytesCommit = false;

const json = (body: unknown, status = 200) => Response.json(body, { status });
const refuse = (status: number, code: string) => json({ error: code, code }, status);
const headOf = (vol: Volume) => vol.commits.at(-1)!;
const commitId = () => `vc_${String(++seq).padStart(8, '0')}`;
const serialize = (c: Commit) => ({ id: c.id, kind: c.kind, author: { kind: 'api_key', id: 'key_test' }, on_behalf_of: c.on_behalf_of, message: c.message, created_at: c.created_at, on_head: true });

function find(ref: string): Volume | undefined {
  return volumes.get(ref) ?? [...volumes.values()].find((v) => v.id === ref);
}

function commit(vol: Volume, kind: string, files: Map<string, Uint8Array>, said: Pick<Commit, 'on_behalf_of' | 'message'>): Commit {
  const c: Commit = { id: commitId(), kind, files, ...said, created_at: new Date(Date.now() + seq).toISOString() };
  vol.commits.push(c);
  return c;
}

/** One commit call on a staged upload: Platinum's answer, as status and body. */
function commitUpload(vol: Volume, upload: Upload, body: string): { status: number; body: unknown } {
  const ok = (answer: unknown) => ({ status: 200, body: answer });
  const baseId = body ? (JSON.parse(body) as { base_id?: string }).base_id : undefined;
  if (baseId !== undefined && baseId !== headOf(vol).id) return { status: 409, body: { error: 'head_moved', code: 'head_moved' } };
  const files = new Map(headOf(vol).files);
  for (const path of upload.removes) files.delete(path);
  for (const f of upload.files) files.set(f.path, Buffer.concat(f.blocks.map((b) => blocks.get(b)!)));
  const unchanged = files.size === headOf(vol).files.size && [...files].every(([p, b]) => Buffer.compare(Buffer.from(b), Buffer.from(headOf(vol).files.get(p) ?? [])) === 0);
  if (unchanged && !equalBytesCommit) return ok({ commit_id: headOf(vol).id, outcome: 'noop', head_commit_id: headOf(vol).id });
  const outcome = nextOutcome;
  nextOutcome = null;
  if (outcome === 'queued') return ok({ commit_id: commitId(), outcome: 'queued' });
  const c = commit(vol, 'write', files, upload.said);
  if (outcome === 'merged') {
    const merge = commit(vol, 'merge', new Map([...files, ['/other.md', new Uint8Array([1])]]), { on_behalf_of: null, message: null });
    return ok({ commit_id: c.id, outcome: 'merged', head_commit_id: merge.id });
  }
  afterCommit?.();
  return ok({ commit_id: c.id, outcome: 'fast', head_commit_id: c.id });
}

function handle(method: string, url: URL, body: string): Response {
  const parts = url.pathname.split('/').slice(3).map(decodeURIComponent); // after /v1/volumes
  const vol = parts[0] ? find(parts[0]) : undefined;
  const rest = parts.slice(1).join('/');
  const at = url.searchParams.get('at');
  if (method === 'PUT' && parts.length === 1) {
    if (vol) return json({ id: vol.id, type: 'block', head_commit_id: headOf(vol).id });
    const created: Volume = { id: `vol_${parts[0]!.replace(/[^a-z0-9]/g, '').slice(-12)}${++seq}`, name: parts[0]!, commits: [] };
    expect(JSON.parse(body)).toEqual({ sync_mode: 'drive', type: 'block' });
    commit(created, 'create', new Map(), { on_behalf_of: null, message: null });
    volumes.set(created.name, created);
    return json({ id: created.id, type: 'block', head_commit_id: headOf(created).id }, 201);
  }
  if (!vol) return refuse(404, 'volume_not_found');
  // Platinum's refForRead: a ref this volume does not hold (also another volume's commit) is 404 commit_not_found.
  const version = (ref: string | null) => (ref ? vol.commits.find((c) => c.id === ref) : headOf(vol));
  if (method === 'GET' && parts.length === 1) return json({ id: vol.id, type: 'block', head_commit_id: headOf(vol).id });
  if (method === 'DELETE' && parts.length === 1) {
    volumes.delete(vol.name);
    return new Response(null, { status: 204 });
  }
  if (method === 'POST' && rest === 'files/upload') {
    const plan = JSON.parse(body) as Plan;
    plans.push(plan);
    expect(plan.base).toBeUndefined();
    // Platinum's P2.3 contract: base_id is checked against the head and echoed; removes are counted.
    if (plan.base_id !== undefined && plan.base_id !== headOf(vol).id) return refuse(409, 'head_moved');
    if ((plan.removes ?? []).some((p) => !headOf(vol).files.has(p))) return refuse(409, 'path_not_found');
    const id = `up_${++seq}`;
    uploads.set(id, { volume: vol, files: plan.files, removes: plan.removes ?? [], said: { on_behalf_of: plan.on_behalf_of ?? null, message: plan.message ?? null }, done: false });
    return json({
      upload_id: id,
      missing: [...new Set(plan.files.flatMap((f) => f.blocks))].filter((b) => !blocks.has(b)),
      ...(plan.base_id !== undefined ? { base_id: plan.base_id } : {}),
      removes: (plan.removes ?? []).length,
    });
  }
  const upload = parts[3] ? uploads.get(parts[3]) : undefined;
  if (method === 'PUT' && rest.startsWith('files/upload/') && rest.includes('/blocks/')) {
    if (!upload || upload.done) return refuse(404, 'not_found');
    blocks.set(parts[5]!, new Uint8Array(Buffer.from(body, 'latin1')));
    return new Response(null, { status: 204 });
  }
  if (method === 'DELETE' && rest.startsWith('files/upload/')) {
    uploads.delete(parts[3]!);
    return json({ upload_id: parts[3] });
  }
  if (method === 'POST' && rest.endsWith('/commit')) {
    if (!upload) return refuse(404, 'not_found');
    if (upload.done) return upload.answer ? json(upload.answer.body, upload.answer.status) : refuse(404, 'not_found');
    const answered = commitUpload(vol, upload, body);
    upload.done = true;
    upload.answer = answered;
    return json(answered.body, answered.status);
  }
  if (method === 'GET' && rest === 'files/content') {
    const c = version(at);
    if (!c) return refuse(404, 'commit_not_found');
    const bytes = c.files.get(url.searchParams.get('path')!);
    return bytes ? new Response(Buffer.from(bytes)) : refuse(404, 'path_not_found');
  }
  if (method === 'GET' && rest === 'files') {
    const c = version(at);
    if (!c) return refuse(404, 'commit_not_found');
    const root = url.searchParams.get('path')!;
    const under = root === '/' ? '/' : `${root}/`;
    const entries = [...c.files].filter(([p]) => p.startsWith(under)).map(([path, b]) => ({ path, type: 'file', size: b.byteLength, mtime: 0 }));
    return entries.length || root === '/' ? json({ entries, next_cursor: null }) : refuse(404, 'path_not_found');
  }
  if (method === 'GET' && rest === 'commits') {
    return json({ commits: [...vol.commits].reverse().slice(0, Number(url.searchParams.get('limit') ?? 100)).map(serialize) });
  }
  if (method === 'GET' && rest.startsWith('commits/')) {
    const c = version(parts[2]!);
    return c ? json(serialize(c)) : refuse(404, 'commit_not_found');
  }
  if (method === 'POST' && rest === 'restore') {
    const b = JSON.parse(body) as { to: string; on_behalf_of?: Commit['on_behalf_of']; message?: string };
    const to = version(b.to);
    if (!to) return refuse(404, 'commit_not_found');
    const c = commit(vol, 'restore', new Map(to.files), { on_behalf_of: b.on_behalf_of ?? null, message: b.message ?? null });
    if (restorePlain) return new Response('restored', { status: 200 });
    return json(serialize(c));
  }
  return refuse(400, 'unhandled');
}

const realPlatinum = await import('../../shared/platinum');
mock.module('../../shared/platinum', () => ({
  ...realPlatinum,
  isPlatinumConfigured: () => true,
  platinumRegionControlPlane: () => null,
  platinumFetch: async (path: string, init: RequestInit = {}) => {
    const method = (init.method ?? 'GET').toUpperCase();
    const url = new URL(path, 'https://platinum.invalid');
    requests.push(`${method} ${url.pathname}`);
    const body = init.body instanceof Uint8Array ? Buffer.from(init.body).toString('latin1') : typeof init.body === 'string' ? init.body : '';
    const fault = faults.find((f) => f.match.test(`${method} ${url.pathname}`));
    if (fault) {
      faults = faults.filter((f) => f !== fault);
      if (fault.land) handle(method, url, body);
      return refuse(fault.status, fault.code);
    }
    return handle(method, url, body);
  },
}));

// ─── in-memory config_volumes rows ───────────────────────────────────────────

type Row = { projectId: string; volumeId: string; headVersionId: string | null; region: string | null; createdAt: Date };
let rows = new Map<string, Row>();
let failHeadUpdates = 0;
/** The next insert throws this (a Postgres error carries its SQLSTATE in `code`). */
let insertError: Error | null = null;
mock.module('./rows', () => ({
  findConfigVolumeRow: async (projectId: string) => (rows.has(projectId) ? { ...rows.get(projectId)! } : null),
  insertConfigVolumeRow: async (row: Omit<Row, 'createdAt'>) => {
    await Promise.resolve();
    if (insertError) {
      const err = insertError;
      insertError = null;
      throw err;
    }
    if (rows.has(row.projectId)) return null;
    const created = { ...row, createdAt: new Date() };
    rows.set(row.projectId, created);
    return { ...created };
  },
  moveConfigVolumeHead: async (projectId: string, from: string | null, to: string) => {
    if (failHeadUpdates > 0) {
      failHeadUpdates--;
      throw new Error('connection terminated');
    }
    const row = rows.get(projectId);
    if (!row || row.headVersionId !== from) return false;
    row.headVersionId = to;
    return true;
  },
}));

// The project read of ensureConfigVolume: a project with no region flag.
const projectRead = { select: () => projectRead, from: () => projectRead, where: () => projectRead, limit: async () => [{ metadata: {} }] };
const realDb = await import('../../shared/db');
mock.module('../../shared/db', () => ({ ...realDb, db: projectRead }));

const sleep = spyOn(Bun, 'sleep').mockResolvedValue(undefined);
const cv = await import('./index');
const { RepoFileNotFoundError } = await import('../git/files');
const { ConfigVersionInvalidError } = await import('../config-source/types');

const PROJECT = '00000000-0000-4000-a000-0000000c0f01';
const person = { kind: 'person' as const, id: 'user-1', label: 'Example User' };
const agent = { kind: 'agent' as const, id: 'session-1', label: 'Example Agent' };
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const pgError = (code: string) => Object.assign(new Error(`postgres ${code}`), { code });
const count = (pattern: RegExp) => requests.filter((r) => pattern.test(r)).length;
const PLAN = /^POST .*\/files\/upload$/;
const COMMIT = /^POST .*\/commit$/;

beforeEach(() => {
  volumes = new Map();
  uploads = new Map();
  blocks = new Map();
  rows = new Map();
  requests = [];
  plans = [];
  faults = [];
  failHeadUpdates = 0;
  insertError = null;
  nextOutcome = null;
  afterCommit = null;
  restorePlain = false;
  equalBytesCommit = false;
  seq = 0;
});
afterEach(() => sleep.mockClear());
afterAll(() => sleep.mockRestore());

const volOf = () => volumes.get(cv.configVolumeName(PROJECT))!;
const fileAt = (at: string, path: string) => Buffer.from(volOf().commits.find((c) => c.id === at)!.files.get(path) ?? []).toString();
const save = (volume: Awaited<ReturnType<typeof cv.ensureConfigVolume>>, content: string, extra: { base?: string; message?: string } = {}) =>
  cv.saveConfigVersion(volume, { files: [{ path: 'kortix.yaml', content }], removes: [], author: person, message: extra.message ?? content, ...(extra.base !== undefined ? { base: extra.base } : {}) });

describe('config volume: first use', () => {
  test('get-or-create makes one block volume and one row, also when two requests race', async () => {
    const [a, b] = await Promise.all([cv.ensureConfigVolume(PROJECT), cv.ensureConfigVolume(PROJECT)]);
    expect(volumes.size).toBe(1);
    const vol = volOf();
    expect(vol.name).toBe('kc-0000000000004000a0000000000c0f01');
    expect(a.volume.name).toBe(vol.id);
    expect(b.volume.name).toBe(vol.id);
    expect(rows.get(PROJECT)).toMatchObject({ volumeId: vol.id, headVersionId: headOf(vol).id, region: null });
    const again = await cv.ensureConfigVolume(PROJECT);
    expect(again).toEqual({ projectId: PROJECT, volume: { name: vol.id, region: null, unfenced: true }, head: headOf(vol).id });
    // The third call read the row: no Platinum call.
    expect(count(/^PUT /)).toBe(2);
  });

  test('an insert error that is not 23503 rethrows and leaves the volume', async () => {
    insertError = new Error('connection terminated');
    await expect(cv.ensureConfigVolume(PROJECT)).rejects.toThrow('connection terminated');
    expect(count(/^DELETE /)).toBe(0);
    expect(volumes.size).toBe(1);
    // The next first use opens the same volume by name.
    expect((await cv.ensureConfigVolume(PROJECT)).volume.name).toBe(volOf().id);
  });

  test('a 23503 insert error (workspace gone) with an empty volume deletes it once', async () => {
    insertError = pgError('23503');
    await expect(cv.ensureConfigVolume(PROJECT)).rejects.toThrow('postgres 23503');
    expect(count(/^DELETE \/v1\/volumes\/[^/]+$/)).toBe(1);
    expect(volumes.size).toBe(0);
  });

  test('a 23503 insert error with a volume that holds a version leaves the volume', async () => {
    const volume = await cv.openConfigVolume(cv.configVolumeName(PROJECT));
    await save(volume, 'held');
    insertError = pgError('23503');
    await expect(cv.ensureConfigVolume(PROJECT)).rejects.toThrow('postgres 23503');
    expect(count(/^DELETE /)).toBe(0);
    expect(volumes.size).toBe(1);
  });
});

describe('config volume: reads', () => {
  test('readConfigHead answers the Postgres head with zero Platinum calls, even when Platinum moved', async () => {
    await cv.ensureConfigVolume(PROJECT);
    const recorded = rows.get(PROJECT)!.headVersionId;
    commit(volOf(), 'write', new Map([['/x', new Uint8Array([1])]]), { on_behalf_of: null, message: null });
    requests = [];
    expect(await cv.readConfigHead(PROJECT)).toBe(recorded);
    expect(await cv.readConfigHead('00000000-0000-4000-a000-0000000c0f99')).toBeNull();
    expect(requests).toEqual([]);
    expect(rows.get(PROJECT)!.headVersionId).toBe(recorded);
  });

  test('reads at an older version, lists versions newest first, and restores', async () => {
    const volume = await cv.ensureConfigVolume(PROJECT);
    const one = await save(volume, 'v: 1\n', { message: 'One' });
    const two = await cv.saveConfigVersion(volume, { files: [{ path: 'kortix.yaml', content: 'v: 2\n' }], removes: [], author: agent, message: 'Two' });
    if (one.status !== 'applied' || two.status !== 'applied') throw new Error('not applied');
    expect(await cv.readConfigFile(volume, 'kortix.yaml', { at: one.version.id })).toBe('v: 1\n');
    expect(await cv.readConfigFile(volume, 'kortix.yaml')).toBe('v: 2\n');

    const versions = await cv.listConfigVersions(volume);
    expect(versions.map((v) => [v.id, v.author?.label ?? null, v.message])).toEqual([
      [two.version.id, 'Example Agent', 'Two'],
      [one.version.id, 'Example User', 'One'],
      [versions[2]!.id, null, null],
    ]);

    const restored = await cv.restoreConfigVersion(volume, one.version.id, person, 'Back to one');
    expect(restored).toBe(headOf(volOf()).id);
    expect(rows.get(PROJECT)!.headVersionId).toBe(restored);
    expect(await cv.readConfigFile(volume, 'kortix.yaml')).toBe('v: 1\n');
    expect((await cv.listConfigVersions(volume, { limit: 1 }))[0]).toMatchObject({ id: restored, message: 'Back to one', author: { kind: 'person', id: 'user-1' } });
  });

  test('an unknown version throws ConfigVersionInvalidError; a missing file stays RepoFileNotFoundError, a missing folder []', async () => {
    const volume = await cv.ensureConfigVolume(PROJECT);
    const saved = await save(volume, 'x');
    if (saved.status !== 'applied') throw new Error('not applied');
    const other = await cv.openConfigVolume('kc-other-volume');
    const othersVersion = other.head!;
    for (const at of ['vc_invented', othersVersion]) {
      await expect(cv.readConfigFile(volume, 'kortix.yaml', { at })).rejects.toBeInstanceOf(ConfigVersionInvalidError);
      await expect(cv.readConfigTree(volume, { at })).rejects.toBeInstanceOf(ConfigVersionInvalidError);
    }
    await expect(cv.readConfigFile(volume, 'agents/missing.md', { at: saved.version.id })).rejects.toBeInstanceOf(RepoFileNotFoundError);
    expect(await cv.readConfigTree(volume, { at: saved.version.id, prefix: 'agents' })).toEqual([]);
    await expect(cv.restoreConfigVersion(volume, 'vc_invented', person, 'R')).rejects.toBeInstanceOf(ConfigVersionInvalidError);
  });

  test('tree reads take a folder prefix', async () => {
    const volume = await cv.ensureConfigVolume(PROJECT);
    await cv.saveConfigVersion(volume, { files: [{ path: 'kortix.yaml', content: 'name: one\n' }, { path: 'agents/a.md', content: '# A\n' }], removes: [], author: person, message: 'First' });
    expect(await cv.readConfigTree(volume)).toEqual([
      { path: 'agents/a.md', type: 'file', size: 4 },
      { path: 'kortix.yaml', type: 'file', size: 10 },
    ]);
    expect(await cv.readConfigTree(volume, { prefix: 'agents/' })).toEqual([{ path: 'agents/a.md', type: 'file', size: 4 }]);
    expect(await cv.readConfigTree(volume, { prefix: 'agent' })).toEqual([]);
  });

  test('a read Platinum answers 409 index_pending right after a commit is retried', async () => {
    const volume = await cv.ensureConfigVolume(PROJECT);
    await save(volume, 'x');
    faults = [
      { match: /GET .*\/files\/content$/, status: 409, code: 'index_pending' },
      { match: /GET .*\/files\/content$/, status: 409, code: 'index_pending' },
      { match: /GET .*\/files$/, status: 409, code: 'index_pending' },
    ];
    expect(await cv.readConfigFile(volume, 'kortix.yaml')).toBe('x');
    expect(await cv.readConfigTree(volume)).toEqual([{ path: 'kortix.yaml', type: 'file', size: 1 }]);
    expect(sleep.mock.calls.map((c) => c[0])).toEqual([250, 500, 250]);
  });
});

describe('config volume: a save is one commit', () => {
  test('a save is one version: Postgres moves, author and message ride on the commit, applied names this commit', async () => {
    const volume = await cv.ensureConfigVolume(PROJECT);
    const result = await save(volume, 'name: one\n', { message: 'First version' });
    const vol = volOf();
    expect(result).toMatchObject({ status: 'applied', version: { id: headOf(vol).id, author: person, message: 'First version' } });
    expect(rows.get(PROJECT)!.headVersionId).toBe(headOf(vol).id);
    expect(volume.head).toBe(headOf(vol).id);
    expect(vol.commits.length).toBe(2);
    expect(headOf(vol)).toMatchObject({ on_behalf_of: { kind: 'person', id: 'user-1', label: 'Example User' }, message: 'First version' });
    expect([count(PLAN), count(COMMIT)]).toEqual([1, 1]);
  });

  test('a save with removes is one commit: the plan names them, the version lacks them', async () => {
    const volume = await cv.ensureConfigVolume(PROJECT);
    await cv.saveConfigVersion(volume, { files: [{ path: 'a.md', content: 'a' }], removes: [], author: person, message: 'Add' });
    requests = [];
    const swapped = await cv.saveConfigVersion(volume, { files: [{ path: 'b.md', content: 'b' }], removes: ['a.md'], author: person, message: 'Swap' });
    expect(swapped.status).toBe('applied');
    expect([count(PLAN), count(COMMIT)]).toEqual([1, 1]);
    expect(plans.at(-1)!.removes).toEqual(['/a.md']);
    expect([...headOf(volOf()).files.keys()].sort()).toEqual(['/b.md']);
  });

  test('a bad path saves nothing', async () => {
    const volume = await cv.ensureConfigVolume(PROJECT);
    requests = [];
    await expect(cv.saveConfigVersion(volume, { files: [{ path: '../escape', content: 'x' }], removes: [], author: person, message: 'C' })).rejects.toThrow('Invalid config path');
    expect(requests).toEqual([]);
  });

  test('Postgres one version behind Platinum: the stale base answers head_moved and heals Postgres, the new base applies', async () => {
    const volume = await cv.ensureConfigVolume(PROJECT);
    const old = volume.head!;
    // A save that landed while its head record failed.
    const landed = commit(volOf(), 'write', new Map([['/kortix.yaml', new Uint8Array(Buffer.from('landed'))]]), { on_behalf_of: null, message: null });
    expect(rows.get(PROJECT)!.headVersionId).toBe(old);
    expect(await save(volume, 'mine', { base: old })).toEqual({ status: 'head_moved' });
    expect(rows.get(PROJECT)!.headVersionId).toBe(landed.id);
    expect(count(PLAN)).toBe(0);
    const applied = await save(volume, 'mine', { base: landed.id });
    expect(applied).toMatchObject({ status: 'applied', version: { id: headOf(volOf()).id } });
    expect(rows.get(PROJECT)!.headVersionId).toBe(headOf(volOf()).id);
  });

  test('a save that changes nothing answers applied with the head version as Platinum lists it', async () => {
    const volume = await cv.ensureConfigVolume(PROJECT);
    const first = await save(volume, 'same', { message: 'First' });
    if (first.status !== 'applied') throw new Error('not applied');
    const again = await cv.saveConfigVersion(volume, { files: [{ path: 'kortix.yaml', content: 'same' }], removes: [], author: agent, message: 'Again' });
    const listed = headOf(volOf());
    expect(listed.id).toBe(first.version.id);
    expect(again).toEqual({ status: 'applied', version: { id: listed.id, author: person, message: 'First', created_at: listed.created_at } });
    expect(rows.get(PROJECT)!.headVersionId).toBe(listed.id);
  });

  test('a save that changes nothing, answered fast with a new commit (production today), applies as a new version', async () => {
    const volume = await cv.ensureConfigVolume(PROJECT);
    const first = await save(volume, 'same', { message: 'First' });
    if (first.status !== 'applied') throw new Error('not applied');
    equalBytesCommit = true;
    requests = [];
    const again = await save(volume, 'same', { message: 'Again' });
    const head = headOf(volOf());
    expect(head.id).not.toBe(first.version.id);
    expect(again).toMatchObject({ status: 'applied', version: { id: head.id, author: person, message: 'Again' } });
    expect([count(PLAN), count(COMMIT)]).toEqual([1, 1]);
    expect(rows.get(PROJECT)!.headVersionId).toBe(head.id);
  });

  test('a queued commit throws 409 config_save_queued after one plan and one commit; Postgres keeps its head', async () => {
    const volume = await cv.ensureConfigVolume(PROJECT);
    const before = rows.get(PROJECT)!.headVersionId;
    nextOutcome = 'queued';
    await expect(save(volume, 'queued')).rejects.toMatchObject({ status: 409, code: 'config_save_queued' });
    expect([count(PLAN), count(COMMIT)]).toEqual([1, 1]);
    expect(rows.get(PROJECT)!.headVersionId).toBe(before);
    expect(sleep).not.toHaveBeenCalled();
  });

  test('a merged commit records the merge head; applied names this save\'s own commit', async () => {
    const volume = await cv.ensureConfigVolume(PROJECT);
    nextOutcome = 'merged';
    const result = await save(volume, 'mine');
    const vol = volOf();
    const mine = vol.commits.at(-2)!;
    expect(result).toMatchObject({ status: 'applied', version: { id: mine.id } });
    expect(rows.get(PROJECT)!.headVersionId).toBe(headOf(vol).id);
    expect(headOf(vol).id).not.toBe(mine.id);
  });

  test('a save with a base sends base_id on the plan and the commit; a merged answer to it throws config_save_merged', async () => {
    const volume = await cv.ensureConfigVolume(PROJECT);
    const base = volume.head!;
    nextOutcome = 'merged';
    const failure = await save(volume, 'mine', { base }).then(() => null, (err: unknown) => err as { code?: string });
    expect(failure?.code).toBe(cv.CONFIG_SAVE_MAY_HAVE_LANDED.merged);
    expect(plans.at(-1)!.base_id).toBe(base);
  });

  test('another writer recorded first ("not moved"): reconcile, and applied names this save\'s commit', async () => {
    const volume = await cv.ensureConfigVolume(PROJECT);
    let mine = '';
    afterCommit = () => {
      mine = headOf(volOf()).id;
      rows.get(PROJECT)!.headVersionId = 'vc_recorded_by_another_writer';
    };
    const result = await save(volume, 'mine');
    expect(result).toMatchObject({ status: 'applied', version: { id: mine } });
    expect(rows.get(PROJECT)!.headVersionId).toBe(mine);
  });

  test('a head update that throws once is tried again; one that throws twice makes the save throw', async () => {
    const volume = await cv.ensureConfigVolume(PROJECT);
    failHeadUpdates = 1;
    const once = await save(volume, 'one');
    expect(once).toMatchObject({ status: 'applied', version: { id: headOf(volOf()).id } });
    expect(rows.get(PROJECT)!.headVersionId).toBe(headOf(volOf()).id);

    const recorded = rows.get(PROJECT)!.headVersionId;
    failHeadUpdates = 2;
    await expect(save(volume, 'two')).rejects.toMatchObject({ code: 'config_head_not_recorded' });
    expect(rows.get(PROJECT)!.headVersionId).toBe(recorded);
    expect(fileAt(headOf(volOf()).id, '/kortix.yaml')).toBe('two');
  });

  // `storage_unavailable`, not Platinum's `unavailable`: the transport replays that one itself (a call Platinum never ran).
  test('a commit that landed while its answer was lost, then another write: the repeated commit call on the same upload answers this save\'s commit; no head read decides, no cancel, no second plan', async () => {
    const volume = await cv.ensureConfigVolume(PROJECT);
    let mine = '';
    afterCommit = () => {
      mine = headOf(volOf()).id;
      // Another writer lands on top, carrying this save's bytes: a head read would take its commit for this save's.
      commit(volOf(), 'write', new Map([...headOf(volOf()).files, ['/other.md', new Uint8Array([1])]]), { on_behalf_of: null, message: null });
    };
    faults = [{ match: COMMIT, status: 503, code: 'storage_unavailable', land: true }];
    const result = await save(volume, 'landed');
    expect(result).toMatchObject({ status: 'applied', version: { id: mine } });
    expect([count(PLAN), count(COMMIT)]).toEqual([1, 2]);
    expect(requests.some((r) => r.startsWith('DELETE '))).toBe(false);
    expect(fileAt(mine, '/kortix.yaml')).toBe('landed');
  });

  test('a commit that did not land and answered 503 is sent again on the same upload; three 503s throw config_save_unknown', async () => {
    const volume = await cv.ensureConfigVolume(PROJECT);
    faults = [{ match: COMMIT, status: 503, code: 'storage_unavailable' }];
    const result = await save(volume, 'second try');
    expect([count(PLAN), count(COMMIT)]).toEqual([1, 2]);
    expect(requests.some((r) => r.startsWith('DELETE '))).toBe(false);
    expect(volOf().commits.length).toBe(2);
    expect(result).toMatchObject({ status: 'applied', version: { id: headOf(volOf()).id } });
    expect(sleep.mock.calls.map((c) => c[0])).toEqual([500]);

    requests = [];
    sleep.mockClear();
    faults = [0, 1, 2].map(() => ({ match: COMMIT, status: 503, code: 'storage_unavailable' }));
    await expect(save(volume, 'third', { base: headOf(volOf()).id })).rejects.toMatchObject({ status: 503, code: cv.CONFIG_SAVE_MAY_HAVE_LANDED.unknown });
    expect([count(PLAN), count(COMMIT)]).toEqual([1, 3]);
    // 0.5 s before the second call, 1 s before the third.
    expect(sleep.mock.calls.map((c) => c[0])).toEqual([500, 1000]);
    expect(volOf().commits.length).toBe(2);
  });

  test('a plan Platinum answers 404 commit_not_found for its base_id throws ConfigVersionInvalidError naming the base', async () => {
    const volume = await cv.ensureConfigVolume(PROJECT);
    const base = volume.head!;
    faults = [{ match: PLAN, status: 404, code: 'commit_not_found' }];
    const failure = await save(volume, 'x', { base }).then(() => null, (err: unknown) => err);
    expect(failure).toBeInstanceOf(ConfigVersionInvalidError);
    expect((failure as InstanceType<typeof ConfigVersionInvalidError>).version).toBe(base);
    expect(count(COMMIT)).toBe(0);
  });

  test('a failed block upload cancels the upload and stores nothing', async () => {
    const volume = await cv.ensureConfigVolume(PROJECT);
    faults = [{ match: /PUT .*\/blocks\//, status: 400, code: 'bad_request' }];
    await expect(save(volume, 'a')).rejects.toThrow();
    expect(requests.some((r) => /^DELETE .*\/files\/upload\/up_\d+$/.test(r))).toBe(true);
    expect(volOf().commits.length).toBe(1);
    expect(blocks.has(sha('a'))).toBe(false);
  });

  test('a plan Platinum refuses with 400 is sent once more with label = id and no message', async () => {
    const volume = await cv.ensureConfigVolume(PROJECT);
    faults = [{ match: PLAN, status: 400, code: 'bad_request' }];
    const result = await save(volume, 'x', { message: 'Edit' });
    expect(result.status).toBe('applied');
    expect(count(PLAN)).toBe(2);
    expect(plans.map((p) => [p.on_behalf_of, p.message])).toEqual([[{ kind: 'person', id: 'user-1', label: 'user-1' }, undefined]]);
    expect(headOf(volOf())).toMatchObject({ on_behalf_of: { kind: 'person', id: 'user-1', label: 'user-1' }, message: null });

    requests = [];
    faults = [
      { match: PLAN, status: 400, code: 'bad_request' },
      { match: PLAN, status: 400, code: 'bad_request' },
    ];
    await expect(save(volume, 'y')).rejects.toMatchObject({ status: 400 });
    expect(count(PLAN)).toBe(2);
  });
});

describe('config volume: bytes and restore', () => {
  test('bytes that are not UTF-8 round-trip unchanged, also across blocks', async () => {
    const volume = await cv.ensureConfigVolume(PROJECT);
    const small = new Uint8Array([0xff, 0xfe, 0x00, 0x80, 0xc3, 0x28, 0xed, 0xa0, 0x80]);
    const large = new Uint8Array(1024 * 1024 + 4097).map((_, i) => (i * 131 + 7) & 0xff);
    const result = await cv.saveConfigVersionBytes(volume, { files: [{ path: 'skills/s/icon.bin', bytes: small }, { path: 'skills/s/big.bin', bytes: large }], author: person, message: 'Binary' });
    expect(result.status).toBe('applied');
    expect(Buffer.compare(Buffer.from(await cv.readConfigFileBytes(volume, 'skills/s/icon.bin')), Buffer.from(small))).toBe(0);
    expect(Buffer.compare(Buffer.from(await cv.readConfigFileBytes(volume, 'skills/s/big.bin')), Buffer.from(large))).toBe(0);
    expect(plans[0]!.files.find((f) => f.path === '/skills/s/big.bin')!.blocks.length).toBe(2);
    // Text reads decode the same bytes.
    await cv.saveConfigVersion(volume, { files: [{ path: 'kortix.yaml', content: 'naïve ✓\n' }], removes: [], author: person, message: 'Text' });
    expect(await cv.readConfigFile(volume, 'kortix.yaml')).toBe('naïve ✓\n');
  });

  test('a text file that starts with a byte order mark reads and saves back as text byte for byte', async () => {
    const volume = await cv.ensureConfigVolume(PROJECT);
    const bom = new Uint8Array([0xef, 0xbb, 0xbf, 0x61]);
    await cv.saveConfigVersionBytes(volume, { files: [{ path: 'notes.md', bytes: bom }], author: person, message: 'BOM' });
    const text = await cv.readConfigFile(volume, 'notes.md');
    await cv.saveConfigVersion(volume, { files: [{ path: 'notes.md', content: text }], removes: [], author: person, message: 'Back' });
    expect([...(await cv.readConfigFileBytes(volume, 'notes.md'))]).toEqual([...bom]);
  });

  test('a restore Platinum answers with a body that is not JSON records Platinum\'s head', async () => {
    const volume = await cv.ensureConfigVolume(PROJECT);
    const one = await save(volume, 'one');
    await save(volume, 'two');
    if (one.status !== 'applied') throw new Error('not applied');
    restorePlain = true;
    const restored = await cv.restoreConfigVersion(volume, one.version.id, person, 'Back');
    expect(restored).toBe(headOf(volOf()).id);
    expect(rows.get(PROJECT)!.headVersionId).toBe(restored);
    expect(await cv.readConfigFile(volume, 'kortix.yaml')).toBe('one');
  });
});
