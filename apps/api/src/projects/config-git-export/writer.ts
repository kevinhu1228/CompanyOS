/**
 * The git half of the config export (Config Volume Plan P7.1): reads the
 * target branch, finds the last exported version from git itself (the
 * `Kortix-Config-Version` trailer), builds one commit per version in the
 * project's mirror, and pushes them with one lease on the tip it read.
 *
 * Built from the commit writer's lower-level steps (`hashBlobs`,
 * `authGitPush`, `readRemoteBranchTip`), not from
 * `commitMultipleFilesToBranch`: that one refuses a config write to the
 * default branch of a workspace served from its volume, which is exactly
 * what this export writes. It never force-pushes: the lease names the tip it
 * read (or "no branch"), and every commit it pushes descends from that tip.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { hashBlobs, authGitPush, readRemoteBranchTip } from '../git/commit-writer';
import {
  ensureCommitTrees,
  hostFromRepoUrl,
  invalidateProjectMirror,
  isRemotePushPolicyRejection,
  isTransientGitMirrorError,
  lsTreeBlobs,
  refreshMirror,
  retryTransientGitMirror,
  runGit,
  runGitCapture,
} from '../git/mirror';
import type { GitBackedProject } from '../git/types';

/** The trailer that names the config version a commit exports. */
export const CONFIG_VERSION_TRAILER = 'Kortix-Config-Version';

const TRAILER_LINE = new RegExp(`^${CONFIG_VERSION_TRAILER}: (vc_[A-Za-z0-9]+)\\s*$`, 'gm');

/** Why an export run stopped: a class, never a remote's message or repository content. */
export type ConfigExportErrorCode =
  | 'push_rejected'
  | 'tip_moved'
  | 'remote_unavailable'
  | 'git_failed'
  | 'git_auth_failed'
  | 'volume_unavailable';

export class ConfigExportError extends Error {
  constructor(
    readonly code: ConfigExportErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'ConfigExportError';
  }
}

/** Where the export commits: the branch, the tip it read, and the commit the next export commit descends from. */
export interface ExportTarget {
  project: GitBackedProject;
  repoPath: string;
  branch: string;
  /** The remote branch's tip as the mirror read it; null when the branch does not exist yet. */
  tip: string | null;
  /** The parent of the next commit: the tip, or (new branch) the default branch's tip; null for an empty repository. */
  parent: string | null;
  /** The newest commit with the trailer, and the version it exports; null when no commit has one. */
  exported: { versionId: string; commit: string } | null;
}

/** One config file of a version, as exact bytes and git's mode. */
export interface ExportFile {
  path: string;
  bytes: Uint8Array;
  /** `100644` or `100755`. */
  mode: '100644' | '100755';
}

/** One commit of the export: the files it writes, the paths it removes, and who and why. */
export interface ExportCommit {
  versionId: string;
  writes: ExportFile[];
  deletes: string[];
  /** Git author and committer name. */
  authorName: string;
  /** The version's time (ISO 8601): the author date. */
  authoredAt: string;
  /** The full commit message, trailers included. */
  message: string;
}

async function branchTip(repoPath: string, branch: string): Promise<string | null> {
  const tip = await runGitCapture(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`], repoPath);
  const sha = tip.stdout.trim();
  return tip.exitCode === 0 && /^[0-9a-f]{40}$/.test(sha) ? sha : null;
}

/**
 * The version the newest commit reachable from `from` exports, and that
 * commit: the last `Kortix-Config-Version` line of the newest commit message
 * that has one. Read from the mirror's history (commits only, no file read).
 */
export async function lastExportedVersion(repoPath: string, from: string): Promise<{ versionId: string; commit: string } | null> {
  const log = await runGitCapture(['log', '-1', '-E', `--grep=^${CONFIG_VERSION_TRAILER}: vc_`, '--format=%H%n%B', from], repoPath);
  if (log.exitCode !== 0) throw new ConfigExportError('git_failed', 'Reading the export history failed');
  const commit = log.stdout.slice(0, 40);
  const versionId = [...log.stdout.slice(40).matchAll(TRAILER_LINE)].map((match) => match[1]!).at(-1);
  return versionId && /^[0-9a-f]{40}$/.test(commit) ? { versionId, commit } : null;
}

/**
 * Fetch the remote and read the export target: `branch`'s tip, the parent of
 * the next commit (a branch that does not exist yet starts from the default
 * branch), and the last exported version from the trailer.
 */
export async function openExportTarget(project: GitBackedProject, branch: string): Promise<ExportTarget> {
  let repoPath: string;
  try {
    repoPath = await refreshMirror(project, true);
  } catch (err) {
    throw new ConfigExportError(isTransientGitMirrorError(err) ? 'remote_unavailable' : 'git_failed', 'Fetching the repository failed', { cause: err });
  }
  const tip = await branchTip(repoPath, branch);
  const parent = tip ?? (branch === project.defaultBranch ? null : await branchTip(repoPath, project.defaultBranch));
  if (parent) await ensureCommitTrees(repoPath, [parent]);
  return { project, repoPath, branch, tip, parent, exported: parent ? await lastExportedVersion(repoPath, parent) : null };
}

/** Every file path of `commit`'s tree (blobs only), as git stores them. */
export async function treePaths(target: ExportTarget, commit: string | null): Promise<string[]> {
  if (!commit) return [];
  const listed = await runGitCapture(['ls-tree', '-r', '-z', '--full-tree', commit], target.repoPath);
  if (listed.exitCode !== 0) throw new ConfigExportError('git_failed', 'Listing the export parent failed');
  return lsTreeBlobs(listed.stdout).map((entry) => entry.path);
}

/**
 * Build one commit on `parent` in the mirror: `writes` and `deletes` spliced
 * into the parent's tree through a throwaway index. Returns its sha. Nothing
 * is pushed.
 */
export async function buildExportCommit(target: ExportTarget, parent: string | null, commit: ExportCommit): Promise<string> {
  const { repoPath } = target;
  const tempDir = await mkdtemp(join(repoPath, '.kortix-export-'));
  try {
    const indexEnv = { GIT_INDEX_FILE: join(tempDir, 'index') };
    const blobs = await hashBlobs(
      commit.writes.map((file) => ({ path: file.path, content: file.bytes })),
      tempDir,
      repoPath,
    );
    await runGit(parent ? ['read-tree', parent] : ['read-tree', '--empty'], repoPath, false, null, indexEnv);
    for (const [i, blob] of blobs.entries()) {
      await runGit(['update-index', '--add', '--cacheinfo', `${commit.writes[i]!.mode},${blob.sha},${blob.path}`], repoPath, false, null, indexEnv);
    }
    // `--force-remove` needs a work tree; the empty temp dir is one (the path is absent there).
    for (const path of commit.deletes) {
      await runGit(['update-index', '--force-remove', '--', path], repoPath, false, null, { ...indexEnv, GIT_WORK_TREE: tempDir });
    }
    // `--missing-ok`: on a partial store the parent's unchanged files are not present; the remote holds them.
    const tree = (await runGit(['write-tree', '--missing-ok'], repoPath, false, null, indexEnv)).stdout.trim();
    if (!/^[0-9a-f]{40}$/.test(tree)) throw new ConfigExportError('git_failed', 'git write-tree did not return a tree');
    const ident = {
      GIT_AUTHOR_NAME: commit.authorName,
      GIT_AUTHOR_EMAIL: 'noreply@kortix.ai',
      GIT_AUTHOR_DATE: commit.authoredAt,
      GIT_COMMITTER_NAME: commit.authorName,
      GIT_COMMITTER_EMAIL: 'noreply@kortix.ai',
    };
    const args = ['commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', commit.message];
    const sha = (await runGit(args, repoPath, false, null, ident)).stdout.trim();
    if (!/^[0-9a-f]{40}$/.test(sha)) throw new ConfigExportError('git_failed', 'git commit-tree did not return a commit');
    return sha;
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** For tests: runs after the commits are built, before the push (another writer moving the tip in between). */
let beforePushHook: ((target: ExportTarget) => Promise<void>) | null = null;
export function setConfigExportBeforePush(hook: ((target: ExportTarget) => Promise<void>) | null): void {
  beforePushHook = hook;
}

/**
 * Push `head` (a descendant of `target.tip`) to `target.branch`, with a lease
 * on the tip the target read (`--force-with-lease=<ref>:<tip>`; an empty
 * value for a branch that must not exist yet). Never a plain force. Throws
 * {@link ConfigExportError}: `tip_moved` when the remote's tip is no longer
 * the one read (the next run commits on the new tip), `push_rejected` when
 * the remote refused it by rule, `remote_unavailable` for a transient
 * failure, `git_failed` otherwise. A push that reported a failure but landed
 * resolves.
 */
export async function pushExport(target: ExportTarget, head: string): Promise<void> {
  const { project, repoPath, branch, tip } = target;
  await beforePushHook?.(target);
  const args = ['push', '--no-thin', `--force-with-lease=refs/heads/${branch}:${tip ?? ''}`, 'origin', `${head}:refs/heads/${branch}`];
  try {
    await retryTransientGitMirror({ run: () => authGitPush(project, repoPath, args) });
  } catch (err) {
    invalidateProjectMirror(project.projectId);
    const remote = await readRemoteBranchTip(project, repoPath, branch, hostFromRepoUrl(project.repoUrl));
    if (remote === head) return;
    if (remote !== undefined && remote !== tip) throw new ConfigExportError('tip_moved', 'The branch moved after it was read', { cause: err });
    if (isRemotePushPolicyRejection(err)) throw new ConfigExportError('push_rejected', 'The remote refused the push', { cause: err });
    if (isTransientGitMirrorError(err) || remote === undefined) throw new ConfigExportError('remote_unavailable', 'The remote did not take the push', { cause: err });
    throw new ConfigExportError('git_failed', 'The push failed', { cause: err });
  }
  invalidateProjectMirror(project.projectId);
}
