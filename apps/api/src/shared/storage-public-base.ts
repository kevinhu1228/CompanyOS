/**
 * Where anonymous reads of a public bucket go on the S3 storage backend
 * (`KORTIX_STORAGE_BACKEND=s3`). Pure and config-free, so `config.ts` can
 * refuse to start without one and `bucket-storage.ts` can build URLs from it.
 */
export interface StoragePublicBaseInput {
  publicUrl?: string;
  publicEndpoint?: string;
  endpoint?: string;
  region?: string;
}

/**
 * An absolute origin, path-style (`<base>/<bucket>/<key>`): the public URL,
 * else the public endpoint, else the endpoint, else the regional AWS host of
 * `region`. Empty when none of them gives one: the caller refuses that, since
 * a relative URL would be fetched from the web origin.
 */
export function storagePublicBase(input: StoragePublicBaseInput): string {
  for (const candidate of [input.publicUrl, input.publicEndpoint, input.endpoint]) {
    const value = (candidate ?? '').trim().replace(/\/+$/, '');
    if (/^https?:\/\/[^/]+/i.test(value)) return value;
  }
  const region = (input.region ?? '').trim();
  return /^[a-z0-9-]+$/.test(region) ? `https://s3.${region}.amazonaws.com` : '';
}

const STORAGE_BUCKETS = ['avatars', 'branding', 'app-sites', 'app-artifacts', 'staged-files', 'session-attachments'];

/** Resolve by logical name, before applying any physical bucket aliases.
 * Reject incomplete maps without exposing secrets in validation errors. */
export function bucketCredentials(raw: string, bucket: string): { accessKeyId: string; secretAccessKey: string } {
  let pairs: unknown;
  try {
    pairs = JSON.parse(raw);
  } catch {
    throw new Error('Invalid storage bucket credentials');
  }
  if (!pairs || typeof pairs !== 'object' || !Object.hasOwn(pairs, bucket) || !STORAGE_BUCKETS.includes(bucket)) {
    throw new Error('Missing storage bucket credentials');
  }
  const pair = (pairs as Record<string, { accessKeyId?: unknown; secretAccessKey?: unknown }>)[bucket];
  const id = pair?.accessKeyId;
  const secret = pair?.secretAccessKey;
  if (typeof id !== 'string' || !id.trim() || typeof secret !== 'string' || !secret.trim()) {
    throw new Error('Incomplete storage bucket credentials');
  }
  return { accessKeyId: id.trim(), secretAccessKey: secret.trim() };
}

/** Why the S3 storage backend cannot start with these settings, or null. */
export function storageBackendProblem(raw: Record<string, unknown>): { var: string; message: string } | null {
  if (String(raw.KORTIX_STORAGE_BACKEND ?? '').trim() !== 's3') return null;
  const str = (key: string) => String(raw[key] ?? '').trim();
  const base = storagePublicBase({
    publicUrl: str('KORTIX_STORAGE_S3_PUBLIC_URL'),
    publicEndpoint: str('KORTIX_STORAGE_S3_PUBLIC_ENDPOINT'),
    endpoint: str('KORTIX_STORAGE_S3_ENDPOINT'),
    region: str('KORTIX_STORAGE_S3_REGION'),
  });
  if (!base) {
    return {
      var: 'KORTIX_STORAGE_S3_PUBLIC_URL',
      message:
        'Required with KORTIX_STORAGE_BACKEND=s3 when no endpoint or region is set: public file URLs need an absolute origin',
    };
  }
  const scoped = str('KORTIX_STORAGE_S3_BUCKET_CREDENTIALS');
  if (scoped) {
    const field = 'KORTIX_STORAGE_S3_BUCKET_CREDENTIALS';
    if (str('KORTIX_STORAGE_S3_ACCESS_KEY_ID') || str('KORTIX_STORAGE_S3_SECRET_ACCESS_KEY')) {
      return { var: field, message: 'Remove the shared S3 key pair when using bucket credentials' };
    }
    try {
      for (const bucket of STORAGE_BUCKETS) bucketCredentials(scoped, bucket);
    } catch {
      return { var: field, message: 'Provide an accessKeyId and secretAccessKey for each of ' + STORAGE_BUCKETS.join(', ') };
    }
    return null;
  }
  if (str('KORTIX_STORAGE_S3_ENDPOINT') && !(str('KORTIX_STORAGE_S3_ACCESS_KEY_ID') && str('KORTIX_STORAGE_S3_SECRET_ACCESS_KEY'))) {
    return {
      var: 'KORTIX_STORAGE_S3_ACCESS_KEY_ID',
      message:
        'Required with KORTIX_STORAGE_S3_ENDPOINT: an S3-compatible endpoint has no AWS task role to fall back to',
    };
  }
  return null;
}
