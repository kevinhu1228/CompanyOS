/**
 * The compile record of a config volume version (`kortix.config_compiled.source`)
 * and the one function that derives the compiled version from what a compile
 * read (Config Volume Plan P3.3). compiled.ts runs the same function over a
 * reader that calls Platinum and records each read; this module runs it over
 * a stored record and makes no Platinum call.
 *
 * It is a module of its own for one reader: the head mover
 * (`moveConfigVolumeHead`, rows.ts) derives the stored record of the version
 * it publishes, to move the last-valid pointer with the head. compiled.ts
 * imports the volume module, which imports rows.ts, so rows.ts cannot import
 * compiled.ts.
 */
import {
  ManifestImportError,
  YAML_TEXT_MAX_CHARS,
  convertLegacyManifestAsync,
  hasManifestImports,
  isManifestSyntaxError,
  manifestCandidatePaths,
  parseLegacyToml,
  parseManifestText,
  resolveManifestImports,
  serializeManifestObject,
  type ManifestImportReader,
  type ResolvedManifest,
} from '@kortix/manifest-schema';
import { configCompiled } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { db } from '../../shared/db';
import { projectsView } from '../../workspaces/rows';
import type { ConfigManifestFile, ConfigManifestLegacy } from '../config-source/types';
import { normalizeTreePath } from '../git/mirror';

/** Why a version does not compile. */
export interface ConfigCompileIssue {
  /**
   * `manifest_syntax`: the manifest, or its merged document, is not YAML.
   * `manifest_import`: an import does not resolve, or it names a file Kortix
   * cannot read from a config volume (a path with a `..` segment).
   * `file_too_large`: a file the compile needs is over
   * {@link CONFIG_FILE_MAX_BYTES}; it is not read.
   */
  code: 'manifest_syntax' | 'manifest_import' | 'file_too_large';
  /** The manifest path the read started from, or the file over the bound. */
  file: string;
  message: string;
  /** 1-indexed, when the parser names it. */
  line?: number;
  column?: number;
}

/**
 * One version, derived from its record.
 * - `manifest`, valid: the manifest file exactly as `ConfigSource.readManifestAt`
 *   answers it (`commit` is the version id, `sha` the sha256 of the root
 *   file's bytes); null when the version has no manifest (a blank project).
 * - `manifest`, not valid: the root file alone, unparsed (`content` equals
 *   `rootContent`, no `imports`), as the git read answers with
 *   `resolveImports: false` or for a file that does not parse, so an editor
 *   can show the broken text. Null when the root file was not read (over the
 *   size bound).
 */
export interface CompiledVersion {
  versionId: string;
  valid: boolean;
  /** Why the version does not compile; empty when valid. */
  issues: ConfigCompileIssue[];
  manifest: ConfigManifestFile | null;
}

/** The per-file bound of plan decision D4: a file over it is never buffered. */
export const CONFIG_FILE_MAX_BYTES = 5 * 1024 * 1024;

/* ─── The record ────────────────────────────────────────────────────────── */

/**
 * `config_compiled.source`: what one compile read at one version. It holds
 * no parsed manifest and no issues.
 * - `lists`: one entry per listing, keyed `d:<folder>` (the folder's own
 *   files) or `r:<folder>` (everything under it); `''` is the root. Each
 *   entry is `[path, size in bytes]`, sorted by path. A folder that is not
 *   there, a name that is a file, and a name the volume refuses (Platinum's
 *   path rule, or a `..` segment in it) list as empty, as `git ls-tree` lists nothing
 *   for them.
 * - `files`: path → `[text, sha256 of the bytes]`. The text is the bytes
 *   decoded as UTF-8 as `readConfigFile` decodes them (a leading byte order
 *   mark kept, invalid bytes replaced). Null for a file a listing showed
 *   whose path has a `..` segment: the volume module never reads such a path, and the
 *   derive reports it as an import issue.
 * Example: `{"format":1,"lists":{"d:":[["kortix.yaml",61]]},"files":{"kortix.yaml":["default_agent: worker\n…","9f2c…"]}}`.
 */
export interface CompileRecord {
  format: 1;
  lists: Record<string, Array<[string, number]>>;
  files: Record<string, [string, string] | null>;
}

export const emptyRecord = (): CompileRecord => ({ format: 1, lists: {}, files: {} });

const isPlainObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isListing = (value: unknown) =>
  Array.isArray(value) && value.every((e) => Array.isArray(e) && e.length === 2 && typeof e[0] === 'string' && typeof e[1] === 'number');
const isRecordedFile = (value: unknown) =>
  value === null || (Array.isArray(value) && value.length === 2 && typeof value[0] === 'string' && typeof value[1] === 'string');

/**
 * True when `value` has the shape of a {@link CompileRecord}. A stored record
 * of another shape (`format: 1` with a broken body: another writer, a hand
 * edit) is treated as no record: the read answers `uncompiled` and the next
 * compile replaces it, where deriving it would throw on every read.
 */
export function isCompileRecord(value: unknown): value is CompileRecord {
  return (
    isPlainObject(value) &&
    value.format === 1 &&
    isPlainObject(value.lists) &&
    Object.values(value.lists).every(isListing) &&
    isPlainObject(value.files) &&
    Object.values(value.files).every(isRecordedFile)
  );
}
export const listKey = (folder: string, recursive: boolean) => `${recursive ? 'r' : 'd'}:${folder}`;

/** The listing `record` holds for `folder`, or undefined when the compile did not list it. */
export function recordedListing(record: CompileRecord, folder: string, recursive: boolean): Array<[string, number]> | undefined {
  const key = listKey(folder, recursive);
  return Object.hasOwn(record.lists, key) ? record.lists[key] : undefined;
}

/** What `record` holds for `path`: the file, null for a path the volume refuses, undefined when the compile did not read it. */
export function recordedFile(record: CompileRecord, path: string): [string, string] | null | undefined {
  return Object.hasOwn(record.files, path) ? record.files[path] : undefined;
}

/** The import issue of a listed file whose path has a `..` segment: the volume module refuses every such path (`volumeReadPath`, index.ts). */
export function unreadableFile(path: string): ManifestImportError {
  return new ManifestImportError(`${path}: Kortix cannot read a config file whose path has a ".." segment`);
}

/** A read the record does not hold: the version needs a compile. */
class RecordMiss extends Error {
  constructor(readonly what: string) {
    super(`the compile record does not hold ${what}`);
  }
}

/** What the compile function reads a version through. */
export interface VersionReader {
  /** The files of `folder` (`''` = root): its own, or everything under it. */
  list(folder: string, recursive: boolean): Promise<Array<[string, number]>>;
  /** One file a listing showed. */
  read(path: string): Promise<[string, string]>;
}

function recordReader(record: CompileRecord): VersionReader {
  return {
    async list(folder, recursive) {
      const hit = recordedListing(record, folder, recursive);
      if (!hit) throw new RecordMiss(`the listing of "${folder}"`);
      return hit;
    },
    async read(path) {
      const hit = recordedFile(record, path);
      if (hit === undefined) throw new RecordMiss(`the file "${path}"`);
      if (hit === null) throw unreadableFile(path);
      return hit;
    },
  };
}

/* ─── The compile function ──────────────────────────────────────────────── */

/** `kortix_version: 1` or `2` on its own line: the same test as `legacyVersionLine` of the git read (projects/git/files.ts). */
function legacyVersionLine(text: string): 1 | 2 | null {
  const match = /^kortix_version[ \t]*:[ \t]*['"]?([12])['"]?[ \t]*(?:#.*)?$/m.exec(text);
  return match ? (Number(match[1]) as 1 | 2) : null;
}

const isImportError = (err: unknown) => (err as { name?: unknown } | null)?.name === 'ManifestImportError';

class TooLarge extends Error {
  constructor(readonly path: string, readonly size: number) {
    super(`${path} holds ${size.toLocaleString('en-US')} bytes, more than the ${CONFIG_FILE_MAX_BYTES.toLocaleString('en-US')} a config file may hold`);
  }
}

/** A syntax or import error becomes the version's issue; every other error (a read, a record miss) propagates. */
function asIssue(file: string, err: unknown): ConfigCompileIssue {
  if (err instanceof TooLarge) return { code: 'file_too_large', file: err.path, message: err.message };
  if (isManifestSyntaxError(err)) {
    const e = err as { message: string; line?: number; column?: number };
    return { code: 'manifest_syntax', file, message: e.message, ...(e.line !== undefined ? { line: e.line } : {}), ...(e.column !== undefined ? { column: e.column } : {}) };
  }
  if (isImportError(err)) return { code: 'manifest_import', file, message: (err as Error).message };
  throw err;
}

const parentOf = (path: string) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '');

/**
 * Read a file a listing showed, within the size bound. `sizes` holds every
 * size the compile has listed.
 */
async function readListed(reader: VersionReader, sizes: Map<string, number>, path: string): Promise<[string, string]> {
  const size = sizes.get(path);
  if (size !== undefined && size > CONFIG_FILE_MAX_BYTES) throw new TooLarge(path, size);
  return reader.read(path);
}

async function listing(reader: VersionReader, sizes: Map<string, number>, folder: string, recursive: boolean): Promise<Array<[string, number]>> {
  const entries = await reader.list(folder, recursive);
  for (const [path, size] of entries) sizes.set(path, size);
  return entries;
}

/**
 * `ManifestImportReader` over a version: an import names a file or a folder.
 * The import's own folder is listed first (its files); a name it does not
 * hold is listed as a folder, recursively. A folder that is not there lists
 * as empty, and the resolver reports the import.
 */
function importReader(reader: VersionReader, sizes: Map<string, number>): ManifestImportReader {
  return {
    async list(path) {
      const name = path.replace(/\/+$/, '');
      const own = await listing(reader, sizes, parentOf(name), false);
      if (own.some(([p]) => p === name)) return [{ path: name, revision: null }];
      return (await listing(reader, sizes, name, true)).map(([p]) => ({ path: p, revision: null }));
    },
    async read(path) {
      return (await readListed(reader, sizes, path))[0];
    },
  };
}

/**
 * The compiled version, from `reader`. The same steps as
 * `readManifestFromRepo` and `readManifest` on git. Throws a read error or a
 * record miss; a manifest that does not read is an invalid version.
 */
export async function compileFromReader(reader: VersionReader, versionId: string, manifestPath: string | null): Promise<CompiledVersion> {
  const normalized = manifestCandidatePaths(manifestPath)
    .map((p) => normalizeTreePath(p))
    .filter((p): p is string => !!p);
  const none: CompiledVersion = { versionId, valid: true, issues: [], manifest: null };
  if (normalized.length === 0) return none;
  // A legacy `kortix.toml` is read only when no YAML manifest exists.
  const tomlPath = /\.ya?ml$/i.test(normalized[0]!) ? normalized[0]!.replace(/\.ya?ml$/i, '.toml') : null;
  const sizes = new Map<string, number>();
  // "No manifest" is a fact only when the folder's listing confirms it.
  const present = new Set((await listing(reader, sizes, parentOf(normalized[0]!), false)).map(([p]) => p));
  const winner = [...normalized, ...(tomlPath ? [tomlPath] : [])].find((p) => present.has(p));
  if (!winner) return none;
  let root: [string, string];
  try {
    root = await readListed(reader, sizes, winner);
  } catch (err) {
    if (err instanceof TooLarge) return { versionId, valid: false, issues: [asIssue(winner, err)], manifest: null };
    throw err;
  }
  const [text, sha] = root;
  const rootFile: ConfigManifestFile = { path: winner, content: text, sha, candidatePaths: normalized, commit: versionId, rootContent: text };
  try {
    const manifest = await resolveManifest(reader, sizes, rootFile, tomlPath);
    // What `readManifest` parses: a text that does not parse is the case `readLastGoodManifest` falls back on.
    parseManifestText(manifest.content);
    return { versionId, valid: true, issues: [], manifest };
  } catch (err) {
    return { versionId, valid: false, issues: [asIssue(winner, err)], manifest: rootFile };
  }
}

/** Imports and the legacy conversion, as `readManifestFromRepo` applies them. Throws a syntax or import error for a version that does not read. */
async function resolveManifest(reader: VersionReader, sizes: Map<string, number>, found: ConfigManifestFile, tomlPath: string | null): Promise<ConfigManifestFile> {
  const text = found.rootContent;
  const legacyFrom = found.path === tomlPath ? 1 : legacyVersionLine(text);
  let manifest = found;
  let imports: ResolvedManifest | undefined;
  // `imports` is a top-level key: a manifest without that line cannot use it.
  if (found.path !== tomlPath && /^imports\s*:/m.test(text)) {
    const rootRaw = parseManifestText(text);
    if (hasManifestImports(rootRaw)) {
      imports = await resolveManifestImports({ path: found.path, raw: rootRaw, revision: found.sha, text }, importReader(reader, sizes));
      const content = serializeManifestObject(imports.raw);
      if (content.length > YAML_TEXT_MAX_CHARS) {
        throw new ManifestImportError(`${found.path} with its imports merged holds more than ${YAML_TEXT_MAX_CHARS.toLocaleString('en-US')} characters, the most Kortix reads`);
      }
      manifest = { ...found, content, imports };
    }
  }
  if (legacyFrom) manifest = { ...manifest, ...(await convertLegacy(reader, sizes, manifest, legacyFrom, imports?.raw)) };
  return manifest;
}

/** The legacy conversion of the git read (`convertLegacyRead`), over the version's files. */
async function convertLegacy(
  reader: VersionReader,
  sizes: Map<string, number>,
  found: ConfigManifestFile,
  from: 1 | 2,
  merged?: Record<string, unknown>,
): Promise<{ content: string; legacy: ConfigManifestLegacy }> {
  let raw: Record<string, unknown>;
  try {
    raw = merged ?? (found.path.endsWith('.toml') ? parseLegacyToml(found.rootContent) : parseManifestText(found.rootContent));
  } catch (err) {
    const error = `${found.path}: ${err instanceof Error ? err.message : String(err)}`;
    return { content: '', legacy: { from, overlay: {}, dropped: [], deletes: [], error } };
  }
  const paths = (await listing(reader, sizes, '', true)).map(([p]) => p);
  const present = new Set(paths);
  const conversion = await convertLegacyManifestAsync(raw, from, found.path, paths, async (path) =>
    present.has(path) ? (await readListed(reader, sizes, path))[0] : null,
  );
  return {
    content: serializeManifestObject(conversion.raw),
    legacy: {
      from,
      overlay: conversion.overlay,
      dropped: conversion.dropped,
      deletes: conversion.changes.filter((change) => change.action === 'delete').map((change) => change.path),
    },
  };
}

/** Derive a version from its stored record; null on a record miss or a record of another shape ({@link isCompileRecord}). */
export async function deriveFromRecord(record: unknown, versionId: string, manifestPath: string | null): Promise<CompiledVersion | null> {
  if (!isCompileRecord(record)) return null;
  try {
    return await compileFromReader(recordReader(record), versionId, manifestPath);
  } catch (err) {
    if (err instanceof RecordMiss) return null;
    throw err;
  }
}

/**
 * Whether version `versionId` of the workspace is valid by its stored record,
 * derived by the running code with the workspace's `manifest_path`. Null when
 * no record is stored, or the record lacks a read the derive asks for. One
 * query, no Platinum call. The head mover moves the last-valid pointer with
 * the head when this is true.
 */
export async function storedVersionValid(projectId: string, versionId: string): Promise<boolean | null> {
  const [row] = await db
    .select({ source: configCompiled.source, manifestPath: projectsView.manifestPath })
    .from(configCompiled)
    .innerJoin(projectsView, eq(projectsView.projectId, configCompiled.projectId))
    .where(and(eq(configCompiled.projectId, projectId), eq(configCompiled.versionId, versionId)))
    .limit(1);
  if (!row) return null;
  const derived = await deriveFromRecord(row.source as unknown as CompileRecord, versionId, row.manifestPath);
  return derived ? derived.valid : null;
}
