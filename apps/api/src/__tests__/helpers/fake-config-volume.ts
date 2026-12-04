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
 * `inject` answers a matching call instead (a fault); `gate` holds every call,
 * or each call it matches, until the test releases it.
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
  /** When true, every call takes one macrotask, so calls made at once overlap. */
  slow: boolean;
  /** The most calls in flight at once since `resetInFlight()`. */
  readonly maxInFlight: number;
  resetInFlight(): void;
  /** Answer the first call that matches, `times` times, with `status` and `code`. */
  inject(match: RegExp, status: number, code: string, times?: number): void;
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
): Response {
  const commit = (i: number) => ({
    id: ids[i]!,
    kind: 'commit',
    author: { kind: 'system', id: null },
    on_behalf_of: onBehalfOf.get(ids[i]!) ?? null,
    message: null,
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
  let inFlight = 0;
  let maxInFlight = 0;
  const state = { slow: false };
  let faults: Array<{ match: RegExp; status: number; code: string; times: number }> = [];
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

  async function handle(url: URL, method: string, signal: AbortSignal | undefined): Promise<Response> {
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      if (state.slow) await new Promise((resolve) => setTimeout(resolve, 0));
      return await answer(url, method, signal);
    } finally {
      inFlight--;
    }
  }

  async function answer(url: URL, method: string, signal: AbortSignal | undefined): Promise<Response> {
    const [, , , volumeId, ...rest] = url.pathname.split('/').map(decodeURIComponent); // /v1/volumes/<id>/…
    const route = rest.join('/') === 'files/content' ? 'content' : rest.join('/') === 'files' ? 'list' : 'other';
    const path = url.searchParams.get('path') ?? '/';
    const call = `${route} ${path}`;
    calls.push(call);
    reads.push({ route, path, at: url.searchParams.get('at') });
    if (held && (!held.match || held.match.test(call))) await hold(held.queue, held.ignoreAbort ? undefined : signal);
    const fault = faults.find((f) => f.times > 0 && f.match.test(call));
    if (fault) {
      fault.times--;
      return refuse(fault.status, fault.code);
    }
    const versions = volumes.get(volumeId ?? '');
    if (!versions) return refuse(404, 'volume_not_found');
    if (rest[0] === 'commits' && method === 'GET') return commitsAnswer([...versions.keys()], rest[1], url.searchParams, onBehalfOf);
    const at = url.searchParams.get('at') ?? '';
    const files = versions.get(at);
    if (!files) return refuse(404, 'commit_not_found');
    if (method !== 'GET') return refuse(400, 'unhandled');
    if (path.includes('\0') || Buffer.byteLength(path) > 4096 || path.split('/').some((name) => Buffer.byteLength(name) > 255)) return refuse(400, 'bad_request');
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
          const mode = modesAt.get(at)?.get(p) ?? modes.get(p);
          return { path: `/${p}`, type: 'file', ...(unsized.has(p) ? {} : { size: size(body) }), mtime: LISTED_MTIME, ...(mode !== undefined ? { mode } : {}) };
        });
      return Response.json({ entries, next_cursor: null });
    }
    return refuse(400, 'unhandled');
  }

  return {
    volumes,
    calls,
    reads,
    modes,
    modesAt,
    unsized,
    onBehalfOf,
    get slow() {
      return state.slow;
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
    inject(match, status, code, times = 1) {
      faults.push({ match, status, code, times });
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
        return handle(url, (init?.method ?? 'GET').toUpperCase(), init?.signal ?? undefined);
      }) as typeof fetch;
    },
    uninstall() {
      globalThis.fetch = realFetch;
      config.PLATINUM_API_URL = original.PLATINUM_API_URL;
      config.PLATINUM_API_KEY = original.PLATINUM_API_KEY;
      faults = [];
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
