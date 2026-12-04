// Artifacts: paths in the project's Files volume
// shared as a `doc` (a Markdown file people edit in place) or an `html` page
// (a file, or a folder with index.html: decks, dashboards, mockups, tools).
// The files are plain files in Files; their history is the Files commit log
// (`listArtifactVersions`). `listArtifactTypes` has each format and a starter. Visibility: private (the creator and
// `shared_with_user_ids`), project (every member), public (anyone with the
// link). Permissions: `project.artifact.read` (read), `.write` (publish,
// save, your own sharing), `.manage` (anyone's sharing), `.public` (public links).

import { ApiError, backendApi } from '../../http/api-client';
import { authenticatedFetch } from '../../http/auth';
import { appendQuery, platformApiBase } from '../../http/url';
import { platformConfig } from '../../http/config';
import type { SessionParticipants } from './sessions';
import { unwrap } from './shared';

/** `doc`: a document Kortix styles and people edit in place. `html`: any page or bundle, served as written. */
export type ArtifactType = 'doc' | 'html';
/**
 * What an artifact is, for the gallery: a finer label than `type`. `doc` goes
 * only with type `doc`; `slides` (a deck), `sheet` (a spreadsheet-like table),
 * `pdf` and `page` (any other page) only with `html`. The server answers 400
 * `kind_mismatch` otherwise.
 */
export type ArtifactKind = 'slides' | 'sheet' | 'doc' | 'pdf' | 'page';
export type ArtifactVisibility = 'private' | 'project' | 'public';
export type ArtifactListScope = 'all' | 'mine' | 'shared' | 'pinned';

export interface ArtifactPerson {
  user_id: string;
  name: string | null;
  email: string | null;
  avatar_url: string | null;
}

export interface Artifact {
  artifact_id: string;
  /** Gallery folder only; does not change Files paths or access. */
  folder_id?: string | null;
  project_id: string;
  title: string;
  description: string | null;
  type: ArtifactType;
  /**
   * The kind the publisher named, else derived by the server: `doc` for a doc,
   * `pdf` for a .pdf entry, else `page`. Never null. Older servers omit it.
   */
  kind?: ArtifactKind;
  /** The shared path in Files: a folder, or a single file. */
  path: string;
  /** The page a reader opens: `index.md` / `index.html` in a folder, or the file's name. */
  entry: string;
  visibility: ArtifactVisibility;
  shared_with_user_ids: string[];
  /** Pinned by the caller. */
  pinned: boolean;
  created_by: ArtifactPerson;
  created_by_session_id: string | null;
  /** The caller may share, rename or unshare it. */
  can_manage: boolean;
  /** Signed URL of the current state, valid 12 h. Embed it in an iframe. */
  view_url: string;
  /** The artifact in the Kortix app. */
  web_url: string;
  /** Anyone-with-the-link page, when public. */
  public_url: string | null;
  /** The raw page without Kortix chrome, when public. */
  public_content_url: string | null;
  /** The space it is grouped in (see `ResourceBinding`), or null. Older servers omit it. */
  space?: string | null;
  /** The agent that owns it: by default the agent of the session that published it. Older servers omit it. */
  agent?: string | null;
  created_at: string;
  updated_at: string;
}

/** Where an artifact is grouped. Grouping only: it grants nothing. Null clears a field. */
export interface ArtifactBindingInput {
  folder_id?: string | null;
  /** A space slug. */
  space?: string | null;
  /** An agent name. Default on publish/share from a session: that session's agent. */
  agent?: string | null;
}

export interface ListArtifactsOptions {
  /** Omit for all folders; use root for unfiled artifacts. */
  folder_id?: string;
  scope?: ArtifactListScope;
  type?: ArtifactType;
  q?: string;
  limit?: number;
  /** Only artifacts in this space. With `agents`: bound to the space, or unbound to a space and owned by one of `agents`. */
  space?: string;
  /** The agents of `space` (`agentsInSpace`), so the server needs no manifest. */
  agents?: string[];
  /** Only artifacts with no space and no agent (project-wide). */
  unbound?: boolean;
}

export interface ArtifactFile {
  /** Content revision for live bundle refresh; older servers may omit it. */
  revision?: string;
  path: string;
  size: number;
  content_type: string;
}

/** One save of the artifact, read from the Files commit log. */
export interface ArtifactVersion {
  /** The Files commit that made it: pass it as `version` to read or restore it. */
  id: string;
  /** 1 for the oldest save the history returns. */
  number: number;
  created_at: string;
}

export interface ArtifactDetail extends Artifact {
  /** The caller may write its files (write access to its path in Files). */
  can_edit: boolean;
  /** The entry file's version now: pass it as `base_version` when you save. */
  entry_version: string | null;
  version: { id: string | null; files: ArtifactFile[]; view_url: string };
  /** Who can open it, owner first, in a session's participants shape. Only on a read (`getArtifact`). */
  participants?: SessionParticipants;
}

export interface ArtifactTypeInfo {
  type: ArtifactType;
  name: string;
  description: string;
  /** How to write this type, in Markdown. */
  format: string;
  /** A complete example. */
  starter: string;
}

/** One file of a publish: text, or bytes as base64. */
export interface ArtifactFileInput {
  content?: string;
  content_base64?: string;
}

export interface PublishArtifactInput extends ArtifactBindingInput {
  title?: string;
  description?: string | null;
  /** Default private. */
  visibility?: ArtifactVisibility;
  /** What it is. Default: derived (`doc` for index.md, else `page`). */
  kind?: ArtifactKind;
  /** path → file. `index.md` makes a doc, `index.html` a page. Stored in your folder in Files. */
  files: Record<string, ArtifactFileInput>;
}

export interface ShareArtifactPathInput extends ArtifactBindingInput {
  /** A path in Files: a .md or .html file, or a folder with index.md or index.html. */
  path: string;
  title?: string;
  description?: string | null;
  visibility?: ArtifactVisibility;
  kind?: ArtifactKind;
}

export interface SaveArtifactInput {
  title?: string;
  description?: string | null;
  /** Mark what it is now, e.g. `slides` once a page became a deck. Unset: unchanged. */
  kind?: ArtifactKind;
  /** path → file, written into the artifact in Files. */
  files: Record<string, ArtifactFileInput>;
  /** The `entry_version` you edited; a newer save fails with 409 `version_conflict`. */
  base_version?: string;
}

export interface UpdateArtifactInput extends ArtifactBindingInput {
  title?: string;
  description?: string | null;
  visibility?: ArtifactVisibility;
  /** Unset: unchanged. */
  kind?: ArtifactKind;
  /** People who may view a private artifact. Replaces the list. */
  shared_with_user_ids?: string[];
}

const base = (projectId: string) => `/workspaces/${projectId}/artifacts`;

export async function listArtifactTypes(projectId: string) {
  return unwrap(await backendApi.get<{ types: ArtifactTypeInfo[] }>(`${base(projectId)}/types`)).types;
}

export async function listArtifacts(projectId: string, options: ListArtifactsOptions = {}) {
  const { agents, unbound, ...rest } = options;
  // The one URLSearchParams build left in the unit: repeated `agent` keys,
  // appendQuery cannot encode those and the rest keeps the options record's order.
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(rest)) {
    if (value !== undefined && value !== '') search.set(key, String(value));
  }
  for (const agent of agents ?? []) search.append('agent', agent);
  if (unbound) search.set('unbound', '1');
  const text = search.toString();
  return unwrap(await backendApi.get<{ artifacts: Artifact[] }>(`${base(projectId)}${text ? `?${text}` : ''}`)).artifacts;
}

/** A web page as a doc's link card shows it. Nulls where the page says nothing (or could not be read). */
export interface LinkPreview {
  url: string;
  title: string | null;
  description: string | null;
  site_name: string | null;
  /** The page's og:image, https only. */
  image_url: string | null;
}

/**
 * Read a web page's title, description and image, through the API (a browser
 * cannot read another site's page). Public addresses only; a page that cannot
 * be read answers nulls.
 */
export async function getLinkPreview(projectId: string, url: string) {
  return unwrap(await backendApi.get<LinkPreview>(`/workspaces/${projectId}/link-preview?url=${encodeURIComponent(url)}`));
}

export async function getArtifact(projectId: string, artifactId: string, options: { version?: string; showErrors?: boolean } = {}) {
  const { showErrors, ...query } = options;
  return unwrap(await backendApi.get<ArtifactDetail>(`${base(projectId)}/${artifactId}${appendQuery(query)}`, { showErrors }));
}

export async function createArtifact(projectId: string, input: PublishArtifactInput) {
  return unwrap(await backendApi.post<ArtifactDetail>(base(projectId), input));
}

/** Share a path that is already in Files as an artifact. */
export async function shareArtifactPath(projectId: string, input: ShareArtifactPathInput) {
  return unwrap(await backendApi.post<ArtifactDetail>(`${base(projectId)}/share`, input));
}

/** Save files into the artifact in Files. */
export async function saveArtifact(projectId: string, artifactId: string, input: SaveArtifactInput) {
  return unwrap(await backendApi.put<ArtifactDetail>(`${base(projectId)}/${artifactId}`, input));
}

/** Rename or share. */
export async function updateArtifact(projectId: string, artifactId: string, input: UpdateArtifactInput) {
  return unwrap(await backendApi.patch<Artifact>(`${base(projectId)}/${artifactId}`, input));
}

/** Stop sharing: it leaves Artifacts; its files stay in Files. */
export async function deleteArtifact(projectId: string, artifactId: string) {
  return unwrap(await backendApi.delete<{ deleted: true }>(`${base(projectId)}/${artifactId}`));
}

export async function setArtifactPinned(projectId: string, artifactId: string, pinned: boolean) {
  const path = `${base(projectId)}/${artifactId}/pin`;
  return unwrap(pinned ? await backendApi.put<Artifact>(path) : await backendApi.delete<Artifact>(path));
}

export async function listArtifactVersions(projectId: string, artifactId: string) {
  return unwrap(await backendApi.get<{ versions: ArtifactVersion[] }>(`${base(projectId)}/${artifactId}/versions`)).versions;
}

/** Write an old version back to Files, as a new save. */
export async function restoreArtifactVersion(projectId: string, artifactId: string, version: string) {
  return unwrap(await backendApi.post<ArtifactDetail>(`${base(projectId)}/${artifactId}/restore`, { version }));
}

/** One file's source as stored in Files, default the entry file now. */
export async function readArtifactFile(
  projectId: string,
  artifactId: string,
  options: { path?: string; version?: string; signal?: AbortSignal } = {},
): Promise<Blob> {
  const url = `${platformApiBase(platformConfig().backendUrl)}${base(projectId)}/${artifactId}/content${appendQuery({ path: options.path, version: options.version })}`;
  const response = await authenticatedFetch(url, { signal: options.signal });
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { error?: string; message?: string } | null;
    throw new ApiError(body?.error || body?.message || 'Could not read the artifact', { status: response.status });
  }
  return response.blob();
}


const ARTIFACT_UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const ARTIFACT_IN_PROJECT = new RegExp(`/(?:workspaces|projects)/(${ARTIFACT_UUID})/artifacts/(${ARTIFACT_UUID})/?$`, 'i');
const ARTIFACT_PUBLIC = new RegExp(`/share/artifact/(${ARTIFACT_UUID})/?$`, 'i');

/**
 * The artifact an app link names: `/workspaces/<workspace>/artifacts/<artifact>`
 * or the older `/projects/<project>/artifacts/<artifact>` (the app viewer, on
 * any Kortix host, or a relative path) or
 * `/share/artifact/<artifact>` (a public link, no project). Ids are
 * lower-case. Null for any other URL. This is the link an agent hands over
 * with `show`, so a host uses it to tell an artifact from a website.
 */
export function parseArtifactUrl(url: string): { projectId: string | null; artifactId: string } | null {
  let path: string;
  try {
    path = new URL(url, 'http://localhost').pathname;
  } catch {
    return null;
  }
  const inProject = ARTIFACT_IN_PROJECT.exec(path);
  if (inProject) return { projectId: inProject[1]!.toLowerCase(), artifactId: inProject[2]!.toLowerCase() };
  const shared = ARTIFACT_PUBLIC.exec(path);
  return shared ? { projectId: null, artifactId: shared[1]!.toLowerCase() } : null;
}

/** A workspace-visible gallery folder. Membership never grants artifact access. */
export interface ArtifactFolder {
  folder_id: string;
  project_id: string;
  /** The folder this one sits in; null at the gallery root. */
  parent_folder_id: string | null;
  name: string;
  icon: string | null;
  icon_glyph: { name: string; color: string } | null;
  can_manage: boolean;
}

export interface ArtifactFolderInput {
  name: string;
  /** Create inside, or move into, this folder; null moves it to the gallery root. */
  parent_folder_id?: string | null;
  icon?: string | null;
  icon_glyph?: { name: string; color: string } | null;
}

export async function listArtifactFolders(projectId: string): Promise<ArtifactFolder[]> {
  return unwrap(await backendApi.get<{ folders: ArtifactFolder[] }>(`${base(projectId)}/folders`)).folders;
}
export async function createArtifactFolder(projectId: string, input: ArtifactFolderInput): Promise<ArtifactFolder> {
  return unwrap(await backendApi.post<ArtifactFolder>(`${base(projectId)}/folders`, input));
}
export async function updateArtifactFolder(projectId: string, folderId: string, input: Partial<ArtifactFolderInput>): Promise<ArtifactFolder> {
  return unwrap(await backendApi.patch<ArtifactFolder>(`${base(projectId)}/folders/${encodeURIComponent(folderId)}`, input));
}
/** Removes the folder; its subfolders and artifacts move up one level. */
export async function deleteArtifactFolder(projectId: string, folderId: string): Promise<void> {
  unwrap(await backendApi.delete(`${base(projectId)}/folders/${encodeURIComponent(folderId)}`));
}
