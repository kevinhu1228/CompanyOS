/**
 * The API's file buckets, whichever store holds them.
 *
 * Every Storage bucket the API reads or writes (`session-attachments`,
 * `staged-files`, `app-artifacts`, `app-sites`, `branding`, `avatars`) is
 * reached through {@link bucketStorage}. It answers with the subset of a
 * supabase-js bucket the callers use, in the same `{ data, error }` shape:
 *
 *   - `KORTIX_STORAGE_BACKEND` unset or `supabase` (the default): the
 *     supabase-js bucket object itself, returned unchanged. Every call is the
 *     call it was before this module existed.
 *   - `KORTIX_STORAGE_BACKEND=s3`: the same bucket on an S3-compatible object
 *     store, through the API's one object store (`./s3.ts`). Errors keep
 *     Supabase's shape (`status`, `statusCode`), so a caller's 404/409/413
 *     handling does not change.
 *
 * Bucket names map through `KORTIX_STORAGE_S3_BUCKETS` (`name=target,...`);
 * an unmapped bucket keeps its name. Object keys are the same in both stores.
 * Every key on the S3 path passes {@link safeObjectKey}, the same way for a
 * write and a read, so a key that fits (every key the API writes today) is
 * used unchanged and an over-long one is found again under its short form.
 */
import { createHash } from 'node:crypto';
import {
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { config } from '../config';
import { ObjectStore } from './s3';
import { bucketCredentials, storagePublicBase } from '../shared/storage-public-base';

/** A failed call, in Supabase Storage's error shape. */
export interface BucketError {
  message: string;
  status?: number;
  statusCode?: string;
}

export type BucketResult<T> = { data: T; error: null } | { data: null; error: BucketError };

/** `download()` resolves to a Blob; `.asStream()` to the body as a stream. */
export interface BucketDownload extends PromiseLike<BucketResult<Blob>> {
  asStream(): PromiseLike<BucketResult<ReadableStream<Uint8Array>>>;
}

export interface SignedUpload {
  signedUrl: string;
  /**
   * Headers the client must send with its PUT, when the store signed them
   * (S3: `content-type`). Absent on Supabase Storage, whose callers keep their
   * own header set.
   */
  headers?: Record<string, string>;
}

export interface BucketStorage {
  upload(
    path: string,
    body: Uint8Array,
    options?: { upsert?: boolean; contentType?: string; cacheControl?: string },
  ): Promise<BucketResult<unknown>>;
  download(path: string, options?: object, parameters?: { signal?: AbortSignal }): BucketDownload;
  /** Missing objects are not an error. */
  remove(paths: string[]): Promise<BucketResult<{ name: string }[]>>;
  /** One level under `prefix`: object and folder names, relative to it. */
  list(prefix: string, options?: { limit?: number }): Promise<BucketResult<{ name: string }[]>>;
  createSignedUrl(
    path: string,
    expiresIn: number,
    options?: { download?: string | boolean },
  ): Promise<BucketResult<{ signedUrl: string }>>;
  /**
   * A URL the client PUTs the object to, without credentials. `contentType`
   * and `contentLength` are signed into the URL on S3 (Supabase ignores them).
   *
   * `createOnly` (S3; Supabase ignores it and keeps its own `upsert` rule):
   * the URL also signs `If-None-Match: *`, so its first successful PUT is its
   * last; the client must send the returned headers. With `upsert: true` the
   * object already at `path` is removed first, so a re-sign of an unfinished
   * upload can write again. Only a caller that knows the upload is unfinished
   * may ask for that.
   */
  createSignedUploadUrl(
    path: string,
    options?: { upsert?: boolean; contentType?: string; contentLength?: number; createOnly?: boolean },
  ): Promise<BucketResult<SignedUpload>>;
  getPublicUrl(path: string): { data: { publicUrl: string } };
}

export type StorageBackend = 'supabase' | 's3';

export function storageBackend(): StorageBackend {
  return config.KORTIX_STORAGE_BACKEND === 's3' ? 's3' : 'supabase';
}

/** S3 signed upload URLs last 1 h: long enough for a 50 MiB upload on a slow
 * link, and the lifetime the prompt attachment flow already reports. */
export const SIGNED_UPLOAD_TTL_SECONDS = 60 * 60;
/** A call without a caller deadline gives up after this. */
const DEFAULT_TIMEOUT_MS = 60_000;
/** The longest name one path component may have on the store's file system. */
export const MAX_KEY_COMPONENT_BYTES = 255;

/**
 * A key every S3-compatible store can hold, file-system backed ones included:
 * no empty component, no trailing `/`, no component over 255 bytes. An
 * over-long component becomes `<prefix>-<sha256 16 hex>` with its extension
 * kept, so it stays readable, stable and distinct. A key that already fits is
 * returned unchanged, which is every key the API writes today.
 *
 * The rest of the rule (a key is never both an object and the prefix of
 * another) is a property of each caller's layout, not of one key: every
 * layout here ends in a leaf name (`.../file`, `.../chunks/<n>`,
 * `<account>/<sha256>`), so no object is ever a folder of another.
 */
export function safeObjectKey(key: string): string {
  const parts = key.split('/').filter((part) => part.length > 0);
  if (parts.length === 0) throw new Error('object key is empty');
  return parts.map(shortComponent).join('/');
}

function shortComponent(part: string): string {
  if (Buffer.byteLength(part, 'utf8') <= MAX_KEY_COMPONENT_BYTES) return part;
  const hash = createHash('sha256').update(part).digest('hex').slice(0, 16);
  const dot = part.lastIndexOf('.');
  const ext = dot > 0 && part.length - dot <= 16 ? part.slice(dot) : '';
  const budget = MAX_KEY_COMPONENT_BYTES - Buffer.byteLength(`-${hash}${ext}`, 'utf8');
  let head = '';
  for (const char of part.slice(0, part.length - ext.length)) {
    if (Buffer.byteLength(head + char, 'utf8') > budget) break;
    head += char;
  }
  return `${head}-${hash}${ext}`;
}

/** Supabase answers a missing object with 404, or 400 + `statusCode: '404'`. */
export function isMissing(error: BucketError | null | undefined): boolean {
  if (!error) return false;
  return (
    error.status === 404 ||
    ['404', 'not_found', 'NoSuchKey', 'NoSuchBucket'].includes(String(error.statusCode)) ||
    /not found|does not exist/i.test(error.message ?? '')
  );
}

function failure(err: unknown): BucketError {
  const status = (err as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode;
  const name = (err as { name?: string })?.name ?? '';
  if (name === 'NoSuchKey' || name === 'NotFound' || status === 404)
    return { message: 'Object not found', status: 404, statusCode: '404' };
  if (name === 'PreconditionFailed' || status === 412)
    return { message: 'The resource already exists', status: 409, statusCode: '409' };
  if (name === 'EntityTooLarge' || status === 413)
    return { message: 'The object exceeded the maximum allowed size', status: 413, statusCode: '413' };
  const message = err instanceof Error ? err.message : String(err);
  return { message, ...(status ? { status, statusCode: String(status) } : {}) };
}

/** RFC 6266 `attachment` with an ASCII fallback and the UTF-8 name. */
export function attachmentDisposition(filename: string): string {
  const ascii = filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

/** `<base>/<bucket>/<key>`, each key component URL-encoded. */
export function publicObjectUrl(base: string, bucket: string, key: string): string {
  // A relative URL would be fetched from the web origin: never hand one out.
  if (!/^https?:\/\/[^/]/i.test(base)) throw new Error('storage public URL base is not an absolute URL');
  const path = key.split('/').map(encodeURIComponent).join('/');
  return `${base.replace(/\/+$/, '')}/${encodeURIComponent(bucket)}/${path}`;
}

/**
 * One bucket on an S3-compatible object store. `publicBase` is the origin a
 * public-read bucket serves anonymous GETs from (`<base>/<bucket>/<key>`).
 */
export function createS3Bucket(
  store: ObjectStore,
  options: { timeoutMs?: number; publicBase?: string } = {},
): BucketStorage {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const signal = (caller?: AbortSignal) => ({ abortSignal: caller ?? AbortSignal.timeout(timeoutMs) });
  async function attempt<T>(run: () => Promise<T>): Promise<BucketResult<T>> {
    try {
      return { data: await run(), error: null };
    } catch (err) {
      return { data: null, error: failure(err) };
    }
  }
  // An endpoint that ignores If-None-Match (publishOnceMode) gets a read
  // first: an existing object answers the 409 an atomic refusal would. Not
  // atomic, so the callers' read-back check stays the last word.
  async function absent(key: string): Promise<void> {
    if (await store.head(key)) throw Object.assign(new Error('object exists'), { name: 'PreconditionFailed', $metadata: { httpStatusCode: 412 } });
  }
  const get = (path: string, caller?: AbortSignal) =>
    store.client().send(new GetObjectCommand({ Bucket: store.bucket, Key: safeObjectKey(path) }), signal(caller));

  return {
    upload: (path, body, opts = {}) =>
      attempt(async () => {
        const key = safeObjectKey(path);
        // Supabase's `upsert: false` refuses an existing object; 412 maps to its 409.
        const conditional = !opts.upsert && store.publishOnce() === 'if-none-match';
        if (!opts.upsert && !conditional) await absent(key);
        await store.client().send(
          new PutObjectCommand({
            Bucket: store.bucket,
            Key: key,
            Body: body,
            ContentType: opts.contentType ?? 'application/octet-stream',
            ...(opts.cacheControl ? { CacheControl: `max-age=${opts.cacheControl}` } : {}),
            ...(conditional ? { IfNoneMatch: '*' } : {}),
          }),
          signal(),
        );
        return { path: key };
      }),
    download(path, _options, parameters) {
      // Lazy, like supabase-js's builder: `.asStream()` never reads the body as a Blob.
      const blob = () =>
        attempt(async () => {
          const res = await get(path, parameters?.signal);
          const bytes = res.Body ? Uint8Array.from(await res.Body.transformToByteArray()) : new Uint8Array();
          // The Blob keeps the stored type, as supabase-js's does.
          return new Blob([bytes], { type: res.ContentType ?? '' });
        });
      return {
        // biome-ignore lint/suspicious/noThenProperty: callers await the download like supabase-js's builder.
        then: (onfulfilled, onrejected) => blob().then(onfulfilled, onrejected),
        asStream: () =>
          attempt(async () => {
            const res = await get(path, parameters?.signal);
            return res.Body
              ? (res.Body.transformToWebStream() as ReadableStream<Uint8Array>)
              : new Blob([]).stream();
          }),
      };
    },
    remove: (paths) =>
      attempt(async () => {
        const removed: { name: string }[] = [];
        for (let i = 0; i < paths.length; i += 1000) {
          // Stored key -> the caller's path, so the answer names what the caller asked for.
          const batch = new Map(paths.slice(i, i + 1000).map((path) => [safeObjectKey(path), path]));
          const res = await store.client().send(
            new DeleteObjectsCommand({
              Bucket: store.bucket,
              Delete: { Objects: [...batch.keys()].map((Key) => ({ Key })), Quiet: false },
            }),
            signal(),
          );
          const refused = (res.Errors ?? []).filter((e) => e.Code !== 'NoSuchKey');
          if (refused.length) throw new Error(`delete refused for ${refused.length} object(s): ${refused[0]?.Code}`);
          for (const item of res.Deleted ?? []) {
            if (item.Key) removed.push({ name: batch.get(item.Key) ?? item.Key });
          }
        }
        return removed;
      }),
    list: (prefix, opts = {}) =>
      attempt(async () => {
        // supabase-js lists 100 names by default.
        const limit = opts.limit ?? 100;
        const base = prefix ? `${prefix.replace(/\/+$/, '')}/` : '';
        const res = await store.client().send(
          new ListObjectsV2Command({ Bucket: store.bucket, Prefix: base, Delimiter: '/', MaxKeys: limit }),
          signal(),
        );
        const names = [
          ...(res.CommonPrefixes ?? []).map((p) => (p.Prefix ?? '').slice(base.length).replace(/\/$/, '')),
          ...(res.Contents ?? []).map((o) => (o.Key ?? '').slice(base.length)),
        ].filter(Boolean);
        return names
          .sort()
          .slice(0, limit)
          .map((name) => ({ name }));
      }),
    createSignedUrl: (path, expiresIn, opts = {}) =>
      attempt(async () => {
        // Supabase refuses to sign a missing object; callers rely on that 404.
        const key = safeObjectKey(path);
        await store.client().send(new HeadObjectCommand({ Bucket: store.bucket, Key: key }), signal());
        const download = opts.download === true ? (path.split('/').pop() ?? path) : opts.download;
        const signedUrl = await getSignedUrl(
          store.presignClient(),
          new GetObjectCommand({
            Bucket: store.bucket,
            Key: key,
            ...(download ? { ResponseContentDisposition: attachmentDisposition(download) } : {}),
          }),
          { expiresIn },
        );
        return { signedUrl };
      }),
    createSignedUploadUrl: (path, opts = {}) =>
      attempt<SignedUpload>(async () => {
        const key = safeObjectKey(path);
        if (opts.createOnly && opts.upsert) {
          await store.client().send(
            new DeleteObjectsCommand({ Bucket: store.bucket, Delete: { Objects: [{ Key: key }], Quiet: true } }),
            signal(),
          );
        }
        // Sign If-None-Match only where the endpoint enforces it; elsewhere the
        // key must be free when the URL is handed out.
        const conditional = opts.createOnly === true && store.publishOnce() === 'if-none-match';
        if (opts.createOnly && !conditional) await absent(key);
        // The SDK hoists these into the query string unless told to sign them as headers.
        const signed = ['content-type', 'content-length', ...(conditional ? ['if-none-match'] : [])];
        const signedUrl = await getSignedUrl(
          store.presignClient(),
          new PutObjectCommand({
            Bucket: store.bucket,
            Key: key,
            ...(opts.contentType ? { ContentType: opts.contentType } : {}),
            ...(opts.contentLength !== undefined ? { ContentLength: opts.contentLength } : {}),
            ...(conditional ? { IfNoneMatch: '*' } : {}),
          }),
          { expiresIn: SIGNED_UPLOAD_TTL_SECONDS, signableHeaders: new Set(signed), unhoistableHeaders: new Set(signed) },
        );
        // `content-length` is the client's to send (a browser sets it from the body).
        const headers: Record<string, string> = {
          ...(opts.contentType ? { 'content-type': opts.contentType } : {}),
          ...(conditional ? { 'if-none-match': '*' } : {}),
        };
        return { signedUrl, headers };
      }),
    getPublicUrl: (path) => ({
      data: { publicUrl: publicObjectUrl(options.publicBase ?? '', store.bucket, safeObjectKey(path)) },
    }),
  };
}

/** `name=target,name=target`: Storage bucket name to S3 bucket name. */
export function parseBucketMap(raw: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const pair of raw.split(',')) {
    const trimmed = pair.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf('=');
    const from = eq > 0 ? trimmed.slice(0, eq).trim() : '';
    const to = eq > 0 ? trimmed.slice(eq + 1).trim() : '';
    if (!from || !to) throw new Error(`KORTIX_STORAGE_S3_BUCKETS: expected name=target, got "${trimmed}"`);
    map.set(from, to);
  }
  return map;
}

/** The S3 bucket that holds Storage bucket `bucket`. */
export function s3BucketName(bucket: string): string {
  return parseBucketMap(config.KORTIX_STORAGE_S3_BUCKETS ?? '').get(bucket) ?? bucket;
}

// replica-local: a memo of S3 clients built from this replica's own config; it holds no shared state.
const s3Stores = new Map<string, ObjectStore>();

/** Forget the memoized stores and their clients: tests that change the endpoint. */
export function __resetStorageStoresForTests(): void {
  s3Stores.clear();
}

/** The object store behind Storage bucket `bucket` on the S3 backend. */
export function s3StoreFor(bucket: string): ObjectStore {
  const name = s3BucketName(bucket);
  // Two logical buckets can map to the same physical name. Never share their signer.
  const cacheKey = JSON.stringify([bucket, name]);
  let store = s3Stores.get(cacheKey);
  if (!store) {
    const scoped = config.KORTIX_STORAGE_S3_BUCKET_CREDENTIALS?.trim();
    const credentials = scoped ? bucketCredentials(scoped, bucket) : undefined;
    store = new ObjectStore(() => ({
      name: `storage ${bucket}`,
      bucket: name,
      region: config.KORTIX_STORAGE_S3_REGION,
      endpoint: config.KORTIX_STORAGE_S3_ENDPOINT,
      publicEndpoint: config.KORTIX_STORAGE_S3_PUBLIC_ENDPOINT,
      forcePathStyle: config.KORTIX_STORAGE_S3_FORCE_PATH_STYLE,
      credentials,
      accessKeyId: config.KORTIX_STORAGE_S3_ACCESS_KEY_ID,
      secretAccessKey: config.KORTIX_STORAGE_S3_SECRET_ACCESS_KEY,
      // Browsers PUT to presigned URLs: a URL must not carry a checksum of no body.
      checksumsWhenRequired: true,
    }));
    s3Stores.set(cacheKey, store);
  }
  return store;
}

/** `<public base>/<s3 bucket>/`: the prefix of every public URL of `bucket` on the S3 backend. */
export function s3PublicBucketPrefix(bucket: string): string {
  return `${publicBase().replace(/\/+$/, '')}/${encodeURIComponent(s3BucketName(bucket))}/`;
}

/** Where public-read objects are served from (an absolute origin; config.ts refuses to start without one). */
function publicBase(): string {
  return storagePublicBase({
    publicUrl: config.KORTIX_STORAGE_S3_PUBLIC_URL,
    publicEndpoint: config.KORTIX_STORAGE_S3_PUBLIC_ENDPOINT,
    endpoint: config.KORTIX_STORAGE_S3_ENDPOINT,
    region: config.KORTIX_STORAGE_S3_REGION,
  });
}

/**
 * The storage for one bucket. Supabase backend: `supabase()`, the caller's own
 * supabase-js bucket, untouched. S3 backend: the mapped S3 bucket.
 */
export function bucketStorage(
  bucket: string,
  supabase: () => BucketStorage,
  options: { timeoutMs?: number } = {},
): BucketStorage {
  if (storageBackend() !== 's3') return supabase();
  return createS3Bucket(s3StoreFor(bucket), { timeoutMs: options.timeoutMs, publicBase: publicBase() });
}
