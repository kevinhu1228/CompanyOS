// Commit reads + in-file git-log parsing primitives (FIELD/RECORD
// separators, LOG_FORMAT, parseLogStdout, decodeStatusChar). branches.ts
// imports FIELD_SEP for its branch listing.

import { diffLines, structuredPatch } from 'diff';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { validateRef, validateSha } from '../git-ref';
import {
  ensureCommitTrees,
  ensureStoreObjects,
  type MirrorRefresh,
  normalizeTreePath,
  refreshMirror,
  repoCachePath,
  runGit,
} from './mirror';
import { isObjectFetchTooLargeError } from './object-store';
import type {
  CommitDiff,
  GetCommitDiffOptions,
  GitBackedProject,
  GitCommitDetail,
  GitCommitFile,
  GitLogEntry,
  ListCommitsOptions,
} from './types';

export const FIELD_SEP = '';
const RECORD_SEP = '';
const LOG_FORMAT = [
  '%H',
  '%h',
  '%P',
  '%an',
  '%ae',
  '%aI',
  '%cn',
  '%ce',
  '%cI',
  '%s',
  '%b',
].join(FIELD_SEP) + RECORD_SEP;

function parseLogStdout(stdout: string): GitLogEntry[] {
  return stdout
    .split(RECORD_SEP)
    .map((chunk) => chunk.replace(/^\n+/, ''))
    .filter((chunk) => chunk.length > 0)
    .map<GitLogEntry | null>((chunk) => {
      const parts = chunk.split(FIELD_SEP);
      if (parts.length < 11) return null;
      const [
        hash,
        shortHash,
        parents,
        authorName,
        authorEmail,
        authoredAt,
        committerName,
        committerEmail,
        committedAt,
        subject,
        ...bodyParts
      ] = parts;
      return {
        hash,
        short_hash: shortHash,
        parents: parents ? parents.split(' ').filter(Boolean) : [],
        author_name: authorName,
        author_email: authorEmail,
        authored_at: authoredAt,
        committer_name: committerName,
        committer_email: committerEmail,
        committed_at: committedAt,
        subject,
        body: bodyParts.join(FIELD_SEP).replace(/\s+$/, ''),
      };
    })
    .filter((entry): entry is GitLogEntry => entry !== null);
}

function decodeStatusChar(code: string): GitCommitFile['status'] {
  const head = code[0] || 'M';
  switch (head) {
    case 'A':
      return 'added';
    case 'D':
      return 'deleted';
    case 'R':
      return 'renamed';
    case 'C':
      return 'copied';
    case 'T':
      return 'typechange';
    default:
      return 'modified';
  }
}

/**
 * Resolve a ref (branch name, tag, "HEAD") to a full 40-char commit SHA.
 * Used by the snapshot builder to pin a build to a specific commit even
 * when the default branch moves underneath it.
 * `freshness: true` asks the remote for this ref now: a session branch pushed
 * straight to the upstream is not in the mirror until the next refresh.
 */
export async function resolveCommitSha(
  project: GitBackedProject,
  ref?: string,
  freshness: MirrorRefresh = false,
): Promise<string> {
  const treeRef = validateRef(ref || project.defaultBranch);
  const repoPath = await (freshness
    ? refreshMirror(project, freshness, { freshRef: treeRef })
    : refreshMirror(project));
  return resolveCommitShaAt(repoPath, treeRef);
}

/** `ref` as this replica's mirror holds it now: no refresh, no network. Null without a mirror. */
export async function readMirrorCommitSha(project: GitBackedProject, ref?: string): Promise<string | null> {
  const repoPath = repoCachePath(project);
  if (!existsSync(repoPath)) return null;
  return resolveCommitShaAt(repoPath, validateRef(ref || project.defaultBranch)).catch(() => null);
}

/**
 * `git rev-parse --verify <ref>^{commit}` against an already-resolved repo —
 * no mirror refresh. The one rev-parse site for commits.ts. Git command failures propagate untouched; only a
 * non-hex answer becomes the typed error below, so each caller keeps its own
 * mapping (the boundary returns null, the project wrappers rethrow).
 */
export class UnexpectedRevParseOutputError extends Error {
  constructor(treeRef: string, output: string) {
    super(`Unexpected git rev-parse output for ${treeRef}: ${output}`);
    this.name = 'UnexpectedRevParseOutputError';
  }
}

export async function resolveCommitShaAt(repoPath: string, treeRef: string): Promise<string> {
  const result = await runGit(['rev-parse', '--verify', `${treeRef}^{commit}`], repoPath, false);
  const sha = result.stdout.trim();
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new UnexpectedRevParseOutputError(treeRef, sha);
  return sha;
}

/**
 * Bytes of file content one diff may fetch into a partial store
 * (`object-store.ts`) for its line counts, renames and patch. Over it, the
 * diff degrades to the file list.
 */
export const DIFF_BLOB_FETCH_MAX_BYTES = 64 * 1024 * 1024;

/** Bytes of trees one file-history read may fetch. Over it, the read relies on per-object fetches. */
const HISTORY_TREES_MAX_BYTES = 64 * 1024 * 1024;

// replica-local: stores on this replica whose history trees exceeded HISTORY_TREES_MAX_BYTES.
const historyTreesTooLarge = new Set<string>();

/** One changed path in `--raw -z --no-abbrev` output. */
export interface RawChange {
  path: string;
  oldMode: string;
  newMode: string;
  oldId: string;
  newId: string;
  /** `A`, `D`, `M`, `T` (no renames: the listing runs with `--no-renames`). */
  status: string;
}

/**
 * Parse `--raw -z --no-abbrev --no-renames` output. Tokens that are not a
 * change record (the commit id `diff-tree` prints first) are skipped.
 */
export function parseRawDiff(raw: string): RawChange[] {
  const changes: RawChange[] = [];
  const tokens = raw.split('\0');
  for (let i = 0; i + 1 < tokens.length; i += 1) {
    const match = /^:(\d{6}) (\d{6}) ([0-9a-f]{40}) ([0-9a-f]{40}) ([A-Z])/.exec(tokens[i]!);
    if (!match) continue;
    changes.push({
      path: tokens[i + 1]!,
      oldMode: match[1]!,
      newMode: match[2]!,
      oldId: match[3]!,
      newId: match[4]!,
      status: match[5]!,
    });
    i += 1;
  }
  return changes;
}

/**
 * The blob ids of `changes` (both sides). Submodule entries (mode 160000)
 * name commits of another repository, and the zero id names no object.
 */
export function blobIdsOfChanges(changes: Iterable<RawChange>): string[] {
  const ids = new Set<string>();
  for (const change of changes) {
    if (change.oldMode !== '160000' && !/^0{40}$/.test(change.oldId)) ids.add(change.oldId);
    if (change.newMode !== '160000' && !/^0{40}$/.test(change.newId)) ids.add(change.newId);
  }
  return [...ids];
}

/**
 * Make the blobs a diff compares present, so `--numstat`, `-M` and the patch
 * run on a partial store. `command` is the diff command and its options
 * (`['diff']`, `['diff-tree', '-r', '--root']`); `operands` are the revisions
 * and the pathspec. The listing runs without rename detection, which reads
 * trees only. Returns false when the blobs weigh more than `maxBytes`
 * (default `DIFF_BLOB_FETCH_MAX_BYTES`): nothing is kept, and the caller lists the
 * files without renames, line counts or patch.
 */
export async function ensureDiffBlobs(
  repoPath: string,
  command: string[],
  operands: string[],
  maxBytes: number = DIFF_BLOB_FETCH_MAX_BYTES,
): Promise<boolean> {
  // A listing that fails names no blobs. The diff that follows fails the
  // same way and reports it.
  const listed = await runGit([...command, '--raw', '-z', '--no-renames', '--no-abbrev', ...operands], repoPath, false)
    .catch(() => null);
  if (!listed) return true;
  try {
    await ensureStoreObjects(repoPath, blobIdsOfChanges(parseRawDiff(listed.stdout)), { maxBytes });
    return true;
  } catch (error) {
    if (isObjectFetchTooLargeError(error)) return false;
    throw error;
  }
}

/**
 * A path-limited `git log` reads the tree of every commit it walks. It walks
 * back until it finds enough commits that touch the path: for a file that
 * rarely changes, that is the whole history. Make the trees of every commit
 * reachable from `ref` present, in one request and without file content.
 * The root tree ids come from the commits, which the store always holds.
 */
async function ensureHistoryTrees(repoPath: string, ref: string): Promise<void> {
  if (historyTreesTooLarge.has(repoPath)) return;
  const listed = await runGit(['log', '--format=%T', ref, '--'], repoPath, false).catch(() => null);
  if (!listed) return;
  const trees = listed.stdout.split('\n').map((line) => line.trim()).filter((id) => /^[0-9a-f]{40}$/.test(id));
  try {
    await ensureStoreObjects(repoPath, trees, { maxBytes: HISTORY_TREES_MAX_BYTES });
  } catch (error) {
    if (!isObjectFetchTooLargeError(error)) throw error;
    // Each attempt would transfer the cap again and keep nothing. The log
    // still runs: the store fetches up to 32 trees that git names.
    historyTreesTooLarge.add(repoPath);
  }
}

/** The commit changes more file content than a diff may fetch (`DIFF_BLOB_FETCH_MAX_BYTES`). */
export class CommitDiffTooLargeError extends Error {
  constructor(readonly sha: string) {
    super(`Commit ${sha} changes more than ${DIFF_BLOB_FETCH_MAX_BYTES / 1024 / 1024} MB of file content. Its patch is not available.`);
    this.name = 'CommitDiffTooLargeError';
  }
}

/** Renames a file history follows at most. */
const MAX_FOLLOWED_RENAMES = 16;

/**
 * The path that `commit` renamed to `path`, or null. Exact renames (same
 * content) read trees only. Otherwise git compares the added file with the
 * files the commit deleted, so those blobs are fetched first, bounded by
 * DIFF_BLOB_FETCH_MAX_BYTES.
 */
async function renameSource(repoPath: string, commit: string, path: string): Promise<string | null> {
  const listed = await runGit(['diff-tree', '-r', '-z', '--no-renames', '--no-abbrev', commit], repoPath, false);
  const changes = parseRawDiff(listed.stdout);
  const added = changes.find((change) => change.path === path && change.status === 'A');
  const deleted = changes.filter((change) => change.status === 'D' && change.oldMode === added?.newMode);
  if (!added || deleted.length === 0) return null;
  const exact = deleted.find((change) => change.oldId === added.newId);
  if (exact) return exact.path;
  try {
    await ensureStoreObjects(repoPath, blobIdsOfChanges([added, ...deleted]), { maxBytes: DIFF_BLOB_FETCH_MAX_BYTES });
  } catch (error) {
    if (isObjectFetchTooLargeError(error)) return null;
    throw error;
  }
  // The pathspec keeps rename detection to these pairs: other files the
  // commit added are not read.
  const renamed = await runGit(
    ['--literal-pathspecs', 'diff-tree', '-r', '-z', '-M', '--name-status', commit, '--', path, ...deleted.map((change) => change.path)],
    repoPath,
    false,
  );
  const tokens = renamed.stdout.split('\0');
  for (let i = 0; i + 2 < tokens.length; i += 1) {
    if (tokens[i]!.startsWith('R') && tokens[i + 2] === path) return tokens[i + 1]!;
  }
  return null;
}

/**
 * The newest `count` commits that touch `path` from `ref`, across renames:
 * what `git log --follow` lists. `--follow` itself cannot run on a partial
 * store (object-store.ts): where the path appears, it compares the new file
 * with every file of the parent commit to find a copy, so it reads the
 * content of the whole tree. This walk reads trees, and file content only
 * where the path was added and the same commit deleted files.
 */
async function followedPathLog(repoPath: string, ref: string, path: string, count: number): Promise<GitLogEntry[]> {
  const entries: GitLogEntry[] = [];
  let rev = ref;
  let current = path;
  for (let renames = 0; ; renames += 1) {
    const want = count - entries.length;
    const result = await runGit(
      ['--literal-pathspecs', 'log', rev, `--pretty=format:${LOG_FORMAT}`, '-n', String(want), '--', current],
      repoPath,
      false,
    );
    const segment = parseLogStdout(result.stdout);
    entries.push(...segment);
    // A full segment may continue past its oldest commit. A short one ends
    // where the path first appears: a root commit, or a commit that added it.
    if (segment.length === 0 || segment.length >= want || renames >= MAX_FOLLOWED_RENAMES) return entries;
    // `%P` of a path-limited log names rewritten parents: read the real ones.
    const oldest = segment[segment.length - 1]!.hash;
    const parents = (await runGit(['rev-list', '--parents', '-n', '1', oldest], repoPath, false)).stdout.trim().split(/\s+/).slice(1);
    if (parents.length !== 1) return entries;
    const source = await renameSource(repoPath, oldest, current);
    if (!source) return entries;
    rev = parents[0]!;
    current = source;
  }
}

export async function listCommits(
  project: GitBackedProject,
  options: ListCommitsOptions = {},
): Promise<{ commits: GitLogEntry[]; hasMore: boolean }> {
  const repoPath = await refreshMirror(project);
  const ref = validateRef(options.ref || project.defaultBranch);
  const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
  const skip = Math.max(options.skip ?? 0, 0);
  const treePath = normalizeTreePath(options.path ?? null);

  // `--literal-pathspecs`: the path names a file, never a pattern. As a glob,
  // `agents/x.m*` or `*x*` read the history of a file that the resource
  // denier hides under its own name (KRTX-3403).
  let entries: GitLogEntry[];
  if (treePath) {
    await ensureHistoryTrees(repoPath, ref);
    entries = (await followedPathLog(repoPath, ref, treePath, skip + limit + 1)).slice(skip);
  } else {
    const result = await runGit(
      ['log', ref, `--pretty=format:${LOG_FORMAT}`, '-n', String(limit + 1), '--skip', String(skip)],
      repoPath,
      false,
    );
    entries = parseLogStdout(result.stdout);
  }
  const hasMore = entries.length > limit;
  return {
    commits: hasMore ? entries.slice(0, limit) : entries,
    hasMore,
  };
}

/**
 * Parse the paired `--name-status -z` and `--numstat` outputs of one diff
 * into the shared file shape. `nameStatus` is NUL-separated; rename/copy
 * entries take two extra NULs (old path first). `numstat` carries the
 * per-file +/- counts and emits renamed paths as `old{ => new}` — matched by
 * destination, else the raw path. Totals count every numstat line, whether or
 * not the name-status pass kept the file (`getCommit` ignores them,
 * `computeDiffByRange` reports them).
 */
export function parseGitFileChanges(
  nameStatus: string,
  numstat: string,
): { files: GitCommitFile[]; additions: number; deletions: number } {
  const files = new Map<string, GitCommitFile>();
  const tokens = nameStatus.split('\0');
  for (let i = 0; i < tokens.length; i += 1) {
    const code = tokens[i];
    if (!code) continue;
    if (code.startsWith('R') || code.startsWith('C')) {
      const oldPath = tokens[i + 1];
      const newPath = tokens[i + 2];
      if (!oldPath || !newPath) break;
      files.set(newPath, {
        path: newPath,
        old_path: oldPath,
        status: decodeStatusChar(code),
        additions: 0,
        deletions: 0,
      });
      i += 2;
    } else {
      const path = tokens[i + 1];
      if (!path) break;
      files.set(path, {
        path,
        old_path: null,
        status: decodeStatusChar(code),
        additions: 0,
        deletions: 0,
      });
      i += 1;
    }
  }

  let additions = 0;
  let deletions = 0;
  for (const line of numstat.split('\n')) {
    if (!line.trim()) continue;
    const parts = line.split('\t');
    if (parts.length < 3) continue;
    const [addStr, delStr, rawPath] = parts;
    const destMatch = rawPath.match(/\{[^}]*=>\s*([^}]+)\}/);
    const path = destMatch
      ? rawPath.replace(/\{[^}]*=>\s*([^}]+)\}/, '$1')
      : rawPath;
    const addCount = addStr === '-' ? 0 : Number(addStr) || 0;
    const delCount = delStr === '-' ? 0 : Number(delStr) || 0;
    additions += addCount;
    deletions += delCount;
    const existing = files.get(path);
    if (existing) {
      existing.additions = addCount;
      existing.deletions = delCount;
    }
  }

  return { files: Array.from(files.values()), additions, deletions };
}

export async function getCommit(
  project: GitBackedProject,
  sha: string,
): Promise<GitCommitDetail | null> {
  const repoPath = await refreshMirror(project);
  validateSha(sha);

  const log = await runGit(
    ['log', `--pretty=format:${LOG_FORMAT}`, '-n', '1', sha],
    repoPath,
    false,
  );
  const entries = parseLogStdout(log.stdout);
  if (entries.length === 0) return null;
  const entry = entries[0];

  // diff-tree gives us the file change list for a single commit; -m makes
  // merge commits emit per-parent diffs (we just take the first parent for
  // listing).
  //
  // On a partial store the list reads the trees of the commit and its parent.
  // Line counts and rename detection also read the changed files. Without -m
  // a merge commit lists nothing, so its parents' trees are not needed.
  await ensureCommitTrees(repoPath, [entry.hash, ...(entry.parents.length === 1 ? entry.parents : [])]);
  const withContent = await ensureDiffBlobs(repoPath, ['diff-tree', '-r', '--no-commit-id', '--root'], [sha]);
  const renames = withContent ? ['-M'] : [];
  const [nameStatus, numstat] = await Promise.all([
    runGit(
      ['diff-tree', '-r', '--no-commit-id', '--name-status', '-z', '--root', ...renames, sha],
      repoPath,
      false,
    ).catch(() => ({ stdout: '', stderr: '' })),
    withContent
      ? runGit(
          ['diff-tree', '-r', '--no-commit-id', '--numstat', '--root', '-M', sha],
          repoPath,
          false,
        ).catch(() => ({ stdout: '', stderr: '' }))
      : { stdout: '', stderr: '' },
  ]);

  const { files } = parseGitFileChanges(nameStatus.stdout, numstat.stdout);
  return { ...entry, files };
}

export async function getCommitDiff(
  project: GitBackedProject,
  sha: string,
  options: GetCommitDiffOptions = {},
): Promise<CommitDiff> {
  const repoPath = await refreshMirror(project);
  validateSha(sha);

  const treePath = normalizeTreePath(options.path ?? null);
  const pathspec = treePath ? ['--', treePath] : [];

  // `<commit> <parent>...`, read from the commit object alone.
  let ids: string[] = [];
  try {
    const parentRes = await runGit(
      ['rev-list', '--parents', '-n', '1', sha],
      repoPath,
      false,
    );
    ids = parentRes.stdout.trim().split(/\s+/).filter(Boolean);
  } catch {
    ids = [];
  }

  // The patch reads the trees of the commit and its parent and both versions
  // of every changed file (of `path` only, when set). Fetch them first, in
  // one request each. Without -m a merge commit prints no patch.
  await ensureCommitTrees(repoPath, ids.length === 2 ? ids : ids.slice(0, 1));
  if (!(await ensureDiffBlobs(repoPath, ['--literal-pathspecs', 'diff-tree', '-r', '--root'], [sha, ...pathspec]))) {
    throw new CommitDiffTooLargeError(sha);
  }

  // A changed file `hide` denies, under its new or its old name, is left out:
  // each of its names becomes an exclude pathspec. Never an include list of
  // the kept files: a pathspec also selects every path below the one it
  // names, so a kept `skills` would select a denied `skills/notes/SKILL.md`.
  // An exclude also drops what is below it, so it can only hide more. A name
  // git printed with a byte that is not UTF-8 is excluded by a glob
  // ({@link excludePathspec}).
  let args = ['--literal-pathspecs', 'diff-tree', '-p', '--root', '-M', '--no-color', sha, ...pathspec];
  if (options.hide) {
    const { isDenied } = options.hide;
    const nameStatus = await runGit(
      ['--literal-pathspecs', 'diff-tree', '-r', '--no-commit-id', '--name-status', '-z', '--root', '-M', sha, ...pathspec],
      repoPath,
      false,
    );
    const { files } = parseGitFileChanges(nameStatus.stdout, '');
    const hidden = files.filter((f) => isDenied(f.path) || (f.old_path !== null && isDenied(f.old_path)));
    if (hidden.length > 0) {
      if (hidden.length === files.length) return { hash: sha, parent: ids[1] ?? null, patch: '' };
      // Without `--literal-pathspecs` the magic is read: each name is marked literal, a glob only where a byte was not UTF-8.
      const excludes = [...new Set(hidden.flatMap((f) => (f.old_path ? [f.old_path, f.path] : [f.path])))].map(excludePathspec);
      args = ['diff-tree', '-p', '--root', '-M', '--no-color', sha, '--', ...(treePath ? [`:(literal)${treePath}`] : []), ...excludes];
    }
  }

  const result = await runGit(args, repoPath, false);

  return { hash: sha, parent: ids[1] ?? null, patch: result.stdout };
}

/**
 * An exclude pathspec for `path` as git's output decodes to: literal, or a
 * glob when the name held a byte that is not UTF-8 (read as U+FFFD), with `*`
 * in its place. `*` never matches a `/`, so the glob only excludes more.
 */
function excludePathspec(path: string): string {
  if (!path.includes('\uFFFD')) return `:(exclude,literal)${path}`;
  return `:(exclude,glob)${path.split('\uFFFD').map((part) => part.replace(/[*?[\\]/g, '\\$&')).join('*')}`;
}

/** The parents of commit `sha`, the first parent first: none for a root commit. */
export async function commitParents(project: GitBackedProject, sha: string): Promise<string[]> {
  const repoPath = await refreshMirror(project);
  validateSha(sha);
  const result = await runGit(['rev-list', '--parents', '-n', '1', sha], repoPath, false);
  return result.stdout.trim().split(/\s+/).filter(Boolean).slice(1);
}

/** Git's blob id of `bytes`: sha1 over `blob <length>\0` and the bytes. */
export function gitBlobId(bytes: Uint8Array): string {
  return createHash('sha1').update(`blob ${bytes.byteLength}\0`).update(bytes).digest('hex');
}

/** True when git's `-I` / numstat reads `bytes` as binary: a NUL byte in its first 8,000 bytes. */
export function looksBinary(bytes: Uint8Array): boolean {
  return bytes.subarray(0, 8000).includes(0);
}

/** A hunk range as git prints it: `start` when it holds one line, the line before when it holds none. */
const hunkRange = (start: number, lines: number) => (lines === 0 ? `${start - 1},0` : lines === 1 ? `${start}` : `${start},${lines}`);

/** A file's mode as git records it: `100755` when the owner execute bit is set, else `100644` (also when the store names no bits). Git reads the owner bit only. */
export function gitFileMode(bits: number | undefined): '100644' | '100755' {
  return bits !== undefined && (bits & 0o100) !== 0 ? '100755' : '100644';
}

/** The C escapes git writes in a quoted name. Any other byte under 0x20, DEL and each byte of a non-ASCII character is three octal digits. */
const GIT_NAME_ESCAPES: Record<number, string> = { 0x07: 'a', 0x08: 'b', 0x09: 't', 0x0a: 'n', 0x0b: 'v', 0x0c: 'f', 0x0d: 'r', 0x22: '"', 0x5c: '\\' };

/**
 * `prefix` and `path` as one name in patch text, quoted as git quotes it
 * (default `core.quotePath`): bare when every byte is printable ASCII other
 * than `"` and `\`, else the whole token in double quotes with C escapes. A
 * file name then never starts a patch line of its own or reaches a terminal
 * as a control byte.
 */
function gitPatchName(prefix: string, path: string): string {
  const token = `${prefix}${path}`;
  if (/^[\x20\x21\x23-\x5b\x5d-\x7e]*$/.test(token)) return token;
  let quoted = '';
  for (const byte of new TextEncoder().encode(token)) {
    const named = GIT_NAME_ESCAPES[byte];
    quoted += named ? `\\${named}` : byte < 0x20 || byte > 0x7e ? `\\${byte.toString(8).padStart(3, '0')}` : String.fromCharCode(byte);
  }
  return `"${quoted}"`;
}

/** A `---` / `+++` line. Git ends it with a tab when the name holds a space. */
const fileNameLine = (marker: '---' | '+++', name: string) => `${marker} ${name}${name.includes(' ') ? '\t' : ''}`;

/** One file's change as {@link fileChangePatch} answers it: git's patch text and numstat counts. */
export interface FileChange {
  patch: string;
  status: 'added' | 'deleted' | 'modified';
  additions: number;
  deletions: number;
}

/** How {@link fileChangePatch} diffs one file. Every field is optional: no limit, mode `100644`, a patch. */
export interface FileChangeOptions {
  oldMode?: '100644' | '100755';
  newMode?: '100644' | '100755';
  /** Milliseconds the line diff may run (jsdiff's `timeout`). At or under 0, or when the diff runs past it, the change takes git's binary form. */
  timeoutMs?: number;
  /** The most bytes, old and new together, the line diff reads. Over it, the change takes git's binary form. */
  maxTextBytes?: number;
  /** false: the status and the counts only; `patch` is '' and no patch text is built. */
  patch?: boolean;
}

/**
 * One file's change in the format of `git diff-tree -p` (no renames): the
 * `diff --git` header, `new file` / `deleted file` with the mode, `old mode` /
 * `new mode` for a mode change, the `index` line of the two blob ids, and
 * unified hunks with 3 lines of context, or `Binary files … differ`. A mode
 * change of equal bytes is the header alone, as git prints it. `old` is null
 * for an added file, `new` null for a deleted one. Answers the patch and git's
 * numstat counts (0 and 0 for a binary file, as `--numstat` prints `-`). A
 * name that holds a control byte, `"`, `\` or a non-ASCII byte is C-quoted,
 * as git quotes it.
 *
 * A text change that `opts` does not let the line diff finish (over
 * `maxTextBytes`, no `timeoutMs` left, or the diff aborted at it) takes git's
 * binary form and counts: the line diff is quadratic in the changed lines, and
 * a caller bounds the time it may block. Diffs of a store without git (the
 * config volume) use it, so the file routes answer one patch format whatever
 * the store.
 */
export function fileChangePatch(
  path: string,
  oldBytes: Uint8Array | null,
  newBytes: Uint8Array | null,
  opts: FileChangeOptions = {},
): FileChange {
  const status = oldBytes === null ? 'added' : newBytes === null ? 'deleted' : 'modified';
  const before = oldBytes ?? new Uint8Array();
  const after = newBytes ?? new Uint8Array();
  const oldMode = opts.oldMode ?? '100644';
  const newMode = opts.newMode ?? '100644';
  const withPatch = opts.patch ?? true;
  const sameBytes = status === 'modified' && Buffer.compare(before, after) === 0;
  const header: string[] = [];
  const aName = gitPatchName('a/', path);
  const bName = gitPatchName('b/', path);
  const oldName = oldBytes ? aName : '/dev/null';
  const newName = newBytes ? bName : '/dev/null';
  if (withPatch) {
    const oldId = oldBytes ? gitBlobId(oldBytes).slice(0, 7) : '0000000';
    const newId = newBytes ? gitBlobId(newBytes).slice(0, 7) : '0000000';
    header.push(`diff --git ${aName} ${bName}`);
    if (status === 'added') header.push(`new file mode ${newMode}`, `index ${oldId}..${newId}`);
    else if (status === 'deleted') header.push(`deleted file mode ${oldMode}`, `index ${oldId}..${newId}`);
    else if (oldMode !== newMode) header.push(`old mode ${oldMode}`, `new mode ${newMode}`, ...(sameBytes ? [] : [`index ${oldId}..${newId}`]));
    else header.push(`index ${oldId}..${newId} ${newMode}`);
  }
  const only = (patch: string[], additions = 0, deletions = 0): FileChange => ({ patch: withPatch ? `${patch.join('\n')}\n` : '', status, additions, deletions });
  // Equal bytes (a mode change), or no line on either side (an empty file): no content to diff.
  if (sameBytes || (before.byteLength === 0 && after.byteLength === 0)) return only(header);
  const timeout = opts.timeoutMs ?? Number.POSITIVE_INFINITY;
  const binaryForm = () => only([...header, `Binary files ${oldName} and ${newName} differ`]);
  const overCap = before.byteLength + after.byteLength > (opts.maxTextBytes ?? Number.POSITIVE_INFINITY);
  if (looksBinary(before) || looksBinary(after) || overCap || !(timeout > 0)) return binaryForm();
  const decode = (bytes: Uint8Array) => new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes);
  if (!withPatch) {
    const changes = diffLines(decode(before), decode(after), { timeout });
    if (!changes) return binaryForm();
    const count = (side: 'added' | 'removed') => changes.reduce((n, change) => n + (change[side] ? change.count : 0), 0);
    return only([], count('added'), count('removed'));
  }
  const diff = structuredPatch(path, path, decode(before), decode(after), '', '', { context: 3, timeout });
  if (!diff) return binaryForm();
  if (diff.hunks.length === 0) return only(header);
  const lines = [...header, fileNameLine('---', oldName), fileNameLine('+++', newName)];
  let additions = 0;
  let deletions = 0;
  for (const hunk of diff.hunks) {
    lines.push(`@@ -${hunkRange(hunk.oldStart, hunk.oldLines)} +${hunkRange(hunk.newStart, hunk.newLines)} @@`, ...hunk.lines);
    for (const line of hunk.lines) {
      if (line.startsWith('+')) additions += 1;
      else if (line.startsWith('-')) deletions += 1;
    }
  }
  return only(lines, additions, deletions);
}

/**
 * Resolves a branch name to its tip commit SHA (full 40-char hex). Unforced,
 * the mirror may be one refresh interval old. `freshness` asks the remote
 * about this branch alone (see `MirrorRefresh`).
 */
export async function resolveBranchTip(
  project: GitBackedProject,
  ref: string,
  freshness: MirrorRefresh = false,
): Promise<string> {
  validateRef(ref);
  const repoPath = await (freshness ? refreshMirror(project, freshness, { freshRef: ref }) : refreshMirror(project));
  // refs/heads/<ref> stays fully qualified: a tag must never shadow a branch.
  return resolveCommitShaAt(repoPath, `refs/heads/${ref}`);
}
