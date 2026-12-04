// The storage behind a drive: one Platinum volume in drive sync mode. Every
// call here speaks the Platinum volumes API; nothing above this file does.

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { drives } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { config } from '../config';
import { logger } from '../lib/logger';
import { db } from '../shared/db';
import { isPlatinumConfigured, platinumFetch, platinumRegionControlPlane } from '../shared/platinum';
import { logWindowDecision } from '../shared/log-window';
import { ttlMemo } from '../shared/ttl-memo';
import { DEFAULT_SANDBOX_MOUNT_LIMIT } from './access';
import { parseVolumeWriteCommit, type VolumeWriteCommit } from './volume-commit';

export { parseVolumeWriteCommit, type VolumeWriteCommit } from './volume-commit';

/** The statuses a storage failure answers with. */
export type DriveStorageStatus = 400 | 403 | 404 | 409 | 413 | 422 | 429 | 503;

/**
 * The numbers of a limit refusal, as every refusal of a limit carries them
 * (Platinum's shape, drives/limits.ts the same): which limit, its value, what
 * is used and what the request asked for. A number nobody knows is left out.
 */
export interface DriveLimitDetail {
  limit: string;
  max?: number;
  used?: number;
  requested?: number;
  /** The folder a folder-mount refusal is about. */
  path?: string;
}

/** A storage failure the drive routes turn into a response. `message` is user-facing. */
export class DriveStorageError extends Error {
  constructor(
    readonly status: DriveStorageStatus,
    message: string,
    readonly code?: string,
    /** A limit refusal's numbers, sent in the response body beside `code`. */
    readonly detail?: DriveLimitDetail,
    /** For a 429: seconds before the same request may be sent again (`Retry-After`). */
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = 'DriveStorageError';
  }
}

/**
 * Platinum's `409 head_moved`: the volume head is not the write's `base_id`,
 * and nothing changed. `mergePending`: Platinum's body says a merge job is
 * about to move the head (`merge_pending: true`, Platinum #4027).
 */
export class DriveHeadMovedError extends DriveStorageError {
  constructor(readonly mergePending: boolean) {
    super(409, mergePending ? 'The volume head is about to move: a merge is pending' : 'The volume head moved', 'head_moved');
    this.name = 'DriveHeadMovedError';
  }
}

/**
 * The status a route that predates the limit refusals answers (artifacts,
 * memory): the statuses it always had. A limit refusal reads as it did before
 * them: storage full 409, too large 413, busy 503.
 */
export function legacyDriveStatus(err: DriveStorageError): 400 | 404 | 409 | 413 | 503 {
  switch (err.status) {
    case 403:
      return 409;
    case 422:
      return 413;
    case 429:
      return 503;
    default:
      return err.status;
  }
}

const GIB = 1024 ** 3;

/** `10 GB`, `512 MB`, `3.4 KB`: binary units, one decimal under 10. Server messages only; the apps format their own. */
export function formatBytes(bytes: number): string {
  const units = ['bytes', 'KB', 'MB', 'GB', 'TB'];
  let value = Math.max(0, bytes);
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  if (unit === 0) return `${Math.round(value)} bytes`;
  const shown = value < 10 ? Math.round(value * 10) / 10 : Math.round(value);
  return `${shown} ${units[unit]}`;
}

/** Platinum's refusal body: `{error, code, limit?, max?, used?, requested?, path?, bytes?, max_bytes?}`. */
interface PlatinumRefusal {
  error?: string;
  code?: string;
  /** On `409 head_moved`: a merge job is about to move the head. */
  merge_pending?: unknown;
  limit?: string;
  max?: number;
  used?: number;
  requested?: number;
  path?: string;
  bytes?: number;
  max_bytes?: number;
  scope?: string;
}

const finite = (n: unknown): number | undefined => (typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : undefined);

/** The refusal's numbers, only those Platinum sent. */
function limitDetail(limit: string, body: PlatinumRefusal, fallback: { max?: number; used?: number } = {}): DriveLimitDetail {
  const max = finite(body.max) ?? finite(body.max_bytes) ?? fallback.max;
  const used = finite(body.used) ?? finite(body.bytes) ?? fallback.used;
  const requested = finite(body.requested);
  return {
    limit,
    ...(max !== undefined ? { max } : {}),
    ...(used !== undefined ? { used } : {}),
    ...(requested !== undefined ? { requested } : {}),
    ...(typeof body.path === 'string' && body.path ? { path: body.path } : {}),
  };
}

/** Platinum's 413 file_too_large / payload_too_large. */
function fileTooLarge(body: PlatinumRefusal): DriveStorageError {
  const detail = limitDetail('file_bytes', body);
  const size = detail.requested !== undefined ? `This file is ${formatBytes(detail.requested)}. ` : '';
  const max = detail.max !== undefined ? `at most ${formatBytes(detail.max)}` : 'smaller';
  return new DriveStorageError(413, `${size}A file must be ${max}.`.trim(), body.code ?? 'file_too_large', detail);
}

/**
 * Platinum's 422 sub_path_too_large. At a mount it names a folder too large
 * to mount; at a write (Platinum #2422) a write that would take a folder that
 * sessions mount past the folder-mount cap.
 */
export function folderTooLarge(body: PlatinumRefusal, atWrite: boolean): DriveStorageError {
  const detail = limitDetail('sub_path_bytes', body, { max: 10 * GIB });
  const folder = detail.path ? `The folder ${detail.path}` : 'This folder';
  const cap = formatBytes(detail.max ?? 10 * GIB);
  const holds = detail.used === undefined
    ? ''
    : `It holds ${formatBytes(detail.used)}${atWrite && detail.requested !== undefined ? `, and this adds ${formatBytes(detail.requested)}` : ''}.`;
  const message = atWrite
    ? [`${folder} is mounted in sessions, and a folder a session mounts can hold at most ${cap}.`, holds, 'Put the file in another folder, or move large files out of this one.']
    : [`${folder} is too large to mount in a session: a folder a session mounts can hold at most ${cap}.`, holds];
  return new DriveStorageError(422, message.filter(Boolean).join(' '), 'sub_path_too_large', detail);
}

/** Platinum's 403 quota_exceeded, by the limit it names. */
function quotaExceeded(body: PlatinumRefusal, path: string): DriveStorageError {
  const limit = body.limit ?? 'bytes';
  if ((limit === 'bytes' || limit === 'stored_bytes') && body.scope !== 'org') {
    // The project's volume is full (its size, or what it stores with history).
    const detail = limitDetail('volume_bytes', body);
    const numbers = detail.max !== undefined && detail.used !== undefined ? `: ${formatBytes(detail.used)} of ${formatBytes(detail.max)} used` : '';
    return new DriveStorageError(
      403,
      `This project's Files are full${numbers}. Delete files you no longer need, then try again.`,
      'storage_limit_exceeded',
      detail,
    );
  }
  if (limit === 'volumes') {
    return new DriveStorageError(403, 'Kortix file storage cannot add more drives right now. Try again later.', 'quota_exceeded', limitDetail('volumes', body));
  }
  // The org-wide figure: Kortix's own storage is full, not this customer's.
  logger.error(`[drives] Platinum refused a write for the org-wide storage limit (${limit}): ${path}`, { body });
  return new DriveStorageError(403, 'Kortix file storage is at capacity right now. Try again later.', 'quota_exceeded', limitDetail(limit, body));
}

/** Seconds from a `Retry-After` header, clamped to 1-30; 1 when absent or a date. */
export function retryAfterSeconds(header: string | null): number {
  const n = Number(header);
  return Number.isFinite(n) && n > 0 ? Math.min(30, Math.ceil(n)) : 1;
}

export function driveStorageAvailable(): boolean {
  return isPlatinumConfigured();
}

const FILE_TIMEOUT_MS = 5 * 60_000;
/** Resends of a write Platinum refused for 429 before running anything: its
 *  bytes-in-flight cap (transfer_limit_exceeded) and the org's per-second
 *  write budget (rate_limited). */
const RESENDS = 3;

export const FILE_CHANGED_MESSAGE = 'This file changed since you opened it. Reload it to see the latest version, then save again.';

export const DRIVE_MOVING_MESSAGE = 'These files are moving to another region. Try again in a minute.';

/**
 * A drive's volume as every storage call addresses it. Platinum volumes
 * belong to the control plane that created them: the global origin answers
 * `409 volume_in_other_region` for a volume of another region, for reads and
 * opens alike. So every call goes to the volume's own region.
 */
export interface DriveVolume {
  name: string;
  /** The Platinum region it lives in; null = the home region (PLATINUM_API_URL). */
  region: string | null;
  /** A region move is copying it (drives/region-move.ts): every write is refused. */
  moving?: boolean;
  /**
   * An operator's volume outside a drive row's life: a move's target, the
   * purge, the deletion queue. Its writes skip the write fence.
   */
  unfenced?: true;
}

/**
 * The write fence, checked when a write is sent, not when the caller read the
 * drive row: a write that read the row before a region move fenced it, or
 * before the move pointed the row at its new volume, is refused here instead
 * of landing in the volume the move copies from. Only a row that still names
 * this volume, with no move running, may write it. One indexed read per write.
 */
export async function assertDriveWritable(volume: DriveVolume): Promise<void> {
  if (volume.unfenced) return;
  if (!volume.moving) {
    const [row] = await db
      .select({ move: drives.platinumVolumeMove })
      .from(drives)
      .where(eq(drives.platinumVolumeName, volume.name))
      .limit(1);
    if (row && !(row.move && !row.move.finished_at)) return;
  }
  throw new DriveStorageError(503, DRIVE_MOVING_MESSAGE, 'drive_moving');
}

/** The control plane that owns the volume: its region's own, or the global origin for home. */
function volumeOrigin(volume: DriveVolume): string | undefined {
  if (!volume.region) return undefined;
  const origin = platinumRegionControlPlane(volume.region);
  if (!origin) {
    logger.warn(`[drives] no Platinum control plane is known for region ${volume.region}`);
    throw new DriveStorageError(503, 'Drive storage is not available', 'drive_storage_unavailable');
  }
  return origin;
}

/**
 * The log-throttle bucket of one call: the path with every id-sized segment
 * collapsed (volume, sandbox, upload and commit ids, cursors) and the query
 * dropped, so a Platinum outage logs one line per route shape per window
 * instead of one per volume. The printed line keeps the real path.
 */
function callLogKey(method: string, path: string): string {
  const [route] = path.split('?');
  return `${method} ${route.split('/').map((s) => (s.length >= 16 ? ':id' : s)).join('/')}`;
}

/** The path segments whose next segment is an id: a volume, sandbox, upload, block or commit, or a mount path. */
const ID_PARENTS = new Set(['volumes', 'sandboxes', 'upload', 'blocks', 'commits']);

/**
 * The route of one Platinum call for a log line that names no id: the method
 * and the path with the query dropped and each id as `:id`
 * (`GET /v1/volumes/:id/files/content`). `/v1/volumes/limits` names no id.
 */
function platinumRoute(method: string, path: string): string {
  const segments = (path.split('?')[0] ?? '').split('/');
  const route = segments.map((segment, i) => (i > 0 && ID_PARENTS.has(segments[i - 1]!) && segment !== 'limits' ? ':id' : segment));
  return `${method} ${route.join('/')}`;
}

/**
 * The call failed before Platinum answered: the network, a timeout or an
 * abort. That is an outage. Bun's fetch throws a network failure as a
 * `TypeError` WITH a system code (`ECONNREFUSED`, `ENOTFOUND`, `ECONNRESET`).
 * Anything else thrown here is a bug in this process (a `TypeError` with no
 * code, an invalid URL): no outage.
 */
function isTransportFailure(err: unknown, signal: AbortSignal | null | undefined): boolean {
  if (signal?.aborted) return true;
  const { name, code } = (err ?? {}) as { name?: unknown; code?: unknown };
  if (name === 'TimeoutError' || name === 'AbortError') return true;
  return typeof code === 'string' && !code.startsWith('ERR_INVALID');
}

/**
 * A Platinum refusal that is neither an outage nor the caller's mistake: 401
 * (the API key), 403 without `quota_exceeded`, 500 (a Platinum bug). Logged at
 * error level with the status, Platinum's error code and the route, one line
 * per route and status per window (the rest count toward the next line's
 * `suppressed`). The caller gets the 503 it got before.
 */
function logPlatinumRefusal(method: string, path: string, status: number, code: string | undefined): void {
  const route = platinumRoute(method, path);
  const { log, suppressed } = logWindowDecision(`refusal ${status} ${route}`, Date.now());
  if (log) logger.error('[drives] Platinum refused a call', { status, code: code ?? null, route, suppressed });
}

/**
 * One Platinum call. `volume` names the drive volume the call is about (its
 * region's control plane gets it); null is a call about a sandbox or the
 * account, which shared/platinum.ts routes by sandbox id.
 */
async function call(volume: DriveVolume | null, path: string, init: RequestInit = {}, allowRangeRefusal = false): Promise<Response> {
  if (!driveStorageAvailable()) throw new DriveStorageError(503, 'Drive storage is not available', 'drive_storage_unavailable');
  const method = (init.method ?? 'GET').toUpperCase();
  // An upload's blocks change nothing until its commit, which is checked.
  if (volume && method !== 'GET' && !/\/files\/upload\/[^/]+\/blocks\//.test(path)) await assertDriveWritable(volume);
  const origin = volume ? volumeOrigin(volume) : undefined;
  // A stream body (a shared upload's file, streamed from its staged blocks) is
  // spent by its first send, and a second send throws a TypeError with no
  // code. Such a call is never sent again: it answers as its first 503 or 429,
  // which its caller may retry.
  const resendable = !(init.body instanceof ReadableStream);
  let res: Response;
  try {
    res = await platinumFetch(path, init, origin);
    // Reads are safe to replay while storage recovers. A write replays only on
    // Platinum's own `unavailable` contract: the control plane refused a call
    // it never ran and says to send it again ("database connection reset,
    // retry" — the prod write that surfaced as one typed 503 during the
    // 2026-11-10 outage). Any other write 503 may have committed; it never
    // replays (KRTX-3607, 2026-10-28).
    for (const delay of [2_000, 3_000]) {
      if (res.status !== 503 || !resendable || init.signal?.aborted) break;
      if (method !== 'GET') {
        const head = await res.clone().json().catch(() => ({}) as { code?: string });
        if (head.code !== 'unavailable') break;
      }
      await res.body?.cancel();
      await Bun.sleep(delay);
      init.signal?.throwIfAborted();
      res = await platinumFetch(path, init, origin);
    }
    // A write or exec Platinum refused with 429 never ran: the bytes-in-flight
    // cap (#2422) and the org's per-second write budget both answer before the
    // work starts, so the request is sent again after Retry-After, up to 3
    // times (at most 5 s apart). Without the resend one saturated sweep leaves
    // every session's notes old until the next pass (KRTX-4020).
    for (let attempt = 0; attempt < RESENDS; attempt++) {
      if (res.status !== 429 || !resendable || init.signal?.aborted) break;
      const wait = Math.min(5, retryAfterSeconds(res.headers.get('retry-after'))) * 1_000;
      const head = await res.clone().json().catch(() => ({}) as { code?: string });
      const code = (head as { code?: string }).code;
      if (code !== 'transfer_limit_exceeded' && code !== 'rate_limited') break;
      await res.body?.cancel();
      await Bun.sleep(wait);
      init.signal?.throwIfAborted();
      res = await platinumFetch(path, init, origin);
    }
  } catch (err) {
    // A failed mutation may still have landed (a timeout past the server's
    // own commit): bust the listings conservatively. A failed GET cannot
    // have changed anything.
    if (volume && method !== 'GET') bustVolumeListCache(volume.name);
    // A bug in this process is no outage: it propagates (a 500 that error tracking sees).
    if (!isTransportFailure(err, init.signal)) throw err;
    // A Platinum outage fails every call at its budget; one warn line per call
    // put ~800 lines across dozens of route shapes into the 2026-11-10 log in
    // four hours (KRTX-4672). Throttle the line like the global error handler
    // throttles dead-credential refusals: the first failure of a route shape
    // per window logs, the rest count toward its next line's `suppressed`.
    const { log, suppressed } = logWindowDecision(callLogKey(init.method ?? 'GET', path), Date.now());
    if (log) logger.warn(`[drives] ${init.method ?? 'GET'} ${path} failed:`, { error: err instanceof Error ? err.message : String(err), suppressed });
    throw new DriveStorageError(503, 'Drive storage is unavailable, try again shortly', 'drive_storage_unavailable');
  }
  // A mutation may have changed the folder tree (even a refusal can have
  // landed past a network error): no cached listing of this volume may
  // outlive it. Every write through the volumes API funnels here.
  if (volume && method !== 'GET') bustVolumeListCache(volume.name);
  if (res.ok || (allowRangeRefusal && res.status === 416)) return res;
  const text = await res.text().catch(() => '');
  let refusal: PlatinumRefusal = {};
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === 'object') refusal = parsed as PlatinumRefusal;
  } catch {
    refusal = {};
  }
  const code = typeof refusal.code === 'string' ? refusal.code : undefined;
  switch (res.status) {
    case 400:
      throw new DriveStorageError(400, 'Invalid path', code);
    case 404:
      throw new DriveStorageError(404, code === 'volume_not_found' ? 'Drive not found' : 'File or folder not found', code);
    case 403:
      if (code === 'quota_exceeded') throw quotaExceeded(refusal, path);
      logPlatinumRefusal(method, path, res.status, code);
      throw new DriveStorageError(503, 'Drive storage is unavailable, try again shortly', code);
    case 409:
      if (code === 'volume_busy') throw new DriveStorageError(409, 'The drive is attached to a running session', code);
      if (code === 'head_moved') throw new DriveHeadMovedError(refusal.merge_pending === true);
      if (code === 'not_a_directory') throw new DriveStorageError(409, 'That path is a file, not a folder', code);
      // A version older than storage keeps (or one that never existed): not a name clash.
      if (code === 'read_point_gone') throw new DriveStorageError(404, 'That version is no longer available', code);
      // A shared volume takes a fixed number of read-write mounts at once (a
      // mount, never a file write): the drive is busy, not a name clash.
      if (code === 'sharedfs_writers_full') {
        throw new DriveStorageError(409, 'Too many sessions have these files open right now. Close a session that uses them, or try again in a minute.', code);
      }
      if (code === 'volume_in_other_region') {
        logger.warn(`[drives] ${init.method ?? 'GET'} ${path} -> 409 ${text.slice(0, 300)}`);
        throw new DriveStorageError(409, 'These files live in another region than this session', code);
      }
      throw new DriveStorageError(409, 'A file or folder with that name already exists', code);
    case 412:
      throw new DriveStorageError(409, FILE_CHANGED_MESSAGE, 'file_changed');
    case 413:
      throw fileTooLarge(refusal);
    case 422:
      // A sandbox mount (`/v1/sandboxes/…`) is about mounting; a volume write is a write.
      if (code === 'sub_path_too_large') throw folderTooLarge(refusal, volume !== null);
      // A commit-based call on a shared volume: the volume is live. The
      // callers that can take the live path catch the code and do.
      if (code === 'sharedfs_unsupported') {
        if (volume) noteVolumeType(volume.name, 'sharedfs');
        throw new DriveStorageError(503, 'Drive storage is unavailable, try again shortly', code);
      }
      logger.warn(`[drives] ${init.method ?? 'GET'} ${path} -> 422 ${text.slice(0, 300)}`);
      throw new DriveStorageError(503, 'Drive storage is unavailable, try again shortly', code);
    case 429:
      // Platinum's bytes-in-flight cap (#2422) or its upload slots: a busy
      // volume, never "storage unavailable". The caller may send it again.
      throw new DriveStorageError(
        429,
        'File storage is busy with other uploads to these files. Try again in a moment.',
        code ?? 'rate_limited',
        code === 'transfer_limit_exceeded' ? limitDetail('transfer_bytes', refusal) : undefined,
        retryAfterSeconds(res.headers.get('retry-after')),
      );
    default:
      if (res.status === 401 || res.status === 500) logPlatinumRefusal(method, path, res.status, code);
      else logger.warn(`[drives] ${init.method ?? 'GET'} ${path} -> ${res.status} ${text.slice(0, 300)}`);
      throw new DriveStorageError(503, 'Drive storage is unavailable, try again shortly', code);
  }
}

async function callJson<T>(volume: DriveVolume | null, path: string, init: RequestInit = {}): Promise<T> {
  const res = await call(volume, path, init);
  const text = await res.text();
  return (text ? JSON.parse(text) : {}) as T;
}

const v = (volume: DriveVolume) => `/v1/volumes/${encodeURIComponent(volume.name)}`;

/**
 * A volume's type, fixed when storage creates it. `block` syncs through
 * commits: each write is a commit, a mount pulls and saves. `sharedfs` is
 * live: every mount and every file call sees each write at once, and it has
 * no commit-based calls (folder usage, the block upload, copy, pull), which
 * storage refuses with 422 `sharedfs_unsupported`. Storage may convert an
 * existing drive volume from block to sharedfs in place, under the same name.
 */
export type VolumeType = 'block' | 'sharedfs';

export interface VolumeInfo {
  id: string;
  logical_bytes: number;
  file_count: number;
  last_commit_at: string | null;
  head_commit_id?: string | null;
  size_limit_bytes?: number | null;
  /** Absent from a storage version without shared volumes: block. */
  type?: VolumeType;
  /**
   * A shared volume's head stamp: moves on every write. Null when the volume
   * was never written or storage could not read it; absent for a block volume.
   */
  head_stamp?: string | null;
}

/**
 * Kortix's own bookkeeping at a drive's root (`/.kortix-folded` fold markers,
 * `/.kortix-uploads` staging of a shared volume's block upload): no person's
 * file. Every walk of a drive that shows, indexes or syncs files skips it,
 * as the Files listing does.
 */
export function isKortixInternalPath(path: string): boolean {
  return path.startsWith('/.kortix');
}

// replica-local: the type storage last reported per volume name. A wrong or
// missing entry costs one refused call, never a wrong write: every call that
// depends on it falls back on storage's own 422 `sharedfs_unsupported`.
const volumeTypes = new Map<string, VolumeType>();
const VOLUME_TYPES_MAX = 10_000;

function noteVolumeType(name: string, type: unknown): void {
  if (type !== 'block' && type !== 'sharedfs') return;
  if (volumeTypes.size >= VOLUME_TYPES_MAX && !volumeTypes.has(name)) volumeTypes.clear();
  volumeTypes.set(name, type);
}

/** The volume's type as storage last reported it to this process; undefined when not known yet. */
export function knownVolumeType(name: string): VolumeType | undefined {
  return volumeTypes.get(name);
}

/** Storage refused a commit-based call because the volume is shared (live). */
export function isSharedfsUnsupported(err: unknown): boolean {
  return err instanceof DriveStorageError && err.code === 'sharedfs_unsupported';
}

/**
 * What one folder holds, summed the way a folder mount sums it
 * (`GET /v1/volumes/:v/files/usage?path=`, #2422; Platinum caches it per
 * commit). Null on a Platinum without the route or for a missing folder.
 */
export async function volumeFolderUsage(volume: DriveVolume, path: string): Promise<{ bytes: number; complete: boolean } | null> {
  // A shared volume has no folder-mount cap and no `files/usage`.
  if (knownVolumeType(volume.name) === 'sharedfs') return null;
  try {
    const r = await callJson<{ bytes?: number; complete?: boolean }>(volume, `${v(volume)}/files/usage?${new URLSearchParams({ path })}`, {
      signal: AbortSignal.timeout(10_000),
    });
    return Number.isFinite(Number(r.bytes)) ? { bytes: Number(r.bytes), complete: r.complete !== false } : null;
  } catch (err) {
    if (err instanceof DriveStorageError && (err.status === 404 || err.status === 400)) return null;
    if (isSharedfsUnsupported(err)) return null;
    throw err;
  }
}

/** The volume does not exist on this storage account (never opened here, or deleted). */
export function isMissingVolume(err: unknown): boolean {
  return err instanceof DriveStorageError && err.code === 'volume_not_found';
}

/**
 * Open-or-create by name in the volume's region, so a retry after a lost
 * response never makes a second volume.
 */
export async function openDriveVolume(
  volume: DriveVolume,
  signal?: AbortSignal,
  opts: {
    preferShared?: boolean;
    /**
     * What a volume this open creates is created with: `type: 'block'` makes
     * a block volume where an untyped open would get a shared one. An open of
     * a volume that exists already ignores it.
     */
    create?: { type?: VolumeType };
  } = {},
): Promise<VolumeInfo> {
  if (opts.preferShared) {
    const created = await createSharedDriveVolume(volume, signal);
    if (created) return created;
  }
  try {
    const info = await callJson<VolumeInfo & { region?: string }>(volume, v(volume), {
      method: 'PUT',
      body: JSON.stringify({ sync_mode: 'drive', ...opts.create }),
      ...(signal ? { signal } : {}),
    });
    assertOwnRegion(volume, info);
    noteVolumeType(volume.name, info.type);
    return info;
  } catch (err) {
    // A 404 here means volumes are not enabled for the storage account: not a
    // missing file, and not the caller's to fix.
    if (err instanceof DriveStorageError && (err.status === 404 || err.status === 400)) {
      throw new DriveStorageError(503, 'Drive storage is not available', 'drive_storage_unavailable');
    }
    throw err;
  }
}

function assertOwnRegion(volume: DriveVolume, info: { region?: string }): void {
  if (volume.region && info.region && info.region !== volume.region) {
    logger.warn(`[drives] volume ${volume.name} answered from ${info.region}, not ${volume.region}`);
    throw new DriveStorageError(503, 'Drive storage is not available', 'drive_storage_unavailable');
  }
}

/**
 * Create a drive's volume as a shared volume, when storage serves them. Only
 * for a volume that does not exist yet (a read answers `volume_not_found`).
 * Null for every other outcome, and the caller opens the volume as before:
 * - it exists (here or in another region): the open finds it, whatever its type;
 * - storage serves no shared volumes (503 `sharedfs_unavailable`), refuses the
 *   create for any other reason, or cannot be reached: the open creates a block
 *   volume in drive sync mode, as every drive was created before.
 * So with shared volumes off, the drive's volume is exactly what it was.
 */
async function createSharedDriveVolume(volume: DriveVolume, signal?: AbortSignal): Promise<VolumeInfo | null> {
  try {
    await getDriveVolume(volume, signal);
    return null;
  } catch (err) {
    if (!isMissingVolume(err)) return null;
  }
  if (signal?.aborted || !driveStorageAvailable()) return null;
  await assertDriveWritable(volume);
  let res: Response;
  try {
    res = await platinumFetch(
      '/v1/volumes',
      { method: 'POST', body: JSON.stringify({ name: volume.name, type: 'sharedfs' }), ...(signal ? { signal } : {}) },
      volumeOrigin(volume),
    );
  } catch {
    return null;
  }
  bustVolumeListCache(volume.name);
  if (res.status !== 201) {
    await res.body?.cancel();
    return null;
  }
  const info = (await res.json().catch(() => null)) as (VolumeInfo & { region?: string }) | null;
  if (!info?.id) return null;
  assertOwnRegion(volume, info);
  // A storage version without types made a block volume in drive sync mode,
  // the same volume the open would have made.
  noteVolumeType(volume.name, info.type ?? 'block');
  logger.info(`[drives] created volume ${volume.name} as ${info.type ?? 'block'}`);
  return info;
}

export async function getDriveVolume(volume: DriveVolume, signal?: AbortSignal): Promise<VolumeInfo> {
  const info = await callJson<VolumeInfo>(volume, v(volume), signal ? { signal } : {});
  noteVolumeType(volume.name, info.type);
  return info;
}

/** What `GET /v1/volumes/:v/usage` answers for a shared volume. */
interface SharedVolumeUsage {
  used_bytes?: number | null;
  file_count?: number | null;
  last_change_at?: string | null;
  too_large?: boolean;
}

/** A volume's head as the callers that re-read a drive only when it moved see it. */
export interface DriveVolumeHead {
  /** Changes whenever the volume's files change; null when the volume has no content yet. */
  token: string | null;
  /** The commit to read the volume at for a consistent view; null = read it live (a shared volume). */
  commit: string | null;
}

/**
 * The volume's head, for the callers that re-read a drive only when it
 * moved (search index, conflict scan, drive sync, region move). A block
 * volume's token is its head commit, as before. A shared volume has no head
 * commit (or keeps the one it had before it was converted, which never moves
 * again), so its token is storage's head stamp, which moves on every write.
 * Without one (never written, or storage could not read it), the token is
 * built from its newest version id plus what it holds now: the newest change
 * time of any entry, the file count and the bytes. A shared volume too large to count answers a new token
 * every time, so the caller re-reads it. Either moves with Kortix's own
 * staging under `/.kortix-uploads` too (storage cannot leave a folder out):
 * that costs a caller one re-read, which skips the staging as every walker does.
 */
export async function driveVolumeHead(volume: DriveVolume, signal?: AbortSignal): Promise<DriveVolumeHead> {
  const info = await getDriveVolume(volume, signal);
  if (info.type !== 'sharedfs') {
    const head = info.head_commit_id ?? null;
    return { token: head, commit: head };
  }
  if (typeof info.head_stamp === 'string' && info.head_stamp) return { token: `stamp:${info.head_stamp}`, commit: null };
  // Without a stamp, the newest version id moves on every change, a rename
  // included (storage checkpoints a changed volume within ~20 s); the usage
  // figures move sooner on writes but not on a rename, so the token is both.
  const [u, newest] = await Promise.all([
    callJson<SharedVolumeUsage>(volume, `${v(volume)}/usage`, signal ? { signal } : {}),
    callJson<{ commits?: Array<{ id?: string }> }>(volume, `${v(volume)}/commits?limit=1`, signal ? { signal } : {})
      .then((r) => r.commits?.[0]?.id ?? '-', () => '-'),
  ]);
  const token = u.too_large ? `live:${Date.now()}` : `live:${newest}:${u.last_change_at ?? '-'}:${u.file_count ?? '-'}:${u.used_bytes ?? '-'}`;
  return { token, commit: null };
}

export async function deleteDriveVolume(volume: DriveVolume): Promise<void> {
  await call(volume, `${v(volume)}?missing_ok=true`, { method: 'DELETE' });
}

export interface VolumeEntry {
  path: string;
  type: 'file' | 'dir' | 'symlink';
  size: number;
  mtime: number;
}

/**
 * The folder listing the web UI re-reads on a 10 s poll per open view (one
 * view every ~3.5 s in the KRTX-4671 window), where Platinum's files-list
 * costs O(volume) per call regardless of folder size (measured 2026-11-10: a
 * one-entry folder on a 2,000-file volume listed in seconds). Memoize the RAW
 * listing per (volume, folder): concurrent callers share the in-flight call;
 * a settled entry answers at once while a fresh one loads behind it
 * (`staleWhileRevalidate`), so the route's p95 tracks the cached read, not
 * the storage round trip. Every write the API sees busts it (call()'s
 * non-GET branch); a write it never sees (a mounted session's) is picked up
 * by the next successful refresh — at most one interval of staleness plus
 * that refresh. A folder that is gone (404/410) drops its entry at the first
 * failed refresh (the loader), so the next poll re-reads storage and
 * surfaces the 404 instead of serving the last listing forever. Only the
 * file tree's shape is cached: non-recursive, live, no per-caller signal.
 *
 * ponytail: a list resolving after a write's bust can cache the pre-write
 * listing for up to one interval (no write fencing); the next poll heals it.
 * Fence the memo by volume head if a 10 s tree staleness ever matters.
 */
const volumeListKey = (volume: DriveVolume, path: string): string => `${volume.name}|${volume.region ?? ''}|${path}`;

/**
 * The memo's loader. A 404/410 (the folder or volume is gone — a mounted
 * session deleted it and the API never saw the write) drops the memo entry:
 * the stale-while-revalidate refresh keeps the last good value on failure,
 * so without the drop a gone folder would serve its last listing forever.
 */
export const volumeListLoader = async (volume: DriveVolume, path: string): Promise<VolumeEntry[]> => {
  try {
    const q = new URLSearchParams({ path, recursive: 'false', limit: '10000' });
    const r = await callJson<{ entries: VolumeEntry[] }>(volume, `${v(volume)}/files?${q}`);
    return r.entries ?? [];
  } catch (err) {
    if (err instanceof DriveStorageError && err.status === 404) volumeListMemo.invalidate(volumeListKey(volume, path));
    throw err;
  }
};

const volumeListMemo = ttlMemo({
  ttlMs: 10_000,
  keyFn: volumeListKey,
  loader: volumeListLoader,
  staleWhileRevalidate: true,
  maxEntries: 64,
  enableInTests: true,
});

/** Drop every cached listing of one volume. The API's write paths call this. */
export function bustVolumeListCache(volumeName: string): void {
  volumeListMemo.invalidateByPrefix(`${volumeName}|`);
}

export async function listVolumeFiles(
  volume: DriveVolume,
  path: string,
  recursive: boolean,
  signal?: AbortSignal,
  at?: string,
): Promise<VolumeEntry[]> {
  if (!recursive && !at && !signal) return volumeListMemo(volume, path);
  const q = new URLSearchParams({ path, recursive: String(recursive), limit: '10000', ...(at ? { at } : {}) });
  const r = await callJson<{ entries: VolumeEntry[] }>(volume, `${v(volume)}/files?${q}`, signal ? { signal } : {});
  return r.entries ?? [];
}

/** A file's bytes; `at` reads it as it was at that commit. `signal` stops the read before its own timeout. */
export async function readVolumeFile(volume: DriveVolume, path: string, range?: string, at?: string, signal?: AbortSignal): Promise<Response> {
  const q = new URLSearchParams({ path, ...(at ? { at } : {}) });
  const timeout = AbortSignal.timeout(FILE_TIMEOUT_MS);
  return call(volume, `${v(volume)}/files/content?${q}`, {
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    headers: range ? { Range: range } : {},
  }, true);
}

export async function writeVolumeFile(
  volume: DriveVolume,
  path: string,
  body: Uint8Array<ArrayBuffer>,
  opts: { overwrite: boolean; ifMatch?: string; mode?: number },
): Promise<{ path: string; size: number; version?: string; commit?: VolumeWriteCommit }> {
  const q = new URLSearchParams({ path, overwrite: String(opts.overwrite) });
  // A shared volume takes the file's permission bits with the write, in octal.
  if (opts.mode !== undefined) q.set('mode', (opts.mode & 0o7777).toString(8));
  const r = await callJson<{ path: string; size: number; version?: string }>(volume, `${v(volume)}/files/content?${q}`, {
    method: 'PUT',
    body,
    signal: AbortSignal.timeout(FILE_TIMEOUT_MS),
    // Storage lands the write only while the file is at this version, in the
    // same step as the write: two saves from one version cannot both land.
    headers: { 'Content-Type': 'application/octet-stream', ...(opts.ifMatch ? { 'If-Match': opts.ifMatch } : {}) },
  });
  const commit = parseVolumeWriteCommit(r);
  return { path: r.path ?? path, size: Number(r.size ?? body.byteLength), ...(r.version ? { version: String(r.version) } : {}), ...(commit ? { commit } : {}) };
}

/** One page of a listing, for callers that walk a whole drive (drive sync). */
export async function listVolumeFilesPage(
  volume: DriveVolume,
  path: string,
  opts: { recursive: boolean; cursor?: string; signal?: AbortSignal; at?: string },
): Promise<{ entries: VolumeEntry[]; next_cursor: string | null }> {
  const q = new URLSearchParams({ path, recursive: String(opts.recursive), limit: '5000' });
  if (opts.cursor) q.set('cursor', opts.cursor);
  if (opts.at) q.set('at', opts.at);
  const r = await callJson<{ entries: VolumeEntry[]; next_cursor?: string | null }>(volume, `${v(volume)}/files?${q}`,
    opts.signal ? { signal: opts.signal } : {},
  );
  return { entries: r.entries ?? [], next_cursor: r.next_cursor ?? null };
}

export interface VolumeFileStat extends VolumeEntry {
  version: string | null;
  /** The file's permission bits, when storage reports them. */
  mode?: number;
}

/** A file's metadata; `at` stats it as it was at that commit. */
export async function statVolumeFile(volume: DriveVolume, path: string, at?: string): Promise<VolumeFileStat> {
  const q = new URLSearchParams({ path, ...(at ? { at } : {}) });
  const r = await callJson<VolumeFileStat>(volume, `${v(volume)}/files/stat?${q}`, { signal: AbortSignal.timeout(30_000) });
  return {
    path: r.path,
    type: r.type,
    size: Number(r.size ?? 0),
    mtime: Number(r.mtime ?? 0),
    version: r.version ?? null,
    ...(Number.isInteger(r.mode) ? { mode: Number(r.mode) } : {}),
  };
}

/**
 * The block upload protocol, for files too large for one PUT: plan (the
 * store answers which 1 MiB blocks it lacks), send only those, commit.
 */
export async function planVolumeUpload(volume: DriveVolume, plan: unknown): Promise<unknown> {
  if (knownVolumeType(volume.name) !== 'sharedfs') {
    try {
      return await callJson<unknown>(volume, `${v(volume)}/files/upload`, {
        method: 'POST',
        body: JSON.stringify(plan),
        signal: AbortSignal.timeout(FILE_TIMEOUT_MS),
      });
    } catch (err) {
      if (!isSharedfsUnsupported(err)) throw err;
    }
  }
  return planSharedUpload(volume, plan);
}

export async function putVolumeUploadBlock(volume: DriveVolume, uploadId: string, sha: string, body: Uint8Array<ArrayBuffer>): Promise<void> {
  if (isSharedUploadId(uploadId)) return putSharedUploadBlock(volume, uploadId, sha, body);
  await call(volume, `${v(volume)}/files/upload/${encodeURIComponent(uploadId)}/blocks/${encodeURIComponent(sha)}`, {
    method: 'PUT',
    body,
    signal: AbortSignal.timeout(FILE_TIMEOUT_MS),
    headers: { 'Content-Type': 'application/octet-stream' },
  });
}

/** Commit a block upload. `body` rides as JSON when given (the config save's `base_id`); a shared-volume upload ignores it. */
export async function commitVolumeUpload(volume: DriveVolume, uploadId: string, body?: Record<string, unknown>): Promise<unknown> {
  if (isSharedUploadId(uploadId)) return commitSharedUpload(volume, uploadId);
  return callJson<unknown>(volume, `${v(volume)}/files/upload/${encodeURIComponent(uploadId)}/commit`, {
    method: 'POST',
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(FILE_TIMEOUT_MS),
  });
}

/**
 * Drop a block upload that will not be committed. Storage holds an open
 * upload, and one of the org's few upload slots, until it lapses (about 15
 * minutes) otherwise.
 */
export async function cancelVolumeUpload(volume: DriveVolume, uploadId: string): Promise<void> {
  await call(volume, `${v(volume)}/files/upload/${encodeURIComponent(uploadId)}`, {
    method: 'DELETE',
    signal: AbortSignal.timeout(30_000),
  });
}

// ─── The block upload on a shared volume ──────────────────────────────────
//
// A shared volume has no block upload (422 `sharedfs_unsupported`), but the
// Kortix routes, the SDK and the box's drive sync all speak it. So the same
// three calls run here on top of plain file writes: the plan is kept in a
// staging folder of the volume, each block is written there as one file named
// by its sha256, and the commit streams each file's blocks in order into one
// `PUT /files/content` and then removes the staging folder. Every replica
// sees the staging folder, so plan, blocks and commit may land on different
// API processes. The staging folder is under `/.kortix`, which the drive's
// listing hides, and sessions mount folders below the drive root, so no box
// sees it. Differences from the block volume's upload, by design:
// - every block of the plan is "missing" (no dedupe against stored bytes);
// - the staged blocks count toward the volume's size until the commit;
// - files land one by one at the commit, each whole, not all in one step;
// - a commit sent again after it landed answers 404 (`upload_not_found`).

const SHARED_UPLOADS_DIR = '/.kortix-uploads';
/** `sfs-<created ms>-<16 hex>`: a storage upload id never has this shape. */
const SHARED_UPLOAD_ID = /^sfs-(\d{13})-[0-9a-f]{16}-[0-9a-f]{32}$/;
/** A staging folder older than this is an abandoned upload, removed by the next plan's sweep. */
const SHARED_UPLOAD_TTL_MS = 6 * 60 * 60_000;
const SHA256 = /^[0-9a-f]{64}$/;

/** A path in the staging folder of a shared volume's block upload: half an upload, never a drive file. */
export function isSharedUploadStaging(path: string): boolean {
  return path === SHARED_UPLOADS_DIR || path.startsWith(`${SHARED_UPLOADS_DIR}/`);
}

export function isSharedUploadId(uploadId: string): boolean {
  return SHARED_UPLOAD_ID.test(uploadId);
}

interface SharedUploadPlan {
  files: Array<{ path: string; size: number; blocks: string[] }>;
  overwrite: boolean;
}

function sharedUploadPlan(plan: unknown): SharedUploadPlan {
  const p = (plan ?? {}) as { files?: unknown; dirs?: unknown; overwrite?: unknown };
  if (Array.isArray(p.dirs) && p.dirs.length) {
    throw new DriveStorageError(400, 'An upload to these files cannot create empty folders', 'upload_dirs_unsupported');
  }
  if (!Array.isArray(p.files) || !p.files.length) throw new DriveStorageError(400, 'Invalid upload plan');
  const files = p.files.map((f) => {
    const file = (f ?? {}) as { path?: unknown; size?: unknown; blocks?: unknown };
    const blocks = Array.isArray(file.blocks) ? file.blocks : null;
    const size = Number(file.size);
    if (
      typeof file.path !== 'string' || !file.path.startsWith('/') || !Number.isSafeInteger(size) || size < 0 || !blocks
      || !blocks.every((b): b is string => typeof b === 'string' && SHA256.test(b))
      || blocks.length !== Math.ceil(size / BLOCK_BYTES)
    ) {
      throw new DriveStorageError(400, 'Invalid upload plan');
    }
    return { path: file.path, size, blocks };
  });
  return { files, overwrite: p.overwrite !== false };
}

const sharedUploadDir = (uploadId: string) => `${SHARED_UPLOADS_DIR}/${uploadId}`;

/**
 * The upload id seals its plan: the staged plan.json lives on the volume, where
 * any session with the drive mounted can rewrite it, so the id carries a MAC of
 * the exact plan bytes under the server secret and every later step checks it.
 * A rewritten plan reads as tampered, never as a list of paths to write.
 */
function sealPlan(base: string, planJson: string): string {
  return createHmac('sha256', config.API_KEY_SECRET).update(`shared-upload\n${base}\n${planJson}`).digest('hex').slice(0, 32);
}

/** The upload's plan, as sealed into its id; 404 when gone, 409 when rewritten. */
async function loadSharedUploadPlan(volume: DriveVolume, uploadId: string): Promise<SharedUploadPlan> {
  const m = /^(sfs-\d{13}-[0-9a-f]{16})-([0-9a-f]{32})$/.exec(uploadId);
  if (!m) throw new DriveStorageError(404, 'Upload not found', 'upload_not_found');
  let text: string;
  try {
    text = await (await readVolumeFile(volume, `${sharedUploadDir(uploadId)}/plan.json`)).text();
  } catch (err) {
    if (err instanceof DriveStorageError && err.status === 404) throw new DriveStorageError(404, 'Upload not found', 'upload_not_found');
    throw err;
  }
  const want = Buffer.from(sealPlan(m[1]!, text), 'hex');
  const got = Buffer.from(m[2]!, 'hex');
  if (want.length !== got.length || !timingSafeEqual(want, got)) {
    throw new DriveStorageError(409, 'The upload changed after it was planned. Start the upload again.', 'upload_tampered');
  }
  return sharedUploadPlan(JSON.parse(text));
}

async function planSharedUpload(volume: DriveVolume, raw: unknown): Promise<{ upload_id: string; missing: string[]; expires_at: string }> {
  const plan = sharedUploadPlan(raw);
  const now = Date.now();
  const base = `sfs-${now}-${randomBytes(8).toString('hex')}`;
  const planJson = JSON.stringify(plan);
  const uploadId = `${base}-${sealPlan(base, planJson)}`;
  void sweepSharedUploads(volume, now);
  await writeVolumeFile(volume, `${sharedUploadDir(uploadId)}/plan.json`, new TextEncoder().encode(planJson), { overwrite: false });
  return {
    upload_id: uploadId,
    missing: [...new Set(plan.files.flatMap((f) => f.blocks))],
    expires_at: new Date(now + SHARED_UPLOAD_TTL_MS).toISOString(),
  };
}

async function putSharedUploadBlock(volume: DriveVolume, uploadId: string, sha: string, body: Uint8Array<ArrayBuffer>): Promise<void> {
  if (!SHA256.test(sha)) throw new DriveStorageError(400, 'A block is named by its lowercase sha256');
  if (body.byteLength > BLOCK_BYTES) throw new DriveStorageError(400, 'A block is at most 1 MiB', 'block_too_large');
  if (createHash('sha256').update(body).digest('hex') !== sha) {
    throw new DriveStorageError(400, 'The block does not match its sha256', 'block_mismatch');
  }
  // Only blocks the sealed plan names are staged: the plan is what the limits were checked against.
  const plan = await loadSharedUploadPlan(volume, uploadId);
  if (!plan.files.some((f) => f.blocks.includes(sha))) {
    throw new DriveStorageError(400, 'The upload plan does not name this block', 'block_not_in_plan');
  }
  await writeVolumeFile(volume, `${sharedUploadDir(uploadId)}/${sha}`, body, { overwrite: true });
}

async function commitSharedUpload(volume: DriveVolume, uploadId: string): Promise<{ outcome: 'written'; commit_id: null; files: number }> {
  const dir = sharedUploadDir(uploadId);
  const plan = await loadSharedUploadPlan(volume, uploadId);
  // Every block the plan names must be staged, at its size, before any file lands.
  const staged = new Map<string, number>();
  let cursor: string | undefined;
  do {
    const page = await listVolumeFilesPage(volume, dir, { recursive: false, cursor, signal: AbortSignal.timeout(FILE_TIMEOUT_MS) });
    for (const e of page.entries) if (e.type === 'file') staged.set(e.path.slice(e.path.lastIndexOf('/') + 1), Number(e.size));
    cursor = page.next_cursor ?? undefined;
  } while (cursor);
  for (const f of plan.files) {
    const sizes = f.blocks.map((sha) => staged.get(sha));
    if (sizes.some((s) => s === undefined) || sizes.reduce<number>((a, s) => a + (s ?? 0), 0) !== f.size) {
      throw new DriveStorageError(409, 'Some blocks of the upload were not sent. Send them, then commit again.', 'upload_incomplete');
    }
  }
  for (const f of plan.files) {
    await callJson<unknown>(volume, `${v(volume)}/files/content?${new URLSearchParams({ path: f.path, overwrite: String(plan.overwrite) })}`, {
      method: 'PUT',
      body: f.size ? stagedBlocks(volume, dir, f.blocks) : new Uint8Array(),
      // A large file streams block by block through this process: at least 8 MiB/s, never under the usual budget.
      signal: AbortSignal.timeout(Math.max(FILE_TIMEOUT_MS, Math.ceil(f.size / (8 * BLOCK_BYTES)) * 1_000)),
      headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(f.size) },
    });
  }
  await removeVolumeFile(volume, dir, true).catch((err: unknown) => {
    logger.warn(`[drives] removing the staging folder of upload ${uploadId} failed`, { error: err instanceof Error ? err.message : String(err) });
  });
  return { outcome: 'written', commit_id: null, files: plan.files.length };
}

/** A file's staged blocks, read one at a time, in order. */
function stagedBlocks(volume: DriveVolume, dir: string, blocks: string[]): ReadableStream<Uint8Array> {
  let next = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (next >= blocks.length) return controller.close();
      const res = await readVolumeFile(volume, `${dir}/${blocks[next++]}`);
      controller.enqueue(new Uint8Array(await res.arrayBuffer()));
    },
  });
}

// replica-local: when this process last swept each volume's abandoned uploads.
const sharedUploadSweeps = new Map<string, number>();
const SHARED_UPLOAD_SWEEP_EVERY_MS = 10 * 60_000;

/** Remove staging folders older than {@link SHARED_UPLOAD_TTL_MS}; best effort, at most every 10 minutes per volume. */
async function sweepSharedUploads(volume: DriveVolume, now: number): Promise<void> {
  if (now - (sharedUploadSweeps.get(volume.name) ?? 0) < SHARED_UPLOAD_SWEEP_EVERY_MS) return;
  if (sharedUploadSweeps.size >= VOLUME_TYPES_MAX) sharedUploadSweeps.clear();
  sharedUploadSweeps.set(volume.name, now);
  try {
    const entries = await listVolumeFiles(volume, SHARED_UPLOADS_DIR, false, AbortSignal.timeout(30_000));
    for (const e of entries) {
      const m = SHARED_UPLOAD_ID.exec(e.path.slice(e.path.lastIndexOf('/') + 1));
      if (e.type === 'dir' && m && now - Number(m[1]) > SHARED_UPLOAD_TTL_MS) await removeVolumeFile(volume, e.path, true);
    }
  } catch (err) {
    if (err instanceof DriveStorageError && err.status === 404) return;
    logger.warn(`[drives] sweeping abandoned uploads of ${volume.name} failed`, { error: err instanceof Error ? err.message : String(err) });
  }
}

const BLOCK_BYTES = 1024 * 1024;
const BLOCK_CONCURRENCY = 8;

/**
 * Write many files as ONE commit, through the block protocol: the store
 * answers which 1 MiB blocks it lacks, only those travel (8 at a time), and the
 * commit lands every file at once. A reader never sees half a folder.
 *
 * A shared volume has no block protocol and no commits: each file is written
 * whole with its own PUT, 4 at a time, and a reader may see some of them
 * before the rest. No commit is returned.
 */
export async function writeVolumeFiles(
  volume: DriveVolume,
  files: Array<{ path: string; bytes: Uint8Array<ArrayBuffer> }>,
  opts: { overwrite: boolean },
): Promise<VolumeWriteCommit | undefined> {
  if (!files.length) return;
  if (knownVolumeType(volume.name) === 'sharedfs') return writeSharedFiles(volume, files, opts);
  const blocks = new Map<string, Uint8Array<ArrayBuffer>>();
  const planned = files.map((f) => {
    const shas: string[] = [];
    for (let off = 0; off < f.bytes.byteLength; off += BLOCK_BYTES) {
      const block = f.bytes.subarray(off, Math.min(f.bytes.byteLength, off + BLOCK_BYTES));
      const sha = createHash('sha256').update(block).digest('hex');
      blocks.set(sha, block);
      shas.push(sha);
    }
    return { path: f.path, size: f.bytes.byteLength, blocks: shas };
  });
  let plan: { upload_id: string; missing?: string[] };
  try {
    plan = await callJson<{ upload_id: string; missing?: string[] }>(volume, `${v(volume)}/files/upload`, {
      method: 'POST',
      body: JSON.stringify({ files: planned, overwrite: opts.overwrite }),
      signal: AbortSignal.timeout(FILE_TIMEOUT_MS),
    });
  } catch (err) {
    if (isSharedfsUnsupported(err)) return writeSharedFiles(volume, files, opts);
    throw err;
  }
  const missing = [...new Set(plan.missing ?? [])];
  for (let i = 0; i < missing.length; i += BLOCK_CONCURRENCY) {
    await Promise.all(missing.slice(i, i + BLOCK_CONCURRENCY).map((sha) => putVolumeUploadBlock(volume, plan.upload_id, sha, blocks.get(sha)!)));
  }
  return parseVolumeWriteCommit(await commitVolumeUpload(volume, plan.upload_id));
}

const SHARED_WRITE_CONCURRENCY = 4;

async function writeSharedFiles(
  volume: DriveVolume,
  files: Array<{ path: string; bytes: Uint8Array<ArrayBuffer> }>,
  opts: { overwrite: boolean },
): Promise<undefined> {
  for (let i = 0; i < files.length; i += SHARED_WRITE_CONCURRENCY) {
    await Promise.all(
      files.slice(i, i + SHARED_WRITE_CONCURRENCY).map((f) => writeVolumeFile(volume, f.path, f.bytes, { overwrite: opts.overwrite })),
    );
  }
  return undefined;
}

/** An empty folder, with any missing parents (`POST /files/folder`); one that exists already is fine. */
export async function makeVolumeFolder(volume: DriveVolume, path: string): Promise<void> {
  try {
    await call(volume, `${v(volume)}/files/folder`, {
      method: 'POST',
      body: JSON.stringify({ path }),
      signal: AbortSignal.timeout(FILE_TIMEOUT_MS),
    });
  } catch (err) {
    if (err instanceof DriveStorageError && err.code === 'path_exists') return;
    throw err;
  }
}

export async function moveVolumeFile(volume: DriveVolume, src: string, dst: string): Promise<void> {
  await call(volume, `${v(volume)}/files/move`, {
    method: 'POST',
    body: JSON.stringify({ src, dst, overwrite: false }),
    signal: AbortSignal.timeout(FILE_TIMEOUT_MS),
  });
}

export async function removeVolumeFile(volume: DriveVolume, path: string, recursive: boolean): Promise<void> {
  const q = new URLSearchParams({ path, recursive: String(recursive) });
  await call(volume, `${v(volume)}/files?${q}`, { method: 'DELETE', signal: AbortSignal.timeout(FILE_TIMEOUT_MS) });
}

/**
 * Who a write is for and why, as Platinum records them on the commit
 * (Platinum PR #3899: `on_behalf_of` and `message`). Platinum refuses a bad
 * value with 400, so a caller sends only cleaned values
 * (projects/config-volume/attribution.ts). A Platinum without the feature
 * ignores both (production, measured 2026-12-02).
 */
export interface VolumeAttribution {
  on_behalf_of: { kind: string; id: string; label: string };
  message?: string;
}

export interface VolumeCommit {
  id: string;
  kind: string;
  author: { kind: string; id: string | null };
  /** Who the write was for; absent from a Platinum without the feature, null when the write named none. */
  on_behalf_of?: { kind: string; id: string; label: string } | null;
  /** Why; absent from a Platinum without the feature, null when the write named none. */
  message?: string | null;
  created_at: string;
  on_head?: boolean;
  parent_id?: string | null;
  base_id?: string | null;
  merged_from?: string[];
  stats?: { changed_paths?: number; deleted_paths?: number };
}

export async function listVolumeCommits(volume: DriveVolume, limit = 100, opts: { includeSide?: boolean; before?: string } = {}): Promise<VolumeCommit[]> {
  const query = new URLSearchParams({ limit: String(limit), ...(opts.includeSide ? { include_side: 'true' } : {}), ...(opts.before ? { before: opts.before } : {}) });
  const r = await callJson<{ commits: VolumeCommit[] }>(volume, `${v(volume)}/commits?${query}`);
  return r.commits ?? [];
}

/**
 * Take a commit now (`POST /v1/volumes/:v/commit`). A shared volume commits on
 * its own only every 10 minutes when something changed, so a caller whose
 * writes are versions (Memory pages) commits after each one.
 */
/**
 * The paths commit `to` changed against its parent, from Platinum's `GET
 * /diff` (compared from the two commits' indexes; no file data is read), as
 * volume paths with no leading `/`: each change's path, and the old path of a
 * rename. Follows the cursor up to `maxPages` pages of 1,000 changes.
 */
export async function volumeCommitChangedPaths(volume: DriveVolume, to: string, maxPages = 10): Promise<string[]> {
  const paths = new Set<string>();
  let cursor: string | null = null;
  for (let page = 0; page < maxPages; page++) {
    const q = new URLSearchParams({ to, limit: '1000', ...(cursor ? { cursor } : {}) });
    const r = await callJson<{ changes?: Array<{ path: string; old_path?: string | null }>; next_cursor?: string | null }>(volume, `${v(volume)}/diff?${q}`, {
      signal: AbortSignal.timeout(30_000),
    });
    for (const change of r.changes ?? []) {
      for (const path of [change.path, change.old_path]) if (path) paths.add(path.replace(/^\/+/, ''));
    }
    cursor = r.next_cursor ?? null;
    if (!cursor) return [...paths];
  }
  throw new DriveStorageError(503, `The changes of commit ${to} span more than ${maxPages} pages`, 'diff_too_large');
}

export async function commitVolume(volume: DriveVolume): Promise<void> {
  await call(volume, `${v(volume)}/commit`, { method: 'POST', body: '{}' });
}

export async function getVolumeCommit(volume: DriveVolume, commitId: string): Promise<VolumeCommit> {
  return callJson<VolumeCommit>(volume, `${v(volume)}/commits/${encodeURIComponent(commitId)}`);
}

/**
 * Platinum's verdict on whether the volume holds everything written to it:
 * `ok` once no mount, merge queue, open commit or block not yet in object
 * storage holds a write. `probe=false` reads it from Platinum's database.
 */
export async function volumeHealth(volume: DriveVolume): Promise<{ status: string; reason: string | null }> {
  const r = await callJson<{ status?: string; reason?: string | null }>(volume, `${v(volume)}/health?probe=false`, { signal: AbortSignal.timeout(15_000) });
  return { status: r.status ?? 'unknown', reason: r.reason ?? null };
}

/** One mount of a volume on a sandbox, running or stopped. */
export interface VolumeMount {
  sandboxId: string;
  mountPath: string;
  /** Platinum's mount state: `mounted`/`pulling`/`pending`/`unmounting`/`unflushed` on a live guest, `parked` on a stopped one. */
  state: string;
}

/** Every mount of the volume that has not ended, on any sandbox (`GET /v1/volumes/:v/mounts`). */
export async function listVolumeMounts(volume: DriveVolume): Promise<VolumeMount[]> {
  const r = await callJson<{ mounts?: Array<Record<string, unknown>> }>(volume, `${v(volume)}/mounts`, { signal: AbortSignal.timeout(15_000) });
  return (r.mounts ?? []).map((m) => ({
    sandboxId: String(m.sandbox_id ?? ''),
    mountPath: String(m.mount_path ?? ''),
    state: String(m.state ?? ''),
  }));
}

/**
 * Restore the volume to a commit. Answers the restore's own commit, or
 * undefined when storage's answer names none (not JSON, or no id): the
 * restore landed either way.
 */
export async function restoreVolume(volume: DriveVolume, to: string, said?: VolumeAttribution): Promise<VolumeCommit | undefined> {
  const res = await call(volume, `${v(volume)}/restore`, { method: 'POST', body: JSON.stringify({ to, ...said }) });
  const body = (await res.json().catch(() => null)) as Partial<VolumeCommit> | null;
  return body && typeof body.id === 'string' && body.id ? (body as VolumeCommit) : undefined;
}

/** Platinum's `GET /v1/volumes/limits`, the fields Kortix reads. Every field is optional: an older Platinum sends fewer. */
export interface PlatinumMountLimits {
  /** Private mounts per sandbox: each is a disk in the VM. */
  max_mounts_per_sandbox?: number;
  /** Mounts of any share per sandbox. Absent from a Platinum older than node-share counting. */
  max_total_mounts_per_sandbox?: number;
  /** Node share is on for this org: share "node" mounts take no disk. */
  node_share?: boolean;
  /** One volume's size: what one project's Files can hold at most. */
  max_bytes_per_volume?: number;
  /** The folder-mount cap (`sub_path`); `subdir_max_bytes` is its older name. */
  sub_path_max_bytes?: number;
  subdir_max_bytes?: number;
  /** The largest one file (#2422). */
  max_file_bytes?: number;
  /** What the whole org stores, and may store. */
  max_stored_bytes?: number | null;
  used_stored_bytes?: number;
}

// replica-local: Platinum's org limits change only by an operator, so a stale copy for 10 minutes is harmless. `at` = when it expires.
let platinumLimitsCache: { value: PlatinumMountLimits; at: number } | null = null;
const PLATINUM_LIMITS_TTL_MS = 10 * 60_000;

/** After a failed read, the next one waits this long, so a storage outage is not asked on every request. */
const PLATINUM_LIMITS_RETRY_MS = 30_000;
// replica-local: the one read in flight, shared by concurrent callers.
let platinumLimitsRead: Promise<PlatinumMountLimits> | null = null;

/** Platinum's limits for Kortix's org, cached 10 minutes. `{}` when they cannot be read (for 30 s). */
export async function platinumVolumeLimits(): Promise<PlatinumMountLimits> {
  if (platinumLimitsCache && Date.now() < platinumLimitsCache.at) return platinumLimitsCache.value;
  platinumLimitsRead ??= callJson<PlatinumMountLimits>(null, '/v1/volumes/limits', { signal: AbortSignal.timeout(5_000) })
    .then((value) => {
      platinumLimitsCache = { value, at: Date.now() + PLATINUM_LIMITS_TTL_MS };
      return value;
    })
    .catch((err: unknown) => {
      // Same throttle as call()'s failure line, its own bucket: the degraded
      // limits read is the designed outage signal, one line per window, not
      // one per retry.
      const { log, suppressed } = logWindowDecision('platinum volume limits', Date.now());
      if (log) logger.warn('[drives] reading the Platinum volume limits failed:', { error: err instanceof Error ? err.message : String(err), suppressed });
      platinumLimitsCache = { value: {}, at: Date.now() + PLATINUM_LIMITS_RETRY_MS };
      return {} as PlatinumMountLimits;
    })
    .finally(() => {
      platinumLimitsRead = null;
    });
  return platinumLimitsRead;
}

/**
 * How many folders one sandbox mounts. Every drive mount asks for share
 * "node"; with node share on they take no disk, so the plan uses the total
 * cap, else the private one. {@link DEFAULT_SANDBOX_MOUNT_LIMIT} when unknown.
 */
export function mountSlotsFrom(limits: PlatinumMountLimits): number {
  const pick = limits.node_share ? limits.max_total_mounts_per_sandbox : limits.max_mounts_per_sandbox;
  const max = Number(pick ?? limits.max_mounts_per_sandbox);
  return Number.isFinite(max) && max >= 1 ? Math.floor(max) : DEFAULT_SANDBOX_MOUNT_LIMIT;
}

/** {@link mountSlotsFrom} Platinum's live limits. Cached; the default when they cannot be read. */
export async function sandboxMountLimit(): Promise<number> {
  return mountSlotsFrom(await platinumVolumeLimits());
}

/** One volume mount Platinum holds for a sandbox. */
export interface SandboxVolumeMount {
  mountPath: string;
  /** The volume's name (what a drive attaches by), or its id when Platinum gave no name. */
  volume: string;
  readOnly: boolean;
  /** The folder of the volume mounted, `/` for all of it. */
  subdir: string;
}

/** The volume mounts a sandbox has now, or null when Platinum cannot say. */
export async function sandboxVolumeMounts(externalId: string): Promise<SandboxVolumeMount[] | null> {
  try {
    const body = await callJson<{ volume_mounts?: Array<Record<string, unknown>> | Record<string, unknown> }>(
      null,
      `/v1/sandboxes/${encodeURIComponent(externalId)}`,
      { signal: AbortSignal.timeout(10_000) },
    );
    const mounts = body.volume_mounts;
    if (!mounts) return [];
    if (!Array.isArray(mounts)) {
      return Object.keys(mounts).map((mountPath) => ({ mountPath, volume: '', readOnly: false, subdir: '/' }));
    }
    return mounts.map((m) => ({
      mountPath: String(m.mount_path ?? m.path ?? ''),
      volume: String(m.volume_name ?? m.volume_id ?? ''),
      readOnly: m.read_only === true,
      subdir: typeof m.subdir === 'string' && m.subdir ? m.subdir : '/',
    }));
  } catch {
    return null;
  }
}

/** The volume mounts a sandbox has now, by mount path, or null when Platinum cannot say. */
export async function sandboxMountPaths(externalId: string): Promise<string[] | null> {
  const mounts = await sandboxVolumeMounts(externalId);
  return mounts && mounts.map((m) => m.mountPath);
}

const sandboxMount = (externalId: string, mountPath: string) =>
  `/v1/sandboxes/${encodeURIComponent(externalId)}/volumes/${encodeURIComponent(mountPath)}`;

/**
 * Hot-attach a volume to a running sandbox. Platinum answers 201 once the
 * guest mounted it, 202 while the mount is still pending (it lands within
 * seconds); both count as attached. A sandbox mounts only a volume of its own
 * region: another region's answers `volume_in_other_region`.
 */
export async function attachSandboxVolume(
  externalId: string,
  mountPath: string,
  input: { volume: DriveVolume; readOnly: boolean; subdir?: string },
): Promise<void> {
  // A box writes through its mount: the same fence as any write.
  await assertDriveWritable(input.volume);
  try {
    await call(null, sandboxMount(externalId, mountPath), {
      method: 'POST',
      body: JSON.stringify({
        volume: input.volume.name,
        read_only: input.readOnly,
        ...(input.subdir ? { subdir: input.subdir } : {}),
        share: 'node',
      }),
      signal: AbortSignal.timeout(45_000),
    });
  } catch (err) {
    if (!(err instanceof DriveStorageError)) throw err;
    if (err.code === 'quota_exceeded') {
      throw new DriveStorageError(
        409,
        'This session already mounts as many drives as a session can. Take a drive out of it first.',
        'drive_mount_limit',
      );
    }
    if (err.code === 'sandbox_not_running') {
      throw new DriveStorageError(409, 'The session is not running; the drive mounts when it starts', err.code);
    }
    if (err.code === 'path_exists') {
      throw new DriveStorageError(409, 'Another drive is already mounted at that path', err.code);
    }
    if (err.code === 'template_lacks_volume_support') {
      throw new DriveStorageError(409, 'This session’s sandbox image cannot mount drives', err.code);
    }
    throw err;
  }
}

/**
 * Detach one mount from a running (or stopped) sandbox, committing its last
 * changes first. A mount that is already gone counts as detached.
 */
export async function detachSandboxVolume(externalId: string, mountPath: string): Promise<void> {
  try {
    await call(null, sandboxMount(externalId, mountPath), {
      method: 'DELETE',
      signal: AbortSignal.timeout(30_000),
    });
  } catch (err) {
    if (err instanceof DriveStorageError && err.status === 404) return;
    throw err;
  }
}

const shellQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * Unmount a folder path inside the guest when the guest still has something
 * mounted there that Platinum no longer tracks (a VM resumed from memory keeps
 * the mounts its kernel had, after Platinum ended them at the stop).
 */
export async function unmountInGuest(externalId: string, mountPath: string): Promise<void> {
  const q = shellQuote(mountPath);
  await execInSandbox(externalId, `if mountpoint -q ${q}; then umount ${q} 2>/dev/null || umount -l ${q}; fi`);
}

/**
 * Run a short script as root in a running sandbox (the sandbox exec runs as
 * the runtime user, which has passwordless sudo). Throws on any failure.
 */
export async function execInSandbox(externalId: string, script: string, timeoutMs = 20_000): Promise<void> {
  let res: Response;
  try {
    res = await call(null, `/v1/sandboxes/${encodeURIComponent(externalId)}/exec`, {
      method: 'POST',
      body: JSON.stringify({ cmd: ['bash', '-c', `sudo -n bash -c ${shellQuote(script)}`], timeout_ms: timeoutMs }),
      signal: AbortSignal.timeout(timeoutMs + 10_000),
    });
  } catch (err) {
    // The storage error copy is about files; an exec refusal is about the sandbox.
    throw new Error(`exec refused: ${err instanceof DriveStorageError ? `${err.status} ${err.code ?? ''}` : String(err)}`);
  }
  const body = (await res.json().catch(() => ({}))) as { result?: { exit_code?: number; stderr?: string; error?: string } };
  const code = body.result?.exit_code;
  if (code !== 0) throw new Error(`exec exited ${code ?? '?'}: ${(body.result?.stderr ?? body.result?.error ?? '').slice(0, 200)}`);
}
