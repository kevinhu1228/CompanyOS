import { ManifestWriteRefusedError } from '../manifest-io';
import { configCommitMessage } from './config-commit-message';
import { isAbsolute } from 'node:path';
import { commitFileToBranch, invalidateProjectMirror } from '../git';
import { commitMultipleFilesToBranch } from '../git/branches';
import { isRemotePushPolicyRejection, isTransientGitMirrorError } from '../git/mirror';
import { MANIFEST_FILENAME, type GitTriggerSpec, type ParsedManifest, manifestWrites, synthesizeBlankManifest, triggerSpecToOnRunEntry, triggerSpecToFlatEntry } from '../triggers';
import { configReaderAt, type ConfigRefReader } from '../config-source';
import { ConfigVolumeNoManifestError } from '../config-source/volume';
import { DriveStorageError } from '../../drives/volumes';
import { withProjectGitAuth } from './git';
import { isVolumeVersion, saveConfigChange, type ConfigWriterRef } from './config-save';

/** A manifest write that did not land: its status, and on a config volume refusal its code and response body. */
export type ManifestCommitFailure = { error: string; status: number; code?: string; body?: Record<string, unknown> };
import type { ProjectRow } from './serializers';

/**
 * Read the project's manifest. If the manifest doesn't exist yet (brand-new
 * repo), synthesize a minimal valid one so the first POST /triggers can
 * scaffold it on save.
 *
 * Every project created through POST /projects/provision (seeded or not) is
 * stamped `metadata.require_declared_agents: true`, so a blank project (no
 * `seed_starter`, so no kortix.yaml ever got pushed) must still declare the
 * agent its sessions run.
 *
 * Delegates the actual synthesis to `synthesizeBlankManifest` (../triggers.ts)
 * — the SAME shape `loadProjectAgents` (../agents.ts) synthesizes on the
 * session-create read path, so a blank project's declared-agent check passes
 * with zero writes needed on EITHER path, not just this edit one (see that
 * function's doc comment for why the two must stay in sync).
 */
type ManifestProject = ProjectRow & {
  gitAuthToken?: string | null;
  gitAuthHeaders?: Record<string, string>;
};

function hasResolvedGitAuth(project: ManifestProject): project is ProjectRow & {
  gitAuthToken: string | null;
  gitAuthHeaders?: Record<string, string>;
} {
  return 'gitAuthToken' in project || 'gitAuthHeaders' in project;
}

/**
 * The git-auth ladder both commit paths share: a caller whose project row
 * already carries the resolved credential fields (`resolved !== null`) uses
 * them as-is; anyone else resolves here, and a failed resolution is the 502
 * the edit surfaces. `resolved` is `null` only for "not resolved yet" — a
 * pre-resolved row without a token passes `undefined` through (the GitHub
 * Contents API then reads anonymously).
 */
async function gitAuthOr502<T>(
  resolved: T | null,
  resolve: () => Promise<T>,
  kind: string,
): Promise<{ ok: true; value: T } | { ok: false; error: string; status: number }> {
  if (resolved !== null) return { ok: true, value: resolved };
  try {
    return { ok: true, value: await resolve() };
  } catch (err) {
    return { ok: false, error: `${kind} auth unavailable: ${(err as Error).message || String(err)}`, status: 502 };
  }
}

/**
 * The manifest a Customize editor shows or rewrites. Always read after a forced
 * mirror refresh: each API replica refreshes its own git mirror at most every
 * 60 s, and a write refreshes only the replica that handled it, so an
 * unforced read on another replica serves the manifest from before the save.
 * Editor reads are not a hot path; one `git fetch` per read is the price of
 * showing what was committed. A workspace served from its config volume reads
 * the volume head (`configReaderAt`): never stale, and the manifest carries the
 * version it was read at (`commit`, `vc_…`), which `commitManifest` saves on.
 * `reader`: the caller's reader of the default branch, when it reads more
 * files with it (one git-auth resolve for all of them).
 * `rethrowReadErrors`: on git, a read that failed throws instead of answering
 * the blank manifest.
 *
 * On the config volume the blank manifest is never the answer: its `worker`
 * agent holds every grant, and a writer that saved it plus its edit would
 * replace kortix.yaml. So the volume read is always strict:
 * - a read that failed throws the store's error (an outage: its 503;
 *   anything else: `manifestReadRefusal` gives its status and code);
 * - a version with no manifest at `manifest_path` throws
 *   `ConfigVolumeNoManifestError` (409 `config_volume_no_manifest`).
 * Git keeps the blank manifest for a repository without kortix.yaml: its
 * save sends `revision: null`, which the commit refuses when a file exists.
 *
 * Known gap: an edit saves only the files it changed, with no guard on the
 * files the manifest imports. `manifestWrites().alsoExpect` is not sent
 * (`applyConfigChange` has no guard-paths option yet, and a volume read
 * carries no blob revisions, so the list is empty there). A concurrent edit
 * of an imported file that the merged result rejects answers 409
 * `manifest_invalid`, which the retrying funnel does not retry; git answered
 * a revision conflict and retried.
 */
export async function loadManifestForEdit(
  project: ManifestProject,
  reader?: ConfigRefReader,
  opts?: { rethrowReadErrors?: boolean },
): Promise<ParsedManifest> {
  const at = reader ?? (await configReaderAt(project, project.defaultBranch, { gitAuth: 'eager' }));
  const strict = opts?.rethrowReadErrors === true || at.store === 'volume';
  const existing = await at.readServedManifest({ forceRefresh: true, ...(strict ? { rethrowReadErrors: true } : {}) });
  if (existing) return existing;
  if (at.store === 'volume') throw new ConfigVolumeNoManifestError(project.projectId, at.version ?? '');
  return synthesizeBlankManifest({ name: project.name, manifestPath: project.manifestPath });
}

/** The body of the 409 a version with no kortix.yaml answers (as session create, session-create.ts). */
export const CONFIG_VOLUME_NO_MANIFEST_BODY = { error: 'The workspace config has no kortix.yaml.', code: 'config_volume_no_manifest' } as const;

/**
 * The answer to a failed `loadManifestForEdit` on the config volume: a version
 * with no manifest is 409 `config_volume_no_manifest`; a storage refusal of a
 * read (400, 404, 409) keeps its own status and code. Null for any other
 * error: the caller answers it as before. An outage (503, 429, 409
 * `index_pending`, a gone volume) never reaches here: call
 * `rethrowConfigVolumeUnavailable` first, so it answers its 503.
 */
export function manifestReadRefusal(error: unknown): { status: 400 | 404 | 409; body: { error: string; code: string } } | null {
  if (error instanceof ConfigVolumeNoManifestError) return { status: 409, body: { ...CONFIG_VOLUME_NO_MANIFEST_BODY } };
  if (error instanceof DriveStorageError && (error.status === 400 || error.status === 404 || error.status === 409)) {
    return { status: error.status, body: { error: `The workspace config cannot be read: ${error.message}`, code: error.code ?? 'config_read_failed' } };
  }
  return null;
}

/** Insert or replace a trigger by slug inside the manifest's triggers array. */

export function upsertTriggerInManifest(
  manifest: ParsedManifest,
  spec: GitTriggerSpec,
): ParsedManifest {
  const current = Array.isArray(manifest.raw.triggers)
    ? (manifest.raw.triggers as Record<string, unknown>[])
    : [];
  const idx = current.findIndex(
    (entry) => typeof entry?.slug === 'string' && entry.slug === spec.slug,
  );
  // A new trigger is written as `on:` / `run:`; an edit keeps the shape the entry has.
  const existing = idx >= 0 ? current[idx] : null;
  // A change_request trigger has no `on:` form: it is written flat, `type: change_request` + `filter.base`.
  const flat = spec.type === 'change_request' || (existing != null && existing.on === undefined);
  const entry = flat ? triggerSpecToFlatEntry(spec) : triggerSpecToOnRunEntry(spec);
  const next = current.slice();
  if (idx >= 0) next[idx] = entry;
  else next.push(entry);
  return { ...manifest, raw: { ...manifest.raw, triggers: next } };
}

/** Remove a trigger by slug from the manifest's triggers array. */

export function removeTriggerFromManifest(manifest: ParsedManifest, slug: string): ParsedManifest {
  const current = Array.isArray(manifest.raw.triggers)
    ? (manifest.raw.triggers as Record<string, unknown>[])
    : [];
  const next = current.filter((entry) => !(typeof entry?.slug === 'string' && entry.slug === slug));
  return { ...manifest, raw: { ...manifest.raw, triggers: next } };
}

/**
 * Commit a single file to the project's default branch — the generic engine
 * behind `commitManifest` (kortix.yaml) and the agent-config route's
 * prompt-file writes. One file, one commit per call.
 */
export async function commitRepoFile(
  project: ManifestProject,
  path: string,
  content: string,
  message: string,
  expectedFileRevision?: string | null,
  expectedCandidatePaths?: readonly string[],
  /** Same-commit companions of `path`: more files to write, files to remove,
   *  and more blobs that must be unchanged (a manifest with `imports:`, or a
   *  healed legacy manifest). */
  extra?: {
    files?: Array<{ path: string; content: string }>;
    alsoExpect?: Array<{ path: string; sha: string }>;
    /** The file `expectedFileRevision` guards, when it is not `path`: an edit
     *  to an imported entry writes only that file, yet the root manifest's
     *  revision is still the one the read was anchored on. */
    expectedPath?: string;
    /** Files the same commit removes. */
    deletes?: string[];
  },
): Promise<{ ok: true } | { error: string; status: number }> {
  message = configCommitMessage(message);
  return commitGitCliRepoFile(project, path, content, message, expectedFileRevision, expectedCandidatePaths, extra);
}

async function commitGitCliRepoFile(
  project: ManifestProject,
  path: string,
  content: string,
  message: string,
  expectedFileRevision?: string | null,
  expectedCandidatePaths?: readonly string[],
  extra?: Parameters<typeof commitRepoFile>[6],
): Promise<{ ok: true } | { error: string; status: number }> {
  const branch = project.defaultBranch;
  // Every host uses the same candidate-tree policy and compare-and-swap boundary.
  // The old code bailed here with "Project repo URL is
  // not a GitHub URL", which broke every connector and trigger manifest edit
  // on managed/self-hosted projects.
  const gitProject = await gitAuthOr502(
    hasResolvedGitAuth(project) ? { ...project, gitAuthToken: project.gitAuthToken ?? null } : null,
    () => withProjectGitAuth(project),
    'Git',
  );
  if (!gitProject.ok) return gitProject;
  const localRepository = process.env.KORTIX_LOCAL_DEV === '1' && isAbsolute(gitProject.value.repoUrl);
  if (!gitProject.value.gitAuthToken && !localRepository) {
    return { error: 'No git credentials available to write to the workspace repo', status: 502 };
  }

  try {
    const commit = { message, branch, authorName: 'Kortix', authorEmail: 'noreply@kortix.ai' };
    if (extra) {
      // A manifest with `imports:` — every changed source file in ONE commit,
      // guarded by the root revision plus every imported file's revision.
      await commitMultipleFilesToBranch(gitProject.value, {
        ...commit,
        files: [{ path, content }, ...(extra.files ?? [])],
        deletes: extra.deletes,
        alsoExpect: extra.alsoExpect,
        expectedFileRevision:
          expectedFileRevision === undefined
            ? undefined
            : {
                path: extra.expectedPath ?? path,
                sha: expectedFileRevision,
                candidatePaths: expectedCandidatePaths,
              },
      });
    } else {
      await commitFileToBranch(gitProject.value, {
        ...commit,
        path,
        content,
        expectedFileRevision:
          expectedFileRevision === undefined
            ? undefined
            : { path, sha: expectedFileRevision, candidatePaths: expectedCandidatePaths },
      });
    }
  } catch (err) {
    if (err instanceof ManifestWriteRefusedError) throw err;
    if (err instanceof Error && err.name === 'GitFileRevisionConflictError') {
      return { error: err.message, status: 409 };
    }
    if (isRemotePushPolicyRejection(err)) {
      return {
        error: 'The repository rejected the push because of branch protection or repository rules. Allow the Kortix GitHub App to push to the default branch, or connect a repository where it can, then try again.',
        status: 409,
      };
    }
    if (isTransientGitMirrorError(err)) {
      return { error: 'git mirror is temporarily unavailable', status: 503 };
    }
    return {
      error: `Failed to commit ${path}: ${(err as Error).message || String(err)}`,
      status: 502,
    };
  }

  invalidateProjectMirror(project.projectId);
  return { ok: true };
}

/**
 * Commit a new revision of the project manifest (kortix.yaml) to the
 * project's default branch. All trigger CRUD
 * funnels through this — one file, one commit per edit.
 */

export async function commitManifest(
  project: ManifestProject,
  manifest: ParsedManifest,
  message: string,
  /**
   * Who writes. A manifest read from the config volume (`manifest.commit` is
   * a version id) is saved there, as this writer, with that version as base
   * (projects/lib/config-save.ts). Without one, the write goes to git, which
   * refuses a served workspace (409 `served_from_config_volume`).
   */
  writer?: ConfigWriterRef,
): Promise<{ ok: true } | ManifestCommitFailure> {
  // Write back to the SAME file we read (kortix.yaml, kortix.yml, or a custom
  // path) — never a hardcoded name, or the edit would land in a second file
  // the runtime doesn't read.
  // A manifest with `imports:` writes the file that declares the edited entry
  // (see `manifestWrites`), all in this one commit.
  // A refused write (`ManifestWriteRefusedError`) throws through every caller and
  // its retry: the HTTP error handler answers 409 `manifest_invalid` with the issues.
  const manifestFile = manifest.path || project.manifestPath || MANIFEST_FILENAME;
  const writes = manifestWrites(manifest, manifestFile);
  const [first, ...rest] = writes.files;
  if (!first) return { ok: true };
  if (writer && isVolumeVersion(manifest.commit)) {
    // `writes.alsoExpect` is not sent: no guard-paths option yet (the known gap in `loadManifestForEdit`).
    const saved = await saveConfigChange(writer, project, { files: writes.files, removes: writes.deletes, base: manifest.commit, message }, manifestFile);
    if (saved.ok) return { ok: true };
    return saved.conflict ? { error: saved.error, status: saved.status } : { error: saved.error, status: saved.status, code: saved.code, body: saved.body };
  }
  return commitRepoFile(
    project,
    first.path,
    first.content,
    message,
    manifest.revision,
    manifest.candidatePaths,
    // A manifest with `imports:` or a healed legacy one writes more than one file in this commit.
    manifest.imports || rest.length > 0 || writes.deletes.length > 0
      ? { files: rest, alsoExpect: writes.alsoExpect, deletes: writes.deletes, expectedPath: manifestFile }
      : undefined,
  );
}
