'use client';

import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import {
  createArtifact,
  listArtifactFolders, createArtifactFolder, updateArtifactFolder, deleteArtifactFolder,
  type ArtifactFolderInput,
  deleteArtifact,
  getArtifact,
  listArtifactTypes,
  listArtifactVersions,
  listArtifacts,
  readArtifactFile,
  saveArtifact,
  shareArtifactPath,
  restoreArtifactVersion,
  setArtifactPinned,
  updateArtifact,
  type ArtifactDetail,
  type ListArtifactsOptions,
  type PublishArtifactInput,
  type SaveArtifactInput,
  type ShareArtifactPathInput,
  type UpdateArtifactInput,
} from '../core/rest/projects-client';
import { contract } from './query-contracts';
import { qk } from './query-keys';

/** The project's artifacts the caller may view, newest change first. */
export function useArtifacts(
  projectId: string | null | undefined,
  filter: ListArtifactsOptions = {},
) {
  return useQuery({
    queryKey: qk.project.artifactList(projectId ?? '', JSON.stringify(filter)),
    queryFn: () => listArtifacts(projectId as string, filter),
    enabled: !!projectId,
    // A new filter keeps the cards (and their loaded previews) until the next list arrives.
    placeholderData: (prev, previousQuery) => {
      if (previousQuery?.queryKey[2] !== projectId) return undefined;
      const previousFilter = previousQuery?.queryKey.at(-1);
      if (typeof previousFilter !== 'string') return undefined;
      const previousFolder = JSON.parse(previousFilter).folder_id;
      const rootScope = (folder: string | undefined) => folder === undefined || folder === 'root';
      return previousFolder === filter.folder_id || (rootScope(previousFolder) && rootScope(filter.folder_id)) ? prev : undefined;
    },
    ...contract('inventory'),
    refetchInterval: 10_000,
    refetchIntervalInBackground: false,
  });
}

/** One artifact now, or at a version (a Files commit), with its files and a signed `view_url`. */
export function useArtifact(projectId: string | null | undefined, artifactId: string | null | undefined, version?: string, options: { live?: boolean } = {}) {
  const result = useQuery({
    queryKey: qk.project.artifact(projectId ?? '', artifactId ?? '', version ?? 'current'),
    queryFn: () => getArtifact(projectId as string, artifactId as string, version ? { version } : {}),
    enabled: !!projectId && !!artifactId,
    ...contract('inventory'),
    // File edits outside this session have no artifact event; revalidate only visible current details.
    refetchInterval: (query) => !options.live || version || isRevoked(query.state.error) ? false : 5_000,
    refetchIntervalInBackground: false,
  });
  // Keep the error entry: removing an observed query would start another fetch.
  return isRevoked(result.error) ? { ...result, data: undefined } : result;
}

function isRevoked(error: unknown): boolean {
  const status = error instanceof Error && 'status' in error ? error.status : undefined;
  return status === 403 || status === 404;
}

/** The text a doc shows: the entry at `version.id` (an old version) or at `entry_version` (now). */
function textVersion(artifact: Pick<ArtifactDetail, 'entry_version' | 'version'>): string {
  return artifact.version.id ?? artifact.entry_version ?? 'none';
}

/**
 * Historical reads are pinned and immutable. Current content is fetched without
 * a version: it can race the detail read, so it must be stale on the next open.
 */
export function useArtifactText(projectId: string | null | undefined, artifact: ArtifactDetail | null | undefined) {
  return useQuery({
    queryKey: qk.project.artifactText(projectId ?? '', artifact?.artifact_id ?? '', artifact ? textVersion(artifact) : ''),
    queryFn: () => readText(projectId as string, artifact as ArtifactDetail),
    enabled: !!projectId && !!artifact,
    staleTime: artifact?.version.id ? Infinity : 0,
  });
}

function readText(projectId: string, artifact: ArtifactDetail): Promise<string> {
  return readArtifactFile(projectId, artifact.artifact_id, artifact.version.id ? { version: artifact.version.id } : {}).then((blob) => blob.text());
}

/**
 * Warm everything opening an artifact reads: its detail and, for a doc, its
 * Markdown. Hosts call it ahead of a click (a preloader, a hover), so the
 * viewer opens without a request.
 */
export async function prefetchArtifact(queryClient: QueryClient, projectId: string, artifactId: string): Promise<void> {
  const detail = await queryClient.fetchQuery({
    queryKey: qk.project.artifact(projectId, artifactId),
    queryFn: () => getArtifact(projectId, artifactId),
    ...contract('inventory'),
  });
  // Clearing/removing the detail is a lifecycle boundary (delete, logout, workspace reset).
  if (queryClient.getQueryData(qk.project.artifact(projectId, artifactId)) !== detail || detail.type !== 'doc') return;
  await queryClient.prefetchQuery({
    queryKey: qk.project.artifactText(projectId, artifactId, textVersion(detail)),
    queryFn: () => readText(projectId, detail),
    staleTime: detail.version.id ? Infinity : 0,
  });
}

/**
 * After a create: the new artifact's detail, and for a doc the Markdown just
 * written, so navigating to it opens without a request.
 */
export function seedCreatedArtifact(
  queryClient: QueryClient,
  projectId: string,
  created: ArtifactDetail,
  input: Pick<PublishArtifactInput, 'files'>,
): void {
  queryClient.setQueryData(qk.project.artifact(projectId, created.artifact_id, 'current'), created);
  seedSavedText(queryClient, projectId, created, input);
}

/** After a doc save: the Markdown just written is the text of the new entry version. */
export function seedSavedText(
  queryClient: QueryClient,
  projectId: string,
  saved: Pick<ArtifactDetail, 'artifact_id' | 'type' | 'entry' | 'entry_version'>,
  input: Pick<SaveArtifactInput, 'files'>,
): void {
  const content = input.files[saved.entry]?.content;
  if (saved.type !== 'doc' || typeof content !== 'string' || !saved.entry_version) return;
  queryClient.setQueryData(qk.project.artifactText(projectId, saved.artifact_id, saved.entry_version), content);
}

export function useArtifactVersions(projectId: string | null | undefined, artifactId: string | null | undefined, enabled = true) {
  return useQuery({
    queryKey: qk.project.artifactVersions(projectId ?? '', artifactId ?? ''),
    queryFn: () => listArtifactVersions(projectId as string, artifactId as string),
    enabled: enabled && !!projectId && !!artifactId,
    ...contract('inventory'),
  });
}

/** The types, their format and a starter page. They change only with a deploy. */
export function useArtifactTypes(projectId: string | null | undefined) {
  return useQuery({
    queryKey: qk.project.artifactTypes(projectId ?? ''),
    queryFn: () => listArtifactTypes(projectId as string),
    enabled: !!projectId,
    ...contract('config'),
  });
}

/** Every write; each one refreshes the gallery and the open artifact. */
export function useArtifactMutations(projectId: string) {
  const qc = useQueryClient();
  const refreshList = () => qc.invalidateQueries({ queryKey: [...qk.project.artifacts(projectId), 'list'] });
  const refresh = () => qc.invalidateQueries({ queryKey: qk.project.artifacts(projectId) });
  const opts = { onSuccess: refresh };
  return {
    create: useMutation({
      mutationFn: (input: PublishArtifactInput) => createArtifact(projectId, input),
      onSuccess: (created, input) => {
        seedCreatedArtifact(qc, projectId, created, input);
        return refresh();
      },
    }),
    share: useMutation({ mutationFn: (input: ShareArtifactPathInput) => shareArtifactPath(projectId, input), ...opts }),
    save: useMutation({
      mutationFn: ({ artifactId, ...input }: SaveArtifactInput & { artifactId: string }) => saveArtifact(projectId, artifactId, input),
      // The editor owns save errors (status line, conflict actions): no second, generic toast.
      onError: () => {},
      onSuccess: async (saved, input) => {
        await qc.cancelQueries({ queryKey: qk.project.artifact(projectId, saved.artifact_id) });
        seedSavedText(qc, projectId, saved, input);
        qc.setQueryData(qk.project.artifact(projectId, saved.artifact_id), saved);
        return Promise.all([refreshList(), qc.invalidateQueries({ queryKey: qk.project.artifactVersions(projectId, saved.artifact_id) })]);
      },
    }),
    update: useMutation({
      mutationFn: ({ artifactId, ...input }: UpdateArtifactInput & { artifactId: string }) => updateArtifact(projectId, artifactId, input),
      ...opts,
    }),
    remove: useMutation({
      mutationFn: (artifactId: string) => deleteArtifact(projectId, artifactId),
      onSuccess: async (_, artifactId) => {
        const detailKey = qk.project.artifact(projectId, artifactId).slice(0, -1);
        const textKey = qk.project.artifactText(projectId, artifactId, '').slice(0, -1);
        await Promise.all([qc.cancelQueries({ queryKey: detailKey }), qc.cancelQueries({ queryKey: textKey })]);
        qc.removeQueries({ queryKey: detailKey });
        qc.removeQueries({ queryKey: textKey });
        qc.removeQueries({ queryKey: qk.project.artifactVersions(projectId, artifactId) });
        return refreshList();
      },
    }),
    pin: useMutation({
      mutationFn: ({ artifactId, pinned }: { artifactId: string; pinned: boolean }) => setArtifactPinned(projectId, artifactId, pinned),
      ...opts,
    }),
    restore: useMutation({
      mutationFn: ({ artifactId, version }: { artifactId: string; version: string }) => restoreArtifactVersion(projectId, artifactId, version),
      ...opts,
    }),
  };
}

/** Workspace-visible gallery folders, separate from Files paths. */
/** `projectId` null: no request (a host that has not confirmed Artifacts yet fails closed). */
export function useArtifactFolders(projectId: string | null | undefined) {
  return useQuery({
    queryKey: [...qk.project.artifacts(projectId ?? ''), 'folders'],
    queryFn: () => listArtifactFolders(projectId as string),
    enabled: !!projectId,
    ...contract('inventory'),
  });
}
export function useArtifactFolderMutations(projectId: string) {
  const qc = useQueryClient();
  const onSuccess = () => qc.invalidateQueries({ queryKey: qk.project.artifacts(projectId) });
  return {
    create: useMutation({ mutationFn: (input: ArtifactFolderInput) => createArtifactFolder(projectId, input), onSuccess }),
    update: useMutation({ mutationFn: ({ folderId, ...input }: Partial<ArtifactFolderInput> & { folderId: string }) => updateArtifactFolder(projectId, folderId, input), onSuccess }),
    // A deleted folder's artifacts and Apps move up one level: both lists change. The App list only:
    // its key also holds each App's access session, and re-minting those reloads every preview.
    remove: useMutation({
      mutationFn: (folderId: string) => deleteArtifactFolder(projectId, folderId),
      onSuccess: () => {
        const apps = qk.project.apps(projectId);
        return Promise.all([onSuccess(), qc.invalidateQueries({ queryKey: apps, predicate: (q) => q.queryKey[apps.length + 1] !== 'access' })]);
      },
    }),
  };
}
