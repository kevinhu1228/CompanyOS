// Artifacts: paths in the project's Files volume shared as
// a doc (a Markdown file) or a page (an HTML file, or a folder with
// index.html). The bytes are plain files in Files; agents and people write
// them like any file. History is the volume's commit log, restricted to the
// commits that changed the artifact's entry file. The `artifacts` row only says
// that a path is shared, how, and with whom.
//
// Who may do what (the routes enforce the project leaves first):
//   view   the creator, anyone in shared_with_user_ids, every project member
//          when visibility is `project` or `public`, anyone with the link
//          when `public` (the content server)
//   edit   who may write the path in Files (the folder rules of the drive)
//   share  the creator, or project.artifact.manage (public: project.artifact.public)
//
// A private channel's folder (`/Channels/<space_id>`, `<space_id>` a private
// channel of the project) follows the one Drive rule
// (`onlyVisiblePrivateGrants`): only the channel's members, and only its own
// threads' tokens, reach its files. Any other root under `/Channels` is an
// ordinary folder. An artifact rooted there is viewed only
// by them, whatever its sharing, and is never `project` or `public`.
//
// The project folder (`/Project`, drives/project-folder.ts) follows repository
// access here as in the Drive routes. While Kortix owns it, an artifact there
// gives nothing beyond Files: only who may read its path in Files sees it
// (`mayView`), its sharing only narrows, and the content server serves none
// of it (`contentServed`).
import { createHash } from 'node:crypto';
import { assertDriveFilesFit, assertDriveWriteFits, forgetDriveUsage } from '../drives/limits';
import { artifactFolders, artifacts, projectSessions } from '@kortix/db';
import { and, desc, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { config } from '../config';
import { signStableChannelState } from '../channels/core/signed-state';
import { db } from '../shared/db';
import { qualifiedColumn } from '../shared/sql-qualified-column';
import { normalizeDrivePath } from '../drives/access';
import { folderAccess, folderAccessAtLeast, pathWithinFolder, PRIVATE_CHANNELS_DIR, privateChannelFolderOf, type FolderLevel } from '../drives/folders';
import { PROJECT_FOLDER_DIR } from '@kortix/shared';
import { projectDriveState, projectFolderOwnsPath, type ProjectFolderRight } from '../drives/project-folder';
import {
  driveVolume,
  ensurePersonalFolder,
  ensureProjectDrive,
  getDrive,
  listFolderGrants,
  onlyVisiblePrivateGrants,
  projectFolderGrantFor,
  projectPrivateChannelFolders,
  readDriveVolume,
  readOnlyOutside,
  writeDriveVolume,
  type DriveRow,
} from '../drives/service';
import {
  type DriveVolume,
  DriveStorageError,
  isKortixInternalPath,
  listVolumeCommits,
  listVolumeFiles,
  readVolumeFile,
  statVolumeFile,
  writeVolumeFile,
  writeVolumeFiles,
} from '../drives/volumes';
import { ARTIFACT_TYPE_KEYS, docTitle, htmlTitle, kindFitsType, typeOfEntry, type ArtifactKind, type ArtifactType } from './formats';
import { entrySaves } from './versions';
export const ARTIFACT_VISIBILITIES = ['private', 'project', 'public'] as const;
export type ArtifactVisibility = (typeof ARTIFACT_VISIBILITIES)[number];
/** How far each visibility reaches: a higher rank is a wider share. */
const VISIBILITY_RANK: Record<ArtifactVisibility, number> = { private: 0, project: 1, public: 2 };
export type ArtifactRow = typeof artifacts.$inferSelect;
export type { ArtifactKind, ArtifactType };

export const MAX_FILE_BYTES = 16 * 1024 * 1024;
export const MAX_PUBLISH_BYTES = 32 * 1024 * 1024;
/** How far back the history reads the Files commit log. */
const HISTORY_COMMITS = 200;
const ENTRIES = ['index.md', 'index.html'] as const;

// Content URLs: served by artifacts/content-routes.ts. A view URL is valid for
// 12–18 h and stays the same within each 6 h window, so a refetch never
// reloads an open page.
const VIEW_TTL_MS = 12 * 60 * 60_000;
const VIEW_WINDOW_MS = 6 * 60 * 60_000;

function apiBase(): string {
  // Unset values are '' in config, so `||`: an empty string must fall through.
  return (config.ARTIFACT_CONTENT_URL || config.KORTIX_URL || 'http://localhost:8008').replace(/\/+$/, '');
}

/** A signed URL that shows the artifact: as it was at `commit`, or now when null. */
export function artifactViewUrl(artifactId: string, commit: string | null): string {
  const exp = Math.ceil((Date.now() + VIEW_TTL_MS) / VIEW_WINDOW_MS) * VIEW_WINDOW_MS;
  return `${apiBase()}/v1/artifacts/s/${signStableChannelState('artifact-view', { a: artifactId, c: commit }, exp)}/`;
}

/** The public URL of the raw page (no Kortix chrome). */
export function artifactPublicContentUrl(artifactId: string): string {
  return `${apiBase()}/v1/artifacts/p/${artifactId}/`;
}

export class ArtifactError extends Error {
  constructor(readonly status: 400 | 403 | 404 | 409 | 413, message: string, readonly code?: string) {
    super(message);
    this.name = 'ArtifactError';
  }
}

const TYPES_BY_EXT: Record<string, string> = {
  html: 'text/html; charset=utf-8', htm: 'text/html; charset=utf-8', css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8', json: 'application/json; charset=utf-8',
  txt: 'text/plain; charset=utf-8', md: 'text/markdown; charset=utf-8', csv: 'text/csv; charset=utf-8', xml: 'application/xml; charset=utf-8',
  svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', ico: 'image/x-icon',
  woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf',
  mp4: 'video/mp4', webm: 'video/webm', mp3: 'audio/mpeg', wav: 'audio/wav', pdf: 'application/pdf', wasm: 'application/wasm',
};

export function contentTypeFor(path: string): string {
  const ext = path.slice(path.lastIndexOf('.') + 1).toLowerCase();
  return TYPES_BY_EXT[ext] ?? 'application/octet-stream';
}

export function isTextType(contentType: string): boolean {
  return /^(text\/|application\/(json|xml|javascript)\b|image\/svg\+xml)/.test(contentType);
}

/** A file path inside an artifact folder: relative, no `.`/`..`/empty segment. Null when it cannot be one. */
export function normalizeArtifactPath(raw: string): string | null {
  const value = raw.trim().replace(/^\/+/, '');
  if (!value || value.length > 512 || value.includes('\0') || value.includes('\\')) return null;
  const parts = value.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..')) return null;
  return parts.join('/');
}

const join = (folder: string, rel: string) => (folder === '/' ? `/${rel}` : `${folder}/${rel}`);

/** The entry file's path in Files. */
export function entryPath(row: Pick<ArtifactRow, 'root' | 'entry'>): string {
  return join(row.root, row.entry);
}

/** The Files path the artifact shares: its folder, or its single file. */
export function sharedPath(row: Pick<ArtifactRow, 'root' | 'entry' | 'folder'>): string {
  return row.folder ? row.root : entryPath(row);
}

export interface FileInput {
  /** UTF-8 text. */
  content?: string;
  /** Bytes, base64. */
  content_base64?: string;
}

export interface Author {
  userId: string;
  sessionId: string | null;
}

/**
 * Where an artifact is grouped: a space slug and/or an owning agent. Grouping
 * only: nothing derives access from it. Null clears a field.
 */
export interface Binding {
  folder_id?: string | null;
  space?: string | null;
  agent?: string | null;
}

/** The agent of the publishing session, when the body names none: grouping happens without manual tagging. */
async function bindingAtCreate(author: Author, input: Binding): Promise<{ space: string | null; agent: string | null }> {
  let agent = input.agent;
  if (agent === undefined && author.sessionId) {
    const [session] = await db.select({ agentName: projectSessions.agentName }).from(projectSessions)
      .where(eq(projectSessions.sessionId, author.sessionId)).limit(1);
    agent = session?.agentName ?? null;
  }
  return { space: input.space ?? null, agent: agent ?? null };
}

/** Who asks, as the Files folder rules see them. ponytail: group grants are not resolved here; add groupIds if teams share artifact folders. */
export interface Viewer {
  userId: string;
  /** project.write: admin of every folder in Files (the Files rule for saving). */
  projectWrite: boolean;
  /** project.artifact.manage: may change how any artifact they can view is shared. */
  manageAny: boolean;
  /**
   * The private channel folders the caller may see (`privateChannelFoldersFor`,
   * with the caller's session binding): a token reaches only its own thread's channel.
   */
  privateFolders: ReadonlySet<string>;
  /** Every private channel folder of the project (`privateChannelFoldersFor`): only these paths are reserved. */
  allPrivateFolders: ReadonlySet<string>;
  /**
   * The caller is a private channel's thread (`sessionPrivateChannelFolder`):
   * it writes only this folder, and publishes there. Null otherwise.
   */
  channelFolder: string | null;
  /** The session-bound credential's session (`callerKortixSessionId`), null for a person: it reaches `/Project` at its session's mount level. */
  boundSessionId: string | null;
  /** The person's project rights that `/Project` follows, asked as the Drive routes ask them. */
  projectRights: (action: ProjectFolderRight) => Promise<boolean>;
}

async function accessAt(drive: DriveRow, path: string, viewer: Viewer, level: FolderLevel): Promise<boolean> {
  let grants = onlyVisiblePrivateGrants(await listFolderGrants(drive), { all: viewer.allPrivateFolders, visible: viewer.privateFolders });
  // `/Project` follows repository access, as in the Drive routes (`driveSubjectFor`):
  // once the import made it, the admin rule stops there and only the grant Kortix
  // computes reaches it. Both cover `/Project` alone, so another path reads nothing more.
  const state = pathWithinFolder(path, PROJECT_FOLDER_DIR) ? await projectDriveState(drive.projectId!) : null;
  const projectFolder = state ? await projectFolderGrantFor(drive, state, viewer.userId, viewer.boundSessionId, viewer.projectRights) : null;
  if (projectFolder) grants = [...grants, projectFolder];
  if (viewer.channelFolder) grants = readOnlyOutside(grants, viewer.channelFolder);
  const access = folderAccess(path, grants, {
    userId: viewer.userId,
    admin: viewer.projectWrite && !viewer.channelFolder,
    privateChannelFolders: viewer.allPrivateFolders,
    projectFolderMade: state ? state.projectFolderMade : false,
  });
  return folderAccessAtLeast(access, level);
}

/** The private channel folder `root` is in, or null. Reads the project's private channels only for a root under `/Channels`. */
async function privateFolderOfRoot(projectId: string, root: string): Promise<string | null> {
  if (root === PRIVATE_CHANNELS_DIR || !pathWithinFolder(root, PRIVATE_CHANNELS_DIR)) return null;
  return privateChannelFolderOf(root, await projectPrivateChannelFolders(projectId));
}

/** The private channel folder an artifact lives in, or null. */
export function artifactPrivateFolder(row: Pick<ArtifactRow, 'root' | 'projectId'>): Promise<string | null> {
  return privateFolderOfRoot(row.projectId, row.root);
}

/** A private channel's file never leaves the channel as an artifact: 403 for `project` or `public` there. `folder`: the private channel folder of the artifact, or null. */
function refuseWiderThanChannel(folder: string | null, visibility: ArtifactVisibility | undefined): void {
  if (visibility && visibility !== 'private' && folder) {
    throw new ArtifactError(403, 'An artifact in a private channel stays private to the channel’s members', 'private_channel');
  }
}

/**
 * 400 `project_folder_not_shareable` for a path in the project folder while Kortix owns it:
 * who reaches it follows repository access, as `PUT /v1/drives/:id/access` refuses.
 */
async function refuseProjectFolderShare(projectId: string, path: string): Promise<void> {
  if (await projectFolderOwnsPath(projectId, path)) {
    throw new ArtifactError(400, `${PROJECT_FOLDER_DIR} follows repository access, so nothing in it is shared as an artifact. Share a copy from your own folder.`, 'project_folder_not_shareable');
  }
}

/** 400 kind_mismatch when `kind` does not go with `type`: doc only with a doc, the others only with html. */
function refuseKindMismatch(kind: ArtifactKind | undefined | null, type: string): void {
  if (kind && !kindFitsType(kind, type)) {
    throw new ArtifactError(400, kind === 'doc'
      ? 'kind doc is only for a doc (index.md)'
      : `kind ${kind} is only for an html artifact (index.html)`, 'kind_mismatch');
  }
}

function decodeFile(path: string, file: FileInput): Uint8Array<ArrayBuffer> {
  if (typeof file.content === 'string') return new Uint8Array(Buffer.from(file.content, 'utf8'));
  if (typeof file.content_base64 === 'string') return new Uint8Array(Buffer.from(file.content_base64, 'base64'));
  throw new ArtifactError(400, `File ${path} needs content or content_base64`, 'invalid_file');
}

function encodeFiles(files: Record<string, FileInput>) {
  const out: Array<{ rel: string; bytes: Uint8Array<ArrayBuffer> }> = [];
  let total = 0;
  for (const [raw, file] of Object.entries(files)) {
    const rel = normalizeArtifactPath(raw);
    if (!rel) throw new ArtifactError(400, `Invalid file path: ${raw}`, 'invalid_path');
    const bytes = decodeFile(rel, file);
    if (bytes.byteLength > MAX_FILE_BYTES) throw new ArtifactError(413, `${rel} is larger than 16 MB`, 'file_too_large');
    total += bytes.byteLength;
    out.push({ rel, bytes });
  }
  if (total > MAX_PUBLISH_BYTES) throw new ArtifactError(413, 'One publish carries at most 32 MB', 'publish_too_large');
  return out;
}

/** The names a new artifact gets before anyone names it (the starters, an empty page). */
const UNNAMED = new Set(['Untitled', 'Untitled doc', 'Untitled page']);

function titleOf(type: ArtifactType, text: string): string | null {
  return type === 'doc' ? docTitle(text) : htmlTitle(text);
}

function slugify(value: string): string {
  return value.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'untitled';
}

async function exists(volume: DriveVolume, path: string): Promise<boolean> {
  try {
    await statVolumeFile(volume, path);
    return true;
  } catch (err) {
    if (err instanceof DriveStorageError && err.status === 404) return false;
    throw err;
  }
}

/**
 * Publish new files as an artifact in the author's own folder in Files: a
 * folder `/Users/<them>/Artifacts/<slug>/` with `index.md` or `index.html`
 * and everything beside it (a doc's images and videos land there too). From a
 * private channel's thread (`channelFolder`) it lands in that channel's
 * `Artifacts/` folder instead, and stays private to the channel.
 */
export async function publishNew(
  scope: { accountId: string; projectId: string },
  author: Author,
  input: { title?: string; description?: string | null; visibility?: ArtifactVisibility; kind?: ArtifactKind; files: Record<string, FileInput> } & Binding,
  channelFolder: string | null = null,
): Promise<ArtifactRow> {
  if (input.folder_id) await requireArtifactFolder(scope.projectId, input.folder_id);
  if (channelFolder) refuseWiderThanChannel(channelFolder, input.visibility);
  const files = encodeFiles(input.files);
  const entry = ENTRIES.find((e) => files.some((f) => f.rel === e));
  if (!entry) throw new ArtifactError(400, 'An artifact needs an index.md (a doc) or an index.html (a page)', 'missing_entry');
  const type = typeOfEntry(entry)!;
  refuseKindMismatch(input.kind, type);
  const entryText = new TextDecoder().decode(files.find((f) => f.rel === entry)!.bytes);
  const title = input.title?.trim() || titleOf(type, entryText) || 'Untitled';
  const drive = await ensureProjectDrive(scope.accountId, scope.projectId);
  // The project's Files limits hold for an Artifact as for any upload (drives/limits.ts).
  await assertDriveWriteFits(drive, { sizes: files.map((f) => f.bytes.byteLength) });
  const home = channelFolder ?? (await ensurePersonalFolder(drive, author.userId));
  const written = await writeDriveVolume(drive, async (volume) => {
    const base = join(join(home, 'Artifacts'), slugify(title));
    let candidate = base;
    for (let n = 2; await exists(volume, candidate); n++) candidate = `${base}-${n}`;
    // One commit: the whole folder lands at once, as one version in the history.
    await writeVolumeFiles(volume, files.map((f) => ({ path: join(candidate, f.rel), bytes: f.bytes })), { overwrite: false });
    return { root: candidate };
  });
  forgetDriveUsage(drive.platinumVolumeName);
  const binding = await bindingAtCreate(author, input);
  const row = await insertGalleryArtifact({
    projectId: scope.projectId, accountId: scope.accountId, driveId: drive.driveId,
    root: written.root, entry, folder: true, title, type, kind: input.kind ?? null,
    description: input.description ?? null, visibility: input.visibility ?? 'private',
    createdByUserId: author.userId, createdBySessionId: author.sessionId, galleryFolderId: input.folder_id ?? null,
    ...binding,
  }, true);
  return row;
}

/**
 * Share a path that is already in Files: a `.md` or `.html` file, or a folder
 * with an index.md or index.html. The caller must be able to read it.
 */
export async function share(
  scope: { accountId: string; projectId: string },
  author: Author,
  viewer: Viewer,
  input: { path: string; title?: string; description?: string | null; visibility?: ArtifactVisibility; kind?: ArtifactKind } & Binding,
): Promise<ArtifactRow> {
  if (input.folder_id) await requireArtifactFolder(scope.projectId, input.folder_id);
  const path = normalizeDrivePath(input.path);
  if (!path || path === '/') throw new ArtifactError(400, 'Name a file or a folder in Files', 'invalid_path');
  const drive = await ensureProjectDrive(scope.accountId, scope.projectId);
  if (!(await accessAt(drive, path, viewer, 'read'))) throw new ArtifactError(404, 'File or folder not found', 'not_found');
  // An artifact would show the project folder's content to people its repository access leaves out.
  await refuseProjectFolderShare(scope.projectId, path);
  const target = await readDriveVolume(drive, async (volume) => {
    const stat = await statVolumeFile(volume, path).catch((err) => {
      if (err instanceof DriveStorageError && err.status === 404) return null;
      throw err;
    });
    if (!stat) return null;
    if (stat.type === 'dir') {
      for (const e of ENTRIES) if (await exists(volume, join(path, e))) return { root: path, entry: e, folder: true };
      throw new ArtifactError(400, 'A folder needs an index.md or an index.html to be an artifact', 'missing_entry');
    }
    // An artifact is always a folder: its page's images, scripts and media sit
    // next to it. An index file stands for its folder; any other file is refused.
    const name = path.split('/').pop()!;
    const parent = path.slice(0, path.lastIndexOf('/')) || '/';
    if ((ENTRIES as readonly string[]).includes(name) && parent !== '/') return { root: parent, entry: name, folder: true };
    throw new ArtifactError(400, `An artifact is a folder. Share the folder that holds ${name} (with an index.md or index.html), or publish the file to make one`, 'share_folder');
  }, () => null);
  if (!target) throw new ArtifactError(404, 'File or folder not found', 'not_found');
  if (input.visibility && input.visibility !== 'private') {
    refuseWiderThanChannel(await privateFolderOfRoot(scope.projectId, target.root), input.visibility);
  }
  const type = typeOfEntry(target.entry)!;
  refuseKindMismatch(input.kind, type);
  const text = await (await readVolumeFile(driveVolume(drive), join(target.root, target.entry))).text();
  const binding = await bindingAtCreate(author, input);
  const row = await insertGalleryArtifact({
    projectId: scope.projectId, accountId: scope.accountId, driveId: drive.driveId,
    root: target.root, entry: target.entry, folder: target.folder, type, kind: input.kind ?? null,
    title: input.title?.trim() || titleOf(type, text) || target.entry,
    description: input.description ?? null, visibility: input.visibility ?? 'private',
    createdByUserId: author.userId, createdBySessionId: author.sessionId, galleryFolderId: input.folder_id ?? null,
    ...binding,
  });
  return row;
}

async function driveOf(row: ArtifactRow): Promise<DriveRow> {
  const drive = await getDrive(row.driveId);
  if (!drive) throw new ArtifactError(404, 'Files not found', 'not_found');
  return drive;
}

/** May the viewer change the artifact's files? Who may write its path in Files. */
export async function mayWrite(row: ArtifactRow, viewer: Viewer): Promise<boolean> {
  return accessAt(await driveOf(row), sharedPath(row), viewer, 'write');
}

/** Storage ETags are content identities. Old storage without them hashes bytes, never timestamps. */
async function fileRevision(volume: DriveVolume, path: string, version: string | null, at?: string): Promise<string> {
  if (version) return version;
  const bytes = await (await readVolumeFile(volume, path, undefined, at)).arrayBuffer();
  return createHash('sha256').update(new Uint8Array(bytes)).digest('hex');
}

/** The entry file's current version (its ETag): what `base_version` names. Null when the file is gone. */
export async function entryVersion(row: ArtifactRow, at?: string): Promise<string | null> {
  const drive = await driveOf(row);
  return readDriveVolume(drive, async (volume) => (await statVolumeFile(volume, entryPath(row), at)).version, () => null)
    .catch((err) => {
      if (err instanceof DriveStorageError && err.status === 404) return null;
      throw err;
    });
}

/**
 * Write new content to the artifact's path in Files. A single-file artifact
 * takes only its entry; a folder takes any file inside it. `base_version`
 * (the entry's version the caller read) makes the entry write conditional:
 * someone else's save in between answers 409.
 */
export async function publishChanges(
  row: ArtifactRow,
  input: { title?: string; description?: string | null; kind?: ArtifactKind; files: Record<string, FileInput>; base_version?: string },
): Promise<ArtifactRow> {
  refuseKindMismatch(input.kind, row.type);
  const drive = await driveOf(row);
  const files = encodeFiles(input.files).map((f) => ({ ...f, rel: row.folder ? f.rel : f.rel === 'index.md' || f.rel === 'index.html' ? row.entry : f.rel }));
  if (!row.folder && files.some((f) => f.rel !== row.entry)) throw new ArtifactError(400, `This artifact is one file: publish only ${row.entry}`, 'single_file');
  // A save overwrites: it gets credit for the files it replaces.
  await assertDriveFilesFit(drive, files.map((f) => ({ path: join(row.root, f.rel), bytes: f.bytes.byteLength })), { overwrite: true });
  try {
    await writeDriveVolume(drive, async (volume) => {
      // A conditional save writes its entry alone (If-Match), after the assets
      // it may point at; anything else lands in one commit.
      const conditional = input.base_version ? files.find((f) => f.rel === row.entry) : undefined;
      await writeVolumeFiles(volume, files.filter((f) => f !== conditional).map((f) => ({ path: join(row.root, f.rel), bytes: f.bytes })), { overwrite: true });
      if (conditional) await writeVolumeFile(volume, join(row.root, conditional.rel), conditional.bytes, { overwrite: true, ifMatch: input.base_version });
    });
  } catch (err) {
    if (err instanceof DriveStorageError && err.code === 'file_changed') {
      throw new ArtifactError(409, 'Someone saved a newer version after the one you edited. Read it again and merge your change.', 'version_conflict');
    }
    throw err;
  }
  forgetDriveUsage(drive.platinumVolumeName);
  // The title is the artifact's name: a save keeps it unless it sets one. Only
  // an artifact still named like a starter follows its first heading.
  // ponytail: a fixed list of starter names; a `named` flag if more creation paths appear.
  const entry = files.find((f) => f.rel === row.entry);
  const derived = entry ? titleOf(row.type as ArtifactType, new TextDecoder().decode(entry.bytes)) : null;
  const saved = await db.transaction(async (tx) => {
    const [current] = await tx.select().from(artifacts).where(eq(artifacts.artifactId, row.artifactId)).for('update');
    if (!current) throw new ArtifactError(404, 'Artifact not found', 'not_found');
    const title = input.title?.trim() || (UNNAMED.has(current.title) ? derived : null);
    const [updated] = await tx.update(artifacts).set({
      updatedAt: new Date(),
      ...(title ? { title } : {}),
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(input.kind ? { kind: input.kind } : {}),
    }).where(eq(artifacts.artifactId, row.artifactId)).returning();
    return updated!;
  });
  return saved;
}

export interface ArtifactVersion {
  /** The Files commit that made this version: what `at` reads and `restore` brings back. */
  id: string;
  /** 1 for the oldest version in the history window. */
  number: number;
  created_at: string;
}

/**
 * The artifact's history from the Files commit log, newest first: every commit
 * that saved the entry file (see {@link entrySaves}). Reads the last
 * HISTORY_COMMITS commits of Files.
 * ponytail: one stat per commit (16 at a time); a per-path log from Platinum would make this one call.
 */
export async function listVersions(row: ArtifactRow): Promise<ArtifactVersion[]> {
  const drive = await driveOf(row);
  return readDriveVolume(drive, async (volume) => {
    const commits = (await listVolumeCommits(volume, HISTORY_COMMITS)).filter((c) => c.kind !== 'init').reverse();
    const stats: Array<{ size: number; mtime: number } | null> = new Array(commits.length).fill(null);
    for (let i = 0; i < commits.length; i += 16) {
      await Promise.all(commits.slice(i, i + 16).map(async (c, j) => {
        try {
          stats[i + j] = await statVolumeFile(volume, entryPath(row), c.id);
        } catch (err) {
          if (!(err instanceof DriveStorageError && err.status === 404)) throw err;
        }
      }));
    }
    const saves = entrySaves(commits.map((commit, i) => ({ commit, stat: stats[i] ?? null })));
    return saves.map((c, i) => ({ id: c.id, number: i + 1, created_at: c.created_at })).reverse();
  }, () => []);
}

/** Bring an old version back: its entry file (and, for a folder, every file it had) written again, as a new save. */
export async function restoreVersion(row: ArtifactRow, commit: string): Promise<ArtifactRow> {
  const files: Record<string, FileInput> = {};
  for (const f of await listFiles(row, commit)) {
    const bytes = new Uint8Array(await (await readArtifactFile(row, f.path, commit)).arrayBuffer());
    files[f.path] = { content_base64: Buffer.from(bytes).toString('base64') };
  }
  if (!Object.keys(files).length) throw new ArtifactError(404, 'Version not found', 'version_not_found');
  return publishChanges(row, { files });
}

/** The artifact's files, now or at a commit: a folder's tree, or the single file. */
export async function listFiles(row: ArtifactRow, at?: string): Promise<Array<{ path: string; size: number; content_type: string; revision?: string }>> {
  const drive = await driveOf(row);
  return readDriveVolume(drive, async (volume) => {
    if (!row.folder) {
      const stat = await statVolumeFile(volume, entryPath(row), at);
      return [{ path: row.entry, size: stat.size, content_type: contentTypeFor(row.entry), revision: await fileRevision(volume, entryPath(row), stat.version, at) }];
    }
    const prefix = row.root === '/' ? '/' : `${row.root}/`;
    const entries = (await listVolumeFiles(volume, row.root, true, undefined, at))
      .filter((e) => e.type === 'file' && !isKortixInternalPath(e.path));
    const files: Array<{ path: string; size: number; content_type: string; revision: string }> = [];
    // Listing mtimes miss timestamp-preserving edits. Stat returns the storage ETag without reading bytes.
    // ponytail: one stat per file, 16 at a time; use listing ETags if storage adds them.
    for (let i = 0; i < entries.length; i += 16) {
      files.push(...await Promise.all(entries.slice(i, i + 16).map(async (e) => {
        try {
          const stat = await statVolumeFile(volume, e.path, at);
          return { path: e.path.slice(prefix.length), size: stat.size, content_type: contentTypeFor(e.path), revision: await fileRevision(volume, e.path, stat.version, at) };
        } catch (err) {
          // Files can disappear after listing, including during a versionless content read.
          if (err instanceof DriveStorageError && err.status === 404
            && err.code !== 'volume_not_found' && err.code !== 'read_point_gone') return null;
          throw err;
        }
      })).then(files => files.filter(file => file !== null)));
    }
    return files.sort((a, b) => a.path.localeCompare(b.path));
  }, () => []);
}

/** One file of the artifact, now or at a commit; `range` reads part of it (video seeking). A single-file artifact serves only its entry. */
export async function readArtifactFile(row: ArtifactRow, rel: string, at?: string | null, range?: string): Promise<Response> {
  if (!row.folder && rel !== row.entry) throw new DriveStorageError(404, 'File not found');
  const drive = await driveOf(row);
  return readVolumeFile(driveVolume(drive), join(row.root, rel), range, at ?? undefined);
}

export async function getArtifact(projectId: string, artifactId: string): Promise<ArtifactRow | null> {
  const [row] = await db.select().from(artifacts)
    .where(and(eq(artifacts.projectId, projectId), eq(artifacts.artifactId, artifactId))).limit(1);
  return row ?? null;
}

/** For the content server: the artifact by id alone. */
export async function getArtifactById(artifactId: string): Promise<ArtifactRow | null> {
  const [row] = await db.select().from(artifacts).where(eq(artifacts.artifactId, artifactId)).limit(1);
  return row ?? null;
}

export type ListScope = 'all' | 'mine' | 'shared' | 'pinned';

/** The artifacts of a project the viewer may view (`mayView`), newest change first. */
export async function listArtifacts(
  projectId: string,
  viewer: Viewer,
  opts: { scope: ListScope; type?: string; q?: string; limit: number; space?: string; agents?: string[]; unbound?: boolean; folder_id?: string },
) {
  const userId = viewer.userId;
  const visible = sql`(${artifacts.visibility} <> 'private' or ${artifacts.createdByUserId} = ${userId} or ${userId}::uuid = any(${artifacts.sharedWithUserIds}))`;
  // A private channel's artifacts only for its members (the twin of canView):
  // none rooted in a private channel folder the viewer may not see.
  const hidden = [...viewer.allPrivateFolders].filter((folder) => !viewer.privateFolders.has(folder));
  // Qualified: inside the subquery a bare `root` must bind to the outer artifacts row.
  const root = qualifiedColumn(artifacts.root);
  const inChannel = sql`not exists (select 1 from unnest(${`{${hidden.join(',')}}`}::text[]) f where ${root} = f or ${root} like f || '/%')`;
  const filters = [eq(artifacts.projectId, projectId), visible, inChannel];
  // A space: rows bound to it, plus rows with no space owned by one of its
  // agents (the caller passes them, so the server needs no manifest).
  if (opts.space) {
    filters.push(opts.agents?.length
      ? or(eq(artifacts.space, opts.space), and(isNull(artifacts.space), inArray(artifacts.agent, opts.agents)))!
      : eq(artifacts.space, opts.space));
  } else if (opts.agents?.length) {
    filters.push(inArray(artifacts.agent, opts.agents));
  }
  if (opts.folder_id) filters.push(opts.folder_id === 'root' ? isNull(artifacts.galleryFolderId) : eq(artifacts.galleryFolderId, opts.folder_id));
  if (opts.unbound) filters.push(isNull(artifacts.space), isNull(artifacts.agent));
  if (opts.scope === 'mine') filters.push(eq(artifacts.createdByUserId, userId));
  if (opts.scope === 'shared') filters.push(sql`${artifacts.createdByUserId} <> ${userId}`);
  if (opts.scope === 'pinned') filters.push(sql`${userId}::uuid = any(${artifacts.pinnedByUserIds})`);
  if (opts.type) filters.push(eq(artifacts.type, opts.type));
  if (opts.q?.trim()) filters.push(sql`(${artifacts.title} ilike ${`%${opts.q.trim()}%`} or ${artifacts.description} ilike ${`%${opts.q.trim()}%`})`);
  const rows = await db.select().from(artifacts).where(and(...filters)).orderBy(desc(artifacts.updatedAt)).limit(opts.limit);
  // The filters above are `canView`; `mayView` adds the project folder's rule, and reads nothing for a row outside it.
  const shown = await Promise.all(rows.map((row) => mayView(row, viewer)));
  return rows.filter((_, i) => shown[i]);
}

/** Who sees an artifact: its sharing, and for one in a private channel, only that channel's members. */
export function canView(row: ArtifactRow, viewer: Pick<Viewer, 'userId' | 'privateFolders' | 'allPrivateFolders'>): boolean {
  const folder = privateChannelFolderOf(row.root, viewer.allPrivateFolders);
  if (folder && !viewer.privateFolders.has(folder)) return false;
  return row.visibility !== 'private' || row.createdByUserId === viewer.userId || row.sharedWithUserIds.includes(viewer.userId);
}

/**
 * Who sees an artifact (`canView`). One in the project folder while Kortix owns
 * it also needs read access to its path in Files: it never shows the folder to
 * someone its repository access leaves out.
 */
export async function mayView(row: ArtifactRow, viewer: Viewer): Promise<boolean> {
  if (!canView(row, viewer)) return false;
  const path = sharedPath(row);
  if (!(await projectFolderOwnsPath(row.projectId, path))) return true;
  const drive = await getDrive(row.driveId);
  return !!drive && (await accessAt(drive, path, viewer, 'read'));
}

/**
 * May the content server (artifacts/content-routes.ts) serve the artifact? Not
 * one in the project folder while Kortix owns it: a view URL or a public link
 * names no caller whose repository access it could check.
 */
export async function contentServed(row: ArtifactRow): Promise<boolean> {
  return !(await projectFolderOwnsPath(row.projectId, sharedPath(row)));
}

/** May change how the artifact is shared, rename it or remove it from Artifacts. */
export function canManage(row: ArtifactRow, viewer: Viewer): boolean {
  return canView(row, viewer) && (row.createdByUserId === viewer.userId || viewer.manageAny);
}

export async function updateArtifactMeta(
  row: ArtifactRow,
  patch: { title?: string; description?: string | null; visibility?: ArtifactVisibility; kind?: ArtifactKind; shared_with_user_ids?: string[] } & Binding,
): Promise<ArtifactRow> {
  refuseKindMismatch(patch.kind, row.type);
  if (patch.visibility && patch.visibility !== 'private') refuseWiderThanChannel(await artifactPrivateFolder(row), patch.visibility);
  // In the project folder its sharing only narrows: a wider visibility than the
  // row has, or a new recipient, is a share, refused as `share` refuses it.
  // Postgres answers uuids in lower case; a caller may send upper case.
  const known = new Set(row.sharedWithUserIds.map((id) => id.toLowerCase()));
  const widens =
    (!!patch.visibility && VISIBILITY_RANK[patch.visibility] > VISIBILITY_RANK[row.visibility as ArtifactVisibility]) ||
    !!patch.shared_with_user_ids?.some((id) => !known.has(id.toLowerCase()));
  if (widens) await refuseProjectFolderShare(row.projectId, sharedPath(row));
  const meta = {
    ...(patch.title?.trim() ? { title: patch.title.trim() } : {}),
    ...(patch.description !== undefined ? { description: patch.description } : {}),
    ...(patch.visibility ? { visibility: patch.visibility } : {}),
    ...(patch.kind ? { kind: patch.kind } : {}),
    ...(patch.shared_with_user_ids ? { sharedWithUserIds: [...new Set(patch.shared_with_user_ids)] } : {}),
  };
  const binding = {
    ...(patch.folder_id !== undefined ? { galleryFolderId: patch.folder_id } : {}),
    ...(patch.space !== undefined ? { space: patch.space } : {}),
    ...(patch.agent !== undefined ? { agent: patch.agent } : {}),
  };
  // A binding is grouping only: moving an artifact to a space does not make
  // it "updated" (the gallery sorts by updated_at). An empty patch still
  // writes updatedAt, so the statement always sets a column.
  const touched = Object.keys(meta).length > 0 || Object.keys(binding).length === 0;
  return db.transaction(async tx => {
    if (patch.folder_id) {
      const [folder] = await tx.select().from(artifactFolders).where(and(eq(artifactFolders.projectId, row.projectId), eq(artifactFolders.folderId, patch.folder_id))).for('key share');
      if (!folder) throw new ArtifactError(404, 'Folder not found', 'folder_not_found');
    }
    const [updated] = await tx.update(artifacts).set({
      ...binding,
      ...meta,
      ...(touched ? { updatedAt: new Date() } : {}),
    }).where(eq(artifacts.artifactId, row.artifactId)).returning();
    if (!updated) throw new ArtifactError(404, 'Artifact not found', 'not_found');
    return updated;
  });
}

export async function setPinned(row: ArtifactRow, userId: string, pinned: boolean): Promise<ArtifactRow> {
  const [updated] = await db.update(artifacts).set({
    pinnedByUserIds: pinned
      ? sql`array_append(array_remove(${artifacts.pinnedByUserIds}, ${userId}::uuid), ${userId}::uuid)`
      : sql`array_remove(${artifacts.pinnedByUserIds}, ${userId}::uuid)`,
  }).where(eq(artifacts.artifactId, row.artifactId)).returning();
  return updated!;
}

/** Stop sharing: the artifact leaves Artifacts and every link stops working. Its files stay in Files. */
export async function unshare(row: ArtifactRow): Promise<void> {
  await db.delete(artifacts).where(and(eq(artifacts.artifactId, row.artifactId), eq(artifacts.accountId, row.accountId)));
}

export function isArtifactType(value: string): value is ArtifactType {
  return (ARTIFACT_TYPE_KEYS as readonly string[]).includes(value);
}

/** The destination must belong to the artifact's workspace. */
export async function requireArtifactFolder(projectId: string, folderId: string) {
  const [folder] = await db.select().from(artifactFolders).where(and(eq(artifactFolders.projectId, projectId), eq(artifactFolders.folderId, folderId))).limit(1);
  if (!folder) throw new ArtifactError(404, 'Folder not found', 'folder_not_found');
  return folder;
}

/** Hold the destination through the membership write. A publish already wrote Files,
 * so a concurrently deleted destination sends that completed artifact to the root. */
async function insertGalleryArtifact(values: typeof artifacts.$inferInsert, publishAtRoot = false): Promise<ArtifactRow> {
  return db.transaction(async tx => {
    if (values.galleryFolderId) {
      const [folder] = await tx.select().from(artifactFolders).where(and(eq(artifactFolders.projectId, values.projectId), eq(artifactFolders.folderId, values.galleryFolderId))).for('key share');
      if (!folder) {
        if (!publishAtRoot) throw new ArtifactError(404, 'Folder not found', 'folder_not_found');
        values = { ...values, galleryFolderId: null };
      }
    }
    const [row] = await tx.insert(artifacts).values(values).onConflictDoNothing().returning();
    if (!row) throw new ArtifactError(409, 'This path is already an artifact', 'already_shared');
    return row;
  });
}
