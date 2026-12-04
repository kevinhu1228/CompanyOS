'use client';

import { useFeatureFlag } from '@kortix/sdk/react';
import { useInfiniteQuery } from '@tanstack/react-query';

import { useProjectContext } from './context';
import { fileListQueryOptions } from './hooks/use-file-list';

/** A config volume version id: `vc_` and 26 ULID characters, as the API's `VOLUME_VERSION_ID`. A git commit id is hex. */
const CONFIG_VERSION_ID = /^vc_[0-9A-HJKMNP-TV-Z]{26}$/;

/** True for a config volume version id (`vc_…`), false for a git commit id. */
export function isConfigVersionId(id: string | null | undefined): boolean {
  return !!id && CONFIG_VERSION_ID.test(id);
}

/**
 * The short label of a version, as the API answers `short_hash`: `vc_` and the
 * id's last 7 characters for a config volume version (its first characters are
 * its save time, shared by versions saved close together), the first 7 for a
 * git commit.
 */
export function shortVersionLabel(id: string): string {
  return isConfigVersionId(id) ? `vc_${id.slice(-7)}` : id.slice(0, 7);
}

/** The folder the Files tree opens first: its listing is the one this reads. */
const ROOT = '/workspace';

/**
 * Whether the config volume answers the workspace's files at `ref`: the
 * store the root folder's listing names (`source` of `GET files?depth=1`),
 * the same query the Files tree runs, so it costs no request of its own
 * there. The API serves the volume only when the `config_volume` flag is on
 * AND the volume holds a version (the import made one); with the flag on and
 * no version yet, git answers and takes writes. So the flag alone never
 * says: with it off nothing is fetched and the answer is false, with it on
 * the listing decides. `undefined` while that listing is pending; false when
 * it failed, or when an older API names no store.
 *
 * `enabled: false`: the caller does not use the answer now (a source that is
 * not in use), so no listing is sent; the answer is false, also when another
 * caller's listing answered and the cache holds it.
 */
export function useConfigVolumeServedAt(projectId: string, ref: string, opts?: { enabled?: boolean }): boolean | undefined {
  const flag = useFeatureFlag(projectId, 'config_volume').enabled;
  const listing = useInfiniteQuery({ ...fileListQueryOptions(projectId, ref, ROOT), enabled: flag && !!projectId && !!ref && opts?.enabled !== false });
  if (!flag || opts?.enabled === false) return false;
  if (listing.isPending && listing.fetchStatus !== 'idle') return undefined;
  return listing.data?.pages[0]?.source === 'config_volume';
}

/**
 * The workspace serves the files the provider reads (its project and `ref`)
 * from its config volume: the file routes read versions, not branches, and
 * refuse every file write. False until the root listing answers (see
 * {@link useConfigVolumeServedAt}), and while `enabled` is false.
 */
export function useConfigVolumeServed(opts?: { enabled?: boolean }): boolean {
  const ctx = useProjectContext();
  return useConfigVolumeServedAt(ctx?.projectId ?? '', ctx?.ref ?? '', opts) === true;
}
