import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { config } from '../config';
import {
  __resetStorageStoresForTests,
  type BucketStorage,
  bucketStorage,
  createS3Bucket,
  isMissing,
  MAX_KEY_COMPONENT_BYTES,
  parseBucketMap,
  publicObjectUrl,
  s3BucketName,
  s3StoreFor,
  safeObjectKey,
  storageBackend,
} from './bucket-storage';
import { ObjectStore } from './s3';
import { storageBackendProblem, storagePublicBase } from '../shared/storage-public-base';

const SETTINGS = [
  'KORTIX_STORAGE_BACKEND',
  'KORTIX_STORAGE_S3_ENDPOINT',
  'KORTIX_STORAGE_S3_PUBLIC_ENDPOINT',
  'KORTIX_STORAGE_S3_PUBLIC_URL',
  'KORTIX_STORAGE_S3_REGION',
  'KORTIX_STORAGE_S3_FORCE_PATH_STYLE',
  'KORTIX_STORAGE_S3_ACCESS_KEY_ID',
  'KORTIX_STORAGE_S3_SECRET_ACCESS_KEY',
  'KORTIX_STORAGE_S3_BUCKETS',
  'KORTIX_STORAGE_S3_BUCKET_CREDENTIALS',
  'SUPABASE_URL',
  'SUPABASE_SERVICE_ROLE_KEY',
] as const;
let saved: Partial<Record<(typeof SETTINGS)[number], unknown>>;
const settings = config as unknown as Record<string, unknown>;
beforeEach(() => {
  saved = Object.fromEntries(SETTINGS.map((key) => [key, settings[key]]));
  __resetStorageStoresForTests();
});
afterEach(() => {
  for (const key of SETTINGS) settings[key] = saved[key];
});

/** The S3 backend against a synthetic endpoint. Presigning is local: no request leaves. */
function useS3(extra: Partial<Record<(typeof SETTINGS)[number], unknown>> = {}) {
  Object.assign(settings, {
    KORTIX_STORAGE_BACKEND: 's3',
    KORTIX_STORAGE_S3_ENDPOINT: 'https://objects.example.test',
    KORTIX_STORAGE_S3_PUBLIC_ENDPOINT: '',
    KORTIX_STORAGE_S3_PUBLIC_URL: '',
    KORTIX_STORAGE_S3_REGION: 'test-region-1',
    KORTIX_STORAGE_S3_FORCE_PATH_STYLE: true,
    KORTIX_STORAGE_S3_ACCESS_KEY_ID: 'synthetic-access-key',
    KORTIX_STORAGE_S3_SECRET_ACCESS_KEY: 'synthetic-secret-key',
    KORTIX_STORAGE_S3_BUCKETS: '',
    KORTIX_STORAGE_S3_BUCKET_CREDENTIALS: '',
    ...extra,
  });
}

/** Records every command and answers from a scripted queue. */
function fakeClient(answers: Array<unknown | Error>) {
  const sent: Array<{ name: string; input: Record<string, unknown> }> = [];
  const client = {
    send: async (command: { constructor: { name: string }; input: Record<string, unknown> }) => {
      sent.push({ name: command.constructor.name, input: command.input });
      const answer = answers.shift();
      if (answer instanceof Error) throw answer;
      return answer ?? {};
    },
  } as unknown as S3Client;
  return { client, sent };
}

function s3Error(name: string, httpStatusCode: number): Error {
  const error = new Error(name);
  error.name = name;
  (error as { $metadata?: unknown }).$metadata = { httpStatusCode };
  return error;
}

function fakeBucket(answers: Array<unknown | Error>, endpoint?: string) {
  const { client, sent } = fakeClient(answers);
  const presignClient = new S3Client({
    region: 'test-region-1',
    endpoint: 'https://public.example.test',
    forcePathStyle: true,
    credentials: { accessKeyId: 'synthetic-access-key', secretAccessKey: 'synthetic-secret-key' },
  });
  const store = new ObjectStore(() => ({ name: 'test', bucket: 'files', ...(endpoint ? { endpoint } : {}) }), { client, presignClient });
  return { bucket: createS3Bucket(store, { publicBase: 'https://objects.example.test' }), sent };
}

describe('backend selection', () => {
  const supabaseBucket = { marker: 'supabase' } as unknown as BucketStorage;

  test.each(['', 'supabase'])('KORTIX_STORAGE_BACKEND=%p hands back the Supabase bucket itself', (value) => {
    settings.KORTIX_STORAGE_BACKEND = value;
    expect(storageBackend()).toBe('supabase');
    expect(bucketStorage('staged-files', () => supabaseBucket)).toBe(supabaseBucket);
  });

  test('scoped keys sign both API and browser requests by logical bucket and fail closed', async () => {
    const pairs = Object.fromEntries(
      ['avatars', 'branding', 'staged-files', 'app-artifacts', 'session-attachments', 'app-sites'].map((name) => [
        name, { accessKeyId: 'test-' + name, secretAccessKey: 'synthetic-secret-' + name },
      ]),
    );
    useS3({
      KORTIX_STORAGE_S3_BUCKET_CREDENTIALS: JSON.stringify(pairs),
      KORTIX_STORAGE_S3_ACCESS_KEY_ID: '',
      KORTIX_STORAGE_S3_SECRET_ACCESS_KEY: '',
      KORTIX_STORAGE_S3_PUBLIC_ENDPOINT: 'https://public.example.test',
      KORTIX_STORAGE_S3_BUCKETS: 'avatars=external-avatars,branding=external-branding',
    });
    expect(storageBackendProblem(settings)).toBeNull();
    for (const name of ['avatars', 'branding']) {
      const store = s3StoreFor(name);
      for (const client of [store.client(), store.presignClient()]) {
        const url = new URL(await getSignedUrl(client, new PutObjectCommand({ Bucket: store.bucket, Key: 'logo' })));
        expect(url.pathname).toBe('/external-' + name + '/logo');
        expect(url.searchParams.get('X-Amz-Credential')?.split('/')[0]).toBe('test-' + name);
      }
    }
    expect(() => s3StoreFor('external-avatars').client()).toThrow('credential');
    for (const value of ['{', 'null', '{}', JSON.stringify({ ...pairs, avatars: { accessKeyId: 'incomplete' } })]) {
      const problem = storageBackendProblem({ ...settings, KORTIX_STORAGE_S3_BUCKET_CREDENTIALS: value });
      expect(problem?.var).toBe('KORTIX_STORAGE_S3_BUCKET_CREDENTIALS');
      expect(problem?.message).not.toContain('synthetic-secret');
    }
    expect(storageBackendProblem({ ...settings, KORTIX_STORAGE_S3_ACCESS_KEY_ID: 'shared' })?.var).toBe(
      'KORTIX_STORAGE_S3_BUCKET_CREDENTIALS',
    );
  });

  test('s3 builds the bucket on the object store and never touches Supabase', () => {
    useS3();
    let asked = false;
    const bucket = bucketStorage('staged-files', () => {
      asked = true;
      return supabaseBucket;
    });
    expect(storageBackend()).toBe('s3');
    expect(asked).toBe(false);
    expect(bucket).not.toBe(supabaseBucket);
    expect(bucket.getPublicUrl('a/b.png').data.publicUrl).toBe('https://objects.example.test/staged-files/a/b.png');
  });

  test('the bucket map renames only the buckets it names', () => {
    useS3({ KORTIX_STORAGE_S3_BUCKETS: ' avatars = vol-avatars , app-sites=vol_sites ' });
    expect(s3BucketName('avatars')).toBe('vol-avatars');
    expect(s3BucketName('app-sites')).toBe('vol_sites');
    expect(s3BucketName('staged-files')).toBe('staged-files');
    expect(bucketStorage('avatars', () => supabaseBucket).getPublicUrl('u/1.png').data.publicUrl).toBe(
      'https://objects.example.test/vol-avatars/u/1.png',
    );
  });

  test('a malformed bucket map is refused, not guessed', () => {
    expect(() => parseBucketMap('avatars')).toThrow('name=target');
    expect(() => parseBucketMap('=x')).toThrow('name=target');
    expect(parseBucketMap('')).toEqual(new Map());
  });

  test('public URLs use the public URL, then the public endpoint, then the endpoint', () => {
    useS3({ KORTIX_STORAGE_S3_PUBLIC_ENDPOINT: 'https://public.example.test' });
    expect(bucketStorage('branding', () => supabaseBucket).getPublicUrl('x.svg').data.publicUrl).toBe(
      'https://public.example.test/branding/x.svg',
    );
    settings.KORTIX_STORAGE_S3_PUBLIC_URL = 'https://cdn.example.test/';
    expect(bucketStorage('branding', () => supabaseBucket).getPublicUrl('acct/logo a.svg').data.publicUrl).toBe(
      'https://cdn.example.test/branding/acct/logo%20a.svg',
    );
    expect(publicObjectUrl('https://h.test', 'b', 'é/#.txt')).toBe('https://h.test/b/%C3%A9/%23.txt');
  });

  test('with no endpoint the public URL is the regional host of the region, never a relative path', () => {
    useS3({ KORTIX_STORAGE_S3_ENDPOINT: '', KORTIX_STORAGE_S3_PUBLIC_ENDPOINT: '', KORTIX_STORAGE_S3_PUBLIC_URL: '' });
    expect(bucketStorage('branding', () => supabaseBucket).getPublicUrl('account/logo.png').data.publicUrl).toBe(
      'https://s3.test-region-1.amazonaws.com/branding/account/logo.png',
    );
    expect(() => publicObjectUrl('', 'branding', 'account/logo.png')).toThrow('absolute');
  });

  test('startup refuses the S3 backend when no absolute public origin can be derived', () => {
    const base = { KORTIX_STORAGE_BACKEND: 's3' };
    expect(storageBackendProblem({ ...base })?.var).toBe('KORTIX_STORAGE_S3_PUBLIC_URL');
    expect(storageBackendProblem({ ...base, KORTIX_STORAGE_S3_REGION: 'test-region-1' })).toBeNull();
    expect(storageBackendProblem({ ...base, KORTIX_STORAGE_S3_PUBLIC_URL: 'https://cdn.example.test' })).toBeNull();
    expect(storageBackendProblem({ ...base, KORTIX_STORAGE_S3_ENDPOINT: 'https://objects.example.test' })?.var).toBe(
      'KORTIX_STORAGE_S3_ACCESS_KEY_ID',
    );
    expect(storageBackendProblem({})).toBeNull();
    expect(storagePublicBase({ endpoint: 'https://objects.example.test/' })).toBe('https://objects.example.test');
  });
});

describe('safeObjectKey', () => {
  test('a key that fits is unchanged', () => {
    const key = 'prompt-attachments/11111111-1111-4111-8111-111111111111/22222222/file';
    expect(safeObjectKey(key)).toBe(key);
    expect(safeObjectKey(`a/${'x'.repeat(MAX_KEY_COMPONENT_BYTES)}`)).toBe(`a/${'x'.repeat(MAX_KEY_COMPONENT_BYTES)}`);
  });

  test('an over-long component is shortened, stable, distinct, and keeps its extension', () => {
    const long = `${'n'.repeat(300)}.png`;
    const other = `${'n'.repeat(301)}.png`;
    const short = safeObjectKey(`acct/${long}`);
    expect(short.startsWith('acct/n')).toBe(true);
    expect(short.endsWith('.png')).toBe(true);
    expect(Buffer.byteLength(short.split('/')[1]!, 'utf8')).toBeLessThanOrEqual(MAX_KEY_COMPONENT_BYTES);
    expect(safeObjectKey(`acct/${long}`)).toBe(short);
    expect(safeObjectKey(`acct/${other}`)).not.toBe(short);
  });

  test('multibyte names are cut on a character, within 255 bytes', () => {
    const short = safeObjectKey('é'.repeat(200));
    expect(Buffer.byteLength(short, 'utf8')).toBeLessThanOrEqual(MAX_KEY_COMPONENT_BYTES);
    expect(short).not.toContain('�');
  });

  test('no empty component and no trailing slash: a key never names a folder', () => {
    expect(safeObjectKey('a//b/')).toBe('a/b');
    expect(() => safeObjectKey('/')).toThrow('empty');
  });
});

describe('signed upload URL', () => {
  test('a presigned PUT signs the type and length, carries no checksum and no upsert header', async () => {
    useS3();
    const bucket = bucketStorage('staged-files', () => {
      throw new Error('Supabase must not be asked');
    });
    const { data, error } = await bucket.createSignedUploadUrl('prompt-attachments/p/a/file', {
      upsert: false,
      contentType: 'image/png',
      contentLength: 1234,
    });
    expect(error).toBeNull();
    const url = new URL(data!.signedUrl);
    expect(url.origin).toBe('https://objects.example.test');
    expect(url.pathname).toBe('/staged-files/prompt-attachments/p/a/file');
    expect(url.searchParams.get('X-Amz-SignedHeaders')).toBe('content-length;content-type;host');
    expect(Number(url.searchParams.get('X-Amz-Expires'))).toBe(60 * 60);
    expect([...url.searchParams.keys()].some((k) => k.toLowerCase().includes('checksum'))).toBe(false);
    expect(data!.headers).toEqual({ 'content-type': 'image/png' });
  });

  test('create-only signs If-None-Match: a second PUT to the same URL is refused, a re-sign writes again', async () => {
    const server = fakeS3();
    try {
      useS3({ KORTIX_STORAGE_S3_ENDPOINT: server.url, KORTIX_STORAGE_S3_PUBLIC_ENDPOINT: '' });
      const bucket = bucketStorage('staged-files', () => {
        throw new Error('Supabase must not be asked');
      });
      const path = 'prompt-attachments/p/a/file';
      const body = new TextEncoder().encode('first');
      const sign = (upsert: boolean, size = 5) =>
        bucket.createSignedUploadUrl(path, { upsert, contentType: 'text/plain', contentLength: size, createOnly: true });
      const put = (target: { signedUrl: string; headers?: Record<string, string> }, bytes: Uint8Array, headers = target.headers) =>
        fetch(target.signedUrl, { method: 'PUT', headers, body: Buffer.from(bytes) });

      const first = (await sign(false)).data!;
      expect(new URL(first.signedUrl).searchParams.get('X-Amz-SignedHeaders')).toBe(
        'content-length;content-type;host;if-none-match',
      );
      expect(first.headers).toEqual({ 'content-type': 'text/plain', 'if-none-match': '*' });
      expect((await put(first, body)).status).toBe(200);
      // The same URL again: the object exists, so the store refuses it.
      expect((await put(first, new TextEncoder().encode('later'))).status).toBe(412);
      // Dropping the header the URL signed breaks the signature.
      expect((await put(first, body, { 'content-type': 'text/plain' })).status).toBe(403);
      // A different length than the one signed is refused too.
      expect((await put(first, new TextEncoder().encode('longer body'))).status).toBe(403);
      expect(new TextDecoder().decode(server.objects.get(`/staged-files/${path}`))).toBe('first');

      // A re-sign of an unfinished upload clears the stale object, then writes once.
      const again = (await sign(true)).data!;
      expect((await put(again, new TextEncoder().encode('again'))).status).toBe(200);
      expect((await put(again, new TextEncoder().encode('again'))).status).toBe(412);
      expect(new TextDecoder().decode(server.objects.get(`/staged-files/${path}`))).toBe('again');
    } finally {
      server.stop();
    }
  });

  test('a signed download URL names the file and refuses a missing object', async () => {
    const { client } = fakeClient([{}, s3Error('NotFound', 404)]);
    const presignClient = new S3Client({
      region: 'test-region-1',
      endpoint: 'https://public.example.test',
      forcePathStyle: true,
      credentials: { accessKeyId: 'synthetic-access-key', secretAccessKey: 'synthetic-secret-key' },
    });
    const store = new ObjectStore(() => ({ name: 't', bucket: 'files' }), { client, presignClient });
    const bucket = createS3Bucket(store);
    const signed = await bucket.createSignedUrl('a/b', 60, { download: 'résumé.pdf' });
    expect(signed.error).toBeNull();
    const url = new URL(signed.data!.signedUrl);
    expect(url.origin + url.pathname).toBe('https://public.example.test/files/a/b');
    expect(url.searchParams.get('response-content-disposition')).toBe(
      `attachment; filename="r_sum_.pdf"; filename*=UTF-8''r%C3%A9sum%C3%A9.pdf`,
    );
    const missing = await bucket.createSignedUrl('a/missing', 60);
    expect(isMissing(missing.error)).toBe(true);
  });
});

describe('Supabase answer shapes', () => {
  test('upload is create-only unless upsert, and an existing object answers 409', async () => {
    const { bucket, sent } = fakeBucket([s3Error('PreconditionFailed', 412), {}]);
    const refused = await bucket.upload('p/s/a', new Uint8Array([1]), { upsert: false, contentType: 'text/plain' });
    expect(refused.error).toMatchObject({ status: 409, statusCode: '409' });
    expect(sent[0]!.input.IfNoneMatch).toBe('*');
    await bucket.upload('p/s/a', new Uint8Array([1]), { upsert: true, cacheControl: '3600' });
    expect(sent[1]!.input.IfNoneMatch).toBeUndefined();
    expect(sent[1]!.input.CacheControl).toBe('max-age=3600');
  });

  test('an endpoint that ignores If-None-Match is read first, and an existing object answers 409', async () => {
    const endpoint = 'https://ref.example.test/storage/v1/s3';
    const { bucket, sent } = fakeBucket([{ ContentLength: 1 }, s3Error('NotFound', 404), {}], endpoint);
    const refused = await bucket.upload('p/s/a', new Uint8Array([2]), { upsert: false });
    expect(refused.error).toMatchObject({ status: 409, statusCode: '409' });
    expect(sent.map((c) => c.name)).toEqual(['HeadObjectCommand']);
    const created = await bucket.upload('p/s/b', new Uint8Array([2]), { upsert: false });
    expect(created.error).toBeNull();
    expect(sent.map((c) => c.name)).toEqual(['HeadObjectCommand', 'HeadObjectCommand', 'PutObjectCommand']);
    expect(sent[2]!.input.IfNoneMatch).toBeUndefined();
  });

  test('a create-only upload URL on such an endpoint is refused for an existing key and signs no ignored header', async () => {
    const endpoint = 'https://ref.example.test/storage/v1/s3';
    const { bucket } = fakeBucket([{ ContentLength: 1 }, s3Error('NotFound', 404)], endpoint);
    const taken = await bucket.createSignedUploadUrl('a/taken', { contentType: 'text/plain', createOnly: true });
    expect(taken.error).toMatchObject({ status: 409 });
    const free = await bucket.createSignedUploadUrl('a/free', { contentType: 'text/plain', createOnly: true });
    expect(free.error).toBeNull();
    expect(free.data!.headers).toEqual({ 'content-type': 'text/plain' });
    expect(new URL(free.data!.signedUrl).searchParams.get('X-Amz-SignedHeaders')).not.toContain('if-none-match');
  });

  test('download resolves to a typed Blob, a stream on request, and a missing object is 404', async () => {
    const body = (text: string) => ({
      transformToByteArray: async () => new TextEncoder().encode(text),
      transformToWebStream: () => new Blob([text]).stream(),
    });
    const { bucket } = fakeBucket([
      { Body: body('hello'), ContentType: 'text/plain' },
      { Body: body('streamed') },
      s3Error('NoSuchKey', 404),
    ]);
    const blob = await bucket.download('a');
    expect(blob.data?.type.split(';')[0]).toBe('text/plain');
    expect(await blob.data?.text()).toBe('hello');
    const stream = await bucket.download('b').asStream();
    expect(await new Response(stream.data).text()).toBe('streamed');
    const missing = await bucket.download('c');
    expect(missing.error).toMatchObject({ status: 404, statusCode: '404' });
    expect(isMissing(missing.error)).toBe(true);
  });

  test('list answers one level under the prefix, folders included', async () => {
    const { bucket, sent } = fakeBucket([
      { CommonPrefixes: [{ Prefix: 'proj/s2/' }, { Prefix: 'proj/s1/' }], Contents: [{ Key: 'proj/loose' }] },
    ]);
    const { data } = await bucket.list('proj', { limit: 100 });
    expect(data).toEqual([{ name: 'loose' }, { name: 's1' }, { name: 's2' }]);
    expect(sent[0]!.input).toMatchObject({ Prefix: 'proj/', Delimiter: '/', MaxKeys: 100 });
  });

  test('remove names what the caller asked for; a missing key is not a failure, a refusal is', async () => {
    const long = `acct/${'x'.repeat(300)}`;
    const { bucket, sent } = fakeBucket([
      { Deleted: [{ Key: 'a' }, { Key: safeObjectKey(long) }], Errors: [{ Key: 'gone', Code: 'NoSuchKey' }] },
      { Errors: [{ Key: 'b', Code: 'AccessDenied' }] },
    ]);
    const removed = await bucket.remove(['a', long, 'gone']);
    expect(removed.data).toEqual([{ name: 'a' }, { name: long }]);
    expect((sent[0]!.input.Delete as { Objects: { Key: string }[] }).Objects.map((o) => o.Key)).toEqual([
      'a',
      safeObjectKey(long),
      'gone',
    ]);
    const refused = await bucket.remove(['b']);
    expect(refused.error?.message).toContain('AccessDenied');
  });
});

describe('call sites', () => {
  test('staged-files (prompt attachments) follows the switch', async () => {
    Object.assign(settings, { SUPABASE_URL: 'http://supabase.example.test', SUPABASE_SERVICE_ROLE_KEY: 'synthetic' });
    const { storage } = await import('../projects/prompt-attachment-storage');
    settings.KORTIX_STORAGE_BACKEND = '';
    expect(storage().getPublicUrl('x').data.publicUrl).toStartWith('http://supabase.example.test/storage/v1/');
    useS3();
    expect(storage().getPublicUrl('x').data.publicUrl).toBe('https://objects.example.test/staged-files/x');
  });
});

/**
 * A minimal path-style S3 endpoint on loopback: PUT honours `If-None-Match: *`
 * and checks a presigned request against its signature by signing the same
 * request again with the headers it actually carries; POST ?delete removes.
 */
function fakeS3() {
  const objects = new Map<string, Uint8Array>();
  const signer = (endpoint: string) =>
    new S3Client({
      region: 'test-region-1',
      endpoint,
      forcePathStyle: true,
      credentials: { accessKeyId: 'synthetic-access-key', secretAccessKey: 'synthetic-secret-key' },
      requestChecksumCalculation: 'WHEN_REQUIRED',
    });
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request) {
      const url = new URL(request.url);
      const path = decodeURIComponent(url.pathname);
      if (request.method === 'POST' && url.searchParams.has('delete')) {
        const xml = await request.text();
        const bucket = path.replace(/\/$/, '');
        for (const match of xml.matchAll(/<Key>([^<]*)<\/Key>/g)) objects.delete(`${bucket}/${match[1]}`);
        return new Response('<?xml version="1.0" encoding="UTF-8"?><DeleteResult></DeleteResult>', {
          headers: { 'content-type': 'application/xml' },
        });
      }
      if (request.method !== 'PUT') return new Response(null, { status: 405 });
      const signedHeaders = (url.searchParams.get('X-Amz-SignedHeaders') ?? '').split(';');
      const bytes = new Uint8Array(await request.arrayBuffer());
      const [, bucket, ...rest] = path.split('/');
      const header = (name: string) => request.headers.get(name) ?? undefined;
      const date = url.searchParams.get('X-Amz-Date')!;
      const signingDate = new Date(
        `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}T${date.slice(9, 11)}:${date.slice(11, 13)}:${date.slice(13, 15)}Z`,
      );
      const expected = new URL(
        await getSignedUrl(
          signer(`${url.protocol}//${url.host}`),
          new PutObjectCommand({
            Bucket: bucket,
            Key: rest.join('/'),
            ContentType: signedHeaders.includes('content-type') ? header('content-type') : undefined,
            ContentLength: signedHeaders.includes('content-length') ? bytes.byteLength : undefined,
            IfNoneMatch: signedHeaders.includes('if-none-match') ? header('if-none-match') : undefined,
          }),
          {
            expiresIn: Number(url.searchParams.get('X-Amz-Expires')),
            signingDate,
            signableHeaders: new Set(signedHeaders),
            unhoistableHeaders: new Set(signedHeaders),
          },
        ),
      );
      if (expected.searchParams.get('X-Amz-Signature') !== url.searchParams.get('X-Amz-Signature'))
        return new Response('SignatureDoesNotMatch', { status: 403 });
      if (request.headers.get('if-none-match') === '*' && objects.has(path))
        return new Response('PreconditionFailed', { status: 412 });
      objects.set(path, bytes);
      return new Response(null, { status: 200, headers: { etag: '"synthetic"' } });
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, objects, stop: () => server.stop(true) };
}
