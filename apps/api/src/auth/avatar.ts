import { sql } from 'drizzle-orm';
import sharp from 'sharp';
import { bucketStorage, storageBackend, type BucketStorage } from '../object-store/bucket-storage';
import { db } from '../shared/db';
import { getSupabase } from '../shared/supabase';

const avatars = () => bucketStorage('avatars', () => getSupabase().storage.from('avatars'));

async function deleteAvatarsIn(bucket: BucketStorage, userId: string): Promise<void> {
  let previous = '';
  for (;;) {
    const { data, error } = await bucket.list(userId, { limit: 100 });
    if (error) throw error;
    if (!data?.length) return;
    const names = data.map(file => file.name).join('\n');
    if (names === previous) throw new Error('Avatar storage cleanup did not complete');
    previous = names;
    const removed = await bucket.remove(data.map(file => `${userId}/${file.name}`));
    if (removed.error) throw removed.error;
  }
}

// Older mobile clients wrote <uid>-<timestamp>.<ext> at the bucket root.
// The object key alone does not establish ownership. Only Supabase keeps
// uploader IDs for these objects. Remove its copy last so retries retain proof.
async function removeLegacyAvatars(userId: string, target: BucketStorage) {
  const source = getSupabase().storage.from('avatars');
  const prefix = userId + '-';
  const probe = await source.list('', { search: prefix, limit: 1 });
  if (probe.error) throw probe.error;
  if (!probe.data?.length) return;
  const rows = await db.execute<{ name: string; owner_id: string | null }>(sql`
    SELECT name, owner_id FROM storage.objects
    WHERE bucket_id = 'avatars' AND starts_with(name, ${prefix})
  `);
  const names = rows
    .filter(row => row.owner_id === userId && row.name.startsWith(prefix)
      && /^\d{13}\.[a-z0-9]{1,8}$/i.test(row.name.slice(prefix.length)))
    .map(row => row.name);
  for (let i = 0; i < names.length; i += 100) {
    const batch = names.slice(i, i + 100);
    if (storageBackend() === 's3') {
      const copy = await target.remove(batch);
      if (copy.error) throw copy.error;
    }
    const original = await source.remove(batch);
    if (original.error) throw original.error;
  }
}

export async function removeAvatar(userId: string, options: { eraseAccount?: boolean } = {}) {
  const target = avatars();
  await deleteAvatarsIn(target, userId);
  if (options.eraseAccount && storageBackend() === 's3') {
    await deleteAvatarsIn(getSupabase().storage.from('avatars'), userId);
  }
  await removeLegacyAvatars(userId, target);
}

// Never accept a client-supplied path. Re-encode a bounded raster to strip
// metadata and keep active content out of the public avatars bucket.
export async function storeAvatar(userId: string, bytes: Uint8Array) {
  let png: Buffer;
  try {
    const image = sharp(bytes, { limitInputPixels: 24_000_000 });
    const { format } = await image.metadata();
    if (!['png', 'jpeg', 'webp', 'gif', 'heif'].includes(format ?? '')) return null;
    png = await image.rotate().resize(512, 512, { fit: 'inside', withoutEnlargement: true }).png().toBuffer();
  } catch {
    return null;
  }
  const path = `${userId}/profile.png`;
  const bucket = avatars();
  const { error } = await bucket.upload(path, png, { contentType: 'image/png', upsert: true, cacheControl: '0' });
  if (error) throw error;
  const url = new URL(bucket.getPublicUrl(path).data.publicUrl);
  url.searchParams.set('v', crypto.randomUUID());
  return url.toString();
}
