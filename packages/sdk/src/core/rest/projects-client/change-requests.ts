// Change Requests — Kortix-native PR layer, version diffs, commit-push.

import { backendApi } from '../../http/api-client';
import { unwrap } from './shared';
import type { ProjectCommitFile } from './git-history';

// ---------------------------------------------------------------------------
// Change Requests — Kortix-native PR layer. Backend-agnostic: the underlying
// merge runs via apps/api/.../git.ts against whichever git host the project's
// repo URL points to.
//
// v1 is deliberately minimal — no reviews, no comments, no mirrored revision
// history. Just open / merged / closed plus the live diff against base.
// ---------------------------------------------------------------------------

export type ChangeRequestStatus = 'open' | 'merged' | 'closed';

export interface ChangeRequest {
  cr_id: string;
  account_id: string;
  project_id: string;
  number: number;
  title: string;
  description: string;
  base_ref: string;
  head_ref: string;
  status: ChangeRequestStatus;
  head_commit_sha: string | null;
  base_commit_sha: string | null;
  origin_session_id: string | null;
  created_by: string;
  merged_at: string | null;
  merged_by: string | null;
  merge_commit_sha: string | null;
  closed_at: string | null;
  closed_by: string | null;
  /** A closed request's replacement: the next request opened for the same
   *  branch, when the caller may read it. Absent on older servers. */
  superseded_by?: { cr_id: string; number: number } | null;
  /** `'auto'` when the request merged by itself (the project flag
   *  `change_request_automerge` and the agent's `project.config.automerge`).
   *  Absent on a request a person merged, one another request's merge
   *  carried, an open one, and older servers. */
  merge_mode?: 'manual' | 'auto';
  /** The outcome of auto-merge for a request an agent session opened from its
   *  own branch: merged, or held open with the check that needs a person
   *  (`code`, `reason`). Absent when auto-merge did not run (flag off, opened
   *  outside a session) and on older servers. */
  auto_merge?: {
    /** `merged`: it merged by itself. `held`: it stays open; `code` and
     *  `reason` say why. `checking`: a run is checking it now; `code` and
     *  `reason` are null and `retryable` is absent. */
    status: 'merged' | 'held' | 'checking';
    /** A stable code, e.g. `CR_AUTOMERGE_NOT_PERMITTED` or
     *  `CR_AUTOMERGE_FOREIGN_PUSH` (the branch moved outside the session's own
     *  pushes through Kortix: a person decides). Null when merged. */
    code: string | null;
    reason: string | null;
    agent: string | null;
    /** The head commit a held request was checked at. Null when merged, and
     *  when the hold came before any head was checked. */
    head_commit_sha: string | null;
    /** `held`: when that check ended. `merged`: stamped right before the
     *  merge ran. `checking`: no check has ended yet, so it is the time of
     *  this read, and it changes on every read. */
    checked_at: string;
    /** True on a transient hold: the next push to the branch checks it again.
     *  False when it needs a person. Absent on older records. */
    retryable?: boolean;
  };
  /** The commit that undid this request's merge on its base branch. The
   *  request keeps `status: 'merged'`. Absent when it was not reverted, and
   *  on older servers. */
  revert?: {
    commit_sha: string;
    reverted_by: string;
    reverted_at: string;
  };
  /** Only in the answer of `openChangeRequest`: `true` when an agent session
   *  opened again while its request from the same branch into the same base
   *  was open, and that request took the new title (HTTP 200, project flag
   *  `change_request_lifecycle`). Absent when a new request was written, on
   *  every other read, and on older servers. */
  updated?: boolean;
  metadata: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}

export interface ChangeRequestDetailResponse {
  change_request: ChangeRequest;
}

export interface ChangeRequestDiffResponse {
  cr_id: string;
  base_ref: string;
  head_ref: string;
  base_sha: string;
  head_sha: string;
  merge_base: string | null;
  files: ProjectCommitFile[];
  files_changed: number;
  additions: number;
  deletions: number;
  patch: string;
  /** True when the server could not produce the patch text (a change whose
   *  diff outgrows the server's exec buffer, or a git timeout) — `patch` is
   *  then empty while `files` still lists what changed. Optional so clients
   *  keep working against an API that predates the flag. */
  patch_truncated?: boolean;
}

export interface ChangeRequestMergePreview {
  base_sha: string;
  head_sha: string;
  merge_base: string | null;
  can_fast_forward: boolean;
  can_merge: boolean;
  conflicts: string[];
  is_up_to_date: boolean;
}

export interface VersionDiffPreview {
  from: string;
  into: string;
  from_sha: string | null;
  into_sha: string | null;
  merge_base: string | null;
  files_changed: number;
  additions: number;
  deletions: number;
  is_up_to_date: boolean;
  is_same_ref: boolean;
}

export async function getVersionDiff(
  projectId: string,
  input: { from: string; into: string },
) {
  const params = new URLSearchParams({ from: input.from, into: input.into });
  return unwrap(
    await backendApi.get<VersionDiffPreview>(
      `/workspaces/${projectId}/version-diff?${params.toString()}`,
    ),
  );
}

export interface ChangeRequestMergeResponse {
  change_request: ChangeRequest;
  merge: {
    merge_commit_sha: string;
    fast_forward: boolean;
    base_sha_before: string;
    base_sha_after: string;
  };
  /** Other open requests on the same base whose commits this merge carried; each is now merged. */
  also_merged?: Array<{ cr_id: string; number: number }>;
}

export interface ListChangeRequestsOptions {
  /**
   * Scope to one session's change requests. The "outcome" cards used to fetch
   * every change request in the project, every 60s, per open session thread,
   * just to filter down to the ones that session opened — this does the
   * filtering at the source instead.
   */
  originSessionId?: string;
  /** Page size. The server's default is 50; above 500 it answers 400. */
  limit?: number;
  /** A previous page's `next_cursor`: continue the list after it. */
  cursor?: string;
}

/**
 * One page of the project's change requests, newest number first. The list
 * is bounded (50 by default): walk the rest with `cursor` and the response's
 * `next_cursor`, which is null on the last page. A server older than
 * KRTX-2316 sends no `next_cursor` and returned every change request.
 */
export async function listChangeRequests(
  projectId: string,
  status?: ChangeRequestStatus | 'all',
  options?: ListChangeRequestsOptions,
) {
  const params = new URLSearchParams();
  if (status) params.set('status', status);
  if (options?.originSessionId) params.set('origin_session_id', options.originSessionId);
  if (options?.limit != null) params.set('limit', String(options.limit));
  if (options?.cursor) params.set('cursor', options.cursor);
  const query = params.toString() ? `?${params.toString()}` : '';
  return unwrap(
    await backendApi.get<{ change_requests: ChangeRequest[]; next_cursor?: string | null }>(
      `/workspaces/${projectId}/change-requests${query}`,
      {
        // This is often a badge/background poll. Keep failures visible to the
        // query consumer without turning temporary poll misses into global API
        // errors in the browser console.
        showErrors: false,
        timeout: 15_000,
      },
    ),
  );
}

export async function getChangeRequest(projectId: string, crId: string) {
  return unwrap(
    await backendApi.get<ChangeRequestDetailResponse>(
      `/workspaces/${projectId}/change-requests/${crId}`,
    ),
  );
}

export async function getChangeRequestDiff(projectId: string, crId: string) {
  return unwrap(
    await backendApi.get<ChangeRequestDiffResponse>(
      `/workspaces/${projectId}/change-requests/${crId}/diff`,
    ),
  );
}

export async function getChangeRequestMergePreview(
  projectId: string,
  crId: string,
) {
  return unwrap(
    await backendApi.get<ChangeRequestMergePreview>(
      `/workspaces/${projectId}/change-requests/${crId}/merge-preview`,
    ),
  );
}

export async function openChangeRequest(
  projectId: string,
  input: {
    title: string;
    description?: string;
    head_ref: string;
    base_ref?: string;
    session_id?: string;
  },
) {
  return unwrap(
    await backendApi.post<ChangeRequest>(
      `/workspaces/${projectId}/change-requests`,
      input,
    ),
  );
}

export async function mergeChangeRequest(
  projectId: string,
  crId: string,
  input?: { message?: string },
) {
  return unwrap(
    await backendApi.post<ChangeRequestMergeResponse>(
      `/workspaces/${projectId}/change-requests/${crId}/merge`,
      input ?? {},
      { showErrors: false },
    ),
  );
}

export interface ChangeRequestRevertResponse {
  /** The request, still `merged`, with its `revert` record. */
  change_request: ChangeRequest;
  revert: {
    /** The new commit on the base branch that undoes the merge. */
    commit_sha: string;
    /** The merge commit it undoes. */
    merge_commit_sha: string;
    base_sha_before: string;
    base_sha_after: string;
  };
  /** Other requests the same merge carried; the revert undid them too. */
  also_reverted?: Array<{ cr_id: string; number: number }>;
}

/**
 * Undo a merged change request: one new commit on its base branch whose tree
 * removes exactly what the merge brought in. Later commits stay. The server
 * runs the same checks as a merge; `allow_secrets` is the person's override
 * of the secret scan, as on a merge. A request that is not merged, was
 * already reverted, or conflicts with later commits answers 409 with a
 * stable `code`.
 */
export async function revertChangeRequest(
  projectId: string,
  crId: string,
  input?: { allow_secrets?: boolean },
) {
  return unwrap(
    await backendApi.post<ChangeRequestRevertResponse>(
      `/workspaces/${projectId}/change-requests/${crId}/revert`,
      input ?? {},
      { showErrors: false },
    ),
  );
}

export async function closeChangeRequest(projectId: string, crId: string) {
  return unwrap(
    await backendApi.post<ChangeRequest>(
      `/workspaces/${projectId}/change-requests/${crId}/close`,
      {},
    ),
  );
}

export async function reopenChangeRequest(projectId: string, crId: string) {
  return unwrap(
    await backendApi.post<ChangeRequest>(
      `/workspaces/${projectId}/change-requests/${crId}/reopen`,
      {},
    ),
  );
}

/** Request changes on a CR (Review Center) — records feedback + optionally
 *  delivers it back to the originating session. */
export async function requestChangesOnChangeRequest(
  projectId: string,
  crId: string,
  feedback: string,
) {
  return unwrap(
    await backendApi.post<{ change_request: ChangeRequest; delivering: boolean }>(
      `/workspaces/${projectId}/change-requests/${crId}/request-changes`,
      { feedback },
    ),
  );
}

export interface CommitSessionResult {
  committed: boolean;
  pushed: boolean;
  nothing_to_do: boolean;
  branch: string | null;
  head_sha: string | null;
}

/**
 * Commit + push the session sandbox's pending changes to its branch — the
 * host-driven step that lets the UI open a change request without asking the
 * agent. Idempotent on the server.
 *
 * NOTE (2026-05-29): currently UNUSED. The shipped flow asks the agent to
 * commit + open the change request from a chat prompt. Kept for a possible
 * fully-UI flow (see the API endpoint /sessions/:id/commit-push).
 */
export async function commitSessionChanges(
  projectId: string,
  sessionId: string,
  input?: { message?: string },
) {
  return unwrap(
    await backendApi.post<CommitSessionResult>(
      `/workspaces/${projectId}/sessions/${sessionId}/commit-push`,
      input ?? {},
    ),
  );
}

/** Edit an open change request's title or description. */
export async function updateChangeRequest(
  projectId: string,
  crId: string,
  input: { title?: string; description?: string },
) {
  return unwrap(
    await backendApi.patch<ChangeRequest>(`/workspaces/${projectId}/change-requests/${crId}`, input),
  );
}
