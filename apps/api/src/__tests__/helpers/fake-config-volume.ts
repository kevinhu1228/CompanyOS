/**
 * A fake Platinum for the config volume's read routes, served at `fetch`:
 * files per version (`GET …/files/content?path&at`), listings
 * (`GET …/files?path&recursive&at`) and the version list (`GET …/commits`,
 * `GET …/commits/:id`). For database integration tests of the
 * compiled config cache: no network, no key, no real sleep.
 *
 * Answers as Platinum does: `404 volume_not_found`, `404 commit_not_found`,
 * `404 path_not_found` (a missing file, a path under a file such as
 * `kortix.yaml/x`, or a listing of a missing folder), `409 not_a_file` (a read
 * of a folder), `409 not_a_directory` (a listing of a file), `400 bad_request`
 * (its path rule: a NUL byte, a path over 4,096 bytes, a name over 255 bytes).
 * A route or method this fake does not serve answers `501 fake_route_missing`,
 * never a 400: the reader takes a 400 as Platinum's path rule ("no such path"),
 * and a test could pass for that wrong reason.
 * `inject` answers a matching call instead (a fault), at any version or at
 * the one it names; `gate` holds every call, or each call it matches, until
 * the test releases it.
 *
 * A request's `signal` acts as on fetch: a request whose signal aborted is
 * never sent (no call is recorded), and a held call fails when its signal
 * aborts, with the signal's reason. A gate made with `ignoreAbort` holds its
 * calls past an abort: a read that ignores its signal.
 *
 * A listing names every file, in every version, with one modification time
 * ({@link LISTED_MTIME}): as two saves inside one time tick, or a writer that
 * sets the time itself, so a listed time never tells a change. A path in
 * `unsized` is listed with no size.
 *
 * Writes (the block upload of a config save, Platinum's P2.3 contract): `GET
 * /v1/volumes/:id` answers the head (the newest version); `POST …/files/upload`
 * plans files, `removes` and `base_id`; `PUT …/blocks/:sha` stages a block;
 * `POST …/upload/:id/commit` lands a new version on the head; `DELETE
 * …/upload/:id` cancels. The plan answers `409 head_moved` when `base_id` is
 * not the head (nothing staged) and `409 path_not_found` for a remove the head
 * does not hold; it echoes `base_id` and counts `removes`. The commit answers
 * `409 head_moved` (nothing changes, the upload is released) when its
 * `base_id` is no longer the head. `legacy` turns the echo or the count off:
 * a Platinum that predates them. `beforeCommit` runs before a commit lands:
 * another writer acting in between.
 *
 * A commit call repeated on an upload that ended answers what the first call
 * answered: the commit it landed, or `409 head_moved` (Platinum's P2.3
 * contract); an upload it never saw answers `404 upload_not_found`.
 * `failCommit` answers the next commit call with a fault, after landing it
 * or not (an answer lost on the way back). A plan's `mode` is kept: a
 * listing at the new version names it (`modesAt`), a file written without
 * one is 0o644 when its old copy had a mode, and the other files keep
 * theirs. `noopWhenUnchanged` answers `noop` (no new version) for a commit
 * that changes no byte. `GET …/diff?to=` answers the paths a version changed
 * against the version before it.
 *
 * Production shapes: `dropAttribution` makes the version answers name no
 * `on_behalf_of` and no message (production Platinum stores neither yet);
 * `listsNoMode` makes listings name no mode (a host whose gateway sends none)
 * while `GET …/files/stat` still names it, as `0o100000 | bits` (0o644 when
 * the version names none). `mergePending` answers every plan that names
 * `base_id` with `409 head_moved` and `merge_pending: true` (Platinum #4027:
 * a merge job is about to move the head). `holdCommitAnswer` lands the next
 * commit and holds its answer until the test releases it: a save that landed
 * and has not run its after-save steps yet.
 *
 * Served over HTTP (`fake-platinum-server.ts`, the local flow profile): with
 * `opensByName`, `PUT /v1/volumes/kc-<…>` opens a config volume by name and
 * creates it on first use, with one empty creation version (no parent), as
 * `ensureConfigVolume` asks Platinum. `respond` answers one request, or null
 * for a call that is not about a config volume it holds.
 */
import { config } from '../../config';

const PT = 'https://api.platinum.test';

/** The modification time a listing names for every file. */
export const LISTED_MTIME = Date.UTC(2026, 0, 1);

export interface FakePlatinum {
  /** Volume id → version id → path (no leading `/`) → content. */
  volumes: Map<string, Map<string, Map<string, string | Uint8Array>>>;
  /** Every call, as `<route> <path>` (`content /kortix.yaml`, `list /`). */
  calls: string[];
  /** Every call with the version it named (`at`), in call order. */
  reads: Array<{ route: string; path: string; at: string | null }>;
  /** Path (no leading `/`) → permission bits the listing names; a path not here is listed with no mode. */
  modes: Map<string, number>;
  /** Version id → path → permission bits a listing at that version names (on any volume), before `modes`. */
  modesAt: Map<string, Map<string, number>>;
  /** Paths (no leading `/`) a listing names with no size. */
  unsized: Set<string>;
  /** Version id → the `on_behalf_of` its version answer names (on any volume); a version not here names none. Platinum types `kind` as any string. */
  onBehalfOf: Map<string, { kind: string; id: string; label: string }>;
  /** Every write call, in order: `plan`, `commit`, `cancel`, with the upload and what it named. */
  writes: Array<{ op: 'plan' | 'commit' | 'cancel'; upload: string; base_id?: string; removes?: string[]; files?: string[]; outcome?: string }>;
  /** Version id → the message its version answer names (on any volume). */
  messages: Map<string, string>;
  /** A Platinum that predates the P2.3 contract: no `base_id` echo, no `removes` count. */
  legacy: { noBaseEcho: boolean; noRemovesCount: boolean };
  /** Runs before a commit lands (after its base check passes the plan): another writer acting in between. */
  beforeCommit: ((volumeId: string) => void) | null;
  /** Land a version on `volumeId`'s head as another writer would: the head's files with `files` written and `removes` gone, `modes` set. Answers its id. */
  land(volumeId: string, files: Record<string, string>, removes?: string[], modes?: Record<string, number>): string;
  /** Answer the next commit call with `status` and `code`; `land: true` lands it first (the answer is lost), then runs `after`. */
  failCommit(status: number, code: string, opts?: { land?: boolean; after?: (volumeId: string) => void }): void;
  /** True: a commit that changes no byte answers `noop` with the head, and no version is made. */
  noopWhenUnchanged: boolean;
  /** True: version answers name no `on_behalf_of` and no message, as production Platinum. */
  dropAttribution: boolean;
  /** True: listings name no mode; the stat route still does. */
  listsNoMode: boolean;
  /** True: a plan that names `base_id` answers `409 head_moved` with `merge_pending: true`. */
  mergePending: boolean;
  /** Land the next successful commit, then hold its answer until `release()`; `landed` resolves with its version id. */
  holdCommitAnswer(): { landed: Promise<string>; release: () => void };
  /** When true, every call takes one macrotask, so calls made at once overlap. */
  slow: boolean;
  /** True: `PUT /v1/volumes/kc-<…>` opens a config volume by name, created with one empty version on first use. */
  opensByName: boolean;
  /** One request as Platinum answers it; null when it is not about a volume this fake holds (or opens by name). */
  respond(request: Request): Promise<Response | null>;
  /** The most calls in flight at once since `resetInFlight()`. */
  readonly maxInFlight: number;
  resetInFlight(): void;
  /** Answer the first call that matches (and names version `at`, when given), `times` times, with `status` and `code`. */
  inject(match: RegExp, status: number, code: string, times?: number, opts?: { at?: string }): void;
  /** Drop every injected fault. */
  clearFaults(): void;
  /**
   * Hold every call, or each call `match` matches (`<route> <path>`), until
   * `release()`; `pending()` counts the held ones. `ignoreAbort`: a held call
   * stays held when its signal aborts.
   */
  gate(match?: RegExp, opts?: { ignoreAbort?: boolean }): { pending: () => number; release: () => void };
  install(): void;
  uninstall(): void;
}

/**
 * Platinum's version routes over `ids` (oldest first): `GET …/commits?limit&before`
 * lists newest first, older than `before`; `GET …/commits/:id` answers one.
 * Version `i` was made at minute `i` of 2026-01-01; it names no author and no
 * message, as production Platinum, unless `onBehalfOf` names one for it.
 */
function commitsAnswer(
  ids: string[],
  id: string | undefined,
  query: URLSearchParams,
  onBehalfOf: FakePlatinum['onBehalfOf'],
  messages: FakePlatinum['messages'],
  dropAttribution = false,
): Response {
  const commit = (i: number) => ({
    id: ids[i]!,
    kind: 'commit',
    author: { kind: 'system', id: null },
    on_behalf_of: dropAttribution ? null : (onBehalfOf.get(ids[i]!) ?? null),
    message: dropAttribution ? null : (messages.get(ids[i]!) ?? null),
    created_at: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
    parent_id: i > 0 ? ids[i - 1]! : null,
  });
  if (id !== undefined) {
    const i = ids.indexOf(id);
    return i < 0 ? Response.json({ error: 'commit_not_found', code: 'commit_not_found' }, { status: 404 }) : Response.json(commit(i));
  }
  const before = query.get('before');
  const end = before ? ids.indexOf(before) : ids.length;
  const limit = Number(query.get('limit') ?? 100);
  const listed = ids.slice(0, Math.max(end, 0)).map((_, i) => commit(i)).reverse().slice(0, limit);
  return Response.json({ commits: listed });
}

export function fakePlatinum(): FakePlatinum {
  const volumes = new Map<string, Map<string, Map<string, string | Uint8Array>>>();
  const calls: string[] = [];
  const reads: Array<{ route: string; path: string; at: string | null }> = [];
  const modes = new Map<string, number>();
  const modesAt = new Map<string, Map<string, number>>();
  const unsized = new Set<string>();
  const onBehalfOf: FakePlatinum['onBehalfOf'] = new Map();
  const messages: FakePlatinum['messages'] = new Map();
  const writes: FakePlatinum['writes'] = [];
  const legacy = { noBaseEcho: false, noRemovesCount: false };
  const hooks: { beforeCommit: FakePlatinum['beforeCommit'] } = { beforeCommit: null };
  const blocks = new Map<string, Uint8Array>();
  const uploads = new Map<
    string,
    {
      volumeId: string;
      files: Array<{ path: string; blocks: string[]; mode?: number }>;
      removes: string[];
      said: { on_behalf_of?: { kind: string; id: string; label: string }; message?: string };
    }
  >();
  /** Upload id → the answer a repeated commit call gets (the upload ended). */
  const ended = new Map<string, () => Response>();
  const commitFaults: Array<{ status: number; code: string; land: boolean; after?: (volumeId: string) => void }> = [];
  const knobs = { noopWhenUnchanged: false, dropAttribution: false, listsNoMode: false, mergePending: false, opensByName: false };
  /** Volume name → the id `opensByName` gave it. */
  const named = new Map<string, string>();
  let createdSeq = 0;
  let commitHold: { landed: (id: string) => void; released: Promise<void> } | null = null;
  let versionSeq = 0;
  let uploadSeq = 0;
  /** A new version id in Platinum's form, after every id a test seeds (`vc_000…n`). */
  const newVersionId = () => `vc_9${String(++versionSeq).padStart(25, '0')}`;
  const headOf = (versions: Map<string, Map<string, string | Uint8Array>>) => [...versions.keys()].at(-1)!;
  const sameBytes = (a: string | Uint8Array | undefined, b: string | Uint8Array | undefined) =>
    a !== undefined && b !== undefined && Buffer.compare(Buffer.from(a as Uint8Array), Buffer.from(b as Uint8Array)) === 0;
  function landOn(volumeId: string, files: Map<string, string | Uint8Array>, removes: string[], modes: Map<string, number | undefined> = new Map()): string {
    const versions = volumes.get(volumeId)!;
    const head = headOf(versions);
    const next = new Map(versions.get(head)!);
    for (const path of removes) next.delete(path);
    for (const [path, body] of files) next.set(path, body);
    const id = newVersionId();
    versions.set(id, next);
    // Modes: the head's carry over; a written file takes the plan's, or Platinum's 0o644 when its old copy named one.
    const before = modesAt.get(head);
    const after = new Map([...(before ?? [])].filter(([path]) => next.has(path)));
    for (const path of files.keys()) {
      const mode = modes.get(path);
      if (mode !== undefined) after.set(path, mode);
      else if (after.has(path)) after.set(path, 0o644);
    }
    if (after.size) modesAt.set(id, after);
    return id;
  }
  let inFlight = 0;
  let maxInFlight = 0;
  const state = { slow: false };
  let faults: Array<{ match: RegExp; status: number; code: string; times: number; at?: string }> = [];
  let held: { match: RegExp | null; queue: Array<() => void>; ignoreAbort: boolean } | null = null;
  const realFetch = globalThis.fetch;
  const original = { PLATINUM_API_URL: config.PLATINUM_API_URL, PLATINUM_API_KEY: config.PLATINUM_API_KEY };
  const refuse = (status: number, code: string) => Response.json({ error: code, code }, { status });
  const size = (body: string | Uint8Array) => (typeof body === 'string' ? Buffer.byteLength(body) : body.byteLength);
  /** What fetch rejects with when the request's signal aborted. */
  const abortReason = (signal: AbortSignal): unknown => signal.reason ?? new DOMException('This operation was aborted', 'AbortError');

  /** Waits in `queue` until the gate releases it; fails as fetch does when `signal` aborts first. */
  function hold(queue: Array<() => void>, signal: AbortSignal | undefined): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const stop = () => {
        const at = queue.indexOf(go);
        if (at >= 0) queue.splice(at, 1);
        reject(abortReason(signal!));
      };
      const go = () => {
        signal?.removeEventListener('abort', stop);
        resolve();
      };
      queue.push(go);
      signal?.addEventListener('abort', stop, { once: true });
    });
  }

  async function handle(url: URL, method: string, signal: AbortSignal | undefined, body: unknown): Promise<Response> {
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      if (state.slow) await new Promise((resolve) => setTimeout(resolve, 0));
      return await answer(url, method, signal, body);
    } finally {
      inFlight--;
    }
  }

  /** The block upload of a config save; null for any other call. */
  function upload(volumeId: string, rest: string[], method: string, body: unknown): Response | Promise<Response> | null {
    const versions = volumes.get(volumeId);
    if (!versions) return null;
    const route = rest.join('/');
    const head = headOf(versions);
    const json = (raw: unknown) => JSON.parse(typeof raw === 'string' ? raw : '{}') as Record<string, unknown>;
    if (method === 'GET' && rest.length === 0) return Response.json({ id: volumeId, type: 'block', head_commit_id: head });
    if (method === 'POST' && route === 'files/upload') {
      const plan = json(body) as { files: Array<{ path: string; blocks: string[] }>; removes?: string[]; base_id?: string; on_behalf_of?: { kind: string; id: string; label: string }; message?: string };
      const id = `up_${++uploadSeq}`;
      const removes = (plan.removes ?? []).map((p) => p.replace(/^\//, ''));
      writes.push({ op: 'plan', upload: id, ...(plan.base_id ? { base_id: plan.base_id } : {}), removes, files: plan.files.map((f) => f.path.replace(/^\//, '')) });
      if (knobs.mergePending && plan.base_id !== undefined) return Response.json({ error: 'head_moved', code: 'head_moved', merge_pending: true }, { status: 409 });
      if (!legacy.noBaseEcho && plan.base_id !== undefined && plan.base_id !== head) return refuse(409, 'head_moved');
      if (!legacy.noRemovesCount && removes.some((p) => !versions.get(head)!.has(p))) return refuse(409, 'path_not_found');
      uploads.set(id, { volumeId, files: plan.files, removes: legacy.noRemovesCount ? [] : removes, said: { on_behalf_of: plan.on_behalf_of, message: plan.message } });
      const missing = [...new Set(plan.files.flatMap((f) => f.blocks))].filter((b) => !blocks.has(b));
      return Response.json({
        upload_id: id,
        missing,
        ...(legacy.noBaseEcho || plan.base_id === undefined ? {} : { base_id: plan.base_id }),
        ...(legacy.noRemovesCount ? {} : { removes: removes.length }),
      });
    }
    const id = rest[2] ?? '';
    if (method === 'PUT' && rest[0] === 'files' && rest[1] === 'upload' && rest[3] === 'blocks') {
      if (!uploads.has(id)) return refuse(404, 'upload_not_found');
      blocks.set(rest[4]!, new Uint8Array(body as Uint8Array));
      return new Response(null, { status: 204 });
    }
    if (method === 'DELETE' && rest[0] === 'files' && rest[1] === 'upload' && rest.length === 3) {
      writes.push({ op: 'cancel', upload: id });
      uploads.delete(id);
      return Response.json({ upload_id: id });
    }
    if (method === 'POST' && rest[0] === 'files' && rest[1] === 'upload' && rest[3] === 'commit') {
      const staged = uploads.get(id);
      const { base_id } = json(body) as { base_id?: string };
      if (!staged) {
        const repeat = ended.get(id);
        writes.push({ op: 'commit', upload: id, ...(base_id ? { base_id } : {}), outcome: repeat ? 'repeat' : 'not_found' });
        return repeat ? repeat() : refuse(404, 'upload_not_found');
      }
      const fault = commitFaults.shift();
      hooks.beforeCommit?.(volumeId);
      if (fault && !fault.land) {
        // Lost before it reached the commit: the upload stays staged.
        writes.push({ op: 'commit', upload: id, ...(base_id ? { base_id } : {}), outcome: `fault_${fault.status}` });
        return refuse(fault.status, fault.code);
      }
      uploads.delete(id);
      if (!legacy.noBaseEcho && base_id !== undefined && base_id !== headOf(versions)) {
        writes.push({ op: 'commit', upload: id, base_id, outcome: 'head_moved' });
        ended.set(id, () => refuse(409, 'head_moved'));
        return refuse(409, 'head_moved');
      }
      const files = new Map(staged.files.map((f) => [f.path.replace(/^\//, ''), new Uint8Array(Buffer.concat(f.blocks.map((b) => blocks.get(b)!)))]));
      const head = headOf(versions);
      const atHead = versions.get(head)!;
      if (knobs.noopWhenUnchanged && staged.removes.length === 0 && [...files].every(([path, bytes]) => sameBytes(atHead.get(path), bytes))) {
        writes.push({ op: 'commit', upload: id, ...(base_id ? { base_id } : {}), outcome: 'noop' });
        const answer = { commit_id: head, outcome: 'noop', head_commit_id: head };
        ended.set(id, () => Response.json(answer));
        return Response.json(answer);
      }
      const landed = landOn(volumeId, files, staged.removes, new Map(staged.files.map((f) => [f.path.replace(/^\//, ''), f.mode])));
      if (staged.said.on_behalf_of) onBehalfOf.set(landed, staged.said.on_behalf_of);
      if (staged.said.message) messages.set(landed, staged.said.message);
      writes.push({ op: 'commit', upload: id, ...(base_id ? { base_id } : {}), outcome: 'fast' });
      const answer = { commit_id: landed, outcome: 'fast', head_commit_id: landed };
      ended.set(id, () => Response.json(answer));
      if (fault) {
        fault.after?.(volumeId);
        return refuse(fault.status, fault.code);
      }
      if (commitHold) {
        const hold = commitHold;
        commitHold = null;
        hold.landed(landed);
        return hold.released.then(() => Response.json(answer));
      }
      return Response.json(answer);
    }
    return null;
  }

  /** `GET …/diff?to=<id>`: the paths `to` changed against the version before it (Platinum's diff, one page). */
  function diff(volumeId: string, query: URLSearchParams): Response {
    const versions = volumes.get(volumeId)!;
    const ids = [...versions.keys()];
    const to = query.get('to') ?? '';
    const at = ids.indexOf(to);
    if (at < 0) return refuse(404, 'commit_not_found');
    if (at === 0) return refuse(400, 'bad_request');
    const older = versions.get(ids[at - 1]!)!;
    const newer = versions.get(to)!;
    const modeOf = (id: string, path: string) => modesAt.get(id)?.get(path) ?? modes.get(path);
    const changes = [...new Set([...older.keys(), ...newer.keys()])]
      .sort()
      .filter((path) => !sameBytes(older.get(path), newer.get(path)) || modeOf(ids[at - 1]!, path) !== modeOf(to, path))
      .map((path) => ({ status: !older.has(path) ? 'added' : !newer.has(path) ? 'deleted' : 'modified', path: `/${path}`, old_path: null, type: 'file', before: null, after: null }));
    return Response.json({ from_commit_id: ids[at - 1], to_commit_id: to, changes, next_cursor: null });
  }

  /** `PUT /v1/volumes/<name>`: the volume of that name, created with one empty version (its creation commit) on first use. */
  function openByName(name: string): Response {
    let id = named.get(name);
    if (!id) {
      id = `vol_cfg${++createdSeq}`;
      named.set(name, id);
      volumes.set(id, new Map([[`vc_8${String(createdSeq).padStart(25, '0')}`, new Map()]]));
    }
    const versions = volumes.get(id)!;
    return Response.json({ id, type: 'block', head_commit_id: headOf(versions), logical_bytes: 0, file_count: 0, last_commit_at: null });
  }

  async function answer(url: URL, method: string, signal: AbortSignal | undefined, body: unknown): Promise<Response> {
    const [, , , volumeId, ...rest] = url.pathname.split('/').map(decodeURIComponent); // /v1/volumes/<id>/…
    const joined = rest.join('/');
    const route = joined === 'files/content' ? 'content' : joined === 'files' ? 'list' : joined === 'files/stat' ? 'stat' : 'other';
    const path = url.searchParams.get('path') ?? '/';
    const call = `${route} ${path}`;
    calls.push(call);
    reads.push({ route, path, at: url.searchParams.get('at') });
    if (held && (!held.match || held.match.test(call))) await hold(held.queue, held.ignoreAbort ? undefined : signal);
    const fault = faults.find((f) => f.times > 0 && f.match.test(call) && (f.at === undefined || f.at === url.searchParams.get('at')));
    if (fault) {
      fault.times--;
      return refuse(fault.status, fault.code);
    }
    if (knobs.opensByName && method === 'PUT' && rest.length === 0 && volumeId?.startsWith('kc-')) return openByName(volumeId);
    const versions = volumes.get(volumeId ?? '');
    if (!versions) return refuse(404, 'volume_not_found');
    const written = upload(volumeId!, rest, method, body);
    if (written) return await written;
    if (rest[0] === 'commits' && method === 'GET') return commitsAnswer([...versions.keys()], rest[1], url.searchParams, onBehalfOf, messages, knobs.dropAttribution);
    if (rest[0] === 'diff' && rest.length === 1 && method === 'GET') return diff(volumeId!, url.searchParams);
    const at = url.searchParams.get('at') ?? '';
    const files = versions.get(at);
    if (!files) return refuse(404, 'commit_not_found');
    if (method !== 'GET') return refuse(501, 'fake_route_missing');
    if (path.includes('\0') || Buffer.byteLength(path) > 4096 || path.split('/').some((name) => Buffer.byteLength(name) > 255)) return refuse(400, 'bad_request');
    if (route === 'stat') {
      const name = path.replace(/^\//, '');
      const body = files.get(name);
      if (body === undefined) return refuse(404, 'path_not_found');
      const bits = modesAt.get(at)?.get(name) ?? modes.get(name) ?? 0o644;
      return Response.json({ path: `/${name}`, type: 'file', size: size(body), mtime: LISTED_MTIME, mode: 0o100000 | bits, uid: 0, gid: 0, symlink_target: null, version: null, commit_id: at });
    }
    if (route === 'content') {
      const name = path.replace(/^\//, '');
      const body = files.get(name);
      if (body !== undefined) return new Response(body as BodyInit);
      // Platinum looks the whole path up in the version's file index: a folder is an entry that is not a file; any other path is no entry.
      return [...files.keys()].some((p) => p.startsWith(`${name}/`)) ? refuse(409, 'not_a_file') : refuse(404, 'path_not_found');
    }
    if (route === 'list') {
      const folder = path.replace(/^\/+|\/+$/g, '');
      if (files.has(folder)) return refuse(409, 'not_a_directory');
      const under = folder ? `${folder}/` : '';
      const recursive = url.searchParams.get('recursive') === 'true';
      const inside = [...files].filter(([p]) => p.startsWith(under));
      if (folder && inside.length === 0) return refuse(404, 'path_not_found');
      const entries = inside
        .filter(([p]) => recursive || !p.slice(under.length).includes('/'))
        .map(([p, body]) => {
          const mode = knobs.listsNoMode ? undefined : (modesAt.get(at)?.get(p) ?? modes.get(p));
          return { path: `/${p}`, type: 'file', ...(unsized.has(p) ? {} : { size: size(body) }), mtime: LISTED_MTIME, ...(mode !== undefined ? { mode } : {}) };
        });
      return Response.json({ entries, next_cursor: null });
    }
    return refuse(501, 'fake_route_missing');
  }

  return {
    volumes,
    calls,
    reads,
    modes,
    modesAt,
    unsized,
    onBehalfOf,
    messages,
    writes,
    legacy,
    get beforeCommit() {
      return hooks.beforeCommit;
    },
    set beforeCommit(hook) {
      hooks.beforeCommit = hook;
    },
    land(volumeId, files, removes = [], modes = {}) {
      return landOn(volumeId, new Map(Object.entries(files)), removes, new Map(Object.entries(modes)));
    },
    failCommit(status, code, opts = {}) {
      commitFaults.push({ status, code, land: opts.land === true, ...(opts.after ? { after: opts.after } : {}) });
    },
    get noopWhenUnchanged() {
      return knobs.noopWhenUnchanged;
    },
    set noopWhenUnchanged(value: boolean) {
      knobs.noopWhenUnchanged = value;
    },
    get dropAttribution() {
      return knobs.dropAttribution;
    },
    set dropAttribution(value: boolean) {
      knobs.dropAttribution = value;
    },
    get listsNoMode() {
      return knobs.listsNoMode;
    },
    set listsNoMode(value: boolean) {
      knobs.listsNoMode = value;
    },
    get mergePending() {
      return knobs.mergePending;
    },
    set mergePending(value: boolean) {
      knobs.mergePending = value;
    },
    holdCommitAnswer() {
      let landed!: (id: string) => void;
      let release!: () => void;
      const landedP = new Promise<string>((resolve) => (landed = resolve));
      const released = new Promise<void>((resolve) => (release = resolve));
      commitHold = { landed, released };
      return { landed: landedP, release };
    },
    get slow() {
      return state.slow;
    },
    get opensByName() {
      return knobs.opensByName;
    },
    set opensByName(value: boolean) {
      knobs.opensByName = value;
    },
    async respond(request) {
      const url = new URL(request.url);
      const [, v1, segment, volumeId = '', ...rest] = url.pathname.split('/').map(decodeURIComponent);
      if (v1 !== 'v1' || segment !== 'volumes') return null;
      const method = request.method.toUpperCase();
      const opens = knobs.opensByName && method === 'PUT' && rest.length === 0 && volumeId.startsWith('kc-');
      if (!opens && !volumes.has(volumeId)) return null;
      const isBlock = method === 'PUT' && rest[0] === 'files' && rest[1] === 'upload' && rest[3] === 'blocks';
      const body = method === 'GET' || method === 'HEAD' ? undefined : isBlock ? new Uint8Array(await request.arrayBuffer()) : await request.text();
      return handle(url, method, undefined, body);
    },
    set slow(value: boolean) {
      state.slow = value;
    },
    get maxInFlight() {
      return maxInFlight;
    },
    resetInFlight() {
      maxInFlight = inFlight;
    },
    inject(match, status, code, times = 1, opts = {}) {
      faults.push({ match, status, code, times, ...(opts.at !== undefined ? { at: opts.at } : {}) });
    },
    clearFaults() {
      faults = [];
    },
    gate(match, opts) {
      const gate = { match: match ?? null, queue: [] as Array<() => void>, ignoreAbort: opts?.ignoreAbort === true };
      held = gate;
      return {
        pending: () => gate.queue.length,
        release: () => {
          if (held === gate) held = null;
          for (const go of gate.queue.splice(0)) go();
        },
      };
    },
    install() {
      config.PLATINUM_API_URL = PT;
      config.PLATINUM_API_KEY = 'pt_synthetic_config_compiled';
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
        if (url.origin !== PT) return realFetch(input, init);
        // As fetch: a request whose signal aborted is never sent.
        if (init?.signal?.aborted) throw abortReason(init.signal);
        return handle(url, (init?.method ?? 'GET').toUpperCase(), init?.signal ?? undefined, init?.body);
      }) as typeof fetch;
    },
    uninstall() {
      globalThis.fetch = realFetch;
      config.PLATINUM_API_URL = original.PLATINUM_API_URL;
      config.PLATINUM_API_KEY = original.PLATINUM_API_KEY;
      faults = [];
      hooks.beforeCommit = null;
      legacy.noBaseEcho = false;
      legacy.noRemovesCount = false;
      commitFaults.length = 0;
      knobs.noopWhenUnchanged = false;
      knobs.dropAttribution = false;
      knobs.listsNoMode = false;
      knobs.mergePending = false;
      knobs.opensByName = false;
      commitHold = null;
    },
  };
}

/**
 * A synthetic workspace whose config volume holds `versions` (version id →
 * path → content) in `fake`; its head is the last version.
 */
export async function workspaceWithVolume(
  fake: FakePlatinum,
  label: string,
  versions: Record<string, Record<string, string | Uint8Array>>,
) {
  const { seedProject } = await import('./integration-fixtures');
  const { insertConfigVolumeRow } = await import('../../projects/config-volume/rows');
  const { findConfigVolume } = await import('../../projects/config-volume');
  const p = await seedProject(label);
  const volumeId = `vol_${label.replace(/[^a-z0-9]/g, '')}`;
  fake.volumes.set(volumeId, new Map(Object.entries(versions).map(([id, files]) => [id, new Map(Object.entries(files))])));
  await insertConfigVolumeRow({ projectId: p.project_id, volumeId, headVersionId: Object.keys(versions).at(-1) ?? null, region: null });
  const cv = (await findConfigVolume(p.project_id))!;
  return { projectId: p.project_id, cv };
}
